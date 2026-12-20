import { EventEmitter } from "node:events";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { afterEach, describe, it, expect, vi } from "vitest";
import { VllmShimService } from "../vllm/VllmShimService.js";
import { STREAMING_DISPATCHER } from "../../utils/openai-compat.ts";

describe("VllmShimService.translateChatTemplateKwargs", () => {
  it("mirrors enable_thinking:false onto the DeepSeek thinking key", () => {
    const body = VllmShimService.translateChatTemplateKwargs({
      model: "deepseek-v4-flash-0731",
      chat_template_kwargs: { enable_thinking: false },
    });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false, thinking: false });
  });

  it("mirrors enable_thinking:true onto thinking:true", () => {
    const body = VllmShimService.translateChatTemplateKwargs({
      chat_template_kwargs: { enable_thinking: true },
    });
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: true, thinking: true });
  });

  it("never overwrites an explicit thinking key", () => {
    const body = VllmShimService.translateChatTemplateKwargs({
      chat_template_kwargs: { enable_thinking: false, thinking: true },
    });
    expect((body.chat_template_kwargs as Record<string, unknown>).thinking).toBe(true);
  });

  it("leaves bodies without chat_template_kwargs untouched", () => {
    const body = VllmShimService.translateChatTemplateKwargs({ model: "m", messages: [] });
    expect("chat_template_kwargs" in body).toBe(false);
  });

  it("ignores a non-object chat_template_kwargs", () => {
    const body = VllmShimService.translateChatTemplateKwargs({
      chat_template_kwargs: "bogus" as unknown as Record<string, unknown>,
    });
    expect(body.chat_template_kwargs).toBe("bogus");
  });
});

describe("VllmShimService.resolveUpstream", () => {
  it("routes gold-spark to the DGX", () => {
    const r = VllmShimService.resolveUpstream("/vllm-shim/gold-spark/v1/chat/completions");
    expect(r?.upstreamUrl).toBe("http://10.0.0.141:8000");
    expect(r?.originalPath).toBe("/v1/chat/completions");
  });

  it("routes jetson and jetson-2 to their ports", () => {
    expect(VllmShimService.resolveUpstream("/vllm-shim/jetson/v1/models")?.upstreamUrl)
      .toBe("http://10.0.0.30:8000");
    expect(VllmShimService.resolveUpstream("/vllm-shim/jetson-2/v1/models")?.upstreamUrl)
      .toBe("http://10.0.0.30:8001");
  });

  it("honors VLLM_SHIM_JETSON_URL dynamic override", () => {
    const prev = process.env.VLLM_SHIM_JETSON_URL;
    try {
      process.env.VLLM_SHIM_JETSON_URL = "http://10.0.0.30:9999";
      expect(VllmShimService.resolveUpstream("/vllm-shim/jetson/v1/models")?.upstreamUrl)
        .toBe("http://10.0.0.30:9999");
    } finally {
      if (prev === undefined) {
        delete process.env.VLLM_SHIM_JETSON_URL;
      } else {
        process.env.VLLM_SHIM_JETSON_URL = prev;
      }
    }
  });

  it("preserves query strings", () => {
    const r = VllmShimService.resolveUpstream("/vllm-shim/gold-spark/v1/models?x=1");
    expect(r?.originalPath).toBe("/v1/models?x=1");
  });

  it("routes the Qwen boxes dell1 and dell2", () => {
    expect(VllmShimService.resolveUpstream("/vllm-shim/dell1/v1/chat/completions")?.upstreamUrl)
      .toBe("http://10.0.0.131:8888");
    expect(VllmShimService.resolveUpstream("/vllm-shim/dell2/v1/models")?.upstreamUrl)
      .toBe("http://10.0.0.37:8888");
  });

  it("returns null for unknown upstreams", () => {
    expect(VllmShimService.resolveUpstream("/vllm-shim/nope/v1/models")).toBeNull();
  });

  it("an env var cannot make an unknown upstream routable", () => {
    process.env.VLLM_SHIM_NOPE_URL = "http://10.0.0.99:1";
    try {
      expect(VllmShimService.resolveUpstream("/vllm-shim/nope/v1/models")).toBeNull();
    } finally {
      delete process.env.VLLM_SHIM_NOPE_URL;
    }
  });

  it("defaults bare upstream to /", () => {
    expect(VllmShimService.resolveUpstream("/vllm-shim/jetson")?.originalPath).toBe("/");
  });
});

