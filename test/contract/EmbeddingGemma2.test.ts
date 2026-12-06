import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  clearEmbeddingCache,
  EmbeddingGemma2Client,
  EMBEDDING_REVISION,
  embeddingChunks,
  embeddingSpace,
  MAX_BATCH_BYTES,
  MAX_BATCH_CHUNKS,
  parseRetryAfterSeconds,
} from "../../src/services/EmbeddingGemma2Client.ts";
import { compatibleVector } from "../../src/services/SemanticEmbedding.ts";

beforeEach(() => clearEmbeddingCache());
afterEach(() => {
  clearEmbeddingCache();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const health = () => new Response(JSON.stringify({ model: "google/embeddinggemma-2", revision: EMBEDDING_REVISION, dimensions: 768, ready: true }));
describe("shared EmbeddingGemma 2 contract", () => {
  it("chunks multibyte text without losing content", () => {
    const text = "記憶🚀".repeat(1000);
    const chunks = embeddingChunks(text);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every(chunk => Buffer.byteLength(chunk) <= 1800)).toBe(true);
  });
  it("preserves batch order and selects retrieval prefixes on the server", async () => {
    const requests: Record<string, any>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      const body = JSON.parse(init.body); requests.push(body);
      return new Response(JSON.stringify({ data: body.input.map((_text: string, i: number) => ({ index: i, embedding: Array.from({ length: body.dimensions }, (_, d) => d === i ? 1 : 0) })).reverse() }));
    }));
    const results = await EmbeddingGemma2Client.embedMany(["first", "second"], "RETRIEVAL_DOCUMENT");
    expect(results[0][0]).toBe(1); expect(results[1][1]).toBe(1);
    expect(requests[0]).toMatchObject({ model: "embeddinggemma-2", input_type: "document", dimensions: 768, encoding_format: "float" });
    await EmbeddingGemma2Client.generate("search", "RETRIEVAL_QUERY", 256);
    expect(requests[1]).toMatchObject({ input_type: "query", dimensions: 256 });
  });
  it("defaults generate() task to document when omitted or undefined", async () => {
    const requests: Record<string, any>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      const body = JSON.parse(init.body); requests.push(body);
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: Array(body.dimensions).fill(1) }] }));
    }));
    await EmbeddingGemma2Client.generate("default-task-omitted");
    await EmbeddingGemma2Client.generate("default-task-undefined", undefined);
    expect(requests).toHaveLength(2);
    expect(requests[0].input_type).toBe("document");
    expect(requests[1].input_type).toBe("document");
  });
  it("deduplicates identical chunks within embedMany() and fans results back out with duplicate weighting", async () => {
    const sentInputs: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      const body = JSON.parse(init.body);
      sentInputs.push(body.input);
      const vectorFor = (text: string) => {
        const vec = Array<number>(body.dimensions).fill(0);
        if (text.startsWith("A")) vec[0] = 1;
        else if (text.startsWith("B")) vec[1] = 1;
        else vec[2] = 1;
        return vec;
      };
      return new Response(JSON.stringify({
        data: body.input.map((text: string, index: number) => ({ index, embedding: vectorFor(text) })),
      }));
    }));
    const chunkA = "A".repeat(1800);
    const chunkB = "B".repeat(1800);
    const results = await EmbeddingGemma2Client.embedMany([
      "A-dup",
      "B-uniq",
      "A-dup",
      `${chunkA}${chunkA}${chunkB}`,
      "A-dup",
    ]);
    expect(results).toHaveLength(5);
    expect(sentInputs).toEqual([["A-dup", "B-uniq", chunkA, chunkB]]);
    expect(results[0]).toEqual(results[2]);
    expect(results[0]).toEqual(results[4]);
    expect(results[0][0]).toBeCloseTo(1, 6);
    expect(results[1][1]).toBeCloseTo(1, 6);
    // [chunkA, chunkA, chunkB] -> sum = (2, 1, 0...) -> normalized (2/sqrt(5), 1/sqrt(5), 0...)
    expect(results[3][0]).toBeCloseTo(2 / Math.sqrt(5), 6);
    expect(results[3][1]).toBeCloseTo(1 / Math.sqrt(5), 6);
  });
  it("caches chunk vectors in a bounded LRU with 5-minute TTL keyed by normalized task, dims and text", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const inference = vi.fn(async (body: { input: string[]; dimensions: number }) =>
      new Response(JSON.stringify({
        data: body.input.map((_text, index) => ({
          index,
          embedding: Array.from({ length: body.dimensions }, (_, d) => (d === 0 ? 1 : 0)),
        })),
      })),
    );
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      return inference(JSON.parse(init.body));
    }));

    // RETRIEVAL_DOCUMENT and "document" normalize to the same task key -> cache hit.
    await EmbeddingGemma2Client.embedMany(["cached-alpha"], "RETRIEVAL_DOCUMENT", 768);
    await EmbeddingGemma2Client.embedMany(["cached-alpha"], "document", 768);
    expect(inference).toHaveBeenCalledTimes(1);

    // Different task or dimensions misses the cache.
    await EmbeddingGemma2Client.embedMany(["cached-alpha"], "query", 768);
    await EmbeddingGemma2Client.embedMany(["cached-alpha"], "document", 256);
    expect(inference).toHaveBeenCalledTimes(3);

    // After 5-minute TTL expires, the cached entry is recomputed.
    vi.advanceTimersByTime(5 * 60_000 + 1);
    await EmbeddingGemma2Client.embedMany(["cached-alpha"], "document", 768);
    expect(inference).toHaveBeenCalledTimes(4);

    // Bounded LRU evicts the oldest entry past 512 entries while keeping touched hot entries.
    clearEmbeddingCache();
    inference.mockClear();
    await EmbeddingGemma2Client.embedMany(["hot-entry"], "document", 768);
    await EmbeddingGemma2Client.embedMany(["cold-entry"], "document", 768);
    // Touch hot-entry so cold-entry becomes the LRU head.
    await EmbeddingGemma2Client.embedMany(["hot-entry"], "document", 768);
    const filler = Array.from({ length: 511 }, (_, i) => `filler-${i}`);
    await EmbeddingGemma2Client.embedMany(filler, "document", 768);
    const callsBeforeProbe = inference.mock.calls.length;
    await EmbeddingGemma2Client.embedMany(["hot-entry"], "document", 768);
    expect(inference).toHaveBeenCalledTimes(callsBeforeProbe);
    await EmbeddingGemma2Client.embedMany(["cold-entry"], "document", 768);
    expect(inference).toHaveBeenCalledTimes(callsBeforeProbe + 1);
  });
  it("never retries quarantine (503) or 400 refusals and recovers its queue for a later request", async () => {
    const inference = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(new Response("", { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ index: 0, embedding: Array(768).fill(1) }] })));
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.body ? inference() : health()));
    await expect(EmbeddingGemma2Client.generate("first", "document")).rejects.toMatchObject({ statusCode: 503 });
    expect(inference).toHaveBeenCalledTimes(1);
    await expect(EmbeddingGemma2Client.generate("bad-token-len", "document")).rejects.toMatchObject({ statusCode: 400 });
    expect(inference).toHaveBeenCalledTimes(2);
    expect((await EmbeddingGemma2Client.generate("next", "document")).embedding).toHaveLength(768);
  });
  it("parses RFC 9110 HTTP-date Retry-After on 429 and retries once on transient 502/504/network errors", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    vi.setSystemTime(now);

    expect(parseRetryAfterSeconds(null, now)).toBe(1);
    expect(parseRetryAfterSeconds("2.5", now)).toBe(2.5);
    expect(parseRetryAfterSeconds("-1", now)).toBeNull();
    expect(parseRetryAfterSeconds("11", now)).toBeNull();
    expect(parseRetryAfterSeconds(new Date(now + 2000).toUTCString(), now)).toBe(2);
    expect(parseRetryAfterSeconds(new Date(now - 2000).toUTCString(), now)).toBe(0);
    expect(parseRetryAfterSeconds(new Date(now + 15_000).toUTCString(), now)).toBeNull();
    expect(parseRetryAfterSeconds("not-a-date", now)).toBeNull();

    const okResponse = () => new Response(JSON.stringify({ data: [{ index: 0, embedding: Array(768).fill(1) }] }));

    // 429 with HTTP-date Retry-After (+2s) succeeds on retry.
    const rateLimited = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": new Date(now + 2000).toUTCString() } }))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.body ? rateLimited() : health()));
    const p429 = EmbeddingGemma2Client.generate("retry-date", "document");
    await vi.advanceTimersByTimeAsync(2000);
    expect((await p429).embedding).toHaveLength(768);
    expect(rateLimited).toHaveBeenCalledTimes(2);

    // 429 with HTTP-date > 10s fails fast.
    const tooFar = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 429, headers: { "Retry-After": new Date(now + 30_000).toUTCString() } }));
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.body ? tooFar() : health()));
    await expect(EmbeddingGemma2Client.generate("retry-too-far", "document")).rejects.toMatchObject({ statusCode: 429 });
    expect(tooFar).toHaveBeenCalledTimes(1);

    // Transient 502 retries once after 250ms and succeeds.
    const flaky502 = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 502 }))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.body ? flaky502() : health()));
    const p502 = EmbeddingGemma2Client.generate("retry-502", "document");
    await vi.advanceTimersByTimeAsync(250);
    expect((await p502).embedding).toHaveLength(768);
    expect(flaky502).toHaveBeenCalledTimes(2);

    // Repeated 504 only retries once (2 total attempts) then throws 504.
    const double504 = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 504 }))
      .mockResolvedValueOnce(new Response("", { status: 504 }));
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.body ? double504() : health()));
    const p504 = EmbeddingGemma2Client.generate("fail-504", "document").catch(err => err);
    await vi.advanceTimersByTimeAsync(250);
    expect(await p504).toMatchObject({ statusCode: 504 });
    expect(double504).toHaveBeenCalledTimes(2);

    // Transient network error retries once after 250ms and succeeds.
    const flakyNet = vi.fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => init?.body ? flakyNet() : health()));
    const pNet = EmbeddingGemma2Client.generate("retry-net", "document");
    await vi.advanceTimersByTimeAsync(250);
    expect((await pNet).embedding).toHaveLength(768);
    expect(flakyNet).toHaveBeenCalledTimes(2);
  });
  it("limits the item count (8) and aggregate bytes (7000) to match Jetson server caps", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      const body = JSON.parse(init.body);
      sizes.push(body.input.length);
      expect(body.input.length).toBeLessThanOrEqual(8);
      expect(body.input.length).toBeLessThanOrEqual(MAX_BATCH_CHUNKS);
      expect(body.input.reduce((sum: number, text: string) => sum + Buffer.byteLength(text), 0)).toBeLessThanOrEqual(7_000);
      expect(body.input.reduce((sum: number, text: string) => sum + Buffer.byteLength(text), 0)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      return new Response(JSON.stringify({ data: body.input.map((_text: string, index: number) => ({ index, embedding: Array(768).fill(1) })) }));
    }));
    // 11 distinct 1600-byte strings -> 4 * 1600 = 6400 <= 7000 bytes per batch: [4, 4, 3].
    const byteBound = Array.from({ length: 11 }, (_, i) => `${String(i).padStart(2, "0")}${"a".repeat(1598)}`);
    expect(await EmbeddingGemma2Client.embedMany(byteBound)).toHaveLength(11);
    expect(sizes).toEqual([4, 4, 3]);

    // 19 distinct short strings -> capped at 8 chunks per batch (Jetson batch_limit_exceeded): [8, 8, 3].
    sizes.length = 0;
    const countBound = Array.from({ length: 19 }, (_, i) => `short-doc-${i}`);
    expect(await EmbeddingGemma2Client.embedMany(countBound)).toHaveLength(19);
    expect(sizes).toEqual([8, 8, 3]);
  });
  it("rejects wrong dimensions", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => !init?.body ? health() : new Response(JSON.stringify({ data: [{ index: 0, embedding: [1] }] }))));
    await expect(EmbeddingGemma2Client.generate("text")).rejects.toMatchObject({ statusCode: 502 });
    await expect(EmbeddingGemma2Client.generate("text", "document", 10)).rejects.toMatchObject({ statusCode: 400 });
  });
  it("excludes same-size legacy and mismatched model spaces", () => {
    expect(compatibleVector({ vector: [1], space: "old-model" }, embeddingSpace())).toBeNull();
    expect(compatibleVector([1], embeddingSpace())).toBeNull();
    expect(compatibleVector({ vector: [1], space: embeddingSpace() }, embeddingSpace())).toBeNull();
    const vector = Array(768).fill(1);
    expect(compatibleVector({ vector, space: embeddingSpace() }, embeddingSpace())).toEqual(vector);
  });
  it("skips unstarted micro-batches when caller aborts mid-batch and keeps the queue healthy for subsequent callers", async () => {
    const controller = new AbortController();
    const sentBatches: string[][] = [];
    const observedSignals: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      const body = JSON.parse(String(init.body));
      sentBatches.push(body.input);
      observedSignals.push(init.signal);
      if (sentBatches.length === 1) {
        // Caller disconnects while the first micro-batch is finishing.
        controller.abort();
        expect(init.signal?.aborted).toBe(true);
      }
      return new Response(JSON.stringify({
        data: body.input.map((_text: string, index: number) => ({ index, embedding: Array(768).fill(1) })),
      }));
    }));

    // 19 distinct short texts pack into 3 micro-batches [8, 8, 3].
    const docs = Array.from({ length: 19 }, (_, i) => `abort-mid-${i}`);
    const abortedJob = EmbeddingGemma2Client.embedMany(docs, "document", 768, controller.signal);
    const nextJob = EmbeddingGemma2Client.embedMany(["survivor-doc"], "document", 768);

    await expect(abortedJob).rejects.toMatchObject({ name: "AbortError" });
    const survivor = await nextJob;
    expect(survivor).toHaveLength(1);
    expect(survivor[0]).toHaveLength(768);
    // Only batch 1 of the aborted request and the survivor request were ever sent (batches 2 & 3 skipped).
    expect(sentBatches.map(batch => batch.length)).toEqual([8, 1]);
    expect(sentBatches[1]).toEqual(["survivor-doc"]);
    expect(observedSignals[0]?.aborted).toBe(true);
    expect(observedSignals[1]?.aborted).toBe(false);
  });
  it("rejects pre-aborted and queued-then-aborted callers with zero upstream fetches and leaves queued neighbors intact", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(EmbeddingGemma2Client.embedMany(["never-sent"], "document", 768, preAborted.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Hold job A open while job B is queued and aborted, followed by job C.
    const gateA = Promise.withResolvers<void>();
    const sentInputs: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
      if (!init?.body) return health();
      const body = JSON.parse(String(init.body));
      sentInputs.push(body.input);
      if (body.input[0] === "job-a") await gateA.promise;
      return new Response(JSON.stringify({
        data: body.input.map((_text: string, index: number) => ({ index, embedding: Array(768).fill(1) })),
      }));
    }));

    const controllerB = new AbortController();
    const jobA = EmbeddingGemma2Client.embedMany(["job-a"]);
    const jobB = EmbeddingGemma2Client.embedMany(["job-b-1", "job-b-2"], "document", 768, controllerB.signal);
    const jobC = EmbeddingGemma2Client.embedMany(["job-c"]);

    controllerB.abort();
    // Rejects promptly without waiting for job A to finish.
    await expect(jobB).rejects.toMatchObject({ name: "AbortError" });

    gateA.resolve();
    expect(await jobA).toHaveLength(1);
    expect(await jobC).toHaveLength(1);
    expect(sentInputs).toEqual([["job-a"], ["job-c"]]);
  });
  it("cancels 429 retry backoff immediately when caller aborts", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const attempts = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (!init?.body) return health();
      const body = JSON.parse(String(init.body));
      if (body.input[0] === "backoff-abort") {
        return new Response("", { status: 429, headers: { "Retry-After": "9" } });
      }
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: Array(768).fill(1) }] }));
    });
    vi.stubGlobal("fetch", attempts);

    const pAbort = EmbeddingGemma2Client.embedMany(["backoff-abort"], "document", 768, controller.signal);
    const pNext = EmbeddingGemma2Client.embedMany(["after-backoff-abort"]);
    await vi.waitFor(() => {
      const postCalls = attempts.mock.calls.filter(([, init]) => Boolean(init?.body));
      expect(postCalls).toHaveLength(1);
    });
    controller.abort();
    await expect(pAbort).rejects.toMatchObject({ name: "AbortError" });
    expect(await pNext).toHaveLength(1);
    const postBodies = attempts.mock.calls
      .filter(([, init]) => Boolean(init?.body))
      .map(([, init]) => JSON.parse(String(init!.body)).input);
    expect(postBodies).toEqual([["backoff-abort"], ["after-backoff-abort"]]);
  });
});
