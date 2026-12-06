import { applyTradingToolProtocol, resolveActiveShimInterlock } from "../TradingToolProtocol.ts";
import { extractToolContext, verifyToolContext } from "../TradingToolContext.ts";
import { openingStack } from "../TradingToolStacks.ts";
import { cutStreamBody, probeFault } from "../ProbeFault.ts";
import { TradingToolStream, bindToolResponse } from "../TradingToolStream.ts";
import { filterTradingPayload, recordPayload, recordProviderSnapshot } from "../learning/TradingLearningBoundary.ts";
import { modelFamilyOf } from "../../platform/models/ModelProfiles.ts";
import {
  POOL_MEMBERS,
  acquirePoolInFlight,
  extractPreferredMember,
  markPoolMemberDown,
  poolMemberCooldownMs,
  poolMemberDown,
  poolStats,
  readGauges,
  recordPoolServed,
  releasePoolInFlight,
  selectPoolMember,
  type PoolMember,
  type PoolSelection,
} from "./VllmPool.js";
import { type Request, type Response } from "express";
import logger from "../../logger.js";

/**
 * OpenAI-compat translation shim between prism-service and a vLLM endpoint.
 *
 * WHY THIS EXISTS (2026-08-03): prism's vLLM provider disables reasoning with
 * chat_template_kwargs={enable_thinking:false} — the Qwen3 spelling. When Gold
 * Spark (10.0.0.141) was swapped to deepseek-v4-flash-0731, that key became a
 * silent no-op: DeepSeek's chat template reads "thinking", not "enable_thinking".
 * Result: every "thinking-off" call reasoned anyway (measured 1.3k-18k chars per
 * call), routinely burning the entire output budget and intermittently leaking
 * the reasoning trace into content (flash_briefings 126/127 shipped corrupted).
 *
 * We cannot edit prism (Rod's repo — and upstream fixes are a dead end, this
 * shim is PERMANENT infrastructure), but prism learns endpoint URLs at boot
 * from vault-service/projects.json (PROVIDER_VLLM_*_URL) — ours. Pointing
 * them at this shim lets us mirror the Qwen key onto the DeepSeek key in
 * flight. Qwen ignores the unknown extra key, so any model swap is harmless.
 *
 * Everything else — /v1/models, /metrics, streaming SSE — forwards verbatim.
 */

/**
 * Named upstreams — one route per vLLM box, ALL of them behind the shim so a
 * model swap on ANY endpoint can never silently strand the thinking flag
 * again (that is exactly how Gold Spark broke: the swap needed no deploy, so
 * nothing we owned was in the path). Keys are the /vllm-shim/<name> segment;
 * values match PROVIDER_VLLM_{1,2,3}_URL in vault-service/projects.json.
 */
const UPSTREAMS: Record<string, string> = {
  "gold-spark": process.env.VLLM_SHIM_GOLD_SPARK_URL || "http://10.0.0.141:8000",
  // The vision path. :8899 is NOT a second engine — it is a small Python proxy
  // (Server: BaseHTTP, where :8000 is uvicorn) sitting in front of the SAME
  // vLLM instance: both report identical kv_cache_size_tokens (1,136,441) and
  // num_gpu_blocks (12,727). It accepts image payloads, turns them into text,
  // and forwards; vllm:mm_cache_queries_total stayed 0.0 across ~20 images, so
  // vLLM itself never sees a picture.
  //
  // It is routed here so vision traffic passes through code we own — it is not
  // part of prism and nothing else was governing it.
  "gold-spark-vision": process.env.VLLM_SHIM_GOLD_SPARK_VISION_URL || "http://10.0.0.141:8899",
  // vLLM (nemotron35) on :8000. The llama.cpp Bonsai server that briefly sat
  // on :8080 is gone (connection refused, 2026-10-19); the 8080-first,
  // 8000-fallback dance it left behind cost 957 failed connects in one cycle.
  "jetson": process.env.VLLM_SHIM_JETSON_URL || "http://10.0.0.30:8000",
  "jetson-2": process.env.VLLM_SHIM_JETSON_2_URL || "http://10.0.0.30:8001",
  // The Dell boxes (2026-11-03), added so trading-cycle panel seats can spill
  // off Gold Spark. Both serve DeepSeek-V4.1-Flash-1017 today; the model id is
  // discovered live from /v1/models, nothing here hardcodes a model name. These
  // boxes also serve the agent-pool's subagents directly (not through this
  // shim), so no shim cap: the trading admission controller reads the engine's
  // own running/waiting counts instead.
  // NOTE (2026-11-16): the route names dell1/dell2 are legacy and SWAPPED vs
  // the physical machines — ssh logins dellbox1@10.0.0.37 / dellbox2@10.0.0.131
  // are ground truth (authoritative table: spark-console boxes.json identity
  // blocks). Route `dell1` reaches physical dellbox2 (.131), `dell2` reaches
  // physical dellbox1 (.37). Do not "fix" the IPs to match the route names:
  // pool members dell1 and dell2 reuse these upstream keys and VLLM_SHIM_DELL1/2_URL
  // env vars directly (without routing through /vllm-shim/dell1 or /vllm-shim/dell2);
  // legacy callers still address those paths, while compose defaults for vllm-4/vllm-5
  // point at pooled `/vllm-shim/qwen`, and instance ids vllm-4/vllm-5 stay permanent.
  // NOTE: the Dells run one TP=2 cluster whose API is .37 (member `dell2`);
  // `gold-spark` (10.0.0.141:8000) and `dell2` (10.0.0.37:8888) form the
  // default VllmPool (`VLLM_SHIM_POOL_MEMBERS=gold-spark,dell2`). Set
  // `VLLM_SHIM_POOL_MEMBERS=gold-spark,dell2,dell1` if .131 returns standalone.
  "dell1": process.env.VLLM_SHIM_DELL1_URL || "http://10.0.0.131:8888", // physical dellbox2 (pool member dell1)
  "dell2": process.env.VLLM_SHIM_DELL2_URL || "http://10.0.0.37:8888", // physical dellbox1 (pool member dell2)
};

/**
 * Upstreams that contend for the SAME GPU share one budget.
 *
 * This is the correction the routing above forces: `gold-spark` and
 * `gold-spark-vision` are two doors onto one engine, so two independent caps of
 * 4 would admit 8 concurrent generations to a box that runs 6 — reintroducing
 * the pile-up this cap exists to stop, through the door nobody was watching.
 *
 * Upstreams absent from this map are their own group.
 */
const CAPACITY_GROUPS: Record<string, string> = {
  "gold-spark": "gold-spark",
  "gold-spark-vision": "gold-spark",
};

/**
 * Upstreams that are registered but NOT in the default active pool.
 *
 * `jetson-2` (10.0.0.30:8001) is the embeddinggemma embedder behind LAS
 * instance vllm-3, not a chat box. TCK-4016 (2026-11-07): its
 * `/vllm-shim/jetson-2/v1/models` answered HTTP 502 while it stayed in
 * rotation, so every discovery probe paid a dead round trip. `dell1`
 * (10.0.0.131:8888, physical dellbox2) is rank 1 of the Dell TP=2 cluster and
 * exposes no API port of its own (`dell2` at 10.0.0.37 serves the cluster).
 * Requests to a disabled upstream get a clean JSON answer instead of a proxied
 * 502; opt in with ENABLE_JETSON_2=1 or ENABLE_DELL1=1.
 */
const OPT_IN_UPSTREAMS: Record<string, string> = {
  "jetson-2": "ENABLE_JETSON_2",
  "dell1": "ENABLE_DELL1",
};

/**
 * How long an upstream stays marked unreachable after a failed probe.
 *
 * A GET `/v1/models` that comes back 502/503/504 (or never answers) is
 * positive evidence the box is down. Until the cooldown expires, discovery
 * probes are answered locally with a clean 503 JSON instead of paying the
 * dead round trip again — the same answer a caller would get from the dead
 * upstream, minus the timeout. Short on purpose: a restarted box returns on
 * the next probe.
 */
const UPSTREAM_UNAVAILABLE_COOLDOWN_MS =
  Number(process.env.VLLM_SHIM_UNAVAILABLE_COOLDOWN_MS) > 0
    ? Number(process.env.VLLM_SHIM_UNAVAILABLE_COOLDOWN_MS)
    : 60_000;

/**
 * Headers timeout only — cleared once the upstream responds, so long
 * generations and SSE streams are never cut off mid-flight. Non-stream vLLM
 * calls hold headers until generation completes, so this needs the same large
 * budget the old proxy learned to give /agent (multi-minute generations).
 */
const UPSTREAM_HEADERS_TIMEOUT_MS = 900_000;

