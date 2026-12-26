/**
 * Shared probe-resilience helpers for local vLLM host discovery.
 *
 * Used by both DynamicModelResolver and WallgardenService so transient
 * 502/503/504/timeout blips (and VllmShimService's 60s cooldown) receive
 * identical grace-window treatment across every discovery path.
 */

export const TRANSIENT_OFFLINE_GRACE_MS = 65_000;

export function isTransientProbeStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

export function isTransientProbeError(err: unknown): boolean {
  if (err instanceof Error) {
    if (err.message === "Probe timeout" || err.name === "AbortError" || err.name === "TimeoutError") {
      return true;
    }
  }
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /API error:\s*(502|503|504)\b/i.test(msg);
}

export interface GraceStoreEntry<T> {
  value: T;
  ts: number;
}

export function applyTransientProbeGrace<T>(
  store: Map<string, GraceStoreEntry<T>>,
  key: string,
  probed: T,
  opts: {
    isOnline: boolean;
    transientFailure: boolean;
    force?: boolean;
    now: number;
    checkAt?: number;
    graceMs?: number;
  },
): { value: T; freshlyOnline: boolean; graceRemainingMs: number } {
  const graceMs = opts.graceMs ?? TRANSIENT_OFFLINE_GRACE_MS;
  if (opts.isOnline) {
    store.set(key, { value: probed, ts: opts.now });
    return { value: probed, freshlyOnline: true, graceRemainingMs: 0 };
  }
  if (!opts.force && opts.transientFailure) {
    const recent = store.get(key);
    const evaluatedAt = opts.checkAt ?? opts.now;
    const withinGrace = Boolean(recent && evaluatedAt - recent.ts < graceMs);
    if (recent && withinGrace) {
      const remaining = Math.max(0, graceMs - (opts.now - recent.ts));
      return { value: recent.value, freshlyOnline: false, graceRemainingMs: remaining };
    }
  }
  store.delete(key);
  return { value: probed, freshlyOnline: false, graceRemainingMs: 0 };
}
