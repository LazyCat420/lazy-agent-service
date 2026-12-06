import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import express from "express";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { clearEmbeddingCache, EMBEDDING_REVISION, embeddingSpace } from "../../src/services/EmbeddingGemma2Client.ts";
import { errorHandler } from "../../src/utils/errors.ts";
import { serveOnLoopback } from "../support/loopbackExpress.ts";

const fixture = vi.hoisted(() => ({ log: vi.fn(), provider: vi.fn(), runAll: vi.fn(async () => undefined), config: { provider: "jetson-embedding", model: "embeddinggemma-2" } }));
vi.mock("../../src/services/SettingsService.ts", () => ({ default: { getMemoryModelConfig: async () => fixture.config } }));
vi.mock("../../src/services/RequestLogger.ts", () => ({ default: { log: fixture.log } }));
vi.mock("../../src/providers/index.ts", () => ({ getProvider: fixture.provider }));
vi.mock("../../src/services/EmbeddingCorpusService.ts", () => ({ default: { status: async () => ({ corpora: [] }), runAll: fixture.runAll } }));
vi.mock("../../src/config.ts", () => ({ TYPES: { TEXT: "text", EMBEDDING: "embedding" }, getDefaultModels: () => ({ openai: "cloud-default" }), getPricing: () => ({}) }));
const { default: EmbeddingService, MAX_BATCH_TEXTS } = await import("../../src/services/EmbeddingService.ts");
const { default: embedRouter } = await import("../../src/routes/EmbedRoutes.ts");