describe("VllmShimService.filterModels", () => {
  it("filters out non-LLM models while preserving actual LLMs", () => {
    const input = {
      object: "list",
      data: [
        { id: "gliner", object: "model" },
        { id: "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0", object: "model" },
        { id: "market_cnn", object: "model" },
        { id: "timeseries_rnn", object: "model" },
      ],
      models: [
        { name: "gliner" },
        { name: "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0" },
      ],
    };
    const output = VllmShimService.filterModels(input);
    expect(output.data.map((m: any) => m.id)).toEqual([
      "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0",
    ]);
    expect(output.models.map((m: any) => m.name)).toEqual([
      "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0",
    ]);
  });

  it("returns original payload if no non-LLM models found", () => {
    const input = {
      data: [{ id: "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0" }],
    };
    const output = VllmShimService.filterModels(input);
    expect(output).toEqual(input);
  });

  it("does not invent synthetic 262144 max_model_len if missing from upstream", async () => {
    const input = {
      data: [{ id: "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0" }],
      models: [{ name: "prism-ml/Ternary-Bonsai-2-27B-gguf:PTQ1_0" }],
    };
    const output = await VllmShimService.enrichModels(input);
    for (const m of [...output.data, ...output.models]) {
      expect(m.max_model_len).toBeUndefined();
      expect(m.context_length).toBeUndefined();
    }
  });

  it("parses the TensorFold context length from upstream metrics", () => {
    const metrics = [
      "# HELP tensorfold_health:context_length Tokens a request's prompt and reply may hold.",
      "# TYPE tensorfold_health:context_length gauge",
      "tensorfold_health:context_length 1048576",
    ].join("\n");
    expect(VllmShimService.parseContextLength(metrics)).toBe(1048576);
    expect(VllmShimService.parseContextLength("# nothing here")).toBeNull();
  });

  it("fills max_model_len from the upstream's own reported context length when the backend omits it", async () => {
    // TensorFold omits max_model_len on /v1/models but reports the real
    // window on /metrics; without this, downstream capability verification
    // refuses the endpoint and the router never schedules it.
    const input = { data: [{ id: "GLM-5.3-Flash-EXL3-TF", owned_by: "tensorfold" }] };
    const spy = vi
      .spyOn(VllmShimService, "upstreamContextLength")
      .mockResolvedValue(1048576);
    const output = await VllmShimService.enrichModels(input, "http://10.0.0.141:8000");
    spy.mockRestore();
    expect(output.data[0].max_model_len).toBe(1048576);
  });

});

describe("VllmShimService jetson routing (cycle-v3-1792387891)", () => {
  // The shim tried :8080 (a llama.cpp Bonsai server that no longer exists —
  // connection refused) before every Jetson call and fell back to :8000 where
  // vLLM nemotron35 actually serves: 957 fallbacks in one trading cycle.
  const shimResponse = () =>
    Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: false,
      output: "",
      headers: {} as Record<string, string>,
      status(code: number) { this.statusCode = code; return this; },
      setHeader(k: string, v: string) { this.headers[k] = v; return this; },
      flushHeaders() {},
      write(value: unknown) { this.output += typeof value === "string" ? value : Buffer.from(value as Uint8Array).toString(); },
      end(value?: unknown) { if (value) this.write(value); return this; },
      json(value: unknown) { this.output = JSON.stringify(value); return this; },
    });
  const modelsRequest = { originalUrl: "/vllm-shim/jetson/v1/models", method: "GET", headers: {}, body: undefined };
  afterEach(() => { vi.unstubAllGlobals(); });

  it("sends the first and only call to the live :8000 endpoint", async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({ object: "list", data: [{ id: "nemotron35", max_model_len: 100000 }] }),
        { headers: { "content-type": "application/json" } },
      ));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ENABLE_GOLD_SPARK", "1");
    const res = shimResponse();
    // Test doubles carry only the members handle() touches.
    await VllmShimService.handle(modelsRequest as unknown as ExpressRequest, res as unknown as ExpressResponse);
    expect(res.statusCode).toBe(200);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(["http://10.0.0.30:8000/v1/models"]);
  });

  it("does not retry a dead :8000 on :8080", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ENABLE_GOLD_SPARK", "1");
    const res = shimResponse();
    await VllmShimService.handle(modelsRequest as unknown as ExpressRequest, res as unknown as ExpressResponse);
    expect(res.statusCode).toBe(502);
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(["http://10.0.0.30:8000/v1/models"]);
  });
});

