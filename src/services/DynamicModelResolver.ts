import logger from "../utils/logger.ts";
import { getInstancesByType } from "../providers/instance-registry.ts";
import { getProvider } from "../providers/index.ts";
import { VISION_PATTERNS } from "./local-provider/constants.ts";
import { poolProbeTimeoutMs } from "./vllm/VllmPool.ts";

/**
 * Side-task capabilities resolved by {@link DynamicModelResolver.resolveAuxModel},
 * independent of the main chat chain. Unknown capabilities are a compile error.
 */
export type AuxCapability = "web" | "vision" | "compression";

export interface HostModelStatus {
  instanceId: string;
  baseUrl: string;
  nickname: string;
  models: string[];
  online: boolean;
}

/**
 * Backlog 13 / C24c: map a requested local model id onto the id the boxes
 * actually serve. `servedIds` is the `GET /v1/models` id set and the only
 * source of truth; no model name or suffix is hardcoded.
 *
 * - A served id is returned unchanged (exact match always wins, no log).
 * - Otherwise, when exactly ONE served id differs from the request by a
 *   single extra `-segment` on either side (`base` ↔ `base-<one segment>`,
 *   e.g. settings pinned to `GLM-5.3-Flash-EXL3` while the box serves
 *   `GLM-5.3-Flash-EXL3-TF`, or the reverse), that served id is returned and
 *   the rewrite is logged as a warning.
 * - Two or more extra segments (`base-<seg>-<seg>`), any other base name, no
 *   such id, or more than one candidate: the request is returned unchanged.
 *   A looser prefix match silently routed requests to a different model
 *   (e.g. `Qwen3.8-Flash` → `Qwen3.8-Flash-Next-Pro`), so the extra segment
 *   must be exactly one `-`-delimited token that also stays inside the same
 *   `/` namespace.
 *
 * The old unconditional `GLM-5.3-Flash-EXL3` → `-TF` rewrite was applied to
 * the served ids too, so a box serving the plain id was asked for `-TF`.
 */
export function normalizeLocalModelId(
  modelId: string,
  servedIds: readonly string[],
): string {
  if (!modelId || servedIds.includes(modelId)) return modelId;
  const differsBySingleSegment = (base: string, longer: string): boolean => {
    if (!longer.startsWith(`${base}-`)) return false;
    const extra = longer.slice(base.length + 1);
    return extra.length > 0 && !extra.includes("-") && !extra.includes("/");
  };
  const variants = new Set(
    servedIds.filter(
      (served) =>
        differsBySingleSegment(modelId, served) ||
        differsBySingleSegment(served, modelId),
    ),
  );
  if (variants.size !== 1) return modelId;
  const [served] = variants;
  logger.warn(
    `[DynamicModelResolver] normalizeLocalModelId: rewriting requested model id "${modelId}" to served id "${served}"`,
    { requested: modelId, served, servedIds: [...servedIds] },
  );
  return served;
}

export class DynamicModelResolver {
  private static cachedStatuses: HostModelStatus[] = [];
  private static lastOnlineByInstance = new Map<string, { status: HostModelStatus; ts: number }>();
  private static lastProbeTime = 0;
  private static probeSeq = 0;
  private static lastPublishedSeq = 0;
  private static readonly PROBE_CACHE_TTL_MS = 5000; // 5 seconds cache
  private static readonly TRANSIENT_OFFLINE_GRACE_MS = 65000; // covers VllmShimService UPSTREAM_UNAVAILABLE_COOLDOWN_MS (60s) & VllmPool MEMBER_DOWN_COOLDOWN_MS (30s)
  private static mockStatuses: HostModelStatus[] | null = null;

  private static isTransientProbeError(err: unknown): boolean {
    if (err instanceof Error) {
      if (err.message === "Probe timeout" || err.name === "AbortError" || err.name === "TimeoutError") {
        return true;
      }
    }
    const msg = err instanceof Error ? err.message : String(err ?? "");
    return /API error:\s*(502|503|504)\b/i.test(msg);
  }

  /**
   * For testing: stub host model statuses
   */
  public static setMockStatuses(statuses: HostModelStatus[] | null) {
    this.mockStatuses = statuses;
    if (statuses) {
      this.cachedStatuses = statuses;
      this.lastProbeTime = Date.now();
    } else {
      this.cachedStatuses = [];
      this.lastOnlineByInstance.clear();
      this.lastProbeTime = 0;
    }
  }

