/**
 * Auxiliary fallback chains (W4) — DynamicModelResolver.resolveAuxModel.
 *
 * Side-task capabilities (web Q&A, vision, compression) resolve through the
 * same tiering as the main chain (explicit env → role tiering → whatever is
 * online) but each chain is independent: breaking one capability's provider
 * must not affect the others.
 *
 * The online-check is injected via DynamicModelResolver.setMockStatuses, the
 * same stub the existing resolver tests use — no network probes run.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const getInstancesByTypeMock = vi.hoisted(() =>
  vi.fn(() => [] as Array<{ id: string; baseUrl?: string; nickname?: string }>),
);

vi.mock("../../providers/instance-registry.ts", () => ({
  getInstancesByType: getInstancesByTypeMock,
}));

import {
  DynamicModelResolver,
  normalizeLocalModelId,
} from "../DynamicModelResolver.js";
import type { HostModelStatus } from "../DynamicModelResolver.js";
import logger from "../../utils/logger.ts";

const jetson: HostModelStatus = {
  instanceId: "vllm",
  baseUrl: "http://jetson:8080",
  nickname: "Jetson",
  models: ["qwen3-vl-8b", "qwen3-4b"],
  online: true,
};

const goldSpark: HostModelStatus = {
  instanceId: "vllm-2",
  baseUrl: "http://gold-spark:8000",
  nickname: "Gold Spark",
  models: ["llama-3.1-nemotron-70b-instruct", "qwen3-vl-32b"],
  online: true,
};

const withEnv = (env?: Record<string, string | undefined>) => {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
};

describe("resolveAuxModel", () => {
  let cleanupEnv: (() => void) | null = null;

  beforeEach(() => {
    getInstancesByTypeMock.mockReturnValue([]);
    DynamicModelResolver.setMockStatuses([jetson, goldSpark]);
  });

  afterEach(() => {
    DynamicModelResolver.setMockStatuses(null);
    cleanupEnv?.();
    cleanupEnv = null;
  });

  it("explicit env provider+model wins over role tiering", () => {
    cleanupEnv = withEnv({
      AUX_WEB_PROVIDER: "vllm-2",
      AUX_WEB_MODEL: "llama-3.1-nemotron-70b-instruct",
    });
    expect(DynamicModelResolver.resolveAuxModel("web")).toEqual({
      provider: "vllm-2",
      model: "llama-3.1-nemotron-70b-instruct",
    });
  });

  it("explicit env model without provider lands on an online host serving it", () => {
    cleanupEnv = withEnv({
      AUX_COMPRESSION_MODEL: "llama-3.1-nemotron-70b-instruct",
    });
    expect(DynamicModelResolver.resolveAuxModel("compression")).toEqual({
      provider: "vllm-2",
      model: "llama-3.1-nemotron-70b-instruct",
    });
  });

  it("falls through to role tiering when the env provider is offline", () => {
    cleanupEnv = withEnv({ AUX_WEB_PROVIDER: "nonexistent-box" });
    // web → light role → prefers Jetson (vllm)
    expect(DynamicModelResolver.resolveAuxModel("web")).toMatchObject({
      provider: "vllm",
    });
  });

  it("web and compression map to light roles (prefer Jetson)", () => {
    cleanupEnv = withEnv();
    for (const cap of ["web", "compression"] as const) {
      expect(DynamicModelResolver.resolveAuxModel(cap)).toMatchObject({
        provider: "vllm",
      });
    }
  });

  it("vision resolves a vision-capable model via VISION_PATTERNS", () => {
    cleanupEnv = withEnv(undefined as never);
    const r = DynamicModelResolver.resolveAuxModel("vision");
    expect(r.provider).toBe("vllm");
    expect(r.model).toMatch(/vl/i);
  });

  it("falls back to whichever allowed provider is online when Jetson is down", () => {
    DynamicModelResolver.setMockStatuses([goldSpark, { ...jetson, online: false }]);
    const r = DynamicModelResolver.resolveAuxModel("compression");
    expect(r.provider).toBe("vllm-2");
    expect(r.model.length).toBeGreaterThan(0);
  });

  it("vision falls through to an online host when the preferred box is down", () => {
    DynamicModelResolver.setMockStatuses([{ ...jetson, online: false }, goldSpark]);
    const r = DynamicModelResolver.resolveAuxModel("vision");
    expect(r.provider).toBe("vllm-2");
    expect(r.model).toBe("qwen3-vl-32b");
  });

  it("capabilities resolve independently: breaking web's provider does not break vision", () => {
    cleanupEnv = withEnv({
      // Web pinned to a box that is offline…
      AUX_WEB_PROVIDER: "dead-box",
      // …while vision is pinned to a live one.
      AUX_VISION_PROVIDER: "vllm-2",
      AUX_VISION_MODEL: "qwen3-vl-32b",
    });
    expect(DynamicModelResolver.resolveAuxModel("web").provider).toBe("vllm");
    expect(DynamicModelResolver.resolveAuxModel("vision")).toEqual({
      provider: "vllm-2",
      model: "qwen3-vl-32b",
    });
  });

  it("returns a default instead of throwing when no host is online", () => {
    DynamicModelResolver.setMockStatuses([
      { ...jetson, online: false },
      { ...goldSpark, online: false },
    ]);
    const r = DynamicModelResolver.resolveAuxModel("web");
    expect(r.provider).toBeTruthy();
    expect(r.model).toBeTruthy();
  });

  // Compile-time guard: resolveAuxModel's parameter is the union
  // "web" | "vision" | "compression". The call below is intentionally
  // commented out — with TS it must NOT typecheck:
  //   DynamicModelResolver.resolveAuxModel("unknown");
  it("rejects unknown capabilities at compile time", () => {
    // @ts-expect-error — unknown capability is rejected by the type system.
    const bad: "web" | "vision" | "compression" = "unknown";
    // Runtime is a fallback default; the real guard is the type error above.
    expect(typeof DynamicModelResolver.resolveAuxModel(bad)).toBe("object");
  });
});

/**
 * SliceReviewer MEDIUM follow-up: the served-id matcher may only bridge a
 * single extra `-segment` (`base` ↔ `base-<one segment>`) and must log every
 * rewrite, so a request is never silently routed to a different model
 * (`base-<seg>-<seg>`, a different base name, or another `/` namespace).
 */
