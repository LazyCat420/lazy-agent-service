import { it, expect, vi, beforeEach, afterEach } from "vitest";
const fixture = vi.hoisted(() => ({ provider: vi.fn(), generate: vi.fn(), config: { provider: "jetson-embedding", model: "embeddinggemma-2" } }));
vi.mock("../../src/providers/index.ts", () => ({ getProvider: fixture.provider }));
vi.mock("../../src/services/SettingsService.ts", () => ({ default: { getMemoryModelConfig: async () => fixture.config } }));
vi.mock("../../src/services/RequestLogger.ts", () => ({ default: { log: vi.fn() } }));
vi.mock("../../src/config.ts", () => ({ TYPES: { TEXT: "text", EMBEDDING: "embedding" }, getDefaultModels: () => ({ openai: "cloud-default" }), getPricing: () => ({}) }));
const { default: EmbeddingService } = await import("../../src/services/EmbeddingService.ts");
beforeEach(() => {
  vi.clearAllMocks(); fixture.config = { provider: "jetson-embedding", model: "embeddinggemma-2" };
  vi.stubEnv("ALLOW_CLOUD_EMBEDDINGS", "");
  fixture.generate.mockResolvedValue({ embedding: Array(768).fill(1), dimensions: 768 });
  fixture.provider.mockReturnValue({ generateEmbedding: fixture.generate });
});
afterEach(() => vi.unstubAllEnvs());
it("resolves default and legacy instance callers to the shared Jetson client", async () => {
  const result = await EmbeddingService.generate("document");
  expect(result).toMatchObject({ provider: "jetson-embedding", model: "embeddinggemma-2", dimensions: 768 });
  expect(fixture.generate).toHaveBeenCalledWith("document", "embeddinggemma-2", { taskType: "RETRIEVAL_DOCUMENT" });
  await EmbeddingService.generate("document", { provider: "vllm-3" });
  expect(fixture.provider).toHaveBeenLastCalledWith("jetson-embedding");
});
it("blocks explicit and settings-configured cloud providers with 403 unless ALLOW_CLOUD_EMBEDDINGS=1", async () => {
  for (const provider of ["openai", "google", "anthropic", "gemini"]) {
    await expect(EmbeddingService.generate("document", { provider })).rejects.toMatchObject({ statusCode: 403 });
  }
  fixture.config = { provider: "openai", model: "configured-model" };
  await expect(EmbeddingService.generate("query", { taskType: "RETRIEVAL_QUERY" })).rejects.toMatchObject({ statusCode: 403 });
  expect(fixture.provider).not.toHaveBeenCalled();
});
it("preserves an explicit cloud provider when ALLOW_CLOUD_EMBEDDINGS=1", async () => {
  vi.stubEnv("ALLOW_CLOUD_EMBEDDINGS", "1");
  await EmbeddingService.generate("document", { provider: "openai" });
  expect(fixture.provider).toHaveBeenCalledWith("openai");
  expect(fixture.generate).toHaveBeenCalledWith("document", "cloud-default", {});
});
it("honors the configured model before the provider default when ALLOW_CLOUD_EMBEDDINGS=1", async () => {
  vi.stubEnv("ALLOW_CLOUD_EMBEDDINGS", "1");
  fixture.config = { provider: "openai", model: "configured-model" };
  const result = await EmbeddingService.generate("query", { taskType: "RETRIEVAL_QUERY" });
  expect(result.model).toBe("configured-model");
  expect(fixture.generate).toHaveBeenCalledWith("query", "configured-model", { taskType: "RETRIEVAL_QUERY" });
});
