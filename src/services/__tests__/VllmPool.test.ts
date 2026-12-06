/**
 * The shared Dell pool route `/vllm-shim/qwen` (legacy route name).
 *
 * Context (2026-11-19, user decision "option A"): the Dell boxes were two
 * independent shim routes, so a backlog on one box never spilled to the other.
 * The model is discovered live (today DeepSeek-V4.1-Flash-1017); nothing here
 * depends on a model name. These tests pin the behaviours that make the pool
 * useful: least-loaded pick (including a burst that must spread before the
 * engine gauges catch up), session affinity with its 2-deep release threshold,
 * member dropout on down/different model, and one failover retry before any
 * byte is streamed.
 *
 * The two-member suites below need BOTH members loaded, so the membership env
 * is set before this module graph is imported (vi.hoisted runs first).
 */
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.VLLM_SHIM_POOL_MEMBERS = "dell2,dell1";
});

import { VllmShimService } from "../vllm/VllmShimService.js";
import { STREAMING_DISPATCHER } from "../../utils/openai-compat.ts";
import {
  buildPoolMembers,
  clearPoolCaches,
  markPoolMemberDown,
  parsePoolGauges,
  pickPoolModel,
  poolMemberDown,
  poolSessionKey,
  poolAffinityKeys,
  poolStats,
  POOL_MEMBERS,
  resetPoolState,
  selectPoolMember,
} from "../vllm/VllmPool.js";

const D37 = "http://10.0.0.37:8888"; // physical dellbox1
const D131 = "http://10.0.0.131:8888"; // physical dellbox2
const MODEL = "DeepSeek-V4.1-Flash-1017";

interface BoxSim {
  up?: boolean;
  model?: string;
  models?: string[];
  running?: number;
  waiting?: number;
  gaugeFamily?: "tensorfold" | "sglang";
  chatFails?: boolean;
  chatHangs?: boolean;
  modelsHangs?: boolean;
  chatDiesMidBody?: boolean;
  modelsDiesMidBody?: boolean;
  sse?: boolean;
  sseHangs?: boolean;
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const sseResponse = (): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n'));
        controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** One SSE chunk, then silence forever (QP-6 idle abort). */
const sseHangResponse = (): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n'));
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** Upstream accepted the request, then its body dies (QP-1 delivery failure). */
const dyingBodyResponse = (): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new TypeError("terminated"));
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

