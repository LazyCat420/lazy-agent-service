import { sleepWithAbort } from "../../utils/AbortController.ts";
import {
  isKvGatedMember,
  resolveUpstreamAlias,
  resolveUpstreamMember,
} from "./VllmTopology.ts";
import type { PoolMember } from "./VllmPool.ts";

/**
 * Default KV-safe concurrency ceiling (`num_requests_running + num_requests_waiting`)
 * for shared inference on `10.0.0.37:8888` (`dellbox1` / legacy `dell2`).
 */
export const DEFAULT_KV_MAX_QUEUE_DEPTH = 8;
export const DEFAULT_KV_GATE_POLL_MS = 250;
export const DEFAULT_KV_GATE_TIMEOUT_MS = 15_000;

export class KvGateTimeoutError extends Error {
  readonly statusCode = 503;
  readonly code = "KV_GATE_TIMEOUT";
  constructor(
    message: string,
    public readonly status: KvMetricsGateStatus,
  ) {
    super(message);
    this.name = "KvGateTimeoutError";
  }
}

export { isKvGatedMember };

export interface KvMetricsGateStatus {
  allowed: boolean;
  member: string;
  url: string;
  running: number;
  waiting: number;
  queueDepth: number;
  maxQueueDepth: number;
  scrapedAt: number;
}

export interface KvMetricsGaugeReader {
  readGauges: (member: PoolMember) => Promise<{
    at: number;
    scrapedAt: number;
    running: number;
    waiting: number;
    inFlightAtScrape?: number;
  }>;
  poolMembers: readonly PoolMember[];
  localInFlight?: (memberName: string) => number;
}

export function resolveKvMaxQueueDepth(override?: number): number {
  if (override !== undefined && Number.isFinite(override)) {
    return Math.max(0, Math.floor(override));
  }
  const envVal = Number(process.env.VLLM_POOL_KV_MAX_QUEUE_DEPTH);
  if (Number.isFinite(envVal) && envVal >= 0 && process.env.VLLM_POOL_KV_MAX_QUEUE_DEPTH?.trim()) {
    return Math.floor(envVal);
  }
  return DEFAULT_KV_MAX_QUEUE_DEPTH;
}

export function resolveKvGateTimeoutMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 0) {
    return Math.floor(override);
  }
  const envVal = Number(process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal >= 0 && process.env.VLLM_POOL_KV_GATE_TIMEOUT_MS?.trim()) {
    return Math.floor(envVal);
  }
  return DEFAULT_KV_GATE_TIMEOUT_MS;
}

export function resolveKvGatePollMs(override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 10) {
    return Math.floor(override);
  }
  const envVal = Number(process.env.VLLM_POOL_KV_GATE_POLL_MS);
  if (Number.isFinite(envVal) && envVal >= 10 && process.env.VLLM_POOL_KV_GATE_POLL_MS?.trim()) {
    return Math.floor(envVal);
  }
  return DEFAULT_KV_GATE_POLL_MS;
}

function defaultHeadMember(poolMembers: readonly PoolMember[]): PoolMember {
  const existing = poolMembers.find((m) => isKvGatedMember(m));
  if (existing) return existing;
  return resolveUpstreamMember("dell2")!;
}

function resolveGateMember(
  target: PoolMember | string | undefined,
  poolMembers: readonly PoolMember[],
): PoolMember {
  if (!target) return defaultHeadMember(poolMembers);
  if (typeof target !== "string") return target;
  const normalized = resolveUpstreamAlias(target);
  const matched = poolMembers.find((m) => m.name === normalized || m.url === target);
  if (matched) return matched;
  const known = resolveUpstreamMember(normalized);
  if (known) return known;
  if (/^https?:\/\//i.test(target)) {
    let ip = target;
    try {
      ip = new URL(target).hostname || target;
    } catch {
      // keep raw target
    }
    return { name: normalized, url: target, ip };
  }
  throw new Error(`Unknown vLLM metrics gate target: "${target}"`);
}

export interface KvGateOptions {
  maxQueueDepth?: number;
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  /** Number of local in-flight reservations already held by this caller to exclude from capacity checks. */
  excludeLocalReservations?: number;
}

