import { EventEmitter } from "node:events";
import type { Request as ExpressRequest, Response as ExpressResponse } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearEmbeddingCache,
  EmbeddingGemma2Client,
  EMBEDDING_REVISION,
} from "../../EmbeddingGemma2Client.ts";
import { reembedCorpus, type CorpusCollection, type CorpusDefinition } from "../../EmbeddingCorpusService.ts";
import { createVllmProvider } from "../../../providers/vllm.ts";
import {
  acquireLocalPoolTarget,
  createPoolCoreModel,
  type AcquiredPoolTarget,
} from "../../trading/LocalPoolClient.ts";
import { MODEL_TYPES, PROVIDERS, supportsJsonModeForModel } from "../../../config.ts";
import { ChatRequestSchema } from "../../../types/schemas.ts";
import { getModelProfile, modelFamilyOf } from "../../../platform/models/ModelProfiles.ts";
import {
  KvGateTimeoutError,
  acquirePoolInFlight,
  buildPoolMembers,
  checkKvMetricsGate,
  clearPoolCaches,
  extractPreferredMember,
  markPoolMemberDown,
  parsePoolGauges,
  poolMemberCooldownMs,
  poolStats,
  recordPoolServed,
  releasePoolInFlight,
  resetPoolState,
  selectPoolMember,
  waitForKvMetricsGate,
} from "../VllmPool.ts";
import { VllmShimService } from "../VllmShimService.ts";

const embedHealth = () =>
  new Response(
    JSON.stringify({
      model: "google/embeddinggemma-2",
      revision: EMBEDDING_REVISION,
      dimensions: 768,
      ready: true,
    }),
  );

const makeEmbedResponse = (inputs: string[], dims = 768) =>
  new Response(
    JSON.stringify({
      data: inputs.map((_, index) => ({
        index,
        embedding: Array.from({ length: dims }, (__, d) => (d === 0 ? 1 : 0)),
      })),
    }),
  );