  /**
   * Query all online local instances (Jetson, Gold Spark) in real time
   */
  public static async queryLiveHosts(force = false): Promise<HostModelStatus[]> {
    if (this.mockStatuses) return this.mockStatuses;

    const now = Date.now();
    if (!force && this.cachedStatuses.length > 0 && now - this.lastProbeTime < this.PROBE_CACHE_TTL_MS) {
      return this.cachedStatuses;
    }

    const seq = ++this.probeSeq;
    const instances = getInstancesByType("vllm");
    const results = await Promise.allSettled(
      instances.map(async (inst) => {
        try {
          const provider = getProvider(inst.id);
          if (!provider?.listModels) {
            return {
              status: {
                instanceId: inst.id,
                baseUrl: inst.baseUrl,
                nickname: inst.nickname || inst.id,
                models: [],
                online: false,
              },
              transientFailure: false,
            };
          }

          const timeoutErr = new Error("Probe timeout");
          const res = await Promise.race([
            provider.listModels(),
            new Promise<any>((_, reject) =>
              setTimeout(() => reject(timeoutErr), Math.max(8500, poolProbeTimeoutMs() + 4500)),
            ),
          ]);

          // Served ids are kept exactly as the box reports them.
          const rawModels: Array<{ key?: string; id?: string }> =
            res?.models || res?.data || [];
          const models = rawModels
            .map((m) => m.key || m.id || "")
            .filter(Boolean);
          return {
            status: {
              instanceId: inst.id,
              baseUrl: inst.baseUrl,
              nickname: inst.nickname || inst.id,
              models,
              online: models.length > 0,
            },
            transientFailure: false,
          };
        } catch (err) {
          return {
            status: {
              instanceId: inst.id,
              baseUrl: inst.baseUrl,
              nickname: inst.nickname || inst.id,
              models: [],
              online: false,
            },
            transientFailure: this.isTransientProbeError(err),
          };
        }
      }),
    );

    const settledAt = Date.now();
    if (seq < this.lastPublishedSeq) {
      return this.cachedStatuses;
    }
    this.lastPublishedSeq = seq;
    this.cachedStatuses = results.map((r, i) => {
      const entry =
        r.status === "fulfilled"
          ? r.value
          : {
              status: {
                instanceId: instances[i].id,
                baseUrl: instances[i].baseUrl,
                nickname: instances[i].nickname || instances[i].id,
                models: [],
                online: false,
              },
              transientFailure: false,
            };
      const probed = entry.status;
      if (probed.online && probed.models.length > 0) {
        this.lastOnlineByInstance.set(probed.instanceId, { status: probed, ts: settledAt });
        return probed;
      }
      if (!force && entry.transientFailure) {
        const recent = this.lastOnlineByInstance.get(probed.instanceId);
        if (recent && settledAt - recent.ts < this.TRANSIENT_OFFLINE_GRACE_MS) {
          return recent.status;
        }
      }
      this.lastOnlineByInstance.delete(probed.instanceId);
      return probed;
    });
    this.lastProbeTime = settledAt;
    return this.cachedStatuses;
  }

  public static getCachedLiveHosts(): HostModelStatus[] {
    return this.mockStatuses || this.cachedStatuses;
  }

  /**
   * Check if a model is served on an allowed provider for a profile.
   * If only one box is online, that single online box absorbs all jobs!
   */
  public static isModelAllowedForProfile(
    modelName: string,
    allowedProviders: string[],
    _role: string,
  ): { allowed: boolean; hostInstance?: string; reason?: string } {
    const statuses = this.getCachedLiveHosts();
    const onlineHosts = statuses.filter((h) => h.online && h.models.length > 0);
    const allowedOnlineHosts =
      allowedProviders.length > 0
        ? onlineHosts.filter((h) => allowedProviders.includes(h.instanceId))
        : onlineHosts;

    if (allowedOnlineHosts.length === 0) {
      return {
        allowed: false,
        reason: `No allowed online host (${allowedProviders.join(", ")}) currently serves a model`,
      };
    }

    if (modelName.trim().toLowerCase() === "auto") {
      return { allowed: true, hostInstance: allowedOnlineHosts[0].instanceId };
    }

    const normalizedModelName = normalizeLocalModelId(
      modelName,
      allowedOnlineHosts.flatMap((h) => h.models),
    );
    for (const host of allowedOnlineHosts) {
      if (host.models.includes(normalizeLocalModelId(modelName, host.models))) {
        return { allowed: true, hostInstance: host.instanceId };
      }
    }

    return {
      allowed: false,
      reason: `Model '${normalizedModelName}' not found on any allowed online host (${allowedProviders.join(", ")})`,
    };
  }