describe("normalizeLocalModelId single-segment guard", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the exact-match path silent and unchanged", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(
      normalizeLocalModelId("Qwen3.8-Flash-Next", ["Qwen3.8-Flash-Next", "qwen3-4b"]),
    ).toBe("Qwen3.8-Flash-Next");
    // Exact match wins even when a suffixed sibling is also served.
    expect(
      normalizeLocalModelId("GLM-5.3-Flash-EXL3", [
        "GLM-5.3-Flash-EXL3-TF",
        "GLM-5.3-Flash-EXL3",
      ]),
    ).toBe("GLM-5.3-Flash-EXL3");
    expect(warn).not.toHaveBeenCalled();
  });

  it("allows a one-segment suffix rewrite in both directions and warns", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(
      normalizeLocalModelId("GLM-5.3-Flash-EXL3", ["GLM-5.3-Flash-EXL3-TF"]),
    ).toBe("GLM-5.3-Flash-EXL3-TF");
    // Reverse: settings pinned to `-TF`, box serves the plain id.
    expect(
      normalizeLocalModelId("GLM-5.3-Flash-EXL3-TF", ["GLM-5.3-Flash-EXL3"]),
    ).toBe("GLM-5.3-Flash-EXL3");
    // The finding's case is one segment: allowed, but never silent.
    expect(normalizeLocalModelId("Qwen3.8-Flash", ["Qwen3.8-Flash-Next"])).toBe(
      "Qwen3.8-Flash-Next",
    );
    expect(warn).toHaveBeenCalledTimes(3);
    const [message, meta] = warn.mock.calls[0] as unknown as [
      string,
      { requested: string; served: string; servedIds: string[] },
    ];
    expect(message).toContain("GLM-5.3-Flash-EXL3");
    expect(message).toContain("GLM-5.3-Flash-EXL3-TF");
    expect(meta.requested).toBe("GLM-5.3-Flash-EXL3");
    expect(meta.served).toBe("GLM-5.3-Flash-EXL3-TF");
    expect(meta.servedIds).toEqual(["GLM-5.3-Flash-EXL3-TF"]);
  });

  it("rejects two-segment and different-base candidates without warning", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    // base → base-<seg>-<seg> is never a one-segment suffix.
    expect(normalizeLocalModelId("Qwen3.8-Flash", ["Qwen3.8-Flash-Next-Pro"])).toBe(
      "Qwen3.8-Flash",
    );
    // …and never across a different base name or `/` namespace.
    expect(normalizeLocalModelId("Qwen3.8-Flash", ["Qwen2.5-VL-7B"])).toBe(
      "Qwen3.8-Flash",
    );
    expect(normalizeLocalModelId("Qwen3.8-Flash", ["Qwen3.8-Flash/team"])).toBe(
      "Qwen3.8-Flash",
    );
    // Shared prefix that is not a whole `-` segment: different model.
    expect(normalizeLocalModelId("Qwen3", ["Qwen3.8-Flash-Next"])).toBe("Qwen3");
    // Two distinct single-suffix candidates stay ambiguous → unchanged.
    expect(
      normalizeLocalModelId("GLM-5.3-Flash-EXL3", [
        "GLM-5.3-Flash-EXL3-TF",
        "GLM-5.3-Flash-EXL3-AWQ",
      ]),
    ).toBe("GLM-5.3-Flash-EXL3");
    expect(warn).not.toHaveBeenCalled();
  });

  it("deduplicates identical single-segment variants served across multiple boxes", () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    expect(
      normalizeLocalModelId("GLM-5.3-Flash-EXL3", [
        "GLM-5.3-Flash-EXL3-TF",
        "GLM-5.3-Flash-EXL3-TF",
      ]),
    ).toBe("GLM-5.3-Flash-EXL3-TF");
    expect(warn).toHaveBeenCalledTimes(1);

    DynamicModelResolver.setMockStatuses([
      { ...jetson, models: ["GLM-5.3-Flash-EXL3-TF"] },
      { ...goldSpark, models: ["GLM-5.3-Flash-EXL3-TF"] },
    ]);
    try {
      expect(
        DynamicModelResolver.resolveProviderAndModel(
          "analyst",
          ["vllm", "vllm-2"],
          "GLM-5.3-Flash-EXL3",
        ),
      ).toEqual({ provider: "vllm", model: "GLM-5.3-Flash-EXL3-TF" });
    } finally {
      DynamicModelResolver.setMockStatuses(null);
    }
  });
});