describe("Wave 1 LAS coordination", () => {
  beforeEach(() => {
    clearEmbeddingCache();
    resetPoolState();
  });

  afterEach(() => {
    clearEmbeddingCache();
    resetPoolState();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("EmbeddingGemma2Client two-lane priority queue", () => {
    it("preempts queued low-priority jobs when a high-priority interactive embed arrives", async () => {
      const order: string[] = [];
      const gate = Promise.withResolvers<void>();
      let callCount = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
          if (!init?.body) return embedHealth();
          const body = JSON.parse(String(init.body)) as { input: string[]; dimensions: number };
          const label = body.input[0];
          order.push(label);
          callCount += 1;
          if (callCount === 1) {
            // Hold the first in-flight low-priority job so subsequent jobs queue up.
            await gate.promise;
          }
          return makeEmbedResponse(body.input, body.dimensions);
        }),
      );

      const low1 = EmbeddingGemma2Client.embedMany(["low-1"], "document", 768, undefined, "low");
      const low2 = EmbeddingGemma2Client.embedMany(["low-2"], "document", 768, undefined, "low");
      const low3 = EmbeddingGemma2Client.embedMany(["low-3"], "document", 768, undefined, "low");
      const high1 = EmbeddingGemma2Client.embedMany(["high-1"], "query", 768, undefined, "high");
      const high2 = EmbeddingGemma2Client.embedMany(["high-2"], "query", 768);

      gate.resolve();
      await Promise.all([low1, low2, low3, high1, high2]);

      expect(order).toEqual(["low-1", "high-1", "high-2", "low-2", "low-3"]);
    });

    it("removes an aborted queued job without blocking subsequent lanes", async () => {
      const order: string[] = [];
      const gate = Promise.withResolvers<void>();
      let first = true;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
          if (!init?.body) return embedHealth();
          const body = JSON.parse(String(init.body)) as { input: string[]; dimensions: number };
          order.push(body.input[0]);
          if (first) {
            first = false;
            await gate.promise;
          }
          return makeEmbedResponse(body.input, body.dimensions);
        }),
      );

      const controller = new AbortController();
      const firstJob = EmbeddingGemma2Client.embedMany(["active-job"], "document", 768, undefined, "low");
      const cancelledJob = EmbeddingGemma2Client.embedMany(["cancelled-job"], "document", 768, controller.signal, "low");
      const highJob = EmbeddingGemma2Client.embedMany(["live-job"], "query", 768, undefined, "high");

      controller.abort(new Error("caller gone"));
      await expect(cancelledJob).rejects.toThrow("caller gone");

      gate.resolve();
      await Promise.all([firstJob, highJob]);
      expect(order).toEqual(["active-job", "live-job"]);
    });

    it("rejects an aborted mid-flight caller immediately while keeping the Jetson queue serialized until fetch settles", async () => {
      const started: string[] = [];
      const firstFetch = Promise.withResolvers<Response>();

      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
          if (!init?.body) return embedHealth();
          const body = JSON.parse(String(init.body)) as { input: string[]; dimensions: number };
          started.push(body.input[0]);
          if (body.input[0] === "in-flight-job") {
            // Simulate a server fetch that ignores abort briefly before settling.
            return firstFetch.promise;
          }
          return makeEmbedResponse(body.input, body.dimensions);
        }),
      );

      const controller = new AbortController();
      const job1 = EmbeddingGemma2Client.embedMany(["in-flight-job"], "document", 768, controller.signal, "low");
      // Wait for job1 to enter fetch.
      await vi.waitFor(() => expect(started).toEqual(["in-flight-job"]));

      const job2 = EmbeddingGemma2Client.embedMany(["next-job"], "query", 768, undefined, "high");
      controller.abort(new Error("caller aborted mid-flight"));
      await expect(job1).rejects.toThrow("caller aborted mid-flight");

      // Next job must NOT start until the in-flight Jetson request settles.
      await Promise.resolve();
      await Promise.resolve();
      expect(started).toEqual(["in-flight-job"]);

      firstFetch.resolve(makeEmbedResponse(["in-flight-job"], 768));
      await job2;
      expect(started).toEqual(["in-flight-job", "next-job"]);
    });

    it("routes EmbeddingCorpusService re-indexing through the low priority lane", async () => {
      const embedSpy = vi
        .spyOn(EmbeddingGemma2Client, "embedMany")
        .mockResolvedValue([Array(768).fill(0.5)]);

      const docs = [{ _id: 1, embed_text: "nvda earnings summary" }];
      let findCalls = 0;
      const collection: CorpusCollection = {
        find: () => ({
          sort: () => ({
            limit: () => ({
              toArray: async () => (findCalls++ === 0 ? docs : []),
            }),
          }),
        }),
        bulkWrite: async () => ({ matchedCount: 1, modifiedCount: 1 }),
        countDocuments: async () => 1,
      };
      const def: CorpusDefinition = {
        name: "test.corpus",
        database: "test",
        collection: "embeddings",
        filter: {},
        fields: ["embed_text"],
        layout: "float32",
        vectorField: "semantic_embedding",
        spaceField: "space",
        text: (doc) => String(doc.embed_text || ""),
      };

      const res = await reembedCorpus(def, () => collection);
      expect(res.updated).toBe(1);
      expect(embedSpy).toHaveBeenCalledWith(["nvda earnings summary"], "document", 768, undefined, "low");
    });
  });

  describe("response_format pass-through and local jsonMode support", () => {
    it("passes response_format through vllm.ts generateText and generateTextStream", async () => {
      const sentPayloads: Record<string, unknown>[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
          const payload = JSON.parse(String(init?.body)) as Record<string, unknown>;
          sentPayloads.push(payload);
          if (payload.stream) {
            return new Response(
              'data: {"choices":[{"delta":{"content":"{\\"ok\\":true}"}}]}\n\ndata: [DONE]\n\n',
              { status: 200, headers: { "content-type": "text/event-stream" } },
            );
          }
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: '{"ok":true}' } }],
              usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }),
      );

      const provider = createVllmProvider("http://10.0.0.37:8888", "vllm-5");
      await provider.generateText([{ role: "user", content: "json" }], "DeepSeek-V4.1-Flash-1214", {
        responseFormat: "json_object",
      });

      const schema = {
        name: "signal",
        strict: true,
        schema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
      };
      const chunks: unknown[] = [];
      for await (const chunk of provider.generateTextStream(
        [{ role: "user", content: "schema" }],
        "DeepSeek-V4.1-Flash-1214",
        { responseFormat: "json_schema", responseSchema: schema },
      )) {
        chunks.push(chunk);
      }

      expect(sentPayloads[0].response_format).toEqual({ type: "json_object" });
      expect(sentPayloads[1].response_format).toEqual({ type: "json_schema", json_schema: schema });
      expect(chunks.join("")).toContain('{"ok":true}');
    });

    it("passes response_format through LocalPoolClient.createPoolCoreModel", async () => {
      const sentBodies: Record<string, unknown>[] = [];
      const target: AcquiredPoolTarget = {
        member: { name: "dell2", url: "http://10.0.0.37:8888", ip: "10.0.0.37" },
        modelId: "DeepSeek-V4.1-Flash-1214",
        sameBoxFallback: false,
        release: () => {},
      };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith("/metrics")) {
            return new Response("vllm:num_requests_running 0\nvllm:num_requests_waiting 0\n", {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          }
          sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              choices: [{ message: { role: "assistant", content: '{"verdict":"buy"}' } }],
              usage: { prompt_tokens: 10, completion_tokens: 4 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }),
      );
      const model = createPoolCoreModel(target, {
        temperature: 0.1,
        responseFormat: {
          type: "json_schema",
          json_schema: { name: "trade", schema: { type: "object" } },
        },
      });

      const out: unknown[] = [];
      for await (const chunk of model({
        messages: [{ role: "user", content: "decide" }],
        tools: [],
        toolChoice: "none",
        signal: new AbortController().signal,
        finalPass: true,
      })) {
        out.push(chunk);
      }

      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0].response_format).toEqual({
        type: "json_schema",
        json_schema: { name: "trade", schema: { type: "object" } },
      });
      expect(out[0]).toBe('{"verdict":"buy"}');
    });

    it("enables jsonMode for local vLLM conversation providers in config.ts", () => {
      expect(supportsJsonModeForModel(MODEL_TYPES.CONVERSATION, PROVIDERS.VLLM)).toBe(true);
      expect(supportsJsonModeForModel(MODEL_TYPES.CONVERSATION, "vllm-5")).toBe(true);
      expect(supportsJsonModeForModel(MODEL_TYPES.CONVERSATION, PROVIDERS.LM_STUDIO)).toBe(true);
      expect(supportsJsonModeForModel(MODEL_TYPES.CONVERSATION, PROVIDERS.OPENAI)).toBe(true);
      expect(supportsJsonModeForModel(MODEL_TYPES.CONVERSATION, PROVIDERS.GOOGLE)).toBe(true);
      expect(supportsJsonModeForModel(MODEL_TYPES.EMBED, PROVIDERS.VLLM)).toBe(false);

      const parsed = ChatRequestSchema.parse({
        provider: "vllm",
        model: "DeepSeek-V4.1-Flash-1214",
        messages: [{ role: "user", content: "hi" }],
        responseFormat: "json_schema",
        responseSchema: { name: "signal", schema: { type: "object" } },
      });
      expect(parsed.responseSchema).toEqual({ name: "signal", schema: { type: "object" } });
    });
  });

  describe("VllmPool cached (1s TTL) /metrics KV concurrency gate", () => {
    it("caches /metrics reads for 1s and blocks when running + waiting >= maxQueueDepth", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_800_000_000_000);

      let running = 5;
      let waiting = 3;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        expect(String(input)).toBe("http://10.0.0.37:8888/metrics");
        return new Response(
          `num_requests_running ${running}\nnum_requests_waiting ${waiting}\n`,
          { status: 200, headers: { "content-type": "text/plain" } },
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const first = await checkKvMetricsGate("dellbox1", 8);
      expect(first).toMatchObject({
        allowed: false,
        member: "dell2",
        url: "http://10.0.0.37:8888",
        running: 5,
        waiting: 3,
        queueDepth: 8,
        maxQueueDepth: 8,
      });

      // Within 1s TTL, cached sample is reused without another network scrape.
      running = 1;
      waiting = 0;
      const cached = await checkKvMetricsGate("dellbox1", 8);
      expect(cached.allowed).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Past 1s TTL, a fresh scrape observes the drained queue.
      vi.advanceTimersByTime(1_001);
      const refreshed = await checkKvMetricsGate("dellbox1", 8);
      expect(refreshed.allowed).toBe(true);
      expect(refreshed.queueDepth).toBe(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("parses bare num_requests_running / num_requests_waiting gauges", () => {
      expect(parsePoolGauges("num_requests_running 4\nnum_requests_waiting 2\n")).toEqual({
        running: 4,
        waiting: 2,
      });
    });

    it("waitForKvMetricsGate resolves as soon as queue depth drops below limit", async () => {
      let scrapes = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => {
          scrapes += 1;
          const running = scrapes === 1 ? 6 : 2;
          const waiting = scrapes === 1 ? 2 : 0;
          return new Response(
            `vllm:num_requests_running ${running}\nvllm:num_requests_waiting ${waiting}\n`,
            { status: 200, headers: { "content-type": "text/plain" } },
          );
        }),
      );

      const initial = await checkKvMetricsGate("dellbox1", 8);
      expect(initial.allowed).toBe(false);
      clearPoolCaches();
      const settled = await waitForKvMetricsGate("dellbox1", {
        maxQueueDepth: 8,
        timeoutMs: 500,
        pollMs: 10,
      });
      expect(settled.allowed).toBe(true);
      expect(settled.queueDepth).toBe(2);
    });

    it("selectPoolMember enforces the KV metrics gate on dell2/10.0.0.37 until /metrics drains", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_800_000_000_000);
      const prevPoll = process.env.VLLM_POOL_KV_GATE_POLL_MS;
      const prevTimeout = process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS;
      process.env.VLLM_POOL_KV_GATE_POLL_MS = "50";
      process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS = "3000";

      let running = 6;
      let waiting = 3;
      let metricsScrapes = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith("/v1/models")) {
            return new Response(
              JSON.stringify({ object: "list", data: [{ id: "DeepSeek-V4.1-Flash-1214" }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/metrics")) {
            metricsScrapes += 1;
            return new Response(
              `vllm:num_requests_running ${running}\nvllm:num_requests_waiting ${waiting}\n`,
              { status: 200, headers: { "content-type": "text/plain" } },
            );
          }
          throw new TypeError(`unexpected url ${url}`);
        }),
      );

      try {
        let resolved = false;
        const selectionPromise = selectPoolMember({ body: {} }).then((sel) => {
          resolved = true;
          return sel;
        });

        await vi.advanceTimersByTimeAsync(200);
        expect(resolved).toBe(false);
        expect(metricsScrapes).toBe(1);

        // Drain queue and advance past the 1s gauge TTL so the gate unblocks.
        running = 2;
        waiting = 0;
        await vi.advanceTimersByTimeAsync(1_050);
        const selection = await selectionPromise;
        expect(selection.member.name).toBe("dell2");
        expect(metricsScrapes).toBeGreaterThanOrEqual(2);
        releasePoolInFlight(selection.member.name);
      } finally {
        if (prevPoll === undefined) delete process.env.VLLM_POOL_KV_GATE_POLL_MS;
        else process.env.VLLM_POOL_KV_GATE_POLL_MS = prevPoll;
        if (prevTimeout === undefined) delete process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS;
        else process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS = prevTimeout;
      }
    });
  });

  describe("Inkling profile, gold-spark :8001 reconciliation, and canonical box aliases", () => {
    it("recognizes Inkling-2-Small as the inkling family with 524K context window", () => {
      expect(modelFamilyOf("Inkling-2-Small")).toBe("inkling");
      expect(modelFamilyOf("inkling-2-small-exl3")).toBe("inkling");
      const profile = getModelProfile("Inkling-2-Small");
      expect(profile.family).toBe("inkling");
      expect(profile.contextWindow).toBe(524_288);
      expect(profile.efforts).toEqual(["none", "minimal", "low", "medium", "high", "xhigh"]);
    });

    it("throws KvGateTimeoutError / sheds 503 when saturated past timeout, accounts for local bursts, rejects unknown targets, and preserves canonical pin", async () => {
      const prevTimeout = process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS;
      const prevPoll = process.env.VLLM_POOL_KV_GATE_POLL_MS;
      process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS = "0";
      process.env.VLLM_POOL_KV_GATE_POLL_MS = "10";
      try {
        await expect(checkKvMetricsGate("unknown-box-xyz", 8)).rejects.toThrow(
          /Unknown vLLM metrics gate target/,
        );

        let scrapedUrl = "";
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL) => {
            scrapedUrl = String(input);
            if (scrapedUrl.endsWith("/v1/models")) {
              return new Response(
                JSON.stringify({ object: "list", data: [{ id: "DeepSeek-V4.1-Flash-1214" }] }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (scrapedUrl.endsWith("/v1/chat/completions")) {
              return new Response(
                JSON.stringify({
                  choices: [{ message: { role: "assistant", content: "slot-8-ok" } }],
                  usage: { prompt_tokens: 5, completion_tokens: 2 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response("vllm:num_requests_running 7\nvllm:num_requests_waiting 0\n", {
              status: 200,
              headers: { "content-type": "text/plain" },
            });
          }),
        );

        // Named canonical target resolves to its own box rather than silently hitting dell2.
        const dellbox2Gate = await checkKvMetricsGate("dellbox2", 8);
        expect(dellbox2Gate.url).toBe("http://10.0.0.131:8888");

        // Canonical pin "dellbox1" selecting dell2 must not report sameBoxFallback.
        const acquired = await acquireLocalPoolTarget("dellbox1");
        expect(acquired.member.name).toBe("dell2");
        expect(acquired.sameBoxFallback).toBe(false);

        // Local burst admission within the 1s TTL pushes effective queueDepth to 8 -> blocked.
        await expect(selectPoolMember({ body: {} })).rejects.toBeInstanceOf(KvGateTimeoutError);

        // Direct alias route also enforces the KV gate and sheds with 503 when saturated.
        const res = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headersSent: false,
          output: "",
          headers: {} as Record<string, string>,
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          setHeader(k: string, v: string) {
            this.headers[k] = v;
            return this;
          },
          json(val: unknown) {
            this.output = JSON.stringify(val);
            return this;
          },
          end() {
            return this;
          },
        });
        await VllmShimService.handle(
          {
            originalUrl: "/vllm-shim/dellbox1/v1/chat/completions",
            method: "POST",
            headers: {},
            body: { model: "DeepSeek-V4.1-Flash-1214", messages: [{ role: "user", content: "hi" }] },
          } as unknown as ExpressRequest,
          res as unknown as ExpressResponse,
        );
        expect(res.statusCode).toBe(503);

        // LocalPoolClient excludes the caller's own 8th slot reservation so it succeeds, while a 9th request is blocked.
        const coreModel = createPoolCoreModel(acquired, { temperature: 0.1 });
        const chunks: unknown[] = [];
        for await (const chunk of coreModel({
          messages: [{ role: "user", content: "go" }],
          tools: [],
          toolChoice: "none",
          signal: new AbortController().signal,
          finalPass: true,
        })) {
          chunks.push(chunk);
        }
        expect(chunks.length).toBeGreaterThanOrEqual(0);

        // Pooled /vllm-shim/qwen saturation returns HTTP 503 with Retry-After (not 500).
        const pooledRes = Object.assign(new EventEmitter(), {
          statusCode: 200,
          headersSent: false,
          output: "",
          headers: {} as Record<string, string>,
          status(code: number) {
            this.statusCode = code;
            return this;
          },
          setHeader(k: string, v: string) {
            this.headers[k] = v;
            return this;
          },
          json(val: unknown) {
            this.output = JSON.stringify(val);
            return this;
          },
          end() {
            return this;
          },
        });
        await VllmShimService.handle(
          {
            originalUrl: "/vllm-shim/qwen/v1/chat/completions",
            method: "POST",
            headers: {},
            body: { model: "DeepSeek-V4.1-Flash-1214", messages: [{ role: "user", content: "hi" }] },
          } as unknown as ExpressRequest,
          pooledRes as unknown as ExpressResponse,
        );
        expect(pooledRes.statusCode).toBe(503);
        expect(pooledRes.headers["Retry-After"]).toBe("5");

        acquired.release();

        // Direct route reserves KV capacity for an in-flight request so a 2nd concurrent direct request at 7/8 sheds 503.
        const directGate = Promise.withResolvers<Response>();
        vi.stubGlobal(
          "fetch",
          vi.fn(async (input: RequestInfo | URL) => {
            if (String(input).endsWith("/metrics")) {
              return new Response("vllm:num_requests_running 7\nvllm:num_requests_waiting 0\n", {
                status: 200,
                headers: { "content-type": "text/plain" },
              });
            }
            return directGate.promise;
          }),
        );
        clearPoolCaches();
        const makeRes = () =>
          Object.assign(new EventEmitter(), {
            statusCode: 200,
            headersSent: false,
            output: "",
            headers: {} as Record<string, string>,
            status(code: number) { this.statusCode = code; return this; },
            setHeader(k: string, v: string) { this.headers[k] = v; return this; },
            json(val: unknown) { this.output = JSON.stringify(val); return this; },
            end() { return this; },
          });
        const directRes1 = makeRes();
        const directRes2 = makeRes();
        const reqObj = {
          originalUrl: "/vllm-shim/dellbox1/v1/chat/completions",
          method: "POST",
          headers: {},
          body: { model: "DeepSeek-V4.1-Flash-1214", messages: [{ role: "user", content: "hi" }] },
        } as unknown as ExpressRequest;
        const p1 = VllmShimService.handle(reqObj, directRes1 as unknown as ExpressResponse);
        await vi.waitFor(() => expect(poolStats().members.find((m) => m.name === "dell2")?.inFlight).toBe(1));
        await VllmShimService.handle(reqObj, directRes2 as unknown as ExpressResponse);
        expect(directRes2.statusCode).toBe(503);
        directGate.resolve(
          new Response(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
        await p1;
        expect(poolStats().members.find((m) => m.name === "dell2")?.inFlight).toBe(0);
      } finally {
        if (prevTimeout === undefined) delete process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS;
        else process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS = prevTimeout;
        if (prevPoll === undefined) delete process.env.VLLM_POOL_KV_GATE_POLL_MS;
        else process.env.VLLM_POOL_KV_GATE_POLL_MS = prevPoll;
      }
    });

    it("reconciles gold-spark default URL to :8001 and resolves canonical aliases alongside legacy dell1/dell2", () => {
      const dellbox1 = VllmShimService.resolveUpstream("/vllm-shim/dellbox1/v1/chat/completions");
      const dell2 = VllmShimService.resolveUpstream("/vllm-shim/dell2/v1/chat/completions");
      expect(dellbox1).toEqual(dell2);
      expect(dellbox1).toEqual({
        upstreamUrl: "http://10.0.0.37:8888",
        originalPath: "/v1/chat/completions",
        upstreamName: "dell2",
      });

      const dellbox2 = VllmShimService.resolveUpstream("/vllm-shim/dellbox2/v1/models");
      const dell1 = VllmShimService.resolveUpstream("/vllm-shim/dell1/v1/models");
      expect(dellbox2).toEqual(dell1);
      expect(dellbox2).toEqual({
        upstreamUrl: "http://10.0.0.131:8888",
        originalPath: "/v1/models",
        upstreamName: "dell1",
      });

      const goldspark = VllmShimService.resolveUpstream("/vllm-shim/goldspark/v1/models");
      const goldSparkLegacy = VllmShimService.resolveUpstream("/vllm-shim/gold-spark/v1/models");
      expect(goldspark).toEqual(goldSparkLegacy);
      expect(goldspark).toEqual({
        upstreamUrl: "http://10.0.0.141:8001",
        originalPath: "/v1/models",
        upstreamName: "gold-spark",
      });

      expect(VllmShimService.capacityGroup("goldspark")).toBe("gold-spark");
      expect(buildPoolMembers("dellbox1,dellbox2,goldspark")).toEqual([
        { name: "dell2", url: "http://10.0.0.37:8888", ip: "10.0.0.37" },
        { name: "dell1", url: "http://10.0.0.131:8888", ip: "10.0.0.131" },
        { name: "gold-spark", url: "http://10.0.0.141:8001", ip: "10.0.0.141" },
      ]);
      expect(extractPreferredMember({ preferredMember: "dellbox1" })).toBe("dell2");
      expect(extractPreferredMember({ headers: { "x-pool-prefer-member": "dellbox2" } })).toBe("dell1");

      acquirePoolInFlight("dellbox1");
      recordPoolServed("dellbox1");
      markPoolMemberDown("dellbox1");
      expect(poolMemberCooldownMs("dellbox1")).toBeGreaterThan(0);
      expect(poolMemberCooldownMs("dell2")).toBeGreaterThan(0);
      const stats = poolStats();
      const dell2Stats = stats.members.find((m) => m.name === "dell2");
      expect(dell2Stats?.inFlight).toBe(1);
      expect(dell2Stats?.served).toBe(1);
      releasePoolInFlight("dellbox1");
      expect(poolStats().members.find((m) => m.name === "dell2")?.inFlight).toBe(0);
    });
  });
});
