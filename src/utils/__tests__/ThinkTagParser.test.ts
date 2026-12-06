import { describe, expect, it } from "vitest";
import { ThinkTagParser, extractThinkTags } from "../ThinkTagParser.ts";
import { processNonStreamingResponse } from "../openai-compat.ts";

describe("extractThinkTags", () => {
  it("strips prompt-prefilled orphan leading reasoning...</think> and trailing whitespace", () => {
    expect(extractThinkTags('reasoning...</think>{"ok":true}')).toEqual({
      thinking: "reasoning...",
      text: '{"ok":true}',
    });
    expect(extractThinkTags('step 1\nstep 2</think>\n  {"ok":true}')).toEqual({
      thinking: "step 1\nstep 2",
      text: '{"ok":true}',
    });
  });

  it("handles empty and case-insensitive orphan leading </think>", () => {
    expect(extractThinkTags('</think>\n{"ok":true}')).toEqual({
      thinking: null,
      text: '{"ok":true}',
    });
    expect(extractThinkTags('   </think>  {"ok":true}')).toEqual({
      thinking: null,
      text: '{"ok":true}',
    });
    expect(extractThinkTags('REASONING</THINK>  {"ok":true}')).toEqual({
      thinking: "REASONING",
      text: '{"ok":true}',
    });
  });

  it("strips only up to the first orphan </think> and preserves any subsequent paired <think> blocks", () => {
    expect(extractThinkTags("first</think>answer</think>tail")).toEqual({
      thinking: "first",
      text: "answer</think>tail",
    });
    expect(extractThinkTags("lead</think> mid <think>second</think> final")).toEqual({
      thinking: "lead\n\nsecond",
      text: "mid  final",
    });
  });

  it("preserves normal paired <think>...</think> blocks and ignores stray </think> after them", () => {
    expect(extractThinkTags("<think>step 1</think>Hello")).toEqual({
      thinking: "step 1",
      text: "Hello",
    });
    expect(extractThinkTags("prefix <think>a</think> middle <THINK>b</THINK> end")).toEqual({
      thinking: "a\n\nb",
      text: "prefix  middle  end",
    });
    expect(extractThinkTags("<think>one</think> stray </think> after")).toEqual({
      thinking: "one",
      text: "stray </think> after",
    });
  });

  it("preserves unclosed <think> blocks and normal tagless text untouched", () => {
    expect(extractThinkTags("<think>still reasoning")).toEqual({
      thinking: null,
      text: "<think>still reasoning",
    });
    expect(extractThinkTags('{"ok":true}')).toEqual({
      thinking: null,
      text: '{"ok":true}',
    });
    expect(extractThinkTags("plain answer without tags")).toEqual({
      thinking: null,
      text: "plain answer without tags",
    });
  });
});

describe("ThinkTagParser (streaming)", () => {
  it("extracts orphan leading reasoning...</think> when present in the opening chunk", () => {
    const parser = new ThinkTagParser();
    expect(parser.feed('reasoning...</think>  {"ok":true}')).toEqual([
      { type: "thinking", content: "reasoning..." },
      { type: "text", content: '{"ok":true}' },
    ]);
    expect(parser.flush()).toEqual([]);
  });

  it("strips an orphan leading </think> split across chunk boundaries plus following whitespace", () => {
    const parser = new ThinkTagParser();
    const chunks = [
      ...parser.feed("</thi"),
      ...parser.feed("nk>\n  "),
      ...parser.feed('  {"ok":true}'),
      ...parser.flush(),
    ];
    expect(chunks).toEqual([{ type: "text", content: '{"ok":true}' }]);
  });

  it("preserves normal paired <think>...</think>, split tags, stray </think>, and unclosed <think>", () => {
    const paired = new ThinkTagParser();
    expect([
      ...paired.feed("hi <thi"),
      ...paired.feed("nk>plan</thi"),
      ...paired.feed("nk>  done </think> tail"),
      ...paired.flush(),
    ]).toEqual([
      { type: "text", content: "hi " },
      { type: "thinking", content: "plan" },
      { type: "text", content: "  done </think> tail" },
    ]);

    const unclosed = new ThinkTagParser();
    expect([...unclosed.feed("<think>partial"), ...unclosed.flush()]).toEqual([
      { type: "thinking", content: "partial" },
    ]);
  });

  it("buffers multi-chunk orphan leading reasoning when orphanThinkProbeChars is enabled", () => {
    const parser = new ThinkTagParser({ orphanThinkProbeChars: 16_384 });
    expect(parser.feed("reason")).toEqual([]);
    expect(parser.feed("ing step 2")).toEqual([]);
    expect(parser.feed("</thi")).toEqual([]);
    expect(parser.feed('nk>  {"ok":true}')).toEqual([
      { type: "thinking", content: "reasoning step 2" },
      { type: "text", content: '{"ok":true}' },
    ]);
    expect(parser.feed(" tail")).toEqual([{ type: "text", content: " tail" }]);
    expect(parser.flush()).toEqual([]);
  });

  it("flushes short tagless text cleanly and stops buffering once probe limit is reached", () => {
    const shortParser = new ThinkTagParser({ orphanThinkProbeChars: 16_384 });
    expect(shortParser.feed("Hello")).toEqual([]);
    expect(shortParser.feed(" world")).toEqual([]);
    expect(shortParser.flush()).toEqual([{ type: "text", content: "Hello world" }]);

    const bounded = new ThinkTagParser({ orphanThinkProbeChars: 8 });
    expect(bounded.feed("Hello")).toEqual([]);
    expect(bounded.feed(" world")).toEqual([{ type: "text", content: "Hello world" }]);
    expect(bounded.feed("!")).toEqual([{ type: "text", content: "!" }]);
    expect(bounded.flush()).toEqual([]);

    const immediate = new ThinkTagParser();
    expect(immediate.feed("Hello")).toEqual([{ type: "text", content: "Hello" }]);
    expect(immediate.flush()).toEqual([]);
  });
});

describe("processNonStreamingResponse with orphan leading </think>", () => {
  it("strips orphan leading reasoning when thinking is enabled and keeps raw text when disabled", () => {
    const payload = {
      choices: [{ message: { role: "assistant", content: 'reasoning...</think>{"ok":true}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 12 },
    };
    expect(processNonStreamingResponse(payload)).toMatchObject({
      thinking: "reasoning...",
      text: '{"ok":true}',
    });
    expect(processNonStreamingResponse(payload, { thinkingEnabled: false })).toMatchObject({
      thinking: null,
      text: 'reasoning...</think>{"ok":true}',
    });
  });
});
