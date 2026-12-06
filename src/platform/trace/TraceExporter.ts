import type { SpanData, AgentRunManifest, TelemetryBatch } from "../contracts/telemetry.ts";
import logger from "../../utils/logger.ts";

export interface ExporterConfig {
  collectorEndpoint: string;
  maxQueueSize?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  serviceSource?: string;
  authToken?: string;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  warnIntervalMs?: number;
}

export interface ExporterMetrics {
  queue_depth_spans: number;
  queue_depth_runs: number;
  overflow_drops: number;
  export_failures: number;
  rejected_batches: number;
  requeued_batches: number;
  consecutive_failures: number;
  successful_exports: number;
  last_success_time: string | null;
  last_failure_time: string | null;
}

export const DEFAULT_EXPORTER_CONFIG: ExporterConfig = {
  collectorEndpoint: process.env.TELEMETRY_COLLECTOR_URL || "http://10.0.0.16:5595/v1/telemetry",
  maxQueueSize: 2000,
  batchSize: 50,
  flushIntervalMs: 5000,
  serviceSource: "lazy-agent-service",
  authToken: process.env.TELEMETRY_SERVICE_TOKEN,
  backoffBaseMs: 1000,
  maxBackoffMs: 60_000,
  requestTimeoutMs: 3000,
  warnIntervalMs: 30_000,
};

/**
 * Sanitizes object keys and values against credential / secret patterns,
 * while strictly preserving numeric usage metrics (tokens, token counts).
 */
export function sanitizeTelemetryPayload(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(sanitizeTelemetryPayload);
  }
  if (obj && typeof obj === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      // Preserve numeric token metrics unconditionally
      const isNumericTokenField =
        typeof value === "number" &&
        /token/i.test(key);
      const isKnownTokenMetric =
        /^(total_tokens|tokens_input|tokens_output|tokens_cache|prompt_tokens|completion_tokens|inputTokens|outputTokens|totalTokens|tokens)$/i.test(key);

      if (isNumericTokenField || isKnownTokenMetric) {
        clean[key] = value;
      } else if (/password|secret|token|bearer|api[_-]?key|credential|private[_-]?key/i.test(key)) {
        clean[key] = "[REDACTED]";
      } else {
        clean[key] = sanitizeTelemetryPayload(value);
      }
    }
    return clean;
  }
  if (typeof obj === "string") {
    return obj.replace(/<(think|thought_process|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, "[private reasoning omitted]");
  }
  return obj;
}

/**
 * TraceExporter — Fail-safe, non-blocking asynchronous trace exporter with ring-buffered queue,
 * measurable overflow drops, export failures, and shutdown flushing.
 */
export class TraceExporter {
  private static instance: TraceExporter | null = null;
  private queue: SpanData[] = [];
  private runQueue: AgentRunManifest[] = [];
  private config: ExporterConfig;
  private timer: NodeJS.Timeout | null = null;
  private isFlushing = false;
  private activeFlushPromise: Promise<boolean> | null = null;
  private nextAttemptAtMs = 0;
  private lastWarnAtMs = 0;

  // Producer-side observability metrics
  private overflowDrops = 0;
  private exportFailures = 0;
  private rejectedBatches = 0;
  private requeuedBatches = 0;
  private consecutiveFailures = 0;
  private successfulExports = 0;
  private lastSuccessTime: string | null = null;
  private lastFailureTime: string | null = null;

  constructor(config: Partial<ExporterConfig> = {}) {
    this.config = { ...DEFAULT_EXPORTER_CONFIG, ...config };
    this.startPeriodicFlush();
  }

  static getGlobalInstance(): TraceExporter {
    if (!this.instance) {
      this.instance = new TraceExporter();
    }
    return this.instance;
  }

  static setGlobalInstance(exporter: TraceExporter): void {
    if (this.instance) {
      this.instance.stop();
    }
    this.instance = exporter;
  }