/** Synchronous effective queue-depth calculation shared by gate evaluation and atomic reservation. */
export function computeKvQueueDepth(
  sample: { running: number; waiting: number; inFlightAtScrape?: number } | undefined,
  localInFlightCount: number,
  excludeLocalReservations = 0,
): number {
  const localCurrent = Math.max(0, localInFlightCount - excludeLocalReservations);
  const localDelta = Math.max(0, localCurrent - (sample?.inFlightAtScrape ?? 0));
  return (sample?.running ?? 0) + (sample?.waiting ?? 0) + localDelta;
}

/**
 * Evaluate the cached (1s TTL) `/metrics` queue depth (`running + waiting`)
 * plus any local requests admitted since the last scrape against the KV ceiling.
 */
export async function evaluateKvMetricsGate(
  reader: KvMetricsGaugeReader,
  target?: PoolMember | string,
  maxQueueDepth?: number,
  excludeLocalReservations = 0,
): Promise<KvMetricsGateStatus> {
  const member = resolveGateMember(target, reader.poolMembers);
  const sample = await reader.readGauges(member);
  const queueDepth = computeKvQueueDepth(
    sample,
    reader.localInFlight?.(member.name) ?? 0,
    excludeLocalReservations,
  );
  const limit = resolveKvMaxQueueDepth(maxQueueDepth);
  return {
    allowed: limit <= 0 || queueDepth < limit,
    member: member.name,
    url: member.url,
    running: sample.running,
    waiting: sample.waiting,
    queueDepth,
    maxQueueDepth: limit,
    scrapedAt: sample.scrapedAt,
  };
}

/**
 * Wait until the cached `/metrics` queue depth drops below `maxQueueDepth`,
 * or return the latest blocked status once `timeoutMs` elapses.
 */
export async function waitKvMetricsGate(
  reader: KvMetricsGaugeReader,
  target?: PoolMember | string,
  opts?: KvGateOptions,
): Promise<KvMetricsGateStatus> {
  const timeoutMs = resolveKvGateTimeoutMs(opts?.timeoutMs);
  const pollMs = resolveKvGatePollMs(opts?.pollMs);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const exclude = opts?.excludeLocalReservations ?? 0;

  let status = await evaluateKvMetricsGate(reader, target, opts?.maxQueueDepth, exclude);
  while (!status.allowed && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await sleepWithAbort(
      Math.min(pollMs, Math.max(1, remaining)),
      opts?.signal,
      "Aborted while waiting for KV metrics gate",
    );
    status = await evaluateKvMetricsGate(reader, target, opts?.maxQueueDepth, exclude);
  }
  return status;
}

/**
 * Wait for the KV metrics gate and throw `KvGateTimeoutError` if the target
 * remains saturated past `timeoutMs`.
 */
export async function enforceKvMetricsGateWithReader(
  reader: KvMetricsGaugeReader,
  target?: PoolMember | string,
  opts?: KvGateOptions,
): Promise<KvMetricsGateStatus> {
  const status = await waitKvMetricsGate(reader, target, opts);
  if (!status.allowed) {
    throw new KvGateTimeoutError(
      `KV metrics gate saturated on ${status.member} (${status.url}): queueDepth=${status.queueDepth} >= maxQueueDepth=${status.maxQueueDepth}`,
      status,
    );
  }
  return status;
}

/** Admit a shim upstream request through the KV metrics gate, returning an optional release callback. */
export async function admitShimKvGateWithReader(
  reader: KvMetricsGaugeReader,
  reserve: (target: string) => Promise<void>,
  release: (target: string) => void,
  upstreamName: string,
  holdsPoolReservation: boolean,
): Promise<{ allowed: boolean; release: () => void; status?: KvMetricsGateStatus }> {
  const noop = () => {};
  if (!isKvGatedMember({ name: upstreamName }) || resolveKvMaxQueueDepth() <= 0) {
    return { allowed: true, release: noop };
  }
  if (holdsPoolReservation) {
    const status = await waitKvMetricsGate(reader, upstreamName, {
      maxQueueDepth: resolveKvMaxQueueDepth(),
      timeoutMs: resolveKvGateTimeoutMs(),
      pollMs: resolveKvGatePollMs(),
      excludeLocalReservations: 1,
    });
    return status.allowed ? { allowed: true, release: noop } : { allowed: false, release: noop, status };
  }
  try {
    await reserve(upstreamName);
  } catch (err) {
    if (err instanceof KvGateTimeoutError) return { allowed: false, release: noop, status: err.status };
    throw err;
  }
  let done = false;
  return {
    allowed: true,
    release: () => {
      if (!done) {
        done = true;
        release(upstreamName);
      }
    },
  };
}
