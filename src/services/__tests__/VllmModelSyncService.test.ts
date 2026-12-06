import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { bootstrapLocalEnvironment } from "../../bootstrap.ts";

bootstrapLocalEnvironment();

const {
  VllmModelSyncService,
  isEmbeddingModel,
  scoreLargeModel,
  scoreGeneralModel,
} = await import("../VllmModelSyncService.ts");
const { default: SettingsService } = await import("../SettingsService.ts");
type SettingsData = import("../SettingsService.ts").SettingsData;

// ── Mock Settings Data ───────────────────────────────────────
let mockSettings: SettingsData = {
  memory: {
    extractionProvider: "vllm-2", // Incorrect provider for Qwen
    extractionModel: "cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit",
    consolidationProvider: "vllm-2", // Incorrect provider for Qwen
    consolidationModel: "Qwen/Qwen3.6-35B-A3B-FP8",
    embeddingProvider: "lm-studio",
    embeddingModel: "text-embedding-embeddinggemma-300m",
  },
  agents: {
    subAgentProvider: "vllm-2",
    subAgentModel: "cyankiwi/MiniMax-M2.7-AWQ-4bit", // Incorrect, not loaded on either
    criticProvider: "vllm",
    criticModel: "cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit",
    reminderProvider: "",
    reminderModel: "",
    harness: "standard",
    topology: "peer_to_peer",
    dynamicToolActivation: true,
    locale: "en",
  },
  security: {
    allowEnvFiles: false,
  },
} as SettingsData;

// Override SettingsService methods to use mock data
SettingsService.get = async () => {
  return mockSettings;
};

SettingsService.update = async (data: Partial<SettingsData>) => {
  mockSettings = {
    ...mockSettings,
    ...data,
    memory: { ...mockSettings.memory, ...data.memory },
    agents: { ...mockSettings.agents, ...data.agents },
  } as SettingsData;
  return mockSettings;
};

// ── Mock Global Fetch ────────────────────────────────────────
// Records any fetch that would leave this service toward prism-service
// (PUT /settings on the real prism host) — the sync cycle must never do that.
let lastPrismPut: { url: string; body: string } | null = null;
const originalFetch = globalThis.fetch;