  /**
   * Resolve provider and model for a run based on user mapping rules:
   * - Gold Spark (vllm-2) = smart/large roles
   * - Jetson (vllm) = light/small roles
   * - Single-box fallback = whichever is online
   */
  public static resolveProviderAndModel(
    role: string,
    allowedProviders: string[],
    requestedModel?: string,
    requestedProvider?: string,
  ): { provider: string; model: string } {
    const statuses = this.getCachedLiveHosts();
    const onlineHosts = statuses.filter((h) => h.online && h.models.length > 0);
    const allowedOnlineHosts =
      allowedProviders.length > 0
        ? onlineHosts.filter((h) => allowedProviders.includes(h.instanceId))
        : onlineHosts;

    // If requestedProvider is explicitly supplied and online within allowedProviders, use it
    if (requestedProvider) {
      const resolved = this.resolveRequestedProvider(
        requestedProvider,
        allowedOnlineHosts,
        requestedModel,
      );
      if (resolved) return resolved;
    }

    const effectiveRequested =
      requestedModel && requestedModel.trim().toLowerCase() !== "auto"
        ? requestedModel
        : undefined;
    const candidateHosts = allowedOnlineHosts.length > 0 || allowedProviders.length > 0
      ? allowedOnlineHosts
      : onlineHosts;
    const normalizedRequestedModel = effectiveRequested
      ? normalizeLocalModelId(
          effectiveRequested,
          candidateHosts.flatMap((h) => h.models),
        )
      : undefined;

    // If requestedModel is supplied, find which allowed online host serves it
    if (normalizedRequestedModel) {
      const resolved = this.resolveRequestedModelHost(
        normalizedRequestedModel,
        candidateHosts,
      );
      if (resolved) return resolved;
    }

    // Single-box fallback within allowedProviders: only 1 allowed box is online
    if (candidateHosts.length === 1) {
      return this.resolveSingleHost(candidateHosts, normalizedRequestedModel);
    }

    // Role-based tiering within allowedProviders when multiple allowed boxes are online
    const rolePreferred = this.resolveRolePreferredHost(
      role,
      candidateHosts,
      normalizedRequestedModel,
    );
    if (rolePreferred) return rolePreferred;

    // Fallback to whichever allowed provider is online
    const allowed = this.resolveAllowedProvider(
      allowedProviders,
      candidateHosts,
      normalizedRequestedModel,
    );
    if (allowed) return allowed;

    // Default fallback
    return {
      provider: allowedProviders[0] || "vllm-4",
      model: normalizedRequestedModel || "default-model",
    };
  }

  /** The explicitly requested provider, when it is online and can serve the model. */
  private static resolveRequestedProvider(
    requestedProvider: string,
    onlineHosts: HostModelStatus[],
    requestedModel: string | undefined,
  ): { provider: string; model: string } | null {
    const match = onlineHosts.find((h) => h.instanceId === requestedProvider);
    if (!match) return null;
    const hostModels = match.models;
    const effectiveRequested =
      requestedModel && requestedModel.trim().toLowerCase() !== "auto"
        ? requestedModel
        : undefined;
    // Resolved against THIS box's served ids: the request is going to it.
    const normalizedRequestedModel = effectiveRequested
      ? normalizeLocalModelId(effectiveRequested, hostModels)
      : undefined;
    if (normalizedRequestedModel) {
      return hostModels.includes(normalizedRequestedModel)
        ? { provider: requestedProvider, model: normalizedRequestedModel }
        : null;
    }
    if (hostModels.length > 0) {
      return { provider: requestedProvider, model: hostModels[0] };
    }
    return null;
  }

  /** The online host that serves an explicitly requested model. */
  private static resolveRequestedModelHost(
    normalizedRequestedModel: string,
    onlineHosts: HostModelStatus[],
  ): { provider: string; model: string } | null {
    const match = onlineHosts.find((h) =>
      h.models.includes(normalizedRequestedModel),
    );
    return match
      ? { provider: match.instanceId, model: normalizedRequestedModel }
      : null;
  }