describe("thinking-flag arrival accounting", () => {
  const counts = () =>
    (VllmShimService as unknown as {
      thinkingSeen: { absent: number; off: number; on: number; alreadyMirrored: number };
    }).thinkingSeen;

  const reset = () => {
    (VllmShimService as unknown as { thinkingSeen: unknown }).thinkingSeen = {
      absent: 0, off: 0, on: 0, alreadyMirrored: 0,
    };
    (VllmShimService as unknown as { thinkingReportedAt: number }).thinkingReportedAt = Date.now();
  };

  it("counts a missing chat_template_kwargs as absent — the case that strands the flag", () => {
    reset();
    VllmShimService.recordThinkingFlag({ model: "deepseek-v4-flash-0731" });
    expect(counts().absent).toBe(1);
    expect(counts().off).toBe(0);
  });

  it("counts an explicit thinking-off as off, not absent", () => {
    reset();
    VllmShimService.recordThinkingFlag({ chat_template_kwargs: { enable_thinking: false } });
    expect(counts().off).toBe(1);
    expect(counts().absent).toBe(0);
  });

  it("distinguishes thinking-on from a dropped flag", () => {
    reset();
    VllmShimService.recordThinkingFlag({ chat_template_kwargs: { enable_thinking: true } });
    expect(counts().on).toBe(1);
    expect(counts().absent).toBe(0);
  });

  it("never mutates the request it is measuring", () => {
    reset();
    const body = { chat_template_kwargs: { enable_thinking: false } };
    const before = JSON.stringify(body);
    VllmShimService.recordThinkingFlag(body);
    expect(JSON.stringify(body)).toBe(before);
  });
});

describe("VllmShimService.clampEmbeddingInput", () => {
  // The defect this pins (2026-08-09): prism's memory layer sends whole agent
  // prompts to a 2,048-token embedder; vLLM rejected 931 such calls in 14
  // days ("maximum context length is 2048 tokens"), so prism memory was
  // silently OFF for the trading project. The shim now truncates instead.
  const BUDGET = 4_900;

  it("truncates a single oversized string input to the budget", () => {
    const body = VllmShimService.clampEmbeddingInput({ input: "x".repeat(20_000) });
    expect((body.input as string).length).toBe(BUDGET);
  });

  it("leaves an in-budget string untouched", () => {
    const body = VllmShimService.clampEmbeddingInput({ input: "short text" });
    expect(body.input).toBe("short text");
  });

  it("clamps each string of an array input independently", () => {
    const body = VllmShimService.clampEmbeddingInput({
      input: ["ok", "y".repeat(9_000), "z".repeat(5_000)],
    });
    const arr = body.input as string[];
    expect(arr[0]).toBe("ok");
    expect(arr[1].length).toBe(BUDGET);
    expect(arr[2].length).toBe(BUDGET);
  });

  it("passes token-id arrays through untouched — truncating ids corrupts them", () => {
    const ids = Array.from({ length: 6000 }, (_, i) => i);
    const body = VllmShimService.clampEmbeddingInput({ input: ids });
    expect((body.input as number[]).length).toBe(6000);
  });

  it("tolerates bodies with no input field", () => {
    const body = VllmShimService.clampEmbeddingInput({ model: "embeddinggemma" });
    expect("input" in body).toBe(false);
  });
});

describe("VllmShimService.shrinkEmbeddingInput", () => {
  // The defect this pins (2026-08-09, post-clamp): the 4,900-char clamp is a
  // heuristic; the desk's dense JSON/ticker text runs ~2.4 chars per token,
  // so clamped inputs still overflowed the 2,048-token window by a hair
  // ("at least 2049 input tokens"). The shim now rescales by the embedder's
  // own token measurement and retries.

  it("shrinks a long string by the factor", () => {
    const body: Record<string, unknown> = { input: "x".repeat(4_900) };
    const changed = VllmShimService.shrinkEmbeddingInput(body, 0.9, 2_048);
    expect(changed).toBe(true);
    expect((body.input as string).length).toBe(Math.floor(4_900 * 0.9));
  });

  it("leaves strings at or under the floor untouched — they cannot be the overflow", () => {
    const body: Record<string, unknown> = { input: ["a".repeat(2_000), "b".repeat(4_900)] };
    const changed = VllmShimService.shrinkEmbeddingInput(body, 0.5, 2_048);
    const arr = body.input as string[];
    expect(changed).toBe(true);
    expect(arr[0].length).toBe(2_000);
    expect(arr[1].length).toBe(2_450);
  });

  it("reports no change when nothing qualifies, so the caller stops retrying", () => {
    const body: Record<string, unknown> = { input: "short" };
    expect(VllmShimService.shrinkEmbeddingInput(body, 0.5, 2_048)).toBe(false);
    expect(body.input).toBe("short");
  });

  it("passes token-id arrays through untouched", () => {
    const ids = Array.from({ length: 3000 }, (_, i) => i);
    const body: Record<string, unknown> = { input: ids };
    expect(VllmShimService.shrinkEmbeddingInput(body, 0.5, 0)).toBe(false);
    expect((body.input as number[]).length).toBe(3000);
  });

  it("parses the live vLLM rejection into window and measured tokens", () => {
    const live =
      "This model's maximum context length is 2048 tokens. However, you requested " +
      "0 output tokens and your prompt contains at least 2049 input tokens, for a " +
      "total of at least 2049 tokens. Please reduce the length of the input prompt " +
      "or the number of requested output tokens. (parameter=input_tokens, value=2049)";
    const m = live.match((VllmShimService as any).CTX_LEN_RE);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(2048);
    expect(Number(m![2])).toBe(2049);
  });
});