describe("DynamicModelResolver dynamic swap resilience (W6)", () => {
  const poolA: HostModelStatus = {
    instanceId: "vllm-4",
    baseUrl: "http://10.0.0.16:5591/vllm-shim/qwen",
    nickname: "Local pool A",
    models: ["DeepSeek-V4.1-Flash-1017", "qwen3-vl-32b"],
    online: true,
  };
  const poolB: HostModelStatus = {
    instanceId: "vllm-5",
    baseUrl: "http://10.0.0.16:5591/vllm-shim/qwen",
    nickname: "Local pool B",
    models: ["Inkling-2-Small"],
    online: true,
  };
  const embedHost: HostModelStatus = {
    instanceId: "vllm-3",
    baseUrl: "http://10.0.0.16:5591/vllm-shim/jetson-2",
    nickname: "Jetson Embed",
    models: ["embeddinggemma"],
    online: true,
  };
  let cleanupEnv: (() => void) | null = null;

  beforeEach(() => {
    getInstancesByTypeMock.mockReturnValue([]);
  });

  afterEach(() => {
    DynamicModelResolver.setMockStatuses(null);
    cleanupEnv?.();
    cleanupEnv = null;
  });

  it("returns host.models[0] instead of a stale unserved model on single, role-preferred, allowed, and aux paths", () => {
    // Single online host
    DynamicModelResolver.setMockStatuses([goldSpark]);
    expect(
      DynamicModelResolver.resolveProviderAndModel("analyst", ["vllm-2"], "stale-swapped-out"),
    ).toEqual({ provider: "vllm-2", model: "llama-3.1-nemotron-70b-instruct" });

    // Role-preferred host (light -> vllm, large -> vllm-2)
    DynamicModelResolver.setMockStatuses([jetson, goldSpark]);
    expect(
      DynamicModelResolver.resolveProviderAndModel("summarizer", ["vllm", "vllm-2"], "stale-swapped-out"),
    ).toEqual({ provider: "vllm", model: "qwen3-vl-8b" });
    expect(
      DynamicModelResolver.resolveProviderAndModel("analyst", ["vllm", "vllm-2"], "stale-swapped-out"),
    ).toEqual({ provider: "vllm-2", model: "llama-3.1-nemotron-70b-instruct" });

    // Allowed-provider fallback (non-vllm/vllm-2 hosts)
    DynamicModelResolver.setMockStatuses([poolA, poolB]);
    expect(
      DynamicModelResolver.resolveProviderAndModel("analyst", ["vllm-4", "vllm-5"], "stale-swapped-out"),
    ).toEqual({ provider: "vllm-4", model: "DeepSeek-V4.1-Flash-1017" });

    // resolveAuxModel with stale env model
    DynamicModelResolver.setMockStatuses([jetson, goldSpark]);
    cleanupEnv = withEnv({ AUX_WEB_MODEL: "stale-swapped-out" });
    expect(DynamicModelResolver.resolveAuxModel("web")).toEqual({
      provider: "vllm",
      model: "qwen3-vl-8b",
    });
  });

  it("derives aux allowed providers dynamically from vllm registry while excluding embedders", () => {
    getInstancesByTypeMock.mockReturnValue([
      { id: "vllm", baseUrl: "http://10.0.0.30:8000", nickname: "Jetson" },
      { id: "vllm-2", baseUrl: "http://10.0.0.141:8000", nickname: "Gold Spark" },
      { id: "vllm-3", baseUrl: "http://10.0.0.16:5591/vllm-shim/jetson-2", nickname: "Jetson Embed" },
      { id: "vllm-4", baseUrl: "http://10.0.0.16:5591/vllm-shim/qwen", nickname: "Local pool A" },
      { id: "vllm-5", baseUrl: "http://10.0.0.16:5591/vllm-shim/qwen", nickname: "Local pool B" },
    ]);
    DynamicModelResolver.setMockStatuses([
      { ...jetson, online: false },
      { ...goldSpark, online: false },
      embedHost,
      poolA,
      poolB,
    ]);

    expect(DynamicModelResolver.resolveAuxModel("web")).toEqual({
      provider: "vllm-4",
      model: "DeepSeek-V4.1-Flash-1017",
    });
    expect(DynamicModelResolver.resolveAuxModel("vision")).toEqual({
      provider: "vllm-4",
      model: "qwen3-vl-32b",
    });
  });

  it("excludes embedding-only instances detected via cached models and falls back to [vllm, vllm-2] when none remain", () => {
    getInstancesByTypeMock.mockReturnValue([
      { id: "vllm-3", baseUrl: "http://10.0.0.30:8001", nickname: "Aux Box" },
    ]);
    DynamicModelResolver.setMockStatuses([
      { ...embedHost, baseUrl: "http://10.0.0.30:8001", nickname: "Aux Box" },
      goldSpark,
    ]);

    expect(DynamicModelResolver.resolveAuxModel("compression")).toEqual({
      provider: "vllm-2",
      model: "llama-3.1-nemotron-70b-instruct",
    });
  });

  it("falls back to candidateHosts[0] instead of offline vllm-2 when allowedProviders is empty", () => {
    DynamicModelResolver.setMockStatuses([poolA, poolB]);
    expect(DynamicModelResolver.resolveProviderAndModel("analyst", [])).toEqual({
      provider: "vllm-4",
      model: "DeepSeek-V4.1-Flash-1017",
    });
    expect(DynamicModelResolver.resolveProviderAndModel("analyst", [], "stale-swapped-out")).toEqual({
      provider: "vllm-4",
      model: "DeepSeek-V4.1-Flash-1017",
    });
  });

  it("routes smart roles to the 4x Spark pool (vllm-4) when vllm-2 is offline alongside Jetson", () => {
    DynamicModelResolver.setMockStatuses([
      jetson,
      { ...goldSpark, online: false, models: [] },
      poolA,
    ]);
    expect(DynamicModelResolver.resolveProviderAndModel("trader", ["vllm", "vllm-4", "vllm-2"])).toEqual({
      provider: "vllm-4",
      model: "DeepSeek-V4.1-Flash-1017",
    });
  });
});
