import {
  DELLBOX1_DEFAULT_URL,
  resolveUpstreamAlias,
} from "./VllmTopology.ts";
import type { PoolMember } from "./VllmPool.ts";

/**
 * Default KV-safe concurrency ceiling (`num_requests_running + num_requests_waiting`)
 * for shared inference on `10.0.0.37:8888` (`dellbox1` / legacy `dell2`).
 */
export const DEFAULT_KV_MAX_QUEUE_DEPTH = 8;
export const DEFAULT_KV_GATE_POLL_MS = 250;
export const DEFAULT_KV_GATE_TIMEOUT_MS = 15_000;

export function isKvGatedMember(member: PoolMember): boolean {
  return member.name === "dell2" || member.ip === "10.0.0.37";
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
  }>;
  poolMembers: readonly PoolMember[];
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

function defaultHeadMember(poolMembers: readonly PoolMember[]): PoolMember {
  const existing = poolMembers.find((m) => m.name === "dell2" || m.ip === "10.0.0.37");
  if (existing) return existing;
  const url = process.env.VLLM_SHIM_DELL2_URL || DELLBOX1_DEFAULT_URL;
  let ip = "10.0.0.37";
  try {
    ip = new URL(url).hostname || ip;
  } catch {
    // keep default ip
  }
  return { name: "dell2", url, ip };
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
  if (/^https?:\/\//i.test(target)) {
    let ip = target;
    try {
      ip = new URL(target).hostname || target;
    } catch {
      // keep raw target
    }
    return { name: normalized, url: target, ip };
  }
  return defaultHeadMember(poolMembers);
}

/**
 * Evaluate the cached (1s TTL) `/metrics` queue depth (`running + waiting`)
 * against the KV-safe concurrency ceiling.
 */
export async function evaluateKvMetricsGate(
  reader: KvMetricsGaugeReader,
  target?: PoolMember | string,
  maxQueueDepth?: number,
): Promise<KvMetricsGateStatus> {
  const member = resolveGateMember(target, reader.poolMembers);
  const sample = await reader.readGauges(member);
  const queueDepth = sample.running + sample.waiting;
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

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted while waiting for KV metrics gate", "AbortError"),
    );
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted while waiting for KV metrics gate", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait until the cached `/metrics` queue depth drops below `maxQueueDepth`,
 * or return the latest blocked status once `timeoutMs` elapses.
 */
export async function waitKvMetricsGate(
  reader: KvMetricsGaugeReader,
  target?: PoolMember | string,
  opts?: {
    maxQueueDepth?: number;
    timeoutMs?: number;
    pollMs?: number;
    signal?: AbortSignal;
  },
): Promise<KvMetricsGateStatus> {
  const timeoutMs = resolveKvGateTimeoutMs(opts?.timeoutMs);
  const pollMs = resolveKvGatePollMs(opts?.pollMs);
  const deadline = Date.now() + Math.max(0, timeoutMs);

  let status = await evaluateKvMetricsGate(reader, target, opts?.maxQueueDepth);
  while (!status.allowed && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    await sleepWithAbort(Math.min(pollMs, Math.max(1, remaining)), opts?.signal);
    status = await evaluateKvMetricsGate(reader, target, opts?.maxQueueDepth);
  }
  return status;
}