  /** Return the requested model only when this host serves it; otherwise its first live model. */
  private static pickServedModel(
    host: HostModelStatus,
    normalizedRequestedModel: string | undefined,
  ): string {
    if (normalizedRequestedModel && host.models.includes(normalizedRequestedModel)) {
      return normalizedRequestedModel;
    }
    if (host.models.length > 0) {
      return host.models[0];
    }
    return normalizedRequestedModel || "default-model";
  }

  /** Single online box: it does every job. */
  private static resolveSingleHost(
    onlineHosts: HostModelStatus[],
    normalizedRequestedModel: string | undefined,
  ): { provider: string; model: string } {
    const single = onlineHosts[0];
    return {
      provider: single.instanceId,
      model: this.pickServedModel(single, normalizedRequestedModel),
    };
  }

  /** Light/small roles prefer Jetson (vllm); smart/large roles prefer the 4× Spark TP=4 pool (vllm-4/vllm-5), falling back to standalone Gold Spark (vllm-2). */
  private static resolveRolePreferredHost(
    role: string,
    onlineHosts: HostModelStatus[],
    normalizedRequestedModel: string | undefined,
  ): { provider: string; model: string } | null {
    const isLightRole = ["junior", "collector", "scout", "summarizer", "bull", "bear"].some((k) =>
      role.toLowerCase().includes(k),
    );
    const preferredIds = isLightRole ? ["vllm"] : ["vllm-4", "vllm-5", "vllm-2"];
    for (const preferredInstanceId of preferredIds) {
      const preferredHost = onlineHosts.find((h) => h.instanceId === preferredInstanceId);
      if (preferredHost && preferredHost.models.length > 0) {
        return {
          provider: preferredInstanceId,
          model: this.pickServedModel(preferredHost, normalizedRequestedModel),
        };
      }
    }
    return null;
  }

  /** The first allowed provider that is online with models (or first candidate when unrestricted). */
  private static resolveAllowedProvider(
    allowedProviders: string[],
    onlineHosts: HostModelStatus[],
    normalizedRequestedModel: string | undefined,
  ): { provider: string; model: string } | null {
    for (const provId of allowedProviders) {
      const host = onlineHosts.find((h) => h.instanceId === provId);
      if (host && host.models.length > 0) {
        return {
          provider: provId,
          model: this.pickServedModel(host, normalizedRequestedModel),
        };
      }
    }
    if (allowedProviders.length === 0) {
      const firstOnline = onlineHosts.find((h) => h.models.length > 0);
      if (firstOnline) {
        return {
          provider: firstOnline.instanceId,
          model: this.pickServedModel(firstOnline, normalizedRequestedModel),
        };
      }
    }
    return null;
  }

  /**
   * Fallback allowed local providers for auxiliary (side-task) resolution when
   * the instance registry has no registered non-embedding vLLM boxes.
   */
  private static readonly DEFAULT_AUX_ALLOWED_PROVIDERS = ["vllm", "vllm-4", "vllm-5", "vllm-2"];

  private static isEmbedderInstance(
    inst: { id: string; baseUrl?: string; nickname?: string },
    statuses: readonly HostModelStatus[],
  ): boolean {
    const label = `${inst.id} ${inst.nickname ?? ""} ${inst.baseUrl ?? ""}`.toLowerCase();
    if (/embed/.test(label) || label.includes("jetson-2")) return true;
    const host = statuses.find((h) => h.instanceId === inst.id);
    return Boolean(host && host.models.length > 0 && host.models.every((m) => /embed/i.test(m)));
  }

  /**
   * Allowed local providers for auxiliary (side-task) resolution, derived
   * dynamically from the registered vLLM instances (including `vllm-4`/`vllm-5`
   * when configured) while excluding embedding-only instances.
   */
  private static getAuxAllowedProviders(): string[] {
    const instances = getInstancesByType("vllm");
    if (!Array.isArray(instances) || instances.length === 0) {
      return [...this.DEFAULT_AUX_ALLOWED_PROVIDERS];
    }
    const statuses = this.getCachedLiveHosts();
    const ids = instances
      .filter((inst) => !this.isEmbedderInstance(inst, statuses))
      .map((inst) => inst.id);
    return ids.length > 0 ? ids : [...this.DEFAULT_AUX_ALLOWED_PROVIDERS];
  }

