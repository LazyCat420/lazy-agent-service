import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { BrainstormContext } from "../WallgardenService.js";
import type { SseEvent } from "../../../types/SseTypes.js";

// Wallgarden is pinned to the Jetson. These tests drive the REAL seam —
// discovery + resolution + the outbound completion — by stubbing global fetch
// (for /v1/models discovery) and the in-process chat handler, because the bug
// this pin prevents is invisible to a parser test: the old resolver preferred
// Gold Spark and took any client-supplied provider verbatim, so a stale
// browser localStorage value silently kept driving the wrong box.

// The chat completion is now IN-PROCESS (callPrismChat → handleConversation),
// so the completion leg is stubbed at the handler, not at fetch.
const chatState = vi.hoisted(() => ({
  bodies: [] as Array<ChatBody>,
  reply: '{"topics": ["wood ash glaze"]}',
}));

vi.mock("../../../core/chat/ChatGeneration.js", () => ({
  handleConversation: async (
    params: Record<string, unknown>,
    emit: (event: SseEvent) => void,
  ) => {
    chatState.bodies.push(params as ChatBody);
    emit({ type: "chunk", content: chatState.reply } as SseEvent);
    emit({ type: "done", provider: "vllm", model: params.model } as SseEvent);
  },
}));

const JETSON_URL = "http://10.0.0.30:8000";
const GOLD_SPARK_URL = "http://10.0.0.141:8000";
const JETSON_MODEL = "nemotron35";
const GOLD_SPARK_MODEL = "deepseek-v4-flash-0731";

/** Minimum viable BrainstormContext — typed, so a field added to the
 *  interface breaks compilation here rather than throwing at runtime. */
const CTX: BrainstormContext = {
  interests: ["ceramics"],
  disliked: [],
  recentUsed: [],
  burnedQueries: [],
  numTopics: 5,
};

/** Records every completion body sent during a test. */
type ChatBody = Record<string, unknown> & { messages: Array<{ role: string; content: string }> };
let chatBodies: ChatBody[];
/** Which boxes answer /v1/models. */
let onlineBoxes: Record<string, string>;

function installFetchStub() {
  chatBodies = chatState.bodies;
  chatBodies.length = 0;
  chatState.reply = '{"topics": ["wood ash glaze"]}';
  vi.stubGlobal("fetch", async (url: unknown, _init?: unknown) => {
    const u = String(url);

    if (u.endsWith("/v1/models")) {
      const base = u.replace(/\/v1\/models$/, "");
      const model = onlineBoxes[base];
      if (!model) throw new Error(`connection refused: ${base}`);
      return {
        ok: true,
        json: async () => ({ data: [{ id: model }] }),
      } as any;
    }

    throw new Error(`unexpected fetch: ${u}`);
  });
}

/** Fresh module each test — discoverModels holds a 60s in-module cache. */
async function loadService() {
  vi.resetModules();
  return import("../WallgardenService.js");
}