  enqueueSpan(span: SpanData): void {
    const max = this.config.maxQueueSize ?? 2000;
    if (this.queue.length >= max) {
      // Drop oldest 10% (at least 1) to prevent unbounded memory growth and track drops
      const droppedCount = Math.max(1, Math.floor(max * 0.1));
      this.queue.splice(0, droppedCount);
      this.overflowDrops += droppedCount;
    }
    this.queue.push(span);
  }

  enqueueRun(run: AgentRunManifest): void {
    const max = this.config.maxQueueSize ?? 2000;
    if (this.runQueue.length >= max) {
      const droppedCount = Math.max(1, Math.floor(max * 0.1));
      this.runQueue.splice(0, droppedCount);
      this.overflowDrops += droppedCount;
    }
    this.runQueue.push(run);
  }

  private requeueBounded<T>(failed: T[], current: T[], max: number): T[] {
    if (failed.length === 0) return current;
    const combined = [...failed, ...current];
    if (combined.length > max) {
      const excess = combined.length - max;
      combined.splice(0, excess);
      this.overflowDrops += excess;
    }
    return combined;
  }

  private warnThrottled(message: string): void {
    const now = Date.now();
    const interval = this.config.warnIntervalMs ?? 30_000;
    if (this.lastWarnAtMs === 0 || now - this.lastWarnAtMs >= interval) {
      this.lastWarnAtMs = now;
      logger.warn(message);
    }
  }

  private recordRetryableFailure(
    spansToExport: SpanData[],
    runsToExport: AgentRunManifest[],
    reason: string,
  ): void {
    const max = this.config.maxQueueSize ?? 2000;
    this.queue = this.requeueBounded(spansToExport, this.queue, max);
    this.runQueue = this.requeueBounded(runsToExport, this.runQueue, max);
    this.exportFailures++;
    this.consecutiveFailures++;
    this.requeuedBatches++;
    this.lastFailureTime = new Date().toISOString();
    const baseMs = this.config.backoffBaseMs ?? 1000;
    const maxBackoffMs = this.config.maxBackoffMs ?? 60_000;
    const backoffMs = Math.min(maxBackoffMs, baseMs * 2 ** (this.consecutiveFailures - 1));
    this.nextAttemptAtMs = Date.now() + backoffMs;
    this.warnThrottled(
      `[TraceExporter] Export failed (${reason}); requeued ${spansToExport.length} span(s) and ${runsToExport.length} run(s), backoff ${backoffMs}ms (consecutive_failures=${this.consecutiveFailures})`,
    );
  }

  private async recordRejectedBatch(res: Response): Promise<void> {
    let bodySnippet = "";
    try {
      bodySnippet = (await res.text()).slice(0, 200);
    } catch {
      bodySnippet = "";
    }
    this.exportFailures++;
    this.rejectedBatches++;
    this.lastFailureTime = new Date().toISOString();
    this.warnThrottled(
      `[TraceExporter] Collector rejected telemetry batch with HTTP ${res.status}${bodySnippet ? `: ${bodySnippet}` : ""}`,
    );
  }