  /**
   * Capability → role mapping for the existing role-tiering logic in
   * {@link DynamicModelResolver.resolveProviderAndModel}. Web page Q&A and
   * compression/summarization are light work → Jetson (vllm); vision needs a
   * vision-capable model (see {@link DynamicModelResolver.findAuxVisionModel}).
   */
  private static readonly AUX_CAPABILITY_ROLE: Record<AuxCapability, string> = {
    web: "summarizer",
    compression: "summarizer",
    vision: "vision",
  };

  /**
   * True when a lowercased model key looks vision-capable, using the same
   * VISION_PATTERNS match the local-provider capability detection uses.
   */
  private static isVisionModel(modelKey: string): boolean {
    const nameLower = modelKey.toLowerCase();
    return VISION_PATTERNS.some((pattern) => nameLower.includes(pattern));
  }

  /**
   * Resolve a provider+model for an auxiliary side-task (web page Q&A, image
   * understanding, compression/summarization) INDEPENDENTLY of the main chat
   * chain. Resolution order per capability:
   *   1. Explicit env: AUX_<CAP>_PROVIDER / AUX_<CAP>_MODEL (both optional —
   *      a provider without a model picks the box's first model; an offline
   *      env provider falls through to the tiers below).
   *   2. Existing role tiering: web/compression map to a light role (→ vllm),
   *      vision maps to a vision-capable model identified via VISION_PATTERNS.
   *   3. Whatever allowed provider is online (the existing fallback path in
   *      {@link DynamicModelResolver.resolveProviderAndModel}).
   * Each capability chain is independent: a failure resolving one capability
   * never affects the others or main chat resolution (caught + defaulted).
   *
   * @param capability - "web" | "vision" | "compression" (compile-time only;
   *   any other string is rejected by the type system).
   */
  public static resolveAuxModel(capability: AuxCapability): {
    provider: string;
    model: string;
  } {
    const recordSelection = (provider: string, model: string) => {
      const key = `${capability}:${provider}:${model}`;
      auxSelectionStats.selections.set(key, (auxSelectionStats.selections.get(key) ?? 0) + 1);
      auxSelectionStats.lastAt = new Date().toISOString();
    };
    try {
      const capUpper = capability.toUpperCase();
      const envProvider = process.env[`AUX_${capUpper}_PROVIDER`];
      const envModel = process.env[`AUX_${capUpper}_MODEL`] || undefined;

      const auxAllowedProviders = this.getAuxAllowedProviders();

      // Tier 2 + 3 (and env tier 1, passed as request hints): the existing
      // resolver gracefully falls through when a requested provider is
      // offline or a requested model isn't served.
      const resolved = this.resolveProviderAndModel(
        this.AUX_CAPABILITY_ROLE[capability],
        auxAllowedProviders,
        envModel,
        envProvider,
      );

      // Vision tier 2: prefer a vision-capable model on any online host
      // (env-explicit models from tier 1 already took effect above).
      if (capability === "vision" && !envModel) {
        const statuses = this.getCachedLiveHosts();
        for (const provId of auxAllowedProviders) {
          const host = statuses.find((h) => h.online && h.instanceId === provId);
          const visionModel = host?.models.find((m) => this.isVisionModel(m));
          if (host && visionModel) {
            recordSelection(host.instanceId, visionModel);
            return { provider: host.instanceId, model: visionModel };
          }
        }
      }

      recordSelection(resolved.provider, resolved.model);
      return resolved;
    } catch (error) {
      logger.warn(
        `[DynamicModelResolver] Aux resolution for '${capability}' failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      recordSelection("vllm", "default-model");
      return { provider: "vllm", model: "default-model" };
    }
  }

  /** Per-capability selection counters for health endpoints and tracing. */
  static getAuxSelectionStats(): { selections: Record<string, number>; lastAt: string | null } {
    return {
      selections: Object.fromEntries(auxSelectionStats.selections),
      lastAt: auxSelectionStats.lastAt,
    };
  }
}

const auxSelectionStats: { selections: Map<string, number>; lastAt: string | null } = {
  selections: new Map(),
  lastAt: null,
};
