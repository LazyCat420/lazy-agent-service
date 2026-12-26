import { createHash } from "node:crypto";
import { ProviderError } from "../utils/errors.ts";
import type { EmbeddingContent } from "../types/provider.ts";

export const EMBEDDING_PROVIDER = "jetson-embedding";
export const EMBEDDING_MODEL = "embeddinggemma-2";
export const EMBEDDING_REVISION = "914f7f89142e33e77833254d9c9b90c3cef7303b";
export const CHUNK_BYTES = 1800;
// Jetson embeddinggemma-2 (:8001/v1/embeddings) enforces two hard HTTP 400 caps
// (verified live 2026-12-06): `batch_limit_exceeded` (>8 inputs) and
// `token_limit_exceeded` (>8192 tokens; dense numeric financial text at 8x1800B
// exceeds 8192 tokens, while <=7000 UTF-8 bytes stays safely under the cap).
export const MAX_BATCH_CHUNKS = 8;
export const MAX_BATCH_BYTES = 7_000;
const EMBED_CACHE_MAX = 512;
const EMBED_CACHE_TTL_MS = 5 * 60_000;
const TRANSIENT_RETRY_DELAY_MS = 250;
const MAX_RETRY_AFTER_SEC = 10;
const RATE_LIMIT_MAX_RETRIES = 2;

export function embeddingSpace(dimensions = 768) {
  return `google/embeddinggemma-2@${EMBEDDING_REVISION}:${dimensions}:retrieval:utf8-${CHUNK_BYTES}-mean-l2-v1`;
}
export type EmbeddingPriority = "high" | "low";

interface QueuedEmbedJob {
  run: () => Promise<void>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const baseUrl = () => (process.env.HARNESS_EMBEDDING_URL || "http://10.0.0.30:8001/v1").replace(/\/$/, "");
const highPriorityQueue: QueuedEmbedJob[] = [];
const lowPriorityQueue: QueuedEmbedJob[] = [];
let queueActive = false;
let identityCheckedAt = 0;
const chunkCache = new Map<string, { vector: number[]; at: number }>();

function drainEmbedQueue(): void {
  if (queueActive) return;
  const next = highPriorityQueue.shift() ?? lowPriorityQueue.shift();
  if (!next) return;
  queueActive = true;
  if (next.signal && next.onAbort) {
    next.signal.removeEventListener("abort", next.onAbort);
  }
  next.run().finally(() => {
    queueActive = false;
    drainEmbedQueue();
  });
}

function enqueueEmbedJob<T>(
  priority: EmbeddingPriority,
  signal: AbortSignal | undefined,
  task: () => Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const lane = priority === "low" ? lowPriorityQueue : highPriorityQueue;
    const job: QueuedEmbedJob = {
      signal,
      run: async () => {
        let resultPromise: Promise<T> | undefined;
        try {
          throwIfAborted(signal);
          resultPromise = task();
          const result = signal ? await raceAbort(resultPromise, signal) : await resultPromise;
          resolve(result);
        } catch (error) {
          reject(error);
        } finally {
          // Keep the Jetson queue serialized until the in-flight request settles
          // even if the caller already rejected via signal abort.
          if (resultPromise) {
            await resultPromise.catch(() => undefined);
          }
        }
      },
    };
    if (signal) {
      const onAbort = () => {
        const idx = lane.indexOf(job);
        if (idx >= 0) {
          lane.splice(idx, 1);
          reject(abortError(signal));
        }
      };
      job.onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
    }
    lane.push(job);
    drainEmbedQueue();
  });
}

/** Clear the bounded in-memory chunk LRU cache (used by tests). */
export function clearEmbeddingCache(): void {
  chunkCache.clear();
}

function chunkCacheKey(task: string | undefined, dimensions: number, chunk: string): string {
  return createHash("sha256").update(`${task ?? ""}\0${dimensions}\0${chunk}`).digest("hex");
}

function getCachedVector(key: string, now: number): number[] | undefined {
  const entry = chunkCache.get(key);
  if (!entry) return undefined;
  if (now - entry.at >= EMBED_CACHE_TTL_MS) {
    chunkCache.delete(key);
    return undefined;
  }
  // Delete-then-set refreshes insertion order for true LRU eviction.
  chunkCache.delete(key);
  chunkCache.set(key, entry);
  return entry.vector;
}

function setCachedVector(key: string, vector: number[], now: number): void {
  chunkCache.delete(key);
  chunkCache.set(key, { vector, at: now });
  while (chunkCache.size > EMBED_CACHE_MAX) {
    const oldest = chunkCache.keys().next().value;
    if (oldest === undefined) break;
    chunkCache.delete(oldest);
  }
}