  private startPeriodicFlush(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      this.flush().catch(() => {
        // Suppress unhandled rejections — telemetry never crashes runtime
      });
    }, this.config.flushIntervalMs ?? 5000);
    if (this.timer.unref) this.timer.unref();
  }

  private async performFlush(bypassBackoff: boolean): Promise<boolean> {
    if (this.queue.length === 0 && this.runQueue.length === 0) {
      return true;
    }
    if (!bypassBackoff && Date.now() < this.nextAttemptAtMs) {
      return false;
    }

    this.isFlushing = true;
    const batchSize = this.config.batchSize ?? 50;
    const spansToExport = this.queue.splice(0, batchSize);
    const runsToExport = this.runQueue.splice(0, batchSize);

    try {
      const batch: TelemetryBatch = {
        schema_version: "1.0",
        service_source: this.config.serviceSource || "lazy-agent-service",
        exported_at: new Date().toISOString(),
        spans: sanitizeTelemetryPayload(spansToExport) as SpanData[],
        runs: sanitizeTelemetryPayload(runsToExport) as AgentRunManifest[],
      };

      const body = JSON.stringify(batch);
      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        this.config.requestTimeoutMs ?? 3000,
      );

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.config.authToken) {
        headers["X-Service-Token"] = this.config.authToken;
      }

      try {
        const res = await fetch(this.config.collectorEndpoint, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });

        if (res.ok) {
          this.successfulExports++;
          this.lastSuccessTime = new Date().toISOString();
          this.consecutiveFailures = 0;
          this.nextAttemptAtMs = 0;
          return true;
        }
        if (res.status === 429 || res.status >= 500) {
          this.recordRetryableFailure(spansToExport, runsToExport, `HTTP ${res.status}`);
          return false;
        }
        await this.recordRejectedBatch(res);
        return false;
      } catch (err: unknown) {
        const reason = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        this.recordRetryableFailure(spansToExport, runsToExport, reason);
        return false;
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (err: unknown) {
      // Payload serialization error — drop poison batch rather than looping forever
      this.exportFailures++;
      this.rejectedBatches++;
      this.lastFailureTime = new Date().toISOString();
      const reason = err instanceof Error ? err.message : String(err);
      this.warnThrottled(`[TraceExporter] Dropping unserializable telemetry batch: ${reason}`);
      return false;
    } finally {
      this.isFlushing = false;
    }
  }

  private beginTrackedFlush(bypassBackoff: boolean): Promise<boolean> {
    const promise = this.performFlush(bypassBackoff).finally(() => {
      if (this.activeFlushPromise === promise) {
        this.activeFlushPromise = null;
      }
    });
    this.activeFlushPromise = promise;
    return promise;
  }

  private async awaitWithTimeout(promise: Promise<boolean>, timeoutMs: number): Promise<boolean> {
    let timerId: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<boolean>((resolve) => {
          timerId = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
  }

  async flush(options?: { bypassBackoff?: boolean }): Promise<void> {
    if (this.isFlushing || this.activeFlushPromise) {
      return;
    }
    const bypassBackoff = options?.bypassBackoff === true;
    if (this.queue.length === 0 && this.runQueue.length === 0) {
      return;
    }
    if (!bypassBackoff && Date.now() < this.nextAttemptAtMs) {
      return;
    }
    await this.beginTrackedFlush(bypassBackoff);
  }

  /**
   * Bounded shutdown flush that drains the complete queue in batches within the timeout.
   * Awaits any in-flight flush instead of spinning, and stops early if a flush fails or is backed off.
   */
  async flushAll(timeoutMs: number = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (this.activeFlushPromise) {
        const ok = await this.awaitWithTimeout(this.activeFlushPromise, remaining);
        if (!ok) break;
        continue;
      }
      if (this.queue.length === 0 && this.runQueue.length === 0) {
        break;
      }
      if (Date.now() < this.nextAttemptAtMs) {
        break;
      }
      const ok = await this.awaitWithTimeout(this.beginTrackedFlush(false), remaining);
      if (!ok) break;
    }
  }

  getQueueLength(): { spans: number; runs: number } {
    return { spans: this.queue.length, runs: this.runQueue.length };
  }

  getQueuedSpans(): SpanData[] {
    return [...this.queue];
  }

  getMetrics(): ExporterMetrics {
    return {
      queue_depth_spans: this.queue.length,
      queue_depth_runs: this.runQueue.length,
      overflow_drops: this.overflowDrops,
      export_failures: this.exportFailures,
      rejected_batches: this.rejectedBatches,
      requeued_batches: this.requeuedBatches,
      consecutive_failures: this.consecutiveFailures,
      successful_exports: this.successfulExports,
      last_success_time: this.lastSuccessTime,
      last_failure_time: this.lastFailureTime,
    };
  }

  clear(): void {
    this.queue = [];
    this.runQueue = [];
    this.overflowDrops = 0;
    this.exportFailures = 0;
    this.rejectedBatches = 0;
    this.requeuedBatches = 0;
    this.consecutiveFailures = 0;
    this.successfulExports = 0;
    this.nextAttemptAtMs = 0;
    this.lastWarnAtMs = 0;
    this.lastSuccessTime = null;
    this.lastFailureTime = null;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
