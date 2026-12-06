// ─────────────────────────────────────────────────────────────
// ThinkTagParser — Shared <think> tag extraction utilities
// ─────────────────────────────────────────────────────────────
// Used by local model providers (lm-studio, vllm, llama-cpp) to
// parse <think>…</think> reasoning blocks from model responses.

export interface ThinkTagResult {
  thinking: string | null;
  text: string;
}

export interface ThinkTagChunk {
  type: "thinking" | "text";
  content: string;
}

const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";
const ORPHAN_LEADING_THINK_RE = /^([\s\S]*?)<\/think>\s*/i;
export const DEFAULT_ORPHAN_THINK_PROBE_CHARS = 0;

export interface ThinkTagParserOptions {
  /**
   * Max leading characters held before the first `<think>` / `</think>` tag so
   * multi-chunk prompt-prefilled orphan `…</think>` reasoning is classified as
   * `thinking` instead of leaking as `text`. Defaults to `0` (stream tagless
   * SSE prefixes immediately without stalling TTFT or mid-stream cancel); pass
   * a positive bound (e.g. `16_384`) to enable bounded probe buffering.
   */
  orphanThinkProbeChars?: number;
}

/**
 * Extract <think>…</think> blocks from a complete response string, including a
 * prompt-prefilled orphan leading `…</think>` (when the chat template opened
 * `<think>` in the prompt so the completion begins mid-reasoning).
 * Returns { thinking, text } where thinking is the concatenated think content
 * and text is the remaining content with think tags removed.
 */
export function extractThinkTags(raw: string): ThinkTagResult {
  const thinkParts: string[] = [];
  let rest = raw;
  const lower = raw.toLowerCase();
  const firstClose = lower.indexOf(CLOSE_THINK_TAG);
  const firstOpen = lower.indexOf(OPEN_THINK_TAG);
  if (firstClose !== -1 && (firstOpen === -1 || firstClose < firstOpen)) {
    const orphanMatch = ORPHAN_LEADING_THINK_RE.exec(raw);
    if (orphanMatch) {
      const leadThinking = orphanMatch[1].trim();
      if (leadThinking) thinkParts.push(leadThinking);
      rest = raw.slice(orphanMatch[0].length);
    }
  }
  const thinkRegex = /<think>([\s\S]*?)<\/think>/gi;
  let match: RegExpExecArray | null;
  while ((match = thinkRegex.exec(rest)) !== null) {
    thinkParts.push(match[1].trim());
  }
  const text = rest.replace(thinkRegex, "").trim();
  return {
    thinking: thinkParts.length > 0 ? thinkParts.join("\n\n") : null,
    text,
  };
}

/**
 * Stateful parser for streaming <think> tag detection.
 * Handles tags that arrive split across chunk boundaries and an orphan leading
 * `</think>` from prompt-prefilled reasoning.
 *
 * feed(chunk) returns an array of items:
 *   - { type: "thinking", content: string }
 *   - { type: "text", content: string }
 */
export class ThinkTagParser {
  private insideThink = false;
  private sawThinkBoundary = false;
  private trimLeadingWhitespace = false;
  private buffer = "";
  private readonly orphanThinkProbeChars: number;

  constructor(options?: ThinkTagParserOptions) {
    this.orphanThinkProbeChars = Math.max(
      0,
      options?.orphanThinkProbeChars ?? DEFAULT_ORPHAN_THINK_PROBE_CHARS,
    );
  }

  feed(chunk: string): ThinkTagChunk[] {
    this.buffer += chunk;
    const results: ThinkTagChunk[] = [];

    while (this.buffer.length > 0) {
      const keepGoing = this.insideThink
        ? this._consumeInsideThink(results)
        : this._consumeOutsideThink(results);
      if (!keepGoing) break;
    }
    return results;
  }

  private _consumeInsideThink(results: ThinkTagChunk[]): boolean {
    const closeIndex = this.buffer.indexOf(CLOSE_THINK_TAG);
    if (closeIndex !== -1) {
      const thinkContent = this.buffer.slice(0, closeIndex);
      if (thinkContent) {
        results.push({ type: "thinking", content: thinkContent });
      }
      this.buffer = this.buffer.slice(closeIndex + CLOSE_THINK_TAG.length);
      this.insideThink = false;
      return true;
    }
    const partialMatch = this._partialTag(this.buffer, CLOSE_THINK_TAG);
    this._emitSafeTail(results, "thinking", partialMatch);
    return false;
  }

  private _consumeOutsideThink(results: ThinkTagChunk[]): boolean {
    if (this.trimLeadingWhitespace) {
      this.buffer = this.buffer.replace(/^\s+/, "");
      if (!this.buffer) return false;
      this.trimLeadingWhitespace = false;
    }
    const lower = this.buffer.toLowerCase();
    const openIndex = lower.indexOf(OPEN_THINK_TAG);
    const orphanCloseIndex = this.sawThinkBoundary
      ? -1
      : lower.indexOf(CLOSE_THINK_TAG);
    if (orphanCloseIndex !== -1 && (openIndex === -1 || orphanCloseIndex < openIndex)) {
      const thinkContent = this.buffer.slice(0, orphanCloseIndex);
      if (thinkContent) {
        results.push({ type: "thinking", content: thinkContent });
      }
      this.buffer = this.buffer.slice(orphanCloseIndex + CLOSE_THINK_TAG.length);
      this.sawThinkBoundary = true;
      this.trimLeadingWhitespace = true;
      return true;
    }
    if (openIndex !== -1) {
      const textBefore = this.buffer.slice(0, openIndex);
      if (textBefore) {
        results.push({ type: "text", content: textBefore });
      }
      this.buffer = this.buffer.slice(openIndex + OPEN_THINK_TAG.length);
      this.insideThink = true;
      this.sawThinkBoundary = true;
      return true;
    }
    if (!this.sawThinkBoundary && this.buffer.length < this.orphanThinkProbeChars) {
      return false;
    }
    const partialMatch = Math.max(
      this._partialTag(lower, OPEN_THINK_TAG),
      this.sawThinkBoundary ? 0 : this._partialTag(lower, CLOSE_THINK_TAG),
    );
    this._emitSafeTail(results, "text", partialMatch);
    if (!this.sawThinkBoundary && this.orphanThinkProbeChars > 0) {
      this.sawThinkBoundary = true;
    }
    return false;
  }

  private _emitSafeTail(
    results: ThinkTagChunk[],
    type: "thinking" | "text",
    partialMatch: number,
  ): void {
    if (partialMatch > 0) {
      const safe = this.buffer.slice(0, this.buffer.length - partialMatch);
      if (safe) results.push({ type, content: safe });
      this.buffer = this.buffer.slice(this.buffer.length - partialMatch);
      return;
    }
    results.push({ type, content: this.buffer });
    this.buffer = "";
  }

  /** Check if the end of text is a partial match for `tag`. */
  private _partialTag(text: string, tag: string): number {
    for (
      let length = Math.min(tag.length - 1, text.length);
      length >= 1;
      length--
    ) {
      if (text.endsWith(tag.slice(0, length))) {
        return length;
      }
    }
    return 0;
  }

  /** Flush any remaining buffered content. */
  flush(): ThinkTagChunk[] {
    if (this.trimLeadingWhitespace) {
      this.buffer = this.buffer.replace(/^\s+/, "");
      this.trimLeadingWhitespace = false;
    }
    if (!this.buffer) return [];
    const type = this.insideThink ? "thinking" : "text";
    const result: ThinkTagChunk[] = [{ type, content: this.buffer }];
    this.buffer = "";
    return result;
  }
}