/**
 * Per-upstream generation concurrency caps.
 *
 * WHY (2026-08-09): Gold Spark collapsed under a trading fan-out — generation
 * throughput fell 23x in 150 seconds (118.7 -> 5.1 tok/s) with the engine at
 * `Running: 6, Waiting: 9` and the KV cache at 85.9%. Reconstructed from
 * prism's ledger, the harness had **16 requests in flight against a box that
 * runs 6**, and vLLM's own log agrees (6 running + 9 waiting = 15).
 *
 * `--max-num-seqs 6` on the server is an ADMISSION ceiling, not a reservation:
 * if callers never present more than N, the engine never runs more than N. So
 * the cap can live here, with no vLLM restart — and here is the right place
 * because this shim carries prism's traffic AND trading-service's. Measured
 * against vLLM's own request counters, <=7.1% of prompt tokens reach Gold Spark
 * without passing through prism.
 *
 * Past the KV cache's real capacity, extra concurrency does not buy
 * parallelism — vLLM preempts and re-prefills, which is why prompt throughput
 * spiked to ~3,700 tok/s while generation fell to 4. Queueing here is strictly
 * cheaper than thrashing there: waiting costs time, preemption costs the work
 * already done.
 *
 * 0 or unset = unlimited. Override per upstream with
 * VLLM_SHIM_MAX_CONCURRENT_<NAME>, e.g. VLLM_SHIM_MAX_CONCURRENT_GOLD_SPARK.
 */
const DEFAULT_MAX_CONCURRENT: Record<string, number> = {
  "gold-spark": 4,
  dell1: 4,
  dell2: 4,
};

/**
 * How long a request may wait for a slot before being shed with 503.
 *
 * This bound is NOT optional. Prism's idle watchdog kills a stream that has
 * received no bytes for 300s — that is the `Provider stream stalled` class in
 * the failure census. With a cap of 4 and agent calls running 60-200s, a burst
 * of 16 would leave the last one queued ~800s, and the cap would manufacture
 * the exact failure it was added to prevent. A 503 is backpressure a caller can
 * see and retry; a 300s silent stall is not.
 */
const QUEUE_TIMEOUT_MS =
  Number(process.env.VLLM_SHIM_QUEUE_TIMEOUT_MS) > 0
    ? Number(process.env.VLLM_SHIM_QUEUE_TIMEOUT_MS)
    : 120_000;

/** Raised when a request waited past QUEUE_TIMEOUT_MS without getting a slot. */
export class QueueTimeoutError extends Error {}

/**
 * FIFO counting semaphore. Deliberately tiny and dependency-free — it sits on
 * the path every generation takes.
 *
 * Exported for unit tests.
 */
export class UpstreamSemaphore {
  private active = 0;
  private readonly waiters: {
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];

  constructor(public readonly limit: number) {}

  get inFlight(): number {
    return this.active;
  }
  get queued(): number {
    return this.waiters.length;
  }

