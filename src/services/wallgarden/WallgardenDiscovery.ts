/**
 * Jetson vLLM box discovery and model-pin resolution for Wallgarden.
 *
 * Wallgarden is pinned to the Jetson (`vllm`) and never falls back to another
 * box. Uses shared ProbeResilience helpers so transient 502/503/504/timeout
 * blips preserve a recently-online Jetson without locking offline for 60s.
 */
import logger from "../../logger.js";
import { getInstancesByType } from "../../providers/instance-registry.js";
import type { InstanceEntry } from "../../types/ProviderTypes.js";
import {
  TRANSIENT_OFFLINE_GRACE_MS,
  applyTransientProbeGrace,
  isTransientProbeError,
  isTransientProbeStatus,
  type GraceStoreEntry,
} from "../vllm/ProbeResilience.js";

export interface VllmBoxInfo {
  id: string;           // e.g. "vllm", "vllm-2"
  nickname: string;     // e.g. "Jetson", "Gold Spark"
  url: string;          // e.g. "http://10.0.0.30:8000"
  model: string | null; // currently loaded model ID
  status: "online" | "offline";
}

export const JETSON_PROVIDER = "vllm";
export const EXPECTED_JETSON_MODEL = "nemotron35";

let modelCache: VllmBoxInfo[] = [];
let modelCacheExpiresAt = 0;
let lastPublishedBoxes: VllmBoxInfo[] = [];
let discoverySeq = 0;
let lastPublishedDiscoverySeq = 0;
const lastOnlineByBox = new Map<string, GraceStoreEntry<VllmBoxInfo>>();

// Keep the positive cache well inside TRANSIENT_OFFLINE_GRACE_MS (65s) so a
// real 5s timeout right after expiry still lands with plenty of grace left.
const MODEL_CACHE_TTL_MS = 30_000;
const GRACE_CACHE_TTL_MS = 5_000;
const VLLM_PROBE_TIMEOUT_MS = 5_000;

async function queryVllmBox(
  url: string,
): Promise<{ model: string | null; transientFailure: boolean }> {
  try {
    const resp = await fetch(`${url}/v1/models`, {
      signal: AbortSignal.timeout(VLLM_PROBE_TIMEOUT_MS),
    });
    if (!resp.ok) {
      return { model: null, transientFailure: isTransientProbeStatus(resp.status) };
    }
    const data = (await resp.json()) as { data?: Array<{ id?: string }> };
    const models = data?.data;
    if (Array.isArray(models) && models.length > 0) {
      return { model: models[0].id || null, transientFailure: false };
    }
    return { model: null, transientFailure: false };
  } catch (err) {
    return { model: null, transientFailure: isTransientProbeError(err) };
  }
}

export async function discoverModels(): Promise<VllmBoxInfo[]> {
  const now = Date.now();
  if (modelCache.length > 0 && now < modelCacheExpiresAt) {
    return modelCache;
  }

  const seq = ++discoverySeq;
  const instances = getInstancesByType("vllm");
  const targets =
    instances.length > 0
      ? instances.map(inst => {
          const entry = inst as InstanceEntry;
          return { id: entry.id, nickname: entry.nickname || entry.id, url: entry.baseUrl };
        })
      : [
          { id: "vllm", nickname: "Jetson", url: "http://10.0.0.30:8000" },
          { id: "vllm-2", nickname: "Gold Spark", url: "http://10.0.0.141:8000" },
        ];

  const probes = await Promise.all(
    targets.map(async target => ({ target, probe: await queryVllmBox(target.url) })),
  );

  const settledAt = Date.now();
  // An older concurrent probe that settles late must never clobber a newer discovery.
  if (seq < lastPublishedDiscoverySeq) {
    return modelCache.length > 0 ? modelCache : lastPublishedBoxes;
  }
  lastPublishedDiscoverySeq = seq;

  let jetsonFreshlyOnline = false;
  let jetsonGraceRemainingMs = 0;
  const results: VllmBoxInfo[] = probes.map(({ target, probe }) => {
    const probed: VllmBoxInfo = {
      ...target,
      model: probe.model,
      status: probe.model ? "online" : "offline",
    };
    const resolved = applyTransientProbeGrace(lastOnlineByBox, target.id, probed, {
      isOnline: Boolean(probe.model),
      transientFailure: probe.transientFailure,
      now: settledAt,
      checkAt: now,
      graceMs: TRANSIENT_OFFLINE_GRACE_MS,
    });
    if (target.id === JETSON_PROVIDER) {
      if (resolved.freshlyOnline) jetsonFreshlyOnline = true;
      else if (resolved.graceRemainingMs > 0) jetsonGraceRemainingMs = resolved.graceRemainingMs;
    }
    return resolved.value;
  });

  lastPublishedBoxes = results;
  if (jetsonFreshlyOnline) {
    modelCache = results;
    modelCacheExpiresAt = settledAt + MODEL_CACHE_TTL_MS;
  } else if (jetsonGraceRemainingMs > 0) {
    modelCache = results;
    modelCacheExpiresAt = settledAt + Math.min(GRACE_CACHE_TTL_MS, jetsonGraceRemainingMs);
  } else {
    // Never lock Wallgarden offline on a failed probe so recovery is immediate.
    modelCache = [];
    modelCacheExpiresAt = 0;
  }
  logger.info(
    `[WallgardenService] Discovered ${results.length} vLLM boxes: ` +
      results.map(r => `${r.nickname}(${r.id})=${r.status}${r.model ? ` (${r.model})` : ""}`).join(", "),
  );
  return results;
}

export async function resolveProviderAndModel(
  preferredModel?: string,
  preferredProvider?: string,
  rejectStaleHint = false,
): Promise<{ model: string; provider: string }> {
  const boxes = await discoverModels();
  const jetson = boxes.find(
    b => b.id === JETSON_PROVIDER && b.status === "online" && b.model,
  );

  if (!jetson || !jetson.model) {
    const seen = boxes.map(b => `${b.nickname}(${b.id})=${b.status}`).join(", ") || "none";
    throw new Error(
      `Jetson (${JETSON_PROVIDER}) is offline or has no model loaded. Wallgarden is ` +
        `pinned to the Jetson and does not fall back to another box. Discovered: ${seen}`,
    );
  }

  if (
    (preferredProvider && preferredProvider !== JETSON_PROVIDER) ||
    (preferredModel && preferredModel !== jetson.model)
  ) {
    if (rejectStaleHint) {
      throw new Error(
        `Stale Wallgarden model selection ${preferredProvider ?? "?"}::${preferredModel ?? "?"}; ` +
          `the Jetson currently serves ${JETSON_PROVIDER}::${jetson.model}. Refresh models and retry.`,
      );
    }
    logger.warn(
      `[WallgardenService] Ignoring client model hint ` +
        `${preferredProvider ?? "?"}::${preferredModel ?? "?"} — pinned to ` +
        `${JETSON_PROVIDER}::${jetson.model}`,
    );
  }

  if (jetson.model !== EXPECTED_JETSON_MODEL) {
    logger.warn(
      `[WallgardenService] Jetson is serving "${jetson.model}", expected ` +
        `"${EXPECTED_JETSON_MODEL}" — the box was re-provisioned. Prompts and ` +
        `batch sizes are tuned for the expected model.`,
    );
  }

  return { model: jetson.model, provider: JETSON_PROVIDER };
}