beforeEach(() => {
  installFetchStub();
  onlineBoxes = { [JETSON_URL]: JETSON_MODEL, [GOLD_SPARK_URL]: GOLD_SPARK_MODEL };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Jetson pin", () => {
  it("sends the Jetson model even though Gold Spark is also online", async () => {
    const { brainstormTopics } = await loadService();
    await brainstormTopics(CTX);

    expect(chatBodies.length).toBeGreaterThan(0);
    for (const body of chatBodies) {
      expect(body.model).toBe(JETSON_MODEL);
      expect(body.provider).toBe("vllm");
    }
  });

  it("ignores a stale client hint pointing at Gold Spark", async () => {
    const { brainstormTopics } = await loadService();
    // Exactly what an old browser tab replays out of localStorage.
    await brainstormTopics({
      ...CTX,
      provider: "vllm-2",
      model: GOLD_SPARK_MODEL,
    });

    expect(chatBodies.length).toBeGreaterThan(0);
    for (const body of chatBodies) {
      expect(body.model).toBe(JETSON_MODEL);
      expect(body.provider).toBe("vllm");
    }
  });

  it("fails loudly instead of falling back to Gold Spark when the Jetson is down", async () => {
    onlineBoxes = { [GOLD_SPARK_URL]: GOLD_SPARK_MODEL }; // Jetson offline
    const { brainstormTopics } = await loadService();

    await expect(
      brainstormTopics(CTX)
    ).rejects.toThrow(/Jetson/);

    // The point of the pin: nothing was sent to any model at all.
    expect(chatBodies).toEqual([]);
  });

  it("still disables thinking — Qwen3.6 reasons by default and would return empty text", async () => {
    const { brainstormTopics } = await loadService();
    await brainstormTopics(CTX);

    for (const body of chatBodies) {
      expect(body.thinkingEnabled).toBe(false);
    }
  });

  it("only advertises the Jetson to the dashboard dropdown", async () => {
    const { discoverModels, JETSON_PROVIDER } = await loadService();
    const boxes = await discoverModels();
    const usable = boxes.filter((b: any) => b.id === JETSON_PROVIDER);

    expect(usable).toHaveLength(1);
    expect(usable[0].model).toBe(JETSON_MODEL);
  });

  it("routes channel recommendations through the discovered Jetson", async () => {
    const { recommendChannels } = await loadService();
    vi.stubGlobal("fetch", async (url: any) => {
      const u = String(url);
      if (u.endsWith("/v1/models")) {
        const base = u.replace(/\/v1\/models$/, "");
        return { ok: true, json: async () => ({ data: [{ id: onlineBoxes[base] }] }) } as any;
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    chatState.reply = '{"channels":[{"name":"Ceramic Lab","handle":"@ceramiclab","reason":"same craft depth"}]}';
    const result = await recommendChannels({ channels: ["Old Channel"], model: JETSON_MODEL, provider: "vllm" });
    expect(chatBodies.length).toBeGreaterThan(0);
    for (const body of chatBodies) {
      expect(body.provider).toBe("vllm");
      expect(body.model).toBe(JETSON_MODEL);
    }
    expect(result.channels[0].name).toBe("Ceramic Lab");
  });

  it("rejects a stale channel recommendation model hint", async () => {
    const { recommendChannels } = await loadService();
    await expect(recommendChannels({
      channels: ["Old Channel"],
      model: GOLD_SPARK_MODEL,
      provider: "vllm-2",
    })).rejects.toThrow(/Stale Wallgarden model selection/);
  });

  it.each([
    ["empty", "", /empty text/],
    ["malformed", "not json", /not valid JSON/],
    ["empty channel list", '{"channels":[]}', /contained no channels/],
  ])("rejects a %s recommendation completion", async (_case, text, expected) => {
    const { recommendChannels } = await loadService();
    vi.stubGlobal("fetch", async (url: any) => {
      const u = String(url);
      if (u.endsWith("/v1/models")) {
        const base = u.replace(/\/v1\/models$/, "");
        return { ok: true, json: async () => ({ data: [{ id: onlineBoxes[base] }] }) } as any;
      }
      throw new Error(`unexpected fetch: ${u}`);
    });
    chatState.reply = text;

    await expect(recommendChannels({ channels: ["Old Channel"] })).rejects.toThrow(expected);
  });

  it("does not cache an offline Jetson for 60s and recovers on the next discovery call", async () => {
    onlineBoxes = { [GOLD_SPARK_URL]: GOLD_SPARK_MODEL };
    const { discoverModels, JETSON_PROVIDER } = await loadService();

    const first = await discoverModels();
    expect(first.find(b => b.id === JETSON_PROVIDER)?.status).toBe("offline");

    // Jetson comes back immediately; must not remain locked offline for 60s.
    onlineBoxes = { [JETSON_URL]: JETSON_MODEL, [GOLD_SPARK_URL]: GOLD_SPARK_MODEL };
    const second = await discoverModels();
    expect(second.find(b => b.id === JETSON_PROVIDER)).toMatchObject({
      status: "online",
      model: JETSON_MODEL,
    });
  });

  it("preserves a recently-online Jetson across transient 503 and real 5s timeout blips within the grace window", async () => {
    vi.useFakeTimers();
    try {
      const { discoverModels, JETSON_PROVIDER } = await loadService();
      let mode: "ok" | "503" | "timeout" = "ok";
      vi.stubGlobal("fetch", async (url: unknown) => {
        const u = String(url);
        if (!u.endsWith("/v1/models")) throw new Error(`unexpected fetch: ${u}`);
        if (u.startsWith(JETSON_URL)) {
          if (mode === "503") return new Response(null, { status: 503 });
          if (mode === "timeout") {
            return new Promise<Response>((_resolve, reject) => {
              setTimeout(() => {
                const err = new Error("timed out");
                err.name = "TimeoutError";
                reject(err);
              }, 5_000);
            });
          }
          return new Response(JSON.stringify({ data: [{ id: JETSON_MODEL }] }), { status: 200 });
        }
        return new Response(null, { status: 404 });
      });

      const initial = await discoverModels();
      expect(initial.find(b => b.id === JETSON_PROVIDER)?.status).toBe("online");

      // Advance past the 30s model cache TTL and let a real 5s timeout elapse during discovery.
      vi.advanceTimersByTime(31_000);
      mode = "timeout";
      const duringTimeoutP = discoverModels();
      await vi.advanceTimersByTimeAsync(5_000);
      const duringTimeout = await duringTimeoutP;
      expect(duringTimeout.find(b => b.id === JETSON_PROVIDER)).toMatchObject({
        status: "online",
        model: JETSON_MODEL,
      });

      // Another 503 still inside the 65s grace window preserves Jetson.
      vi.advanceTimersByTime(10_000);
      mode = "503";
      const during503 = await discoverModels();
      expect(during503.find(b => b.id === JETSON_PROVIDER)).toMatchObject({
        status: "online",
        model: JETSON_MODEL,
      });

      // Advance past the 65s transient grace window from the last good probe -> transitions offline.
      vi.advanceTimersByTime(25_000);
      const afterGrace = await discoverModels();
      expect(afterGrace.find(b => b.id === JETSON_PROVIDER)?.status).toBe("offline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops Jetson offline immediately on non-transient failures even after being online", async () => {
    vi.useFakeTimers();
    try {
      const { discoverModels, JETSON_PROVIDER } = await loadService();
      const first = await discoverModels();
      expect(first.find(b => b.id === JETSON_PROVIDER)?.status).toBe("online");

      vi.advanceTimersByTime(31_000);
      onlineBoxes = { [GOLD_SPARK_URL]: GOLD_SPARK_MODEL }; // throws connection refused
      const second = await discoverModels();
      expect(second.find(b => b.id === JETSON_PROVIDER)?.status).toBe("offline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not let an older slow discovery erase a newer successful Jetson probe", async () => {
    const { discoverModels, JETSON_PROVIDER } = await loadService();
    let callNum = 0;
    let releaseFirstGoldSpark!: () => void;
    vi.stubGlobal("fetch", async (url: unknown) => {
      const u = String(url);
      if (!u.endsWith("/v1/models")) throw new Error(`unexpected fetch: ${u}`);
      if (u.startsWith(JETSON_URL)) {
        callNum += 1;
        if (callNum === 1) throw new Error(`connection refused: ${JETSON_URL}`);
        return new Response(JSON.stringify({ data: [{ id: JETSON_MODEL }] }), { status: 200 });
      }
      if (callNum === 1) {
        await new Promise<void>(resolve => { releaseFirstGoldSpark = resolve; });
      }
      return new Response(null, { status: 404 });
    });

    const firstP = discoverModels();
    await Promise.resolve();
    const second = await discoverModels();
    expect(second.find(b => b.id === JETSON_PROVIDER)).toMatchObject({
      status: "online",
      model: JETSON_MODEL,
    });

    releaseFirstGoldSpark();
    const firstSettled = await firstP;
    expect(firstSettled.find(b => b.id === JETSON_PROVIDER)).toMatchObject({
      status: "online",
      model: JETSON_MODEL,
    });

    const after = await discoverModels();
    expect(after.find(b => b.id === JETSON_PROVIDER)).toMatchObject({
      status: "online",
      model: JETSON_MODEL,
    });
  });
});