/** Stub global fetch with a per-box simulator and return the spy. */
function installFetch(sims: Record<string, BoxSim>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const base = url.startsWith(D37) ? D37 : url.startsWith(D131) ? D131 : null;
    if (!base) throw new TypeError(`unexpected url ${url}`);
    const sim = sims[base] ?? {};
    const path = url.slice(base.length);
    if (path.startsWith("/v1/models")) {
      if (sim.modelsHangs) {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
        return promise;
      }
      if (sim.up === false) throw new TypeError("fetch failed");
      if (sim.modelsDiesMidBody) return dyingBodyResponse();
      const ids = sim.models ?? [sim.model ?? MODEL];
      return jsonResponse({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });
    }
    if (path.startsWith("/metrics")) {
      if (sim.modelsHangs) {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
        return promise;
      }
      if (sim.up === false) throw new TypeError("fetch failed");
      const metricsBody = sim.gaugeFamily === "sglang"
        ? `sglang:num_running_reqs{model_name="${sim.model ?? MODEL}"} ${sim.running ?? 0}\n` +
          `sglang:num_queue_reqs{model_name="${sim.model ?? MODEL}"} ${sim.waiting ?? 0}\n`
        : `tensorfold:requests_running ${sim.running ?? 0}\n` +
          `tensorfold:requests_waiting ${sim.waiting ?? 0}\n`;
      return new Response(metricsBody, { status: 200, headers: { "content-type": "text/plain" } });
    }
    if (path.startsWith("/v1/chat/completions")) {
      if (sim.chatFails) throw new TypeError("connect ECONNREFUSED");
      if (sim.chatHangs) {
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
        return promise;
      }
      if (sim.chatDiesMidBody) return dyingBodyResponse();
      if (sim.sse) return sseResponse();
      if (sim.sseHangs) return sseHangResponse();
      return jsonResponse({
        id: "c1",
        choices: [{ index: 0, message: { role: "assistant", content: `served by ${base}` } }],
      });
    }
    throw new TypeError(`unexpected path ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Minimal Express response double carrying only the members handle() touches. */
function shimResponse() {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    headersSent: false,
    output: "",
    headers: {} as Record<string, string>,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
    flushHeaders() {
      this.headersSent = true;
    },
    write(value: unknown) {
      this.output += typeof value === "string" ? value : Buffer.from(value as Uint8Array).toString();
    },
    end(value?: unknown) {
      if (value) this.write(value);
      return this;
    },
    json(value: unknown) {
      this.output = JSON.stringify(value);
      return this;
    },
  });
}

/** The request shape these tests send through the shim. */
interface PoolChatRequest {
  originalUrl: string;
  method: string;
  headers: Record<string, string>;
  body?: { model?: string; messages?: { role: string; content: string }[]; user?: string };
}

const chatRequest = (user?: string, headers: Record<string, string> = {}): PoolChatRequest => ({
  originalUrl: "/vllm-shim/qwen/v1/chat/completions",
  method: "POST",
  headers,
  body: {
    model: MODEL,
    messages: [{ role: "user", content: "hi" }],
    ...(user ? { user } : {}),
  },
});

async function send(request: PoolChatRequest) {
  const res = shimResponse();
  await VllmShimService.handle(
    request as unknown as ExpressRequest,
    res as unknown as ExpressResponse,
  );
  return res;
}

beforeEach(() => resetPoolState());
afterEach(() => vi.unstubAllGlobals());

describe("parsePoolGauges", () => {
  it("reads the TensorFold gauge family the Dells actually expose", () => {
    // Live scrape from 10.0.0.37 (DeepSeek-V4.1-Flash-1017, TensorFold TP=2).
    const text = [
      "# HELP tensorfold:requests_running Requests in prefill or decode.",
      "# TYPE tensorfold:requests_running gauge",
      "tensorfold:requests_running 4",
      "# HELP tensorfold:requests_waiting Requests queued before admission.",
      "# TYPE tensorfold:requests_waiting gauge",
      "tensorfold:requests_waiting 6",
    ].join("\n");
    expect(parsePoolGauges(text)).toEqual({ running: 4, waiting: 6 });
  });

  it("keeps the legacy tensorfold:num_requests_* alias working", () => {
    const text = [
      "tensorfold:num_requests_running 2",
      "tensorfold:num_requests_waiting 3",
    ].join("\n");
    expect(parsePoolGauges(text)).toEqual({ running: 2, waiting: 3 });
  });

  it("prefers the live TensorFold names when a scrape exports both spellings", () => {
    const text = [
      "tensorfold:requests_running 4",
      "tensorfold:requests_waiting 6",
      "tensorfold:num_requests_running 1",
      "tensorfold:num_requests_waiting 2",
    ].join("\n");
    expect(parsePoolGauges(text)).toEqual({ running: 4, waiting: 6 });
  });

  it("sums label sets of the first matching family", () => {
    const text = [
      'vllm:num_requests_running{model="a"} 1',
      'vllm:num_requests_running{model="b"} 2',
      "vllm:num_requests_waiting 0",
    ].join("\n");
    expect(parsePoolGauges(text)).toEqual({ running: 3, waiting: 0 });
  });

  it("reads SGLang running and queue gauges while ignoring unrelated queue metrics", () => {
    const text = [
      'sglang:num_running_reqs{engine_type="unified",model_name="Qwen4-35B-A3B-NVFP4"} 2.0',
      'sglang:num_queue_reqs{engine_type="unified",model_name="Qwen4-35B-A3B-NVFP4"} 1.0',
      'sglang:num_grammar_queue_reqs{engine_type="unified",model_name="Qwen4-35B-A3B-NVFP4"} 7.0',
    ].join("\n");
    expect(parsePoolGauges(text)).toEqual({ running: 2, waiting: 1 });
  });

  it("reports zero when the gauges are absent", () => {
    expect(parsePoolGauges("# nothing here")).toEqual({ running: 0, waiting: 0 });
  });
});

describe("pickPoolModel", () => {
  it("skips embedders and extraction-only models", () => {
    expect(
      pickPoolModel({ data: [{ id: "gliner" }, { id: "text-embedding-x" }, { id: MODEL }] }),
    ).toBe(MODEL);
  });

  it("accepts the models[] spelling and returns null for an empty list", () => {
    expect(pickPoolModel({ models: [{ name: MODEL }] })).toBe(MODEL);
    expect(pickPoolModel({ data: [] })).toBeNull();
  });
});

describe("poolSessionKey", () => {
  it("prefers the OpenAI user field", () => {
    expect(poolSessionKey({ body: { user: "u1" }, headers: { "x-session-id": "h1" } })).toBe("u:u1");
  });

  it("falls back to x-session-id, then to a hash of the message prefix", () => {
    expect(poolSessionKey({ body: {}, headers: { "x-session-id": "h1" } })).toBe("h:h1");
    const body = { messages: [{ role: "system", content: "s" }, { role: "user", content: "q" }] };
    const key = poolSessionKey({ body });
    expect(key?.startsWith("m:")).toBe(true);
    expect(poolSessionKey({ body })).toBe(key);
  });

  it("returns null when nothing identifies the session", () => {
    expect(poolSessionKey({ body: { messages: [{ role: "assistant", content: "x" }] } })).toBeNull();
  });
});

describe("/vllm-shim/qwen routing", () => {
  it("picks the member with the lowest running+waiting", async () => {
    installFetch({ [D37]: { running: 4 }, [D131]: { running: 0 } });
    const res = await send(chatRequest());
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.131");
    expect(res.output).toContain(`served by ${D131}`);
  });

  it("spreads a concurrent burst across both boxes before the gauges move", async () => {
    // Both gauges read 0 for the whole burst; only the shim's own in-flight
    // count (plus the tie-break rotation) can keep them from piling up.
    installFetch({ [D37]: {}, [D131]: {} });
    const [a, b] = await Promise.all([send(chatRequest("burst-a")), send(chatRequest("burst-b"))]);
    expect([a.headers["x-pool-box"], b.headers["x-pool-box"]].sort()).toEqual([
      "10.0.0.131",
      "10.0.0.37",
    ]);
  });

  it("keeps a session on its previous box until that box is 2 deeper", async () => {
    installFetch({ [D37]: {}, [D131]: {} });
    expect((await send(chatRequest("sess"))).headers["x-pool-box"]).toBe("10.0.0.37");

    clearPoolCaches();
    installFetch({ [D37]: { running: 1 }, [D131]: {} });
    expect((await send(chatRequest("sess"))).headers["x-pool-box"]).toBe("10.0.0.37");

    clearPoolCaches();
    installFetch({ [D37]: { running: 2 }, [D131]: {} });
    expect((await send(chatRequest("sess"))).headers["x-pool-box"]).toBe("10.0.0.131");
  });

  it("drops a member that is down", async () => {
    installFetch({ [D37]: {}, [D131]: { up: false } });
    const res = await send(chatRequest());
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
  });

  it("drops a member serving a different model id", async () => {
    installFetch({ [D37]: { model: MODEL }, [D131]: { model: "GLM-5.3-Flash-EXL3" } });
    const res = await send(chatRequest());
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
  });

  it("keeps serving through a simultaneous single probe blip instead of 503 (QP-4)", async () => {
    // A single `/v1/models` probe timeout (~1.2 s default) is not evidence a box is dead: both
    // engines can be serving while both probes blip, so neither leaves
    // rotation on the first strike and the request is attempted.
    installFetch({ [D37]: { up: false }, [D131]: { up: false } });
    const res = await send(chatRequest());
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
  });

  it("fails over once to the other member on a connection error", async () => {
    const fetchMock = installFetch({ [D37]: { chatFails: true }, [D131]: {} });
    const res = await send(chatRequest());
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.131");
    const chatCalls = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.endsWith("/v1/chat/completions"));
    expect(chatCalls).toEqual([`${D37}/v1/chat/completions`, `${D131}/v1/chat/completions`]);
  });

  it("passes an SSE stream through and still stamps x-pool-box", async () => {
    installFetch({ [D37]: { sse: true }, [D131]: { sse: true } });
    const res = await send(chatRequest());
    expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
    expect(res.output).toContain('data: {"delta":"hi"}');
    expect(res.output).toContain("data: [DONE]");
  });

  it("attributes served responses per box in the pool stats", async () => {
    installFetch({ [D37]: {}, [D131]: {} });
    await send(chatRequest("stats-a"));
    await send(chatRequest("stats-b"));
    const stats = poolStats();
    const total = stats.members.reduce((sum, m) => sum + m.served, 0);
    expect(total).toBe(2);
    expect(stats.members.map((m) => m.ip).sort()).toEqual(["10.0.0.131", "10.0.0.37"]);
  });
});

describe("/vllm-shim/qwen is not one of the legacy routes", () => {
  it("leaves /dell1 and /dell2 resolving to their single upstreams", () => {
    expect(VllmShimService.resolveUpstream("/vllm-shim/dell1/v1/chat/completions")?.upstreamUrl).toBe(D131);
    expect(VllmShimService.resolveUpstream("/vllm-shim/dell2/v1/chat/completions")?.upstreamUrl).toBe(D37);
  });

  it("disables legacy /dell1 route by default unless ENABLE_DELL1=1 (zero upstream round-trips)", async () => {
    const prev = process.env.ENABLE_DELL1;
    delete process.env.ENABLE_DELL1;
    try {
      expect(VllmShimService.upstreamEnabled("dell1")).toBe(false);
      const fetchMock = installFetch({ [D131]: {}, [D37]: {} });
      const res = shimResponse();
      await VllmShimService.handle(
        { originalUrl: "/vllm-shim/dell1/v1/models", method: "GET", headers: {}, body: undefined } as unknown as ExpressRequest,
        res as unknown as ExpressResponse,
      );
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.output)).toMatchObject({ upstream: "dell1", disabled: true });
      expect(fetchMock).not.toHaveBeenCalled();

      process.env.ENABLE_DELL1 = "1";
      expect(VllmShimService.upstreamEnabled("dell1")).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.ENABLE_DELL1;
      else process.env.ENABLE_DELL1 = prev;
    }
  });

  it("a legacy /dell1 models body-read failure still parks the upstream when opted in (QP-R1)", async () => {
    // Pre-pool, ANY failure of a /v1/models call — including a body read that
    // dies after the 200 headers — marked the box unreachable. The pool
    // refactor must not drop that for the legacy routes.
    const prev = process.env.ENABLE_DELL1;
    process.env.ENABLE_DELL1 = "1";
    try {
      const fetchMock = installFetch({ [D131]: { modelsDiesMidBody: true }, [D37]: {} });
      const request = {
        originalUrl: "/vllm-shim/dell1/v1/models",
        method: "GET",
        headers: {},
        body: undefined,
      };
      const res = shimResponse();
      await VllmShimService.handle(
        request as unknown as ExpressRequest,
        res as unknown as ExpressResponse,
      );
      expect(res.statusCode).toBe(502);
      expect(VllmShimService.upstreamUnreachable("dell1")).toBe(true);

      // The next probe is answered locally: no new upstream round trip.
      const callsBefore = fetchMock.mock.calls.length;
      const res2 = shimResponse();
      await VllmShimService.handle(
        request as unknown as ExpressRequest,
        res2 as unknown as ExpressResponse,
      );
      expect(res2.statusCode).toBe(503);
      expect(fetchMock.mock.calls.length).toBe(callsBefore);
    } finally {
      if (prev === undefined) delete process.env.ENABLE_DELL1;
      else process.env.ENABLE_DELL1 = prev;
    }
  });
});

describe("review fixes (QP-1..QP-6)", () => {
  const servedTotal = () => poolStats().members.reduce((sum, m) => sum + m.served, 0);

  it("QP-1: never fails over once the upstream accepted the request (mid-body death)", async () => {
    // The engine received and started the POST; replaying it on the other box
    // would run the same non-idempotent generation twice.
    const fetchMock = installFetch({ [D37]: { chatDiesMidBody: true }, [D131]: {} });
    const res = await send(chatRequest());
    expect(res.statusCode).toBe(502);
    const calls = fetchMock.mock.calls
      .map((call) => String(call[0]))
      .filter((url) => url.endsWith("/v1/chat/completions"));
    expect(calls).toEqual([`${D37}/v1/chat/completions`]);
    expect(servedTotal()).toBe(0);
  });

  it("QP-1: never fails over after the shim's own headers timeout", async () => {
    // The abort means box A is still generating; a replay would burn one of
    // its max_batch_size-5 slots plus a full run on box B.
    process.env.VLLM_SHIM_UPSTREAM_HEADERS_TIMEOUT_MS = "40";
    try {
      const fetchMock = installFetch({ [D37]: { chatHangs: true }, [D131]: {} });
      const res = await send(chatRequest());
      expect(res.statusCode).toBe(502);
      const calls = fetchMock.mock.calls
        .map((call) => String(call[0]))
        .filter((url) => url.endsWith("/v1/chat/completions"));
      expect(calls).toEqual([`${D37}/v1/chat/completions`]);
    } finally {
      delete process.env.VLLM_SHIM_UPSTREAM_HEADERS_TIMEOUT_MS;
    }
  });

  it("QP-2: counts a request as served once, only after delivery", async () => {
    installFetch({ [D37]: {}, [D131]: {} });
    await send(chatRequest("qp2"));
    const stats = poolStats();
    expect(stats.members.reduce((sum, m) => sum + m.served, 0)).toBe(1);
    expect(stats.members.filter((m) => m.served === 1)).toHaveLength(1);
  });

  it("QP-2: a stalled stream that is idle-aborted is not counted as served", async () => {
    process.env.VLLM_SHIM_POOL_STREAM_IDLE_TIMEOUT_MS = "40";
    try {
      installFetch({ [D37]: { sseHangs: true }, [D131]: { sseHangs: true } });
      const res = await send(chatRequest("qp2-idle"));
      expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
      expect(servedTotal()).toBe(0);
    } finally {
      delete process.env.VLLM_SHIM_POOL_STREAM_IDLE_TIMEOUT_MS;
    }
  });

  it("QP-3: refreshing a session makes it most-recently-used (true LRU)", async () => {
    process.env.VLLM_SHIM_POOL_AFFINITY_MAX_ENTRIES = "2";
    try {
      installFetch({ [D37]: {}, [D131]: {} });
      await send(chatRequest("A"));
      await send(chatRequest("B"));
      expect(poolAffinityKeys()).toEqual(["u:A", "u:B"]);

      // Re-using A must move it to the tail, not leave it at the head.
      clearPoolCaches();
      installFetch({ [D37]: { running: 1 }, [D131]: {} });
      await send(chatRequest("A"));
      expect(poolAffinityKeys()).toEqual(["u:B", "u:A"]);

      // Inserting C at the cap evicts B (oldest), never the hot A.
      clearPoolCaches();
      installFetch({ [D37]: {}, [D131]: {} });
      await send(chatRequest("C"));
      expect(poolAffinityKeys()).toEqual(["u:A", "u:C"]);
    } finally {
      delete process.env.VLLM_SHIM_POOL_AFFINITY_MAX_ENTRIES;
    }
  });

  it("QP-4: one probe failure does not evict a member; two consecutive ones do", async () => {
    const dellbox1 = POOL_MEMBERS[0]; // dell2 / 10.0.0.37
    installFetch({ [D37]: { up: false }, [D131]: {} });
    await send(chatRequest("qp4-a"));
    expect(poolMemberDown(dellbox1)).toBe(false);

    clearPoolCaches();
    installFetch({ [D37]: { up: false }, [D131]: {} });
    await send(chatRequest("qp4-b"));
    expect(poolMemberDown(dellbox1)).toBe(true);
  });

  it("QP-4: tries the least recently failed member instead of answering 503", async () => {
    // Round 1: both probes blip once (one strike each) — both still eligible.
    installFetch({ [D37]: { up: false }, [D131]: { up: false } });
    expect((await send(chatRequest("qp4-c"))).statusCode).toBe(200);

    // Round 2: both reach two strikes and leave rotation; the request must
    // still be attempted against the least recently failed box.
    clearPoolCaches();
    installFetch({ [D37]: { up: false }, [D131]: { up: false } });
    const res = await send(chatRequest("qp4-d"));
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
  });

  it("QP-6: aborts a stalled pool stream after the idle timeout", async () => {
    process.env.VLLM_SHIM_POOL_STREAM_IDLE_TIMEOUT_MS = "40";
    try {
      installFetch({ [D37]: { sseHangs: true }, [D131]: { sseHangs: true } });
      // Resolves only because the idle timer cancels the reader; without it
      // the await on reader.read() would hang past the test timeout.
      const res = await send(chatRequest("qp6"));
      expect(res.headers["x-pool-box"]).toBe("10.0.0.37");
      expect(res.output).toContain('data: {"delta":"hi"}');
    } finally {
      delete process.env.VLLM_SHIM_POOL_STREAM_IDLE_TIMEOUT_MS;
    }
  });

  it("QP-7: single-strike first member or hanging probe routes pooled /v1/models to live member", async () => {
    installFetch({ [D37]: { up: false }, [D131]: {} });
    const strikeRes = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: {},
    });
    expect(strikeRes.statusCode).toBe(200);
    expect(strikeRes.headers["x-pool-box"]).toBe("10.0.0.131");

    resetPoolState();
    process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS = "30";
    process.env.VLLM_SHIM_POOL_GAUGE_TIMEOUT_MS = "30";
    try {
      installFetch({ [D37]: { modelsHangs: true }, [D131]: {} });
      const startedAt = Date.now();
      const hangRes = await send({
        originalUrl: "/vllm-shim/qwen/v1/models",
        method: "GET",
        headers: {},
      });
      expect(hangRes.statusCode).toBe(200);
      expect(hangRes.headers["x-pool-box"]).toBe("10.0.0.131");
      expect(Date.now() - startedAt).toBeLessThan(500);
    } finally {
      delete process.env.VLLM_SHIM_POOL_PROBE_TIMEOUT_MS;
      delete process.env.VLLM_SHIM_POOL_GAUGE_TIMEOUT_MS;
    }
  });

  it("QP-8: failed /metrics scrape preserves prior gauge briefly then expires stale counts", async () => {
    vi.useFakeTimers();
    try {
      installFetch({ [D37]: { running: 4, waiting: 2 }, [D131]: { running: 1, waiting: 0 } });
      const first = await send(chatRequest());
      expect(first.headers["x-pool-box"]).toBe("10.0.0.131");

      // Advance past the 1 s gauge TTL (health stays cached for 10 s) so only
      // /metrics is re-scraped and fails; the recent prior reading stays valid.
      vi.advanceTimersByTime(1500);
      installFetch({ [D37]: { up: false, chatFails: false }, [D131]: { running: 1, waiting: 0 } });
      const second = await send(chatRequest());
      expect(second.headers["x-pool-box"]).toBe("10.0.0.131");
      const midStats = poolStats().members.find((m) => m.name === "dell2");
      expect(midStats?.running).toBe(4);
      expect(midStats?.waiting).toBe(2);

      // Advance past the 10 s stale-gauge bound: repeated failed scrapes no
      // longer carry stale 4/2 counts forward forever (health recovers too, stats
      // report null unknown gauges, and routing resets load to 0 vs D131's 1).
      vi.advanceTimersByTime(9000);
      installFetch({ [D37]: { up: false, chatFails: false }, [D131]: { running: 1, waiting: 0 } });
      await send(chatRequest("after-expiry"));
      const expiredStats = poolStats().members.find((m) => m.name === "dell2");
      expect(expiredStats?.running).toBeNull();
      expect(expiredStats?.waiting).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("QP-9: GET /v1/models discovery probes do not inflate pool.served counts", async () => {
    installFetch({ [D37]: {}, [D131]: {} });
    const probeRes = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: {},
    });
    expect(probeRes.statusCode).toBe(200);
    expect(servedTotal()).toBe(0);

    await send(chatRequest("real-chat"));
    expect(servedTotal()).toBe(1);
  });

  it("merges unique live models across up pool members without flapping on load", async () => {
    installFetch({
      [D37]: { models: ["Qwen4-35B-A3B-NVFP4", "gliner"], running: 8 },
      [D131]: { models: ["DeepSeek-V4.1-Flash-1017", "Qwen4-35B-A3B-NVFP4"], running: 0 },
    });
    const first = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: {},
    });
    expect(first.statusCode).toBe(200);
    expect(first.headers["x-pool-box"]).toBe("10.0.0.37,10.0.0.131");
    expect(JSON.parse(first.output)).toEqual({
      object: "list",
      data: [
        { id: "Qwen4-35B-A3B-NVFP4", object: "model" },
        { id: "DeepSeek-V4.1-Flash-1017", object: "model" },
      ],
    });

    // Flipping load between members keeps the exact same merged OpenAI list order.
    installFetch({
      [D37]: { models: ["Qwen4-35B-A3B-NVFP4"], running: 0 },
      [D131]: { models: ["DeepSeek-V4.1-Flash-1017"], running: 8 },
    });
    const second = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: {},
    });
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.output)).toEqual({
      object: "list",
      data: [
        { id: "Qwen4-35B-A3B-NVFP4", object: "model" },
        { id: "DeepSeek-V4.1-Flash-1017", object: "model" },
      ],
    });
  });

  it("returns only the pinned member's /v1/models when x-pool-prefer-member is set", async () => {
    installFetch({
      [D37]: { model: "Qwen4-35B-A3B-NVFP4", running: 0 },
      [D131]: { model: "DeepSeek-V4.1-Flash-1017", running: 5 },
    });
    const pinned = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: { "x-pool-prefer-member": "dell1" },
    });
    expect(pinned.statusCode).toBe(200);
    expect(pinned.headers["x-pool-box"]).toBe("10.0.0.131");
    expect(JSON.parse(pinned.output)).toEqual({
      object: "list",
      data: [{ id: "DeepSeek-V4.1-Flash-1017", object: "model" }],
    });
  });

  it("skips cooled-down pool members on merged /v1/models and returns 502 when all fail", async () => {
    const fetchMock = installFetch({
      [D37]: { model: "Qwen4-35B-A3B-NVFP4" },
      [D131]: { model: "DeepSeek-V4.1-Flash-1017" },
    });
    markPoolMemberDown("dell2");
    const partial = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: {},
    });
    expect(partial.statusCode).toBe(200);
    expect(partial.headers["x-pool-box"]).toBe("10.0.0.131");
    expect(JSON.parse(partial.output)).toEqual({
      object: "list",
      data: [{ id: "DeepSeek-V4.1-Flash-1017", object: "model" }],
    });
    expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith(`${D37}/v1/models`))).toBe(
      false,
    );

    resetPoolState();
    installFetch({ [D37]: { up: false }, [D131]: { up: false } });
    const allDown = await send({
      originalUrl: "/vllm-shim/qwen/v1/models",
      method: "GET",
      headers: {},
    });
    expect(allDown.statusCode).toBe(502);
  });

  it("pins to x-pool-prefer-member when healthy and sets x-pool-fallback when preferred member is down", async () => {
    installFetch({ [D37]: { running: 0 }, [D131]: { running: 4 } });
    const pinned = await send({
      originalUrl: "/vllm-shim/qwen/v1/chat/completions",
      method: "POST",
      headers: { "x-pool-prefer-member": "dell1" },
      body: { model: MODEL, messages: [{ role: "user", content: "pin-test" }] },
    });
    expect(pinned.headers["x-pool-box"]).toBe("10.0.0.131");
    expect(pinned.headers["x-pool-fallback"]).toBeUndefined();

    // Two strikes knock dell1 out of rotation -> request falls back to dell2 with x-pool-fallback=1.
    clearPoolCaches();
    installFetch({ [D37]: { running: 0 }, [D131]: { up: false } });
    await send(chatRequest("strike-1"));
    clearPoolCaches();
    installFetch({ [D37]: { running: 0 }, [D131]: { up: false } });
    const fallback = await send({
      originalUrl: "/vllm-shim/qwen/v1/chat/completions",
      method: "POST",
      headers: { "x-pool-prefer-member": "dell1" },
      body: { model: MODEL, messages: [{ role: "user", content: "pin-fallback" }] },
    });
    expect(fallback.headers["x-pool-box"]).toBe("10.0.0.37");
    expect(fallback.headers["x-pool-fallback"]).toBe("1");

    // Proxy failover when preferred member passes probes but POST /chat fails before response.
    clearPoolCaches();
    installFetch({ [D37]: { running: 0 }, [D131]: { running: 0, chatFails: true } });
    const proxyFailover = await send({
      originalUrl: "/vllm-shim/qwen/v1/chat/completions",
      method: "POST",
      headers: { "x-pool-prefer-member": "dell1" },
      body: { model: MODEL, messages: [{ role: "user", content: "proxy-failover" }] },
    });
    expect(proxyFailover.headers["x-pool-box"]).toBe("10.0.0.37");
    expect(proxyFailover.headers["x-pool-fallback"]).toBe("1");
  });

  it("preserves prior model on warm strike-1 blip and re-probes after the 2s retry TTL", async () => {
    vi.useFakeTimers();
    try {
      installFetch({ [D37]: { running: 0, model: MODEL }, [D131]: { running: 4, model: MODEL } });
      const warm = await selectPoolMember({ body: { model: MODEL } });
      expect(warm.modelsByMember?.dell2).toBe(MODEL);

      // Expire the 10s healthy model TTL and trigger a single transient /v1/models failure on D37.
      vi.advanceTimersByTime(10_001);
      const blipFetch = installFetch({ [D37]: { up: false }, [D131]: { running: 4, model: MODEL } });
      const duringBlip = await selectPoolMember({ body: { model: MODEL } });
      expect(duringBlip.member.name).toBe("dell2");
      expect(duringBlip.modelsByMember?.dell2).toBe(MODEL);
      expect(poolStats().members.find((m) => m.name === "dell2")).toMatchObject({ up: true, model: MODEL });

      // Within the 2s retry TTL, D37 is NOT re-probed again.
      vi.advanceTimersByTime(1_500);
      const callsBefore = blipFetch.mock.calls.filter((c) => String(c[0]).startsWith(`${D37}/v1/models`)).length;
      await selectPoolMember({ body: { model: MODEL } });
      const callsWithinTtl = blipFetch.mock.calls.filter((c) => String(c[0]).startsWith(`${D37}/v1/models`)).length;
      expect(callsWithinTtl).toBe(callsBefore);

      // Past the 2s retry TTL (well before 10s), D37 is re-probed; a second failure marks it down with model=null.
      vi.advanceTimersByTime(600);
      await selectPoolMember({ body: { model: MODEL } });
      expect(poolMemberDown(POOL_MEMBERS[0])).toBe(true);
      expect(poolStats().members.find((m) => m.name === "dell2")).toMatchObject({ up: false, model: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors direct selectPoolMember preferredMember pinning", async () => {
    installFetch({ [D37]: { running: 0 }, [D131]: { running: 2 } });
    const sel = await selectPoolMember({ preferredMember: "dell1", body: { model: "auto" } });
    expect(sel.member.name).toBe("dell1");
    expect(sel.sameBoxFallback).toBe(false);
    expect(sel.preferred).toBe("dell1");
  });
});

describe("buildPoolMembers", () => {
  it("defaults to the unified local pool: gold-spark (10.0.0.141) and dell2 (10.0.0.37)", () => {
    const members = buildPoolMembers(undefined, {});
    expect(members).toHaveLength(2);
    expect(members[0]).toMatchObject({ name: "gold-spark", ip: "10.0.0.141" });
    expect(members[1]).toMatchObject({ name: "dell2", ip: "10.0.0.37" });
  });

  it("loads both members from a two-name spec, dell1 at 10.0.0.131", () => {
    const members = buildPoolMembers("dell2,dell1", {});
    expect(members.map((m) => m.name)).toEqual(["dell2", "dell1"]);
    expect(members[1]).toMatchObject({ name: "dell1", ip: "10.0.0.131" });
  });

  it("trims entries, drops empty ones and skips unknown names", () => {
    const members = buildPoolMembers(" dell2 , , nope ", {});
    expect(members.map((m) => m.name)).toEqual(["dell2"]);
    expect(members[0]).toMatchObject({ name: "dell2", ip: "10.0.0.37" });
  });

  it("includes gold-spark at 10.0.0.141 and dell2 at 10.0.0.37 in order", () => {
    const members = buildPoolMembers("gold-spark,dell2", {});
    expect(members.map((m) => m.ip)).toEqual(["10.0.0.141", "10.0.0.37"]);
  });

  it("includes gold-spark, dell2, and standalone dell1 in order for the 3-member compose default", () => {
    const members = buildPoolMembers("gold-spark,dell2,dell1", {});
    expect(members.map((m) => ({ name: m.name, ip: m.ip }))).toEqual([
      { name: "gold-spark", ip: "10.0.0.141" },
      { name: "dell2", ip: "10.0.0.37" },
      { name: "dell1", ip: "10.0.0.131" },
    ]);
    const compose = readFileSync(new URL("../../../docker-compose.yml", import.meta.url), "utf8");
    expect(compose).toContain("ENABLE_DELL1=${ENABLE_DELL1:-1}");
    expect(compose).toContain("VLLM_SHIM_POOL_MEMBERS=${VLLM_SHIM_POOL_MEMBERS:-gold-spark,dell2,dell1}");
  });
});

describe("dual standalone Qwen4 pool (dell2 + dell1)", () => {
  const QWEN4_MODEL = "Qwen4-35B-A3B-NVFP4";

  it("balances across dell2 and dell1 serving identical Qwen4 via SGLang gauges, passes STREAMING_DISPATCHER on chat, and fails over cleanly", async () => {
    const fetchMock = installFetch({
      [D37]: { model: QWEN4_MODEL, running: 3, waiting: 1, gaugeFamily: "sglang" },
      [D131]: { model: QWEN4_MODEL, running: 0, waiting: 0, gaugeFamily: "sglang" },
    });
    const req: PoolChatRequest = {
      originalUrl: "/vllm-shim/qwen/v1/chat/completions",
      method: "POST",
      headers: {},
      body: { model: QWEN4_MODEL, messages: [{ role: "user", content: "qwen4-check" }] },
    };

    const res = await send(req);
    expect(res.statusCode).toBe(200);
    expect(res.headers["x-pool-box"]).toBe("10.0.0.131");
    expect(res.output).toContain(`served by ${D131}`);

    // Upstream completion fetch gets STREAMING_DISPATCHER; /v1/models and /metrics probes do not.
    const chatCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/v1/chat/completions"));
    expect((chatCall?.[1] as { dispatcher?: unknown } | undefined)?.dispatcher).toBe(STREAMING_DISPATCHER);
    for (const [url, init] of fetchMock.mock.calls) {
      if (String(url).endsWith("/v1/models") || String(url).endsWith("/metrics")) {
        expect((init as { dispatcher?: unknown } | undefined)?.dispatcher).toBeUndefined();
      }
    }

    // Pre-response connect error on dell1 fails over to dell2 serving identical Qwen4.
    clearPoolCaches();
    const failoverMock = installFetch({
      [D37]: { model: QWEN4_MODEL, running: 2, gaugeFamily: "sglang" },
      [D131]: { model: QWEN4_MODEL, running: 0, gaugeFamily: "sglang", chatFails: true },
    });
    const failoverRes = await send({
      ...req,
      body: { model: QWEN4_MODEL, messages: [{ role: "user", content: "qwen4-failover" }] },
    });
    expect(failoverRes.statusCode).toBe(200);
    expect(failoverRes.headers["x-pool-box"]).toBe("10.0.0.37");
    expect(
      failoverMock.mock.calls
        .map(([url]) => String(url))
        .filter((url) => url.endsWith("/v1/chat/completions")),
    ).toEqual([`${D131}/v1/chat/completions`, `${D37}/v1/chat/completions`]);
  });
});