const mockFetch = async (url: string | URL | Request, options?: RequestInit): Promise<Response> => {
  const urlStr = typeof url === "string" ? url : (url instanceof Request ? url.url : String(url));

  if (urlStr.includes("/settings") && options?.method === "PUT") {
    lastPrismPut = { url: urlStr, body: options.body as string };
    return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
  }

  // Jetson — the registry may route through the vllm-shim (all boxes were
  // repointed at it, 146faa1), so match both the direct and shim-shaped URLs.
  if (
    urlStr.includes("10.0.0.30:8000/v1/models") ||
    urlStr.includes("vllm-shim/jetson/v1/models")
  ) {
    return new Response(
      JSON.stringify({
        object: "list",
        data: [{ id: "cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  // DGX Spark — same dual matching as the Jetson block above.
  if (
    urlStr.includes("10.0.0.141:8000/v1/models") ||
    urlStr.includes("vllm-shim/gold-spark/v1/models")
  ) {
    return new Response(
      JSON.stringify({
        object: "list",
        data: [{ id: "google/gemma-4-26B-A4B-it" }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  return new Response(JSON.stringify({}), { status: 404 });
};

describe("VllmModelSyncService — auto-healing of stale provider/model settings", () => {
  beforeAll(async () => {
    globalThis.fetch = mockFetch as any;
    await VllmModelSyncService.checkAndSync();
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  it("heals extractionProvider to 'vllm' (Jetson) to match the loaded Qwen model", () => {
    expect(mockSettings.memory.extractionProvider).toBe("vllm");
  });

  it("resolves consolidation to the loaded Qwen model on 'vllm'", () => {
    // Qwen/Qwen3.6-35B-A3B-FP8 is not loaded anywhere; the scorer prefers Qwen
    // models, so the loaded AWQ build on the Jetson should be selected.
    expect(mockSettings.memory.consolidationModel).toBe("cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit");
    expect(mockSettings.memory.consolidationProvider).toBe("vllm");
  });

  it("falls back subAgentModel to the loaded Gemma model on 'vllm-2'", () => {
    // MiniMax isn't loaded on either endpoint. Preference order: minimax > gemma > qwen,
    // and the loaded model on vllm-2 is the Gemma build.
    expect(mockSettings.agents.subAgentModel).toBe("google/gemma-4-26B-A4B-it");
    expect(mockSettings.agents.subAgentProvider).toBe("vllm-2");
  });

  it("clears the critic pin instead of healing it", () => {
    // Prism's CriticGate ignores criticProvider: the review always runs on
    // the CONVERSATION's provider with the pinned model name, so a pin that
    // is perfectly valid on the Jetson 404s on every vllm-2 conversation
    // (measured: 869 failed reviews/24h, ~8-12s of retries each, then
    // "Defaulting to approve"). Empty falls back to the conversation's own
    // model, which is valid everywhere.
    expect(mockSettings.agents.criticModel).toBe("");
    expect(mockSettings.agents.criticProvider).toBe("");
  });

  it("writes the healed configuration through SettingsService, with no fetch to prism", () => {
    // Healed values must land in our own settings store (state, not fetch —
    // the prism PUT /settings hop is gone; this service is the harness).
    expect(mockSettings.memory.extractionProvider).toBe("vllm");
    expect(mockSettings.agents.subAgentModel).toBe("google/gemma-4-26B-A4B-it");
    // No outbound call to prism-service may happen during a sync cycle.
    expect(lastPrismPut).toBeNull();
  });
});

// ── Regression: embedding models must never qualify for a generation role ──────
// `embeddinggemma` scores 60 via `scoreLargeModel`'s "gemma" branch, so when the
// preferred Qwen chat model was briefly unloaded the daemon healed consolidation
// onto the embedding-only instance, and every consolidation call then 404'd
// against `/v1/chat/completions`. `isEmbeddingModel` is the guard that keeps
// embedding models out of the generation-role candidate pool. These are pure
// unit tests — no global fetch/settings mutation — so they can't race the rest
// of the suite (which shares `globalThis.fetch`) the way an integration test would.
describe("VllmModelSyncService.isEmbeddingModel — generation-role exclusion guard", () => {
  it("flags embeddinggemma (the model that caused the consolidate 404s)", () => {
    expect(isEmbeddingModel("embeddinggemma", "")).toBe(true);
  });

  it("flags common embedding model names via the /embed/ heuristic", () => {
    expect(isEmbeddingModel("text-embedding-embeddinggemma-300m", "")).toBe(true);
    expect(isEmbeddingModel("BAAI/bge-large-en-v1.5-embed", "")).toBe(true);
    expect(isEmbeddingModel("intfloat/e5-embed", "")).toBe(true);
  });

  it("flags the exact model configured as the embedding role even without 'embed' in the name", () => {
    expect(isEmbeddingModel("nomic-custom-vectorizer", "nomic-custom-vectorizer")).toBe(true);
    // case-insensitive
    expect(isEmbeddingModel("Nomic-Custom-Vectorizer", "nomic-custom-vectorizer")).toBe(true);
  });

  it("does NOT flag chat/generation models — including chat Gemma and Qwen", () => {
    expect(isEmbeddingModel("google/gemma-4-26B-A4B-it", "embeddinggemma")).toBe(false);
    expect(isEmbeddingModel("cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit", "embeddinggemma")).toBe(false);
    expect(isEmbeddingModel("cyankiwi/MiniMax-M2.7-AWQ-4bit", "embeddinggemma")).toBe(false);
  });

  it("handles empty/undefined model names safely", () => {
    expect(isEmbeddingModel("", "embeddinggemma")).toBe(false);
    expect(isEmbeddingModel(undefined as unknown as string, "")).toBe(false);
  });
});

describe("VllmModelSyncService scoring tiers — DeepSeek, Inkling, GLM, and size/context hints", () => {
  it("ranks DeepSeek, Inkling, and GLM above smaller Qwen4-35B for large roles instead of tying at 10", () => {
    const deepseek = scoreLargeModel("DeepSeek-V4.1-Flash-1017");
    const inkling = scoreLargeModel("Inkling-2-Small");
    const glm = scoreLargeModel("GLM-5.3-Flash");
    const qwen4 = scoreLargeModel("Qwen4-35B-A3B-NVFP4");
    const qwen3 = scoreLargeModel("cyankiwi/Qwen3.6-35B-A3B-AWQ-4bit");
    const gemma = scoreLargeModel("google/gemma-4-26B-A4B-it");
    const minimax = scoreLargeModel("cyankiwi/MiniMax-M2.7-AWQ-4bit");
    const unknown = scoreLargeModel("custom-unknown-model");

    expect(deepseek).toBeGreaterThan(inkling);
    expect(inkling).toBeGreaterThan(glm);
    expect(glm).toBeGreaterThan(qwen4);
    expect(qwen4).toBeGreaterThan(qwen3);
    expect(qwen3).toBeGreaterThan(gemma);
    expect(gemma).toBeGreaterThan(minimax);
    expect(minimax).toBeGreaterThan(unknown);
    expect(unknown).toBe(10);
    expect(scoreLargeModel("embeddinggemma")).toBe(60);
  });

  it("ranks DeepSeek, GLM, and Inkling above Qwen4-35B for general roles while preserving minimax > gemma > qwen", () => {
    const minimax = scoreGeneralModel("cyankiwi/MiniMax-M2.7-AWQ-4bit");
    const gemma = scoreGeneralModel("google/gemma-4-26B-A4B-it");
    const deepseek = scoreGeneralModel("DeepSeek-V4.1-Flash-1017");
    const glm = scoreGeneralModel("GLM-5.3-Flash");
    const inkling = scoreGeneralModel("Inkling-2-Small");
    const qwen4 = scoreGeneralModel("Qwen4-35B-A3B-NVFP4");

    expect(minimax).toBeGreaterThan(gemma);
    expect(gemma).toBeGreaterThan(deepseek);
    expect(deepseek).toBeGreaterThan(glm);
    expect(glm).toBeGreaterThan(inkling);
    expect(inkling).toBeGreaterThan(qwen4);
  });

  it("prefers larger declared parameter counts and context hints within the same tier", () => {
    expect(scoreLargeModel("Qwen3.6-122B-A10B-NVFP4")).toBeGreaterThan(
      scoreLargeModel("Qwen4-35B-A3B-NVFP4"),
    );
    expect(scoreLargeModel("Qwen4-35B-A3B-NVFP4")).toBeGreaterThan(scoreLargeModel("Qwen3-8B"));
    expect(scoreLargeModel("DeepSeek-V3-671B-FP8")).toBeGreaterThan(
      scoreLargeModel("DeepSeek-R1-70B"),
    );
    expect(scoreLargeModel("DeepSeek-R1-70B")).toBeGreaterThan(
      scoreLargeModel("DeepSeek-V4.1-Flash-1017"),
    );
    expect(scoreLargeModel("Inkling-2-Small-524K")).toBeGreaterThan(
      scoreLargeModel("Inkling-2-Small-128K"),
    );
    expect(scoreLargeModel("Inkling-2-Small-128K")).toBeGreaterThan(
      scoreLargeModel("Inkling-2-Small"),
    );
    expect(scoreLargeModel("Qwen4-35B-1M-ctx")).toBeGreaterThan(
      scoreLargeModel("Qwen4-35B-256k"),
    );
  });
});