describe("VllmShimService.rescaleFactor", () => {
  // vLLM stops counting at window+1 and reports "at least N" — a capped
  // report carries no size information, so a proportional cut of
  // 2048/2049 * 0.9 ≈ 0.9 per attempt cannot rescue genuinely dense text
  // within the retry budget (live probe 2026-08-09: dense numeric input
  // still 400 after deploy of the proportional-only version).

  it("cuts 40% on a capped (uninformative) report", () => {
    expect(VllmShimService.rescaleFactor(2048, 2049)).toBe(0.6);
  });

  it("cuts proportionally with margin on a real measurement", () => {
    expect(VllmShimService.rescaleFactor(2048, 4096)).toBeCloseTo(0.45, 5);
  });
});

describe("VllmShimService model discovery & healing", () => {
  it("resolves the live generation model from upstream /v1/models ignoring embeddings and non-LLMs", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => {
        return new Response(
          JSON.stringify({
            data: [
              { id: "gliner" },
              { id: "text-embedding-embeddinggemma-300m" },
              { id: "GLM-5.3-Flash-EXL3" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      };
      const model = await (VllmShimService as any).resolveUpstreamActiveModel("http://10.0.0.141:8000");
      expect(model).toBe("GLM-5.3-Flash-EXL3");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("caches and retrieves active models per upstream", () => {
    (VllmShimService as any).setActiveModel("gold-spark", "GLM-5.3-Flash-EXL3");
    expect((VllmShimService as any).getActiveModel("gold-spark")).toBe("GLM-5.3-Flash-EXL3");
  });
});

describe("VllmShimService.sanitizeGenerationParams", () => {
  it("strips max_tokens when <= 0 (e.g. -1) to prevent vLLM 400 rejection", () => {
    const body = { model: "GLM-5.3-Flash-EXL3", max_tokens: -1, messages: [] };
    const sanitized = (VllmShimService as any).sanitizeGenerationParams(body);
    expect("max_tokens" in sanitized).toBe(false);
  });

  it("preserves positive max_tokens", () => {
    const body = { model: "GLM-5.3-Flash-EXL3", max_tokens: 4096, messages: [] };
    const sanitized = (VllmShimService as any).sanitizeGenerationParams(body);
    expect(sanitized.max_tokens).toBe(4096);
  });
});

describe("VllmShimService upstream fetch dispatcher", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes STREAMING_DISPATCHER to upstream completion fetch so undici's 300s default does not preempt 900s headers timeout", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ id: "c1", choices: [{ index: 0, message: { role: "assistant", content: "ok" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ENABLE_GOLD_SPARK", "1");
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headersSent: false,
      output: "",
      headers: {} as Record<string, string>,
      status(code: number) { this.statusCode = code; return this; },
      setHeader(k: string, v: string) { this.headers[k] = v; return this; },
      flushHeaders() {},
      write(v: unknown) { this.output += String(v); },
      end(v?: unknown) { if (v) this.write(v); return this; },
      json(v: unknown) { this.output = JSON.stringify(v); return this; },
    });

    await VllmShimService.handle(
      {
        originalUrl: "/vllm-shim/gold-spark/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: { model: "Qwen4-35B-A3B-NVFP4", messages: [{ role: "user", content: "hi" }] },
      } as unknown as ExpressRequest,
      res as unknown as ExpressResponse,
    );

    expect(res.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0][1] as RequestInit & { dispatcher?: unknown };
    expect(init.dispatcher).toBe(STREAMING_DISPATCHER);
  });

  it("does not attach STREAMING_DISPATCHER to tiny /v1/models or /metrics health probes", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/metrics")) {
        return new Response("tensorfold_health:context_length 65536\n", { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: "Qwen4-35B-A3B-NVFP4" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("ENABLE_GOLD_SPARK", "1");

    await VllmShimService.resolveUpstreamServedModels("http://10.0.0.91:8000");
    await VllmShimService.resolveUpstreamActiveModel("http://10.0.0.91:8000");
    await VllmShimService.upstreamContextLength("http://10.0.0.91:8000");

    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      expect((init as { dispatcher?: unknown } | undefined)?.dispatcher).toBeUndefined();
    }
  });
});