const health = () => new Response(JSON.stringify({ model: "google/embeddinggemma-2", revision: EMBEDDING_REVISION, dimensions: 768, ready: true }));
let requests: Record<string, any>[] = [];
beforeEach(() => {
  vi.clearAllMocks(); requests = [];
  clearEmbeddingCache();
  vi.stubEnv("ALLOW_CLOUD_EMBEDDINGS", "");
  fixture.config = { provider: "jetson-embedding", model: "embeddinggemma-2" };
  // One-hot vector per input so order is observable after normalization.
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    if (!init?.body) return health();
    const body = JSON.parse(init.body); requests.push(body);
    const offset = requests.slice(0, -1).reduce((sum, request) => sum + request.input.length, 0);
    return new Response(JSON.stringify({ data: body.input.map((_text: string, i: number) => ({ index: i, embedding: Array.from({ length: body.dimensions }, (_, d) => d === offset + i ? 1 : 0) })) }));
  }));
});
afterEach(() => {
  clearEmbeddingCache();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("returns one vector per text in input order, in the same space as a single request", async () => {
  const texts = Array.from({ length: 18 }, (_, i) => `document ${i}`);
  const result = await EmbeddingService.generateMany(texts, { taskType: "query" });
  expect(result).toMatchObject({ provider: "jetson-embedding", model: "embeddinggemma-2", dimensions: 768, space: embeddingSpace(768) });
  expect(result.embeddings).toHaveLength(18);
  result.embeddings.forEach((vector, i) => expect(vector[i]).toBe(1));
  expect(requests.map(request => request.input.length)).toEqual([8, 8, 2]);
  expect(requests.every(request => request.input_type === "query")).toBe(true);
});

it("logs one request row with counts and never the texts", async () => {
  await EmbeddingService.generateMany(["private corpus text", "second private text"], { source: "api" });
  expect(fixture.log).toHaveBeenCalledTimes(1);
  const row = fixture.log.mock.calls[0][0];
  expect(row).toMatchObject({ operation: "api:embed-batch", success: true, requestPayload: { contentType: "text-batch", count: 2, taskType: "RETRIEVAL_DOCUMENT" } });
  expect(JSON.stringify(row)).not.toContain("private");
});

it("rejects empty, oversized and non-string batches before calling the Jetson", async () => {
  for (const texts of [[], [""], ["ok", 3], Array(MAX_BATCH_TEXTS + 1).fill("x")]) {
    await expect(EmbeddingService.generateMany(texts as string[])).rejects.toMatchObject({ statusCode: 400 });
  }
  expect(requests).toHaveLength(0);
});

it("rejects cloud providers with 403 by default and only allows them when ALLOW_CLOUD_EMBEDDINGS=1", async () => {
  const generate = vi.fn().mockResolvedValue({ embedding: [1, 0, 0], dimensions: 3 });
  fixture.provider.mockReturnValue({ generateEmbedding: generate });
  for (const provider of ["openai", "google", "anthropic", "gemini", "OpenAI"]) {
    await expect(EmbeddingService.generateMany(["a", "b"], { provider })).rejects.toMatchObject({ statusCode: 403 });
  }
  expect(generate).not.toHaveBeenCalled();

  vi.stubEnv("ALLOW_CLOUD_EMBEDDINGS", "1");
  const result = await EmbeddingService.generateMany(["a", "b"], { provider: "openai" });
  expect(generate).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({ provider: "openai", model: "cloud-default", dimensions: 3, embeddings: [[1, 0, 0], [1, 0, 0]] });
});

it("POST /embed keeps local calls open, refuses cloud providers with 403, and gates /corpora/run with runtimeAuth", async () => {
  const handler = (embedRouter as any).stack.find((layer: any) => layer.route?.path === "/").route.stack[0].handle;
  const call = (body: Record<string, unknown>) => new Promise<{ body?: any; error?: any }>(resolve => {
    const res: any = { json: (payload: unknown) => resolve({ body: payload }) };
    handler({ body, project: "trading", username: "test-user" }, res, (error: unknown) => resolve({ error }));
  });
  const ok = await call({ texts: ["one", "two"], input_type: "document" });
  expect(ok.body.embeddings).toHaveLength(2);
  expect(ok.body.space).toBe(embeddingSpace(768));
  const mixed = await call({ texts: ["one"], text: "two" });
  expect(mixed.error).toMatchObject({ statusCode: 400 });
  for (const provider of ["openai", "google", "anthropic", "gemini"]) {
    const blocked = await call({ provider, text: "secret trading thesis" });
    expect(blocked.error).toMatchObject({ statusCode: 403 });
  }

  // Exercise real Express HTTP routing for POST /embed 403 and POST /embed/corpora/run runtimeAuth.
  const secret = crypto.randomBytes(16).toString("hex");
  const app = express();
  app.use(express.json());
  app.use("/embed", embedRouter);
  app.use(errorHandler);
  const served = await serveOnLoopback(app);
  try {
    const unauthLocal = await served.request("/embed", {
      method: "POST",
      json: { texts: ["local-http-check"], input_type: "document" },
    });
    expect(unauthLocal.status).toBe(200);

    const cloudHttp = await served.request("/embed", {
      method: "POST",
      json: { provider: "openai", text: "blocked" },
    });
    expect(cloudHttp.status).toBe(403);

    vi.stubEnv("RUNTIME_API_TOKEN", "");
    vi.stubEnv("RUNTIME_AUTH_SECRET", "");
    vi.stubEnv("INTERNAL_EXECUTE_TOKEN", "");
    const noSecret = await served.request("/embed/corpora/run", { method: "POST" });
    expect(noSecret.status).toBe(503);
    expect(fixture.runAll).not.toHaveBeenCalled();

    vi.stubEnv("RUNTIME_API_TOKEN", secret);
    const noToken = await served.request("/embed/corpora/run", { method: "POST" });
    expect(noToken.status).toBe(401);
    expect(fixture.runAll).not.toHaveBeenCalled();

    const authed = await served.request("/embed/corpora/run", {
      method: "POST",
      headers: { "x-runtime-token": secret },
    });
    expect(authed.status).toBe(202);
    expect(fixture.runAll).toHaveBeenCalledTimes(1);
  } finally {
    await served.close();
  }
});

it("POST /embed aborts unstarted micro-batches only on premature res close (not req close or completed res)", async () => {
  const handler = (embedRouter as any).stack.find((layer: any) => layer.route?.path === "/").route.stack[0].handle;
  const req = Object.assign(new EventEmitter(), {
    body: { texts: Array.from({ length: 19 }, (_, i) => `route-abort-${i}`), input_type: "document" },
    project: "trading",
    username: "test-user",
  });
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    json: vi.fn(),
  });
  const next = vi.fn();

  const sent: number[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    if (!init?.body) return health();
    const body = JSON.parse(String(init.body));
    sent.push(body.input.length);
    if (sent.length === 1) {
      // Node 16+ emits req "close" once request body is consumed — must NOT abort.
      req.emit("close");
      expect(init.signal?.aborted).toBe(false);
      // Client disconnects before response ends — MUST abort remaining batches.
      res.emit("close");
      expect(init.signal?.aborted).toBe(true);
    }
    return new Response(JSON.stringify({
      data: body.input.map((_text: string, i: number) => ({ index: i, embedding: Array(768).fill(1) })),
    }));
  }));

  await handler(req, res, next);
  // Batches 2 & 3 skipped; no noisy error forwarded after client disconnected.
  expect(sent).toEqual([8]);
  expect(res.json).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();

  // Subsequent normal request succeeds and emitting res "close" after writableEnded=true does not abort.
  const okRes = Object.assign(new EventEmitter(), {
    writableEnded: false,
    destroyed: false,
    json: vi.fn(function (this: any) { this.writableEnded = true; this.emit("close"); }),
  });
  await handler(
    Object.assign(new EventEmitter(), { body: { texts: ["after-disconnect"] }, project: "trading" }),
    okRes,
    next,
  );
  expect(okRes.json).toHaveBeenCalledTimes(1);
  expect(sent).toEqual([8, 1]);
  expect(okRes.listenerCount("close")).toBe(0);
});