  /**
   * Resolve to a release function, or reject with QueueTimeoutError.
   *
   * The returned releaser is IDEMPOTENT: the caller releases from a `finally`
   * that can be reached twice on some error paths, and a double decrement
   * would silently raise the effective cap — a limiter that loosens itself
   * under load is worse than none.
   */
  async acquire(timeoutMs: number): Promise<() => void> {
    const releaser = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.release();
      };
    };

    if (this.active < this.limit) {
      this.active += 1;
      return releaser();
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve: () => resolve(releaser()),
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(entry);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(
            new QueueTimeoutError(
              `waited ${timeoutMs}ms for a slot (limit ${this.limit}, ${this.waiters.length} still queued)`,
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Hand the slot straight over rather than decrementing and re-incrementing
      // — an intermediate 0 would let an unrelated arrival jump the queue.
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

/** One OpenAI-shaped tool call rebuilt from a DeepSeek DSML block. */
interface DsmlToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface UpstreamPoolStatusItem {
  name: string;
  ip: string;
  up: boolean;
  served_models: string[];
  running: number | null;
  waiting: number | null;
  in_flight: number;
  max_concurrent: number;
  cooldown_remaining_ms: number;
}

export interface PoolAndUpstreamStatusResponse {
  ok: boolean;
  timestamp: string;
  healthy_generation_boxes: number;
  upstreams: UpstreamPoolStatusItem[];
}

export class VllmShimService {
  /**
   * Mirror Qwen's enable_thinking onto DeepSeek's thinking key.
   * Exported for unit tests. Mutates and returns the body.
   */
  public static translateChatTemplateKwargs(body: Record<string, unknown>): Record<string, unknown> {
    const ctk = body?.chat_template_kwargs;
    if (
      ctk &&
      typeof ctk === "object" &&
      !Array.isArray(ctk) &&
      "enable_thinking" in (ctk as Record<string, unknown>) &&
      !("thinking" in (ctk as Record<string, unknown>))
    ) {
      (ctk as Record<string, unknown>).thinking = (ctk as Record<string, unknown>).enable_thinking;
    }
    return body;
  }

  /**
   * DeepSeek DSML tool call tags:
   * Supports both full-width vertical bar (｜) and standard ASCII (|):
   * <｜tool calls｜> ... <｜tool_call｜> ... <｜end of tool call｜>
   */
  private static readonly DEEPSEEK_TOOL_CALLS_HEADER_RE = /<[｜|]tool calls[｜|]>/i;
  private static readonly DEEPSEEK_TOOL_CALL_BLOCK_RE =
    /<[｜|]tool_call[｜|]>([\s\S]*?)<[｜|]end of tool call[｜|]>/gi;

  /**
   * Normalizes DeepSeek DSML tool calls embedded in `choices[0].message.content`
   * into standard OpenAI `tool_calls: [...]` format.
   *
   * If `tool_calls` is already present or no DSML tool tags are found, the response
   * is returned unmodified.
   */
  public static normalizeToolCalls<T extends Record<string, any>>(response: T): T {
    if (!response || !Array.isArray(response.choices)) {
      return response;
    }

    let modified = false;
    const choices = response.choices.map((choice: any) => {
      const normalized = VllmShimService.normalizeToolCallChoice(choice);
      if (normalized.modified) modified = true;
      return normalized.choice;
    });

    return modified ? ({ ...response, choices } as T) : response;
  }

  /** Normalize one choice's DSML content; `modified` says whether it changed. */
  private static normalizeToolCallChoice(
    choice: any,
  ): { choice: any; modified: boolean } {
    const msg = choice?.message;
    if (!msg || typeof msg.content !== "string") {
      return { choice, modified: false };
    }

    // If tool_calls already exists and is non-empty, do not overwrite.
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      return { choice, modified: false };
    }

    const content: string = msg.content;
    if (!VllmShimService.DEEPSEEK_TOOL_CALLS_HEADER_RE.test(content) && !content.includes("tool_call")) {
      return { choice, modified: false };
    }

    const toolCalls = VllmShimService.extractDsmlToolCalls(content);
    if (toolCalls.length === 0) {
      return { choice, modified: false };
    }

    // Clean content by removing <｜tool calls｜> and all <｜tool_call｜>...<｜end of tool call｜> blocks
    const cleanedContent = content
      .replace(/<[｜|]tool calls[｜|]>/gi, "")
      .replace(VllmShimService.DEEPSEEK_TOOL_CALL_BLOCK_RE, "")
      .trim();

    return {
      choice: {
        ...choice,
        message: {
          ...msg,
          content: cleanedContent.length > 0 ? cleanedContent : null,
          tool_calls: toolCalls,
        },
      },
      modified: true,
    };
  }

  /** Parse DeepSeek DSML tool-call blocks out of message content. */
  private static extractDsmlToolCalls(content: string): DsmlToolCall[] {
    const toolCalls: DsmlToolCall[] = [];

    let match: RegExpExecArray | null;
    VllmShimService.DEEPSEEK_TOOL_CALL_BLOCK_RE.lastIndex = 0;
    while ((match = VllmShimService.DEEPSEEK_TOOL_CALL_BLOCK_RE.exec(content)) !== null) {
      let rawCall = match[1].trim();
      // Strip markdown fences if present (e.g. ```json ... ```)
      if (rawCall.startsWith("```")) {
        rawCall = rawCall.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      }

      try {
        const parsed = JSON.parse(rawCall);
        const toolName = parsed.name || parsed.function?.name || parsed.tool_name;
        const toolArgs = parsed.arguments ?? parsed.parameters ?? parsed.args ?? {};
        if (toolName) {
          toolCalls.push({
            id: `call_${Math.random().toString(36).slice(2, 11)}`,
            type: "function",
            function: {
              name: String(toolName),
              arguments: typeof toolArgs === "string" ? toolArgs : JSON.stringify(toolArgs),
            },
          });
        }
      } catch (err: any) {
        logger.warn(`[VllmShim] Failed to parse DeepSeek DSML tool call: ${err.message}. Raw: ${rawCall}`);
      }
    }

    return toolCalls;
  }

  /**
   * Repair the degenerate message tails prism's in-loop recovery produces,
   * and normalize mid-conversation system turns for chat templates that only
   * honor a leading system message. Exported for unit tests. Pure /
   * copy-on-write: returns the SAME body object when nothing needs rewriting.
   *
   * Why (2026-08-26, cycle-v3-1787786020/KSS): after two tool timeouts,
   * prism's empty-output recovery appended up to four IDENTICAL
   * `<empty-output-recovery>` role:"system" messages with no assistant/user
   * turn between them — a degenerate suffix DeepSeek answered with a lone EOS,
   * four times (34,048/34,342 input tokens cache-read; outputTokens=1).
   * Prism demotes non-leading system messages only for models matching
   * "qwen3.6" (its own TEMP PATCH in vllm.ts), so every other model gets the
   * raw stack. Prism is read-only upstream; this shim carries ALL prism→vLLM
   * traffic, so the repair lives here:
   *
   *   1. collapse CONSECUTIVE duplicate `<empty-output-recovery>` messages
   *      into one (identical content, same role);
   *   2. demote non-leading role:"system" → role:"user" — unconditionally,
   *      for every model (idempotent where prism already did it).
   *
   * Kill switch: VLLM_SHIM_REWRITE_MESSAGES=false restores pass-through.
   */
  public static rewriteMessages(body: Record<string, unknown>): Record<string, unknown> {
    if ((process.env.VLLM_SHIM_REWRITE_MESSAGES || "true").toLowerCase() === "false") return body;
    const messages = body?.messages;
    if (!Array.isArray(messages) || messages.length === 0) return body;

    let collapsed = 0;
    let demoted = 0;
    const rewritten: unknown[] = [];
    for (const raw of messages) {
      const msg = raw as { role?: unknown; content?: unknown };
      const prev = rewritten[rewritten.length - 1] as { role?: unknown; content?: unknown } | undefined;

      // 1. Collapse a consecutive exact duplicate of an empty-output-recovery
      //    nudge. Only that tag: it is the one message prism provably stacks,
      //    and an exact-duplicate constraint keeps this transform inert for
      //    every legitimate repeated message shape we have not seen.
      if (
        prev &&
        typeof msg?.content === "string" &&
        msg.content.includes("<empty-output-recovery>") &&
        prev.role === msg.role &&
        prev.content === msg.content
      ) {
        collapsed += 1;
        continue;
      }
      rewritten.push(raw);
    }

    const out = rewritten.map((raw, index) => {
      const msg = raw as { role?: unknown };
      if (index !== 0 && msg?.role === "system") {
        demoted += 1;
        return { ...(raw as Record<string, unknown>), role: "user" };
      }
      return raw;
    });

    if (collapsed === 0 && demoted === 0) return body;
    logger.warn(
      `[VllmShim] rewriteMessages: collapsed ${collapsed} duplicate empty-output-recovery message(s), demoted ${demoted} non-leading system message(s) to user (${messages.length} → ${out.length} messages)`,
    );
    return { ...body, messages: out };
  }

  /** Rolling tallies for the thinking-flag arrival report. */
  private static thinkingSeen = { absent: 0, off: 0, on: 0, alreadyMirrored: 0 };
  private static thinkingReportedAt = 0;

  /**
   * Count whether a thinking instruction actually reached the shim, and say so
   * periodically. Diagnostic only — never alters the request.
   *
   * `absent` is the interesting bucket: it means the caller's thinking-off
   * intent was dropped somewhere ABOVE us, so the mirror never fires and the
   * model reasons by default.
   */
  public static recordThinkingFlag(body: Record<string, unknown>): void {
    const ctk = body?.chat_template_kwargs as Record<string, unknown> | undefined;
    if (!ctk || typeof ctk !== "object" || Array.isArray(ctk)) {
      this.thinkingSeen.absent += 1;
    } else if ("thinking" in ctk) {
      this.thinkingSeen.alreadyMirrored += 1;
    } else if (ctk.enable_thinking === false) {
      this.thinkingSeen.off += 1;
    } else if (ctk.enable_thinking === true) {
      this.thinkingSeen.on += 1;
    } else {
      this.thinkingSeen.absent += 1;
    }

    const now = Date.now();
    const total =
      this.thinkingSeen.absent + this.thinkingSeen.off +
      this.thinkingSeen.on + this.thinkingSeen.alreadyMirrored;
    if (total > 0 && now - this.thinkingReportedAt > 300_000) {
      this.thinkingReportedAt = now;
      const s = this.thinkingSeen;
      const level = s.absent > 0 ? "warn" : "info";
      logger[level](
        `[VllmShim] thinking flag arrivals (last window, ${total} chat calls): ` +
          `absent=${s.absent} off=${s.off} on=${s.on} already-mirrored=${s.alreadyMirrored}` +
          (s.absent > 0
            ? " — 'absent' means the caller's thinking-off intent was dropped upstream; the mirror cannot fire and the model reasons by default"
            : ""),
      );
      this.thinkingSeen = { absent: 0, off: 0, on: 0, alreadyMirrored: 0 };
    }
  }

  /**
   * Character budget for a single embedding input. The embedder behind
   * jetson-2 (embeddinggemma) has a 2,048-TOKEN window; prism's memory layer
   * (`memory:embed`, `workflow-query:embed`) sends whole agent prompts at it
   * and vLLM rejects the call outright — measured 931 failures in the 14 days
   * to 2026-08-09 (the single largest failure class), which means prism
   * memory was silently OFF for the trading project the whole time.
   *
   * 4,900 chars ≈ 1,200-1,600 tokens depending on content — inside the window
   * with margin. The value matches trading-service's _EMBED_CHAR_BUDGET
   * (4,944), derived for this same embedder. A truncated embedding degrades
   * recall for ONE memory; the rejected call it replaces stored nothing.
   *
   * Caveat, deliberate: the clamp applies to /v1/embeddings on EVERY
   * upstream, so pointing a >2k-window embedder through the shim would get
   * silently truncated inputs — override the budget via env when that day
   * comes. Clamping only when over budget keeps the common case untouched.
   */
  private static readonly EMBED_CHAR_BUDGET: number =
    Number(process.env.VLLM_SHIM_EMBED_CHAR_BUDGET) > 0
      ? Number(process.env.VLLM_SHIM_EMBED_CHAR_BUDGET)
      : 4_900;

  /** Rolling tally for the periodic clamp report. */
  private static embedClamped = { calls: 0, clamped: 0, worstChars: 0, rescued: 0 };
  private static embedReportedAt = 0;

  /**
   * Rolling tally for the periodic concurrency report. Without this, "the cap
   * is binding" is an inference from latency rather than an observation — and
   * a cap that silently sheds is indistinguishable from a healthy one.
   */
  private static queueStats = { admitted: 0, shed: 0, waitedMs: 0, worstWaitMs: 0, worstDepth: 0 };
  private static queueReportedAt = 0;

  /** Emit the concurrency picture on the same 5-minute cadence as the clamp report. */
  private static reportQueue(): void {
    const now = Date.now();
    const s = this.queueStats;
    if (s.admitted === 0 && s.shed === 0) return;
    if (now - this.queueReportedAt <= 300_000) return;
    this.queueReportedAt = now;
    const live = [...this.semaphores.entries()]
      .map(([name, sem]) => `${name} ${sem.inFlight}/${sem.limit}+${sem.queued}q`)
      .join(", ");
    logger.info(
      `[VllmShim] concurrency: ${s.admitted} admitted (mean wait ` +
        `${Math.round(s.waitedMs / Math.max(1, s.admitted))}ms, worst ${s.worstWaitMs}ms, ` +
        `deepest queue ${s.worstDepth}), ${s.shed} shed with 503. Live: ${live || "none"}.`,
    );
    this.queueStats = { admitted: 0, shed: 0, waitedMs: 0, worstWaitMs: 0, worstDepth: 0 };
  }

  /**
   * vLLM's context-window rejection, with the two numbers needed to rescale:
   * the model's window and the token count it measured. Live sample
   * (2026-08-09): "This model's maximum context length is 2048 tokens.
   * However, you requested 0 output tokens and your prompt contains at least
   * 2049 input tokens, ..."
   */
  private static readonly CTX_LEN_RE = /maximum context length is (\d+) tokens.*?(\d+) input tokens/s;

  /** Retry ceiling for the token-feedback rescale below. */
  private static readonly EMBED_RESCALE_ATTEMPTS = 3;

  /**
   * Pick the shrink factor for a context-window rejection. vLLM stops
   * counting at window+1 and reports "at least N" — so a measured count of
   * exactly window+1 tells us nothing about how far over the input really is
   * (live probe 2026-08-09: a 22k-char input and a 4.4k-char input both
   * reported "at least 2049"). An uninformative report gets an aggressive
   * 0.6 cut; a real measurement gets a proportional cut with 10% margin.
   * Exported for unit tests.
   */
  public static rescaleFactor(windowTokens: number, measuredTokens: number): number {
    if (measuredTokens <= windowTokens + 1) return 0.6;
    return (windowTokens / measuredTokens) * 0.9;
  }

  /**
   * Shrink every string input by `factor`, returning true if anything got
   * shorter. The char clamp above is a heuristic — chars-per-token varies
   * with content, and the desk's dense JSON/ticker text runs ~2.4 chars per
   * token, so a 4,900-char input can still overflow a 2,048-token window.
   * This is the exact-feedback correction applied when the embedder rejects
   * the clamped input anyway. Exported for unit tests.
   */
  public static shrinkEmbeddingInput(body: Record<string, unknown>, factor: number, floorChars = 0): boolean {
    let changed = false;
    const shrinkOne = (s: string): string => {
      if (s.length <= floorChars) return s;
      const target = Math.floor(s.length * factor);
      if (target <= 0 || target >= s.length) return s;
      changed = true;
      return s.slice(0, target);
    };
    if (typeof body.input === "string") {
      body.input = shrinkOne(body.input);
    } else if (Array.isArray(body.input)) {
      body.input = (body.input as unknown[]).map((item) => (typeof item === "string" ? shrinkOne(item) : item));
    }
    return changed;
  }

  /**
   * Truncate oversized embedding inputs to EMBED_CHAR_BUDGET. Mutates and
   * returns the body. Exported for unit tests.
   *
   * Handles both OpenAI input shapes: a single string, or an array of
   * strings. Token-id arrays (arrays of numbers) pass through untouched —
   * truncating those would corrupt them.
   */
  public static clampEmbeddingInput(body: Record<string, unknown>): Record<string, unknown> {
    const budget = this.EMBED_CHAR_BUDGET;
    const clampOne = (s: string): string => {
      this.embedClamped.calls += 1;
      if (s.length <= budget) return s;
      this.embedClamped.clamped += 1;
      this.embedClamped.worstChars = Math.max(this.embedClamped.worstChars, s.length);
      return s.slice(0, budget);
    };

    if (typeof body.input === "string") {
      body.input = clampOne(body.input);
    } else if (Array.isArray(body.input)) {
      body.input = (body.input as unknown[]).map((item) =>
        typeof item === "string" ? clampOne(item) : item,
      );
    }

    const now = Date.now();
    if ((this.embedClamped.clamped > 0 || this.embedClamped.rescued > 0) && now - this.embedReportedAt > 300_000) {
      this.embedReportedAt = now;
      const s = this.embedClamped;
      logger.warn(
        `[VllmShim] embed inputs clamped to ${budget} chars: ${s.clamped}/${s.calls} ` +
          `inputs over budget (worst ${s.worstChars} chars), ${s.rescued} rescued via ` +
          `token-feedback rescale — the sender is shipping oversized embedding payloads; ` +
          `before this clamp those calls failed outright ` +
          `("maximum context length is 2048 tokens").`,
      );
      this.embedClamped = { calls: 0, clamped: 0, worstChars: 0, rescued: 0 };
    }
    return body;
  }

  /**
   * Resolve /vllm-shim/<name>/<rest> to its upstream. Exported for unit
   * tests; returns null for unknown upstream names.
   */
  public static resolveUpstream(
    originalUrl: string,
  ): { upstreamUrl: string; originalPath: string; upstreamName: string } | null {
    const match = originalUrl.match(/^\/vllm-shim\/([a-z0-9-]+)(\/.*)?$/);
    if (!match) return null;
    const upstreamName = match[1];
    if (!Object.hasOwn(UPSTREAMS, upstreamName)) return null;
    // Read the env per call so a test (or an env change plus restart) can
    // repoint a KNOWN upstream; unknown names never become routable this way.
    const envKey = `VLLM_SHIM_${upstreamName.toUpperCase().replace(/-/g, "_")}_URL`;
    const upstreamUrl = process.env[envKey] || UPSTREAMS[upstreamName];
    if (!upstreamUrl) return null;
    return { upstreamUrl, originalPath: match[2] || "/", upstreamName };
  }

  /**
   * Models that only expose extraction/ner or timeseries endpoints, never chat completions.
   * Filtered from /v1/models so Prism never registers them as LLM providers.
   */
  public static readonly NON_LLM_MODELS = new Set([
    "gliner",
    "market_cnn",
    "timeseries_rnn",
  ]);

  public static filterModels<T extends Record<string, any>>(payload: T): T {
    if (!payload || typeof payload !== "object") return payload;
    let modified = false;
    const copy: Record<string, any> = { ...payload };

    if (Array.isArray(copy.data)) {
      const initialLen = copy.data.length;
      copy.data = copy.data.filter((item: any) => {
        const id = item?.id || item?.name;
        return !(typeof id === "string" && VllmShimService.NON_LLM_MODELS.has(id.toLowerCase()));
      });
      if (copy.data.length !== initialLen) modified = true;
    }

    if (Array.isArray(copy.models)) {
      const initialLen = copy.models.length;
      copy.models = copy.models.filter((item: any) => {
        const name = item?.name || item?.model;
        return !(typeof name === "string" && VllmShimService.NON_LLM_MODELS.has(name.toLowerCase()));
      });
      if (copy.models.length !== initialLen) modified = true;
    }

    return modified ? (copy as T) : payload;
  }

  /**
   * Backends that omit max_model_len (e.g. TensorFold) still expose the real
   * value on their own /metrics as `tensorfold_health:context_length`. Without
   * it, downstream capability verification ("context capability unverified")
   * refuses the endpoint and the router never schedules it. The value is the
   * upstream's own reported number — nothing is invented here.
   */
  private static readonly contextLengthCache = new Map<string, { value: number | null; at: number }>();
  private static readonly CONTEXT_LENGTH_TTL_MS = 300_000;

  static parseContextLength(metricsText: string): number | null {
    const m = metricsText.match(/^tensorfold_health:context_length\s+(\d+(?:\.\d+)?)/m);
    return m ? Math.round(Number(m[1])) : null;
  }

  public static async upstreamContextLength(upstreamUrl: string): Promise<number | null> {
    const cached = this.contextLengthCache.get(upstreamUrl);
    if (cached && Date.now() - cached.at < this.CONTEXT_LENGTH_TTL_MS) return cached.value;
    let value: number | null = null;
    try {
      const response = await fetch(`${upstreamUrl.replace(/\/$/, "")}/metrics`, {
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        value = this.parseContextLength(await response.text());
      }
    } catch {
      value = null;
    }
    this.contextLengthCache.set(upstreamUrl, { value, at: Date.now() });
    return value;
  }

  public static async enrichModels<T extends Record<string, any>>(payload: T, upstreamUrl?: string): Promise<T> {
    if (!payload || typeof payload !== "object") return payload;
    // Preserve authentic upstream capacities; only fill in the context length
    // when the upstream reports it on /metrics but omits it here.
    if (!upstreamUrl) return payload;
    const list = ((payload as Record<string, any>).data ||
      (payload as Record<string, any>).models) as Array<Record<string, any>> | undefined;
    if (!Array.isArray(list) || list.length === 0) return payload;
    const missing = list.some(
      (m) => m && typeof m === "object" && !m.max_model_len && !m.context_length,
    );
    if (!missing) return payload;
    return this.upstreamContextLength(upstreamUrl).then((ctx) => {
      if (!ctx) return payload;
      const patched = { ...(payload as Record<string, any>) };
      for (const key of ["data", "models"]) {
        if (Array.isArray(patched[key])) {
          patched[key] = patched[key].map((m: Record<string, any>) =>
            m && typeof m === "object" && !m.max_model_len ? { ...m, max_model_len: ctx } : m,
          );
        }
      }
      return patched as T;
    });
  }

  /** Per-upstream semaphores, created on first use. Exported for tests. */
  private static readonly semaphores = new Map<string, UpstreamSemaphore>();

  /** The GPU an upstream contends for. Exported for tests. */
  public static capacityGroup(upstream: string): string {
    return CAPACITY_GROUPS[upstream] ?? upstream;
  }

  /**
   * Resolved concurrency limit for a capacity GROUP. 0 means ungated.
   * Read per call rather than cached so an env change plus restart takes
   * effect without a rebuild.
   */
  public static limitFor(upstream: string): number {
    const group = this.capacityGroup(upstream);
    const envKey = `VLLM_SHIM_MAX_CONCURRENT_${group.toUpperCase().replace(/-/g, "_")}`;
    const raw = Number(process.env[envKey]);
    if (Number.isFinite(raw) && raw > 0) return raw;
    if (process.env[envKey] !== undefined && raw === 0) return 0; // explicit opt-out
    return DEFAULT_MAX_CONCURRENT[group] ?? 0;
  }

  public static semaphoreFor(upstream: string): UpstreamSemaphore | null {
    const limit = this.limitFor(upstream);
    if (limit <= 0) return null;
    // Keyed on the GROUP, so every door onto one GPU draws from one budget.
    const group = this.capacityGroup(upstream);
    const existing = this.semaphores.get(group);
    if (existing && existing.limit === limit) return existing;
    const fresh = new UpstreamSemaphore(limit);
    this.semaphores.set(group, fresh);
    return fresh;
  }

  /** Test seam: drop all semaphores so a suite can change the env cleanly. */
  public static resetSemaphores(): void {
    this.semaphores.clear();
  }

  /** Upstream name → epoch ms until which it is out of rotation, and why. */
  private static readonly unreachableUntil = new Map<string, number>();
  private static readonly unreachableReason = new Map<string, string>();

  /**
   * Is this upstream part of the default active pool?
   *
   * Everything is, except the opt-in list above — `jetson-2` needs
   * ENABLE_JETSON_2=1 and `dell1` needs ENABLE_DELL1=1. Read per call so an
   * env change plus restart takes effect without a rebuild.
   */
  public static upstreamEnabled(upstream: string): boolean {
    const envVar = OPT_IN_UPSTREAMS[upstream];
    if (!envVar) return true;
    return (process.env[envVar] || "").trim() === "1";
  }

  /** True while a failed probe has this upstream out of rotation. */
  public static upstreamUnreachable(upstream: string): boolean {
    return (this.unreachableUntil.get(upstream) || 0) > Date.now();
  }

  /** Take an upstream out of rotation after a down-status/failed probe. */
  public static markUpstreamUnreachable(upstream: string, reason: string): void {
    if (this.upstreamUnreachable(upstream)) return; // log once per cooldown
    logger.warn(
      `[VllmShim] upstream "${upstream}" marked unreachable for ` +
        `${UPSTREAM_UNAVAILABLE_COOLDOWN_MS}ms: ${reason}`,
    );
    this.unreachableUntil.set(upstream, Date.now() + UPSTREAM_UNAVAILABLE_COOLDOWN_MS);
    this.unreachableReason.set(upstream, reason);
  }

  /** Cache of known active models by upstream name. */
  private static readonly activeModelsByUpstream = new Map<string, string>();

  public static getActiveModel(upstream: string): string | undefined {
    return this.activeModelsByUpstream.get(upstream);
  }

  public static setActiveModel(upstream: string, model: string): void {
    this.activeModelsByUpstream.set(upstream, model);
  }

  public static clearActiveModels(): void {
    this.activeModelsByUpstream.clear();
  }

  /**
   * Resolves the active generation model from an upstream vLLM instance by querying its /v1/models endpoint.
   * Filters out non-LLM models (e.g. gliner) and embedding-only models.
   */
  public static async resolveUpstreamServedModels(upstreamUrl: string): Promise<{ up: boolean; models: string[] }> {
    try {
      const response = await fetch(`${upstreamUrl.replace(/\/$/, "")}/v1/models`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return { up: false, models: [] };
      const data = (await response.json()) as Record<string, any>;
      const filtered = this.filterModels(data);
      const list = ((filtered as Record<string, any>).data || (filtered as Record<string, any>).models || []) as Array<Record<string, any>>;
      const models = list
        .map((m) => (typeof m?.id === "string" ? m.id : typeof m?.name === "string" ? m.name : ""))
        .filter(Boolean);
      return { up: true, models };
    } catch {
      return { up: false, models: [] };
    }
  }

  private static resolveHostIp(upstreamUrl: string, fallback: string): string {
    try {
      return new URL(upstreamUrl).hostname || fallback;
    } catch {
      return fallback;
    }
  }

  private static async probeSingleUpstreamStatus(
    name: string,
    memberStats: ReturnType<typeof poolStats>["members"][number] | undefined,
    poolMember: (typeof POOL_MEMBERS)[number] | undefined,
  ): Promise<UpstreamPoolStatusItem> {
    const resolved = this.resolveUpstream(`/vllm-shim/${name}/v1/models`);
    const upstreamUrl = resolved?.upstreamUrl || UPSTREAMS[name];
    const ip = this.resolveHostIp(upstreamUrl, name);
    const cooldownMs = Math.max(
      poolMemberCooldownMs(name),
      Math.max(0, (this.unreachableUntil.get(name) || 0) - Date.now()),
    );
    const sem = this.semaphores.get(this.capacityGroup(name));
    const maxConcurrent = this.limitFor(name);

    let up = false;
    let servedModels: string[] = [];
    if (cooldownMs === 0) {
      const probe = await this.resolveUpstreamServedModels(upstreamUrl);
      up = probe.up;
      servedModels = probe.models;
    } else if (memberStats?.model) {
      servedModels = [memberStats.model];
    }

    let running: number | null = memberStats?.running ?? null;
    let waiting: number | null = memberStats?.waiting ?? null;
    if (up && poolMember && (running === null || waiting === null)) {
      try {
        const g = await readGauges(poolMember);
        running = g.running;
        waiting = g.waiting;
      } catch {
        // keep nulls when /metrics is unavailable
      }
    }

    const inFlight = Math.max(sem?.inFlight ?? 0, memberStats?.inFlight ?? 0);
    return {
      name,
      ip,
      up,
      served_models: servedModels,
      running,
      waiting,
      in_flight: inFlight,
      max_concurrent: maxConcurrent,
      cooldown_remaining_ms: cooldownMs,
    };
  }

  public static async getPoolAndUpstreamStatus(): Promise<PoolAndUpstreamStatusResponse> {
    const primaryNames = Object.keys(UPSTREAMS).filter(
      (name) => name !== "gold-spark-vision" && this.upstreamEnabled(name),
    );
    const statsByMember = new Map(poolStats().members.map((m) => [m.name, m]));
    const poolByMember = new Map(POOL_MEMBERS.map((m) => [m.name, m]));

    const upstreams: UpstreamPoolStatusItem[] = await Promise.all(
      primaryNames.map((name) =>
        this.probeSingleUpstreamStatus(name, statsByMember.get(name), poolByMember.get(name)),
      ),
    );

    const healthyGen = upstreams.filter(
      (u) =>
        u.up &&
        u.served_models.some(
          (m) => !/embed/i.test(m) && !this.NON_LLM_MODELS.has(m.toLowerCase()),
        ),
    ).length;

    return {
      ok: healthyGen >= 1,
      timestamp: new Date().toISOString(),
      healthy_generation_boxes: healthyGen,
      upstreams,
    };
  }

  public static async resolveUpstreamActiveModel(upstreamUrl: string): Promise<string | null> {
    try {
      const response = await fetch(`${upstreamUrl}/v1/models`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        logger.warn(`[VllmShim] Pool /v1/models probe failed for ${member.name}: HTTP ${response.status}`);
        return null;
      }
      const data = (await response.json()) as Record<string, any>;
      const filtered = this.filterModels(data);
      const candidates: string[] = (((filtered as Record<string, any>).data || (filtered as Record<string, any>).models || []) as Array<Record<string, any>>)
        .map((m: Record<string, any>) => m?.id || m?.name || "")
        .filter(Boolean);

      const genModel = candidates.find(
        (m: string) => !/embed/i.test(m) && !this.NON_LLM_MODELS.has(m.toLowerCase()),
      );
      return genModel || null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[VllmShim] Pool /v1/models probe error for ${member.name}: ${msg}`);
      return null;
    }
  }

  /**
   * vLLM rejects non-positive max_tokens with HTTP 400:
   * "max_tokens must be at least 1, got -1. (parameter=max_tokens, value=-1)".
   * When max_tokens is <= 0 or not a positive integer, strip it so vLLM defaults
   * to generating until context/EOS limit.
   */
  public static sanitizeGenerationParams<T extends Record<string, unknown>>(body: T): T {
    if (!body || typeof body !== "object") return body;
    if ("max_tokens" in body) {
      const mt = Number(body.max_tokens);
      if (Number.isFinite(mt) && mt < 1) {
        delete body.max_tokens;
      }
    }
    return body;
  }

  private static async prepareChatCompletionsBody(
    req: Request,
    res: Response,
    body: Record<string, unknown>,
  ): Promise<{ handled: boolean; body: Record<string, unknown>; toolContextToken?: string }> {
    this.recordThinkingFlag(body);
    let boundary;
    let toolContextToken: string | undefined;
    try {
      const execution = extractToolContext(req.body);
      toolContextToken = execution.token;
      const signed = execution.token ? verifyToolContext(execution.token) : null;
      const reqModel = typeof execution.body?.model === "string" ? execution.body.model : undefined;
      const activeInterlock = signed ? resolveActiveShimInterlock(signed.agentName, reqModel) : null;
      const protocol = signed
        ? applyTradingToolProtocol(
            execution.body,
            signed.allowedTools,
            openingStack(signed.agentName, signed.allowedTools, reqModel),
            activeInterlock,
          )
        : null;
      boundary = filterTradingPayload(protocol?.body || execution.body);
      if (boundary.receipt && protocol) {
        boundary.receipt.tool_protocol_version = 1;
        boundary.receipt.reasoning_tools_removed = protocol.removedTools - protocol.deniedTools.length;
        boundary.receipt.reasoning_acknowledgements_corrected = protocol.correctedAcknowledgements;
        boundary.receipt.unpermitted_tools_removed = protocol.deniedTools;
        boundary.receipt.final_turn_directed = protocol.finalTurnDirected;
        boundary.receipt.model_family = reqModel ? modelFamilyOf(reqModel) : "unknown";
        boundary.receipt.shim_interlock_version = protocol.interlockVersion;
        boundary.receipt.shim_interlock_fired = protocol.interlockFired;
      }
    } catch (error) {
      res.status(422).json({ error: String(error) });
      return { handled: true, body };
    }
    await recordPayload(boundary.receipt);
    let nextBody = this.translateChatTemplateKwargs({ ...boundary.body }) as Record<string, unknown>;
    nextBody = this.rewriteMessages(nextBody);
    nextBody = this.sanitizeGenerationParams(nextBody);
    await recordProviderSnapshot(boundary.receipt, nextBody);

    const probeCycle = toolContextToken ? verifyToolContext(toolContextToken).cycleId : undefined;
    if (probeFault(probeCycle) === "cut") {
      logger.warn(`[VllmShim] probe fault injected: cut stream (cycle ${probeCycle})`);
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.flushHeaders?.();
      res.write(cutStreamBody(nextBody.model));
      res.end();
      return { handled: true, body: nextBody, toolContextToken };
    }
    return { handled: false, body: nextBody, toolContextToken };
  }

  private static async acquireUpstreamGate(
    isGated: boolean,
    upstreamName: string,
    originalPath: string,
    res: Response,
  ): Promise<{ shed: boolean; release: (() => void) | null }> {
    if (!isGated) return { shed: false, release: null };
    const sem = this.semaphoreFor(upstreamName);
    if (!sem) return { shed: false, release: null };

    const waitStart = Date.now();
    try {
      const release = await sem.acquire(QUEUE_TIMEOUT_MS);
      const waited = Date.now() - waitStart;
      this.queueStats.admitted += 1;
      this.queueStats.waitedMs += waited;
      this.queueStats.worstWaitMs = Math.max(this.queueStats.worstWaitMs, waited);
      this.queueStats.worstDepth = Math.max(this.queueStats.worstDepth, sem.queued);
      this.reportQueue();
      return { shed: false, release };
    } catch (e: any) {
      this.queueStats.shed += 1;
      logger.warn(
        `[VllmShim] SHED ${originalPath} on ${upstreamName}: ${e.message}. ` +
          `The cap is holding but the queue is longer than it can drain — ` +
          `either the box is degraded or the caller's own limiter is too loose.`,
      );
      res
        .status(503)
        .setHeader("Retry-After", "5")
        .json({
          error:
            `vllm-shim: no capacity on ${upstreamName} after ${QUEUE_TIMEOUT_MS}ms ` +
            `(limit ${sem.limit}). Retry.`,
        });
      return { shed: true, release: null };
    }
  }

  private static async maybeAutoHealModel404(
    response: globalThis.Response,
    basePath: string,
    upstreamUrl: string,
    upstreamName: string,
    body: unknown,
    fetchOnce: () => Promise<globalThis.Response>,
  ): Promise<globalThis.Response> {
    if (response.status !== 404 || basePath !== "/v1/chat/completions") return response;
    try {
      const cloned = response.clone();
      const errJson = (await cloned.json()) as Record<string, any>;
      const errMsg = errJson?.error?.message || errJson?.message || "";
      if (typeof errMsg === "string" && /model.*not exist|does not exist/i.test(errMsg)) {
        const liveModel = await VllmShimService.resolveUpstreamActiveModel(upstreamUrl);
        if (liveModel && body && typeof body === "object" && (body as Record<string, any>).model !== liveModel) {
          const staleModel = (body as Record<string, any>).model;
          logger.warn(
            `[VllmShim] Upstream "${upstreamName}" rejected model "${staleModel}" (404: model does not exist). Auto-healing to live model "${liveModel}" and retrying.`,
          );
          (body as Record<string, any>).model = liveModel;
          VllmShimService.setActiveModel(upstreamName, liveModel);
          return await fetchOnce();
        }
      }
    } catch (healErr: any) {
      logger.warn(`[VllmShim] Failed to auto-heal 404 model on ${upstreamName}: ${healErr?.message || healErr}`);
    }
    return response;
  }

  private static async maybeRescaleEmbedOverflow(
    isEmbedPost: boolean,
    response: globalThis.Response,
    body: unknown,
    fetchOnce: () => Promise<globalThis.Response>,
  ): Promise<globalThis.Response> {
    if (!isEmbedPost || response.status !== 400) return response;
    let current = response;
    for (let attempt = 1; attempt <= this.EMBED_RESCALE_ATTEMPTS && current.status === 400; attempt++) {
      const errText = await current.clone().text();
      const m = errText.match(this.CTX_LEN_RE);
      if (!m) break;
      const windowTokens = Number(m[1]);
      const measuredTokens = Number(m[2]);
      if (!(windowTokens > 0) || !(measuredTokens > windowTokens)) break;
      const factor = this.rescaleFactor(windowTokens, measuredTokens);
      if (!this.shrinkEmbeddingInput(body as Record<string, unknown>, factor, windowTokens)) break;
      this.embedClamped.rescued += 1;
      logger.warn(
        `[VllmShim] embed input still ${measuredTokens} tokens against a ${windowTokens}-token window ` +
          `after the char clamp — rescaled by ${factor.toFixed(2)} and retried (attempt ${attempt}).`,
      );
      current = await fetchOnce();
    }
    return current;
  }

  /**
   * Forward an upstream SSE body. Returns true only when the stream ended on
   * its own — an idle abort or a client disconnect is a partial delivery and
   * must not be counted as served.
   */
  private static async streamUpstreamSseResponse(
    response: globalThis.Response,
    res: Response,
    toolContextToken?: string,
    idleTimeoutMs?: number,
  ): Promise<boolean> {
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    let completed = true;
    if (response.body) {
      const reader = response.body.getReader();
      const toolStream = toolContextToken ? new TradingToolStream(toolContextToken) : null;
      let clientDisconnected = false;
      let idleExpired = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const handleClientDisconnect = () => {
        clientDisconnected = true;
        reader.cancel?.().catch(() => {});
      };
      // Re-arm before every read: a stream that stops producing bytes for
      // `idleTimeoutMs` is a stalled generation, not a slow one — abort it so
      // the member's in-flight count and gate slot are released.
      const armIdleTimer = () => {
        if (!idleTimeoutMs) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          idleExpired = true;
          logger.warn(
            `[VllmShim] pool upstream stream idle for ${idleTimeoutMs}ms — aborting the passthrough`,
          );
          reader.cancel?.().catch(() => {});
        }, idleTimeoutMs);
      };
      res.on("close", handleClientDisconnect);
      try {
        while (true) {
          armIdleTimer();
          const { done, value } = await reader.read();
          if (done || clientDisconnected || idleExpired) break;
          res.write(toolStream ? toolStream.push(value) : value);
        }
        if (toolStream && !clientDisconnected && !idleExpired) res.write(toolStream.finish());
        completed = !clientDisconnected && !idleExpired;
      } finally {
        clearTimeout(idleTimer);
        res.off("close", handleClientDisconnect);
        reader.cancel?.().catch(() => {});
      }
    }
    res.end();
    return completed;
  }

  private static async handleModelsJsonResponse(
    buf: Buffer,
    upstreamUrl: string,
    upstreamName: string,
    res: Response,
  ): Promise<boolean> {
    try {
      const text = buf.toString("utf8");
      const parsed = JSON.parse(text);
      const filtered = VllmShimService.filterModels(parsed);
      const enriched = await VllmShimService.enrichModels(filtered, upstreamUrl);

      const list = (((enriched as Record<string, any>).data || (enriched as Record<string, any>).models || []) as Array<Record<string, any>>);
      const gen = list.find((m: Record<string, any>) => {
        const id = m?.id || m?.name;
        return id && !VllmShimService.NON_LLM_MODELS.has(String(id).toLowerCase()) && !/embed/i.test(String(id));
      });
      if (gen) {
        VllmShimService.setActiveModel(upstreamName, String(gen.id || gen.name));
      }

      res.end(JSON.stringify(enriched));
      return true;
    } catch {
      return false;
    }
  }

  private static rewriteChatCompletionsJsonBody(
    text: string,
    tools: { contextToken?: string; choiceNone: boolean; healedLiveModel?: string },
  ): string | null {
    const hasToolMarkup = text.includes("tool_call") || text.includes("tool calls");
    if (!hasToolMarkup && !tools.healedLiveModel) {
      return null;
    }
    const parsed = JSON.parse(text);
    // A tool_choice:"none" turn has tools off: its text markup stays text, never a callable tool call.
    const normalized =
      hasToolMarkup && !tools.choiceNone
        ? VllmShimService.normalizeToolCalls(parsed)
        : parsed;
    const withLiveModel =
      tools.healedLiveModel &&
      normalized &&
      typeof normalized === "object" &&
      !Array.isArray(normalized) &&
      (normalized as Record<string, unknown>).model !== tools.healedLiveModel
        ? { ...(normalized as Record<string, unknown>), model: tools.healedLiveModel }
        : normalized;
    const bound =
      hasToolMarkup && tools.contextToken
        ? bindToolResponse(withLiveModel, tools.contextToken)
        : withLiveModel;
    return JSON.stringify(bound);
  }

  private static async handleNonStreamJsonResponse(
    buf: Buffer,
    upstreamContentType: string,
    basePath: string,
    originalPath: string,
    upstreamUrl: string,
    upstreamName: string,
    tools: { contextToken?: string; choiceNone: boolean; healedLiveModel?: string },
    res: Response,
  ): Promise<void> {
    if (upstreamContentType.includes("application/json") && basePath === "/v1/models") {
      if (await this.handleModelsJsonResponse(buf, upstreamUrl, upstreamName, res)) {
        return;
      }
    }
    if (upstreamContentType.includes("application/json") && originalPath.includes("/chat/completions")) {
      try {
        const rewritten = this.rewriteChatCompletionsJsonBody(buf.toString("utf8"), tools);
        if (rewritten !== null) {
          res.end(rewritten);
          return;
        }
      } catch (error) {
        if (tools.contextToken) throw error;
      }
    }
    res.end(buf);
  }

  /**
   * Shape the request body for the upstream call: chat completions go
   * through the trading tool protocol (which may answer the request itself —
   * then `handled: true` and the response is already written), embedding
   * inputs are clamped to the char budget.
   */
  private static async prepareProxyBody(
    req: Request,
    res: Response,
    basePath: string,
  ): Promise<{
    handled: boolean;
    body: Record<string, unknown>;
    toolContextToken?: string;
    toolChoiceNone: boolean;
    isEmbedPost: boolean;
  }> {
    let body = req.body;
    let toolContextToken: string | undefined;
    let toolChoiceNone = false;
    if (basePath === "/v1/chat/completions" && req.method === "POST" && body && typeof body === "object") {
      const prepared = await this.prepareChatCompletionsBody(req, res, body as Record<string, unknown>);
      if (prepared.handled) {
        return { handled: true, body: prepared.body, toolContextToken, toolChoiceNone, isEmbedPost: false };
      }
      body = prepared.body;
      toolContextToken = prepared.toolContextToken;
      toolChoiceNone = prepared.body.tool_choice === "none";
    }
    const isEmbedPost = basePath === "/v1/embeddings" && req.method === "POST" && !!body && typeof body === "object";
    if (isEmbedPost) {
      body = this.clampEmbeddingInput({ ...req.body });
    }
    return { handled: false, body, toolContextToken, toolChoiceNone, isEmbedPost };
  }

  /**
   * A /v1/models probe is how callers decide whether to route here: a
   * down status is positive evidence, so the box leaves rotation until the
   * cooldown expires. A clean answer puts it back.
   */
  private static noteModelsProbeOutcome(
    isModelsProbe: boolean,
    upstreamName: string,
    response: globalThis.Response,
  ): void {
    if (!isModelsProbe) return;
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      this.markUpstreamUnreachable(upstreamName, `HTTP ${response.status} on /v1/models`);
    } else if (response.ok) {
      this.unreachableUntil.delete(upstreamName);
      this.unreachableReason.delete(upstreamName);
    }
  }

  private static stampHealedLiveModelHeader(
    preHealResponse: globalThis.Response,
    postHealResponse: globalThis.Response,
    body: unknown,
    res: Response,
  ): string | undefined {
    if (postHealResponse === preHealResponse || !body || typeof body !== "object") {
      return undefined;
    }
    const model = (body as Record<string, unknown>).model;
    if (typeof model !== "string" || !model) {
      return undefined;
    }
    res.setHeader("X-Vllm-Shim-Live-Model", model);
    return model;
  }

  public static async handle(req: Request, res: Response) {
    const cleanPath = req.originalUrl.split("?")[0];
    if (req.method === "GET" && (cleanPath === "/vllm-shim/pool-status" || cleanPath === "/vllm-shim/pool-status/")) {
      const status = await this.getPoolAndUpstreamStatus();
      return res.status(200).json(status);
    }
    if (req.method === "GET" && (cleanPath === "/vllm-shim/canary" || cleanPath === "/vllm-shim/canary/")) {
      const status = await this.getPoolAndUpstreamStatus();
      return res.status(status.ok ? 200 : 503).json(status);
    }

    // The shared local pool is not one upstream: it chooses a member per
    // request, so it is intercepted before resolveUpstream (which would 404
    // an unknown name). See handlePool.
    const poolPath = VllmShimService.poolOriginalPath(req.originalUrl);
    if (poolPath !== null) return this.handlePool(req, res, poolPath);

    const resolved = this.resolveUpstream(req.originalUrl);
    if (!resolved) {
      const known = Object.keys(UPSTREAMS).filter((name) => this.upstreamEnabled(name));
      return res.status(404).json({
        error: `vllm-shim: unknown upstream in "${req.originalUrl}" (known: ${known.join(", ")})`,
      });
    }
    const { originalPath, upstreamName } = resolved;
    const basePath = originalPath.split("?")[0];

    // Registered but outside the default active pool (jetson-2 unless opted
    // in): a clean JSON answer, never a proxied call to a shim that is not in
    // rotation. 404 matches "unknown upstream" — discovery reads it as "this
    // provider serves nothing", not as a transient 502 worth retrying.
    if (!this.upstreamEnabled(upstreamName)) {
      return res.status(404).json({
        error:
          `vllm-shim: upstream "${upstreamName}" is disabled by default ` +
          `(opt in with ${OPT_IN_UPSTREAMS[upstreamName]}=1)`,
        upstream: upstreamName,
        disabled: true,
      });
    }

    // A discovery probe against a box a recent probe proved down is answered
    // here, not sent upstream: same clean JSON, no dead round trip.
    const isModelsProbe = req.method === "GET" && basePath === "/v1/models";
    if (isModelsProbe && this.upstreamUnreachable(upstreamName)) {
      const retryAfterS = Math.max(
        1,
        Math.ceil(((this.unreachableUntil.get(upstreamName) || 0) - Date.now()) / 1000),
      );
      return res
        .status(503)
        .setHeader("Retry-After", String(retryAfterS))
        .json({
          error:
            `vllm-shim: upstream "${upstreamName}" is unreachable ` +
            `(${this.unreachableReason.get(upstreamName) || "no successful probe"}); ` +
            `out of rotation for ${retryAfterS}s`,
          upstream: upstreamName,
          unreachable: true,
        });
    }
    const preparedBody = await this.prepareProxyBody(req, res, basePath);
    if (preparedBody.handled) return;

    await this.proxyPrepared(req, res, basePath, preparedBody, resolved);
  }

  /**
   * `/vllm-shim/qwen/<rest>` → `<rest>`, or null when the route is not the
   * pool. The pool answers the same OpenAI surface as every other shim path.
   */
  private static poolOriginalPath(originalUrl: string): string | null {
    const match = originalUrl.match(/^\/vllm-shim\/qwen(\/.*)?$/);
    return match ? match[1] || "/" : null;
  }

  private static poolModelsTimeoutMs(): number {
    const raw = Number(process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 1200;
  }

  private static firstGenerationModelId(items: Record<string, unknown>[]): string | null {
    for (const item of items) {
      const raw = item.id ?? item.name;
      if (typeof raw !== "string" || !raw) continue;
      if (this.NON_LLM_MODELS.has(raw.toLowerCase()) || /embed/i.test(raw)) continue;
      return raw;
    }
    return null;
  }

  private static async fetchPoolMemberModels(
    member: PoolMember,
    originalPath: string,
  ): Promise<{ member: PoolMember; items: Record<string, unknown>[] } | null> {
    try {
      const targetUrl = `${member.url.replace(/\/$/, "")}${originalPath}`;
      const response = await fetch(targetUrl, {
        method: "GET",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(this.poolModelsTimeoutMs()),
      });
      if (!response.ok) {
        logger.warn(`[VllmShim] Pool /v1/models probe failed for ${member.name}: HTTP ${response.status}`);
        return null;
      }
      const parsed: unknown = await response.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const filtered = this.filterModels(parsed as Record<string, unknown>);
      const enriched = await this.enrichModels(filtered, member.url);
      const rawList: unknown[] = Array.isArray(enriched.data)
        ? enriched.data
        : Array.isArray(enriched.models)
          ? enriched.models
          : [];
      const items = rawList.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
      const activeId = this.firstGenerationModelId(items);
      if (activeId) this.setActiveModel(member.name, activeId);
      return { member, items };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[VllmShim] Pool /v1/models probe error for ${member.name}: ${msg}`);
      return null;
    }
  }

  private static mergePoolModelItems(
    responses: Array<{ member: PoolMember; items: Record<string, unknown>[] }>,
  ): Record<string, unknown>[] {
    const seen = new Set<string>();
    const merged: Record<string, unknown>[] = [];
    for (const { items } of responses) {
      for (const item of items) {
        const id =
          typeof item.id === "string"
            ? item.id
            : typeof item.name === "string"
              ? item.name
              : "";
        if (!id || seen.has(id)) continue;
        seen.add(id);
        merged.push(typeof item.id === "string" ? item : { ...item, id });
      }
    }
    return merged;
  }

  /**
   * Merge unique `/v1/models` entries across all up pool members in stable
   * `POOL_MEMBERS` order so discovery does not flap with per-member load when
   * boxes temporarily serve different models during a swap.
   */
  private static async handlePoolModels(res: Response, originalPath: string): Promise<void> {
    const eligible = POOL_MEMBERS.filter((m) => !poolMemberDown(m));
    const targets = eligible.length > 0 ? eligible : [...POOL_MEMBERS];
    const results = await Promise.all(
      targets.map((member) => this.fetchPoolMemberModels(member, originalPath)),
    );
    const responding = results.filter(
      (r): r is { member: PoolMember; items: Record<string, unknown>[] } => r !== null,
    );
    if (responding.length === 0) {
      res.status(502).json({
        error: `vllm-shim upstream failure: no pool member answered ${originalPath}`,
      });
      return;
    }
    const data = this.mergePoolModelItems(responding);
    res.setHeader("x-pool-box", responding.map((r) => r.member.ip).join(","));
    res.setHeader("Content-Type", "application/json");
    res.status(200).json({ object: "list", data });
  }

  /**
   * Serve one request from the shared local pool (`gold-spark` + `dell2`).
   *
   * Unpinned `GET /v1/models` merges unique live models across up pool members
   * (see `handlePoolModels`). All other requests — and `GET /v1/models` when
   * `x-pool-prefer-member` explicitly pins a member — choose a member via
   * `selectPoolMember` (lowest running+waiting plus this shim's in-flight
   * count, with session affinity), and only boxes that pass the two-strike
   * liveness probe and serve the same model id are eligible. When every member
   * is out of rotation the least recently failed one is still tried. A request
   * is retried once on the other candidate only when the first fetch rejected
   * before a response arrived; anything the upstream accepted is never
   * replayed.
   */
  private static async handlePool(req: Request, res: Response, originalPath: string): Promise<void> {
    const basePath = originalPath.split("?")[0];
    if (
      req.method === "GET" &&
      basePath === "/v1/models" &&
      !extractPreferredMember({ headers: req.headers })
    ) {
      await this.handlePoolModels(res, originalPath);
      return;
    }
    const preparedBody = await this.prepareProxyBody(req, res, basePath);
    if (preparedBody.handled) return;

    const selection = await selectPoolMember({ body: preparedBody.body, headers: req.headers });
    await this.proxyPrepared(
      req,
      res,
      basePath,
      preparedBody,
      {
        upstreamUrl: selection.member.url,
        upstreamName: selection.member.name,
        originalPath,
      },
      selection,
    );
  }

  /** Headers timeout, env-overridable so a test can drive it in milliseconds. */
  private static upstreamHeadersTimeoutMs(): number {
    const raw = Number(process.env.VLLM_SHIM_UPSTREAM_HEADERS_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : UPSTREAM_HEADERS_TIMEOUT_MS;
  }

  /**
   * Idle timeout for the pool's SSE passthrough: no upstream bytes for this
   * long means the engine has stalled a stream we are holding open, so we
   * abort it and release the slot instead of waiting on a dead reader forever.
   * Pool only — the legacy routes keep their previous unbounded behaviour.
   */
  private static poolStreamIdleTimeoutMs(): number {
    const raw = Number(process.env.VLLM_SHIM_POOL_STREAM_IDLE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
  }

  /**
   * Proxy one prepared request to an upstream, or — when `pool` is supplied —
   * to the pool's chosen member with one failover retry. `pool` carries the
   * chosen member's in-flight count already taken by `selectPoolMember`; this
   * method releases it on every exit path.
   */
  private static async proxyPrepared(
    req: Request,
    res: Response,
    basePath: string,
    preparedBody: {
      body: Record<string, unknown>;
      toolContextToken?: string;
      toolChoiceNone: boolean;
      isEmbedPost: boolean;
    },
    resolved: { upstreamUrl: string; originalPath: string; upstreamName: string },
    pool?: PoolSelection,
  ): Promise<void> {
    const { body } = preparedBody;
    const { originalPath } = resolved;
    const isModelsProbe = req.method === "GET" && basePath === "/v1/models";
    const isGated =
      req.method === "POST" &&
      (basePath === "/v1/chat/completions" || basePath === "/v1/embeddings");

    // Pool: chosen member first, then one failover candidate of the same
    // model. Non-pool: the single resolved upstream.
    const attempts: { name: string; url: string; ip?: string }[] = pool
      ? pool.candidates.slice(0, 2)
      : [{ name: resolved.upstreamName, url: resolved.upstreamUrl }];
    // The chosen pool member was counted at selection time; track whose count
    // this request holds so a failover hands the count to the next member.
    let heldMember: string | null = pool ? attempts[0].name : null;

    try {
      for (let i = 0; i < attempts.length; i++) {
        const member = attempts[i];
        const gate = await this.acquireUpstreamGate(isGated, member.name, originalPath, res);
        if (gate.shed) return;
        const upstreamAbortController = new AbortController();
        const targetUrl = `${member.url}${originalPath}`;
        let headersTimedOut = false;
        const headersTimeoutMs = this.upstreamHeadersTimeoutMs();
        const fetchOnce = async (): Promise<globalThis.Response> => {
          const headersTimeout = setTimeout(() => {
            headersTimedOut = true;
            logger.error(`[VllmShim] Upstream headers timeout after ${headersTimeoutMs}ms for ${originalPath}`);
            upstreamAbortController.abort();
          }, headersTimeoutMs);
          try {
            return await fetch(targetUrl, {
              method: req.method,
              headers: { "Content-Type": req.headers["content-type"] || "application/json" },
              body: req.method !== "GET" && req.method !== "HEAD" ? JSON.stringify(body) : undefined,
              signal: upstreamAbortController.signal,
            });
          } finally {
            clearTimeout(headersTimeout);
          }
        };

        let slotReleased = false;
        const releaseSlot = () => {
          if (slotReleased) return;
          slotReleased = true;
          gate.release?.();
        };

        try {
          let response: globalThis.Response;
          try {
            response = await fetchOnce();
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            // Failover ONLY when the fetch rejected before any response
            // arrived, and never after our own headers timeout: that abort
            // means the box is still generating, so replaying the POST would
            // run it twice and burn a second max_batch_size slot.
            const canFailover = !!pool && i < attempts.length - 1 && !headersTimedOut;
            if (canFailover) {
              logger.warn(
                `[VllmShim] pool failover: ${member.name} (${member.ip}) failed before a response ` +
                  `(${message}); retrying on ${attempts[i + 1].name}`,
              );
              markPoolMemberDown(member.name);
              if (heldMember) releasePoolInFlight(heldMember);
              heldMember = attempts[i + 1].name;
              acquirePoolInFlight(heldMember);
              continue;
            }
            this.reportProxyFailure(res, originalPath, member, message, {
              pool,
              isModelsProbe,
              phase: "fetch",
            });
            return;
          }

          // From here the upstream accepted the request: a delivery failure
          // (mid-body death, rewrite error, idle abort) is reported, never
          // replayed on the other box.
          await this.deliverProxyResponse(res, {
            basePath,
            originalPath,
            member,
            response,
            fetchOnce,
            body,
            toolContextToken: preparedBody.toolContextToken,
            toolChoiceNone: preparedBody.toolChoiceNone,
            isEmbedPost: preparedBody.isEmbedPost,
            isModelsProbe,
            pool,
          });
          return;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          this.reportProxyFailure(res, originalPath, member, message, {
            pool,
            isModelsProbe,
            phase: "delivery",
          });
          return;
        } finally {
          releaseSlot();
        }
      }
    } finally {
      if (heldMember) releasePoolInFlight(heldMember);
    }
  }

  /**
   * Log and answer one failed proxy attempt.
   *
   * A legacy models probe parks the box on ANY failure — fetch or delivery —
   * exactly as the pre-pool code did. The pool never touches rotation here:
   * its liveness comes from the two-strike `/v1/models` probe. Nothing here
   * retries; failover is decided by the caller.
   */
  private static reportProxyFailure(
    res: Response,
    originalPath: string,
    member: { name: string; ip?: string },
    message: string,
    opts: { pool?: PoolSelection; isModelsProbe: boolean; phase: "fetch" | "delivery" },
  ): void {
    logger.error(
      opts.pool && opts.phase === "delivery"
        ? `[VllmShim] Failed to deliver ${originalPath} from ${member.name}: ${message}`
        : `[VllmShim] Failed to proxy ${originalPath}: ${message}`,
    );
    if (!opts.pool && opts.isModelsProbe) {
      this.markUpstreamUnreachable(member.name, `fetch failed: ${message}`);
    }
    if (!res.headersSent) {
      res.status(502).json({ error: `vllm-shim upstream failure: ${message}` });
    } else {
      res.end();
    }
  }

  /**
   * Write one upstream answer back to the client, after the shim's own
   * rewrites (model-404 healing, embedding rescale, SSE passthrough) and the
   * pool attribution header/counter. Throws on a transport failure so the
   * caller's failover path sees it.
   */
  private static async deliverProxyResponse(
    res: Response,
    delivery: {
      basePath: string;
      originalPath: string;
      member: { name: string; url: string; ip?: string };
      response: globalThis.Response;
      fetchOnce: () => Promise<globalThis.Response>;
      body: Record<string, unknown>;
      toolContextToken?: string;
      toolChoiceNone: boolean;
      isEmbedPost: boolean;
      isModelsProbe: boolean;
      pool?: PoolSelection;
    },
  ): Promise<void> {
    const { member, pool } = delivery;
    if (pool) {
      // Attribution survives failover: the header names the box that actually
      // answered. The counter is bumped only once the response is delivered.
      res.setHeader("x-pool-box", member.ip || new URL(member.url).hostname);
      if (pool.sameBoxFallback || (pool.preferred && member.name !== pool.preferred)) {
        res.setHeader("x-pool-fallback", "1");
      }
    } else {
      // A /v1/models probe is routing evidence: bad statuses park the box,
      // a clean answer puts it back (see noteModelsProbeOutcome).
      this.noteModelsProbeOutcome(delivery.isModelsProbe, member.name, delivery.response);
    }

    const preHealResponse = delivery.response;
    const healed = await this.maybeAutoHealModel404(
      delivery.response,
      delivery.basePath,
      member.url,
      member.name,
      delivery.body,
      delivery.fetchOnce,
    );
    const healedLiveModel = this.stampHealedLiveModelHeader(preHealResponse, healed, delivery.body, res);
    const response = await this.maybeRescaleEmbedOverflow(
      delivery.isEmbedPost,
      healed,
      delivery.body,
      delivery.fetchOnce,
    );

    res.status(response.status);
    const upstreamContentType = response.headers.get("content-type") || "";
    res.setHeader("Content-Type", upstreamContentType || "application/json");

    if (upstreamContentType.includes("text/event-stream")) {
      const delivered = await this.streamUpstreamSseResponse(
        response,
        res,
        delivery.toolContextToken,
        pool ? this.poolStreamIdleTimeoutMs() : undefined,
      );
      if (pool && delivered && !delivery.isModelsProbe) recordPoolServed(member.name);
      return;
    }

    const buf = Buffer.from(await response.arrayBuffer());
    await this.handleNonStreamJsonResponse(
      buf,
      upstreamContentType,
      delivery.basePath,
      delivery.originalPath,
      member.url,
      member.name,
      { contextToken: delivery.toolContextToken, choiceNone: delivery.toolChoiceNone, healedLiveModel },
      res,
    );
    if (pool && !delivery.isModelsProbe) recordPoolServed(member.name);
  }
}