function addVector(target: number[], vector: number[]): void {
  for (let d = 0; d < vector.length; d++) target[d] += vector[d];
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  return new DOMException("Embedding request aborted by caller", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

function composeSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeoutSignal;
  return typeof AbortSignal.any === "function"
    ? AbortSignal.any([timeoutSignal, signal])
    : timeoutSignal;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Parse numeric delta-seconds or RFC 9110 HTTP-date Retry-After; null if invalid or > 10s. */
export function parseRetryAfterSeconds(raw: string | null, nowMs = Date.now()): number | null {
  if (raw === null || raw.trim() === "") return 1;
  const trimmed = raw.trim();
  const numeric = Number(trimmed);
  if (!Number.isNaN(numeric)) {
    return Number.isFinite(numeric) && numeric >= 0 && numeric <= MAX_RETRY_AFTER_SEC ? numeric : null;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return null;
  const delaySec = (targetMs - nowMs) / 1000;
  return delaySec <= MAX_RETRY_AFTER_SEC ? Math.max(0, delaySec) : null;
}

function isRetryableNetworkError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return false;
  }
  return !(error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"));
}

function packMicroBatches<T extends { input: string }>(items: T[]): T[][] {
  const batches: T[][] = [];
  for (let offset = 0; offset < items.length;) {
    const batch: T[] = [];
    let bytes = 0;
    while (offset < items.length && batch.length < MAX_BATCH_CHUNKS) {
      const item = items[offset];
      const size = Buffer.byteLength(item.input);
      if (batch.length && bytes + size > MAX_BATCH_BYTES) break;
      batch.push(item);
      bytes += size;
      offset++;
    }
    batches.push(batch);
  }
  return batches;
}

/** Byte-bounded chunks avoid assuming that character counts equal token counts. */
export function embeddingChunks(text: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character);
    if (bytes + size > CHUNK_BYTES) { chunks.push(chunk); chunk = ""; bytes = 0; }
    chunk += character;
    bytes += size;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function normalizeVector(vector: number[]): number[] {
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new ProviderError(EMBEDDING_PROVIDER, "Invalid embedding vector", 502);
  return vector.map(value => value / norm);
}

function taskName(task?: string): string | undefined {
  if (!task) return undefined;
  const mapping: Record<string, string> = {
    RETRIEVAL_QUERY: "query", RETRIEVAL_DOCUMENT: "document", SEMANTIC_SIMILARITY: "similarity",
    query: "query", document: "document", similarity: "similarity",
  };
  if (!mapping[task]) throw new ProviderError(EMBEDDING_PROVIDER, "Unsupported embedding task", 400);
  return mapping[task];
}

async function checkIdentity(signal?: AbortSignal) {
  if (Date.now() - identityCheckedAt < 60_000) return;
  throwIfAborted(signal);
  const response = await fetch(`${baseUrl().replace(/\/v1$/, "")}/health`, { signal: composeSignal(5000, signal) });
  if (!response.ok) throw new ProviderError(EMBEDDING_PROVIDER, "Embedding health check failed", response.status);
  const health = await response.json() as Record<string, unknown>;
  if (health.model !== "google/embeddinggemma-2" || health.revision !== EMBEDDING_REVISION || health.dimensions !== 768) {
    throw new ProviderError(EMBEDDING_PROVIDER, "Embedding identity differs from the indexed model revision", 503);
  }
  if (health.ready !== true || health.quarantine_reason) throw new ProviderError(EMBEDDING_PROVIDER, "Embedding service is not ready", 503);
  identityCheckedAt = Date.now();
}

async function parseEmbeddingResponse(response: Response, expectedCount: number, dimensions: number): Promise<number[][]> {
  const payload = await response.json() as { data?: { index: number; embedding: number[] }[] };
  if (!Array.isArray(payload.data) || payload.data.length !== expectedCount) {
    throw new ProviderError(EMBEDDING_PROVIDER, "Embedding response count mismatch", 502);
  }
  const ordered = payload.data.sort((a, b) => a.index - b.index);
  return ordered.map((item, index) => {
    if (item.index !== index || !Array.isArray(item.embedding) || item.embedding.length !== dimensions || !item.embedding.every(Number.isFinite)) {
      throw new ProviderError(EMBEDDING_PROVIDER, "Embedding response order/dimensions invalid", 502);
    }
    return normalizeVector(item.embedding);
  });
}

async function cancelRetryBody(response: Response): Promise<void> {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch (error: unknown) {
    console.debug("[EmbeddingGemma2Client] retry response body cancel failed:", error instanceof Error ? error.message : String(error));
  }
}

async function request(inputs: string[], task: string | undefined, dimensions: number, signal?: AbortSignal): Promise<number[][]> {
  const body = JSON.stringify({
    model: EMBEDDING_MODEL, input: inputs, encoding_format: "float", dimensions, ...(task ? { input_type: task } : {}),
  });
  let rateLimitRetries = 0;
  let transientRetried = false;
  for (;;) {
    throwIfAborted(signal);
    let response: Response;
    try {
      response = await fetch(`${baseUrl()}/embeddings`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: composeSignal(60_000, signal), body,
      });
    } catch (error: unknown) {
      if (!transientRetried && isRetryableNetworkError(error, signal)) {
        transientRetried = true;
        await sleep(TRANSIENT_RETRY_DELAY_MS, signal);
        continue;
      }
      throw error;
    }
    if (response.status === 429 && rateLimitRetries < RATE_LIMIT_MAX_RETRIES) {
      const delay = parseRetryAfterSeconds(response.headers.get("Retry-After"));
      await cancelRetryBody(response);
      if (delay === null) throw new ProviderError(EMBEDDING_PROVIDER, "Embedding service busy", 429);
      rateLimitRetries++;
      await sleep(delay * 1000, signal);
      continue;
    }
    if ((response.status === 502 || response.status === 504) && !transientRetried) {
      await cancelRetryBody(response);
      transientRetried = true;
      await sleep(TRANSIENT_RETRY_DELAY_MS, signal);
      continue;
    }
    // Refusals (including 400 token limits and 503 quarantine) are never retried.
    if (!response.ok) throw new ProviderError(EMBEDDING_PROVIDER, `Embedding request refused (HTTP ${response.status})`, response.status);
    return parseEmbeddingResponse(response, inputs.length, dimensions);
  }
}

export const EmbeddingGemma2Client = {
  async embedMany(
    texts: string[],
    task = "document",
    dimensions = 768,
    signal?: AbortSignal,
    priority: EmbeddingPriority = "high",
  ): Promise<number[][]> {
    const inputType = taskName(task);
    if (!Number.isInteger(dimensions) || dimensions < 128 || dimensions > 768) throw new ProviderError(EMBEDDING_PROVIDER, "Dimensions must be 128–768", 400);
    if (!texts.length || texts.some(text => typeof text !== "string" || !text.trim())) throw new ProviderError(EMBEDDING_PROVIDER, "Embedding requires non-empty text", 400);
    return enqueueEmbedJob(priority, signal, async () => {
      throwIfAborted(signal);
      const sums = texts.map(() => Array<number>(dimensions).fill(0));
      const pending = new Map<string, { input: string; key: string; owners: number[] }>();
      const now = Date.now();
      for (let owner = 0; owner < texts.length; owner++) {
        for (const input of embeddingChunks(texts[owner])) {
          const key = chunkCacheKey(inputType, dimensions, input);
          const cached = getCachedVector(key, now);
          if (cached) { addVector(sums[owner], cached); continue; }
          const existing = pending.get(key);
          if (existing) existing.owners.push(owner);
          else pending.set(key, { input, key, owners: [owner] });
        }
      }
      const uniqueMisses = [...pending.values()];
      if (uniqueMisses.length > 0) {
        await checkIdentity(signal);
        // Pack unique uncached chunks up to MAX_BATCH_CHUNKS / MAX_BATCH_BYTES.
        // The server remains responsible for exact tokenizer admission.
        for (const batch of packMicroBatches(uniqueMisses)) {
          throwIfAborted(signal);
          const vectors = await request(batch.map(item => item.input), inputType, dimensions, signal);
          const storedAt = Date.now();
          batch.forEach((item, i) => {
            setCachedVector(item.key, vectors[i], storedAt);
            for (const owner of item.owners) addVector(sums[owner], vectors[i]);
          });
        }
      }
      throwIfAborted(signal);
      return sums.map(normalizeVector);
    });
  },
  async generate(
    content: EmbeddingContent,
    task?: string,
    dimensions = 768,
    signal?: AbortSignal,
    priority: EmbeddingPriority = "high",
  ) {
    if (typeof content !== "string") throw new ProviderError(EMBEDDING_PROVIDER, "This embedding endpoint returns one text vector; use individual requests for multiple documents", 400);
    const [embedding] = await this.embedMany([content], task, dimensions, signal, priority);
    return { embedding, dimensions };
  },
};
