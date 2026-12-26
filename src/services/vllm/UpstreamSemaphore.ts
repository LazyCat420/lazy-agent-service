/** Raised when a request waited past QUEUE_TIMEOUT_MS without getting a slot. */
export class QueueTimeoutError extends Error {}

/**
 * FIFO counting semaphore. Deliberately tiny and dependency-free — it sits on
 * the path every generation takes.
 */
export class UpstreamSemaphore {
  private active = 0;
  private readonly waiters: {
    resolve: () => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];

  constructor(public readonly limit: number) {}

  get inFlight(): number {
    return this.active;
  }
  get queued(): number {
    return this.waiters.length;
  }

  /**
   * Resolve to a release function, or reject with QueueTimeoutError.
   *
   * The returned releaser is IDEMPOTENT so a double release on error paths
   * cannot silently raise the effective cap.
   */
  async acquire(timeoutMs: number): Promise<() => void> {
    const releaser = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.release();
      };
    };

    if (this.active < this.limit) {
      this.active += 1;
      return releaser();
    }

    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve: () => resolve(releaser()),
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(entry);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(
            new QueueTimeoutError(
              `waited ${timeoutMs}ms for a slot (limit ${this.limit}, ${this.waiters.length} still queued)`,
            ),
          );
        }, timeoutMs),
      };
      this.waiters.push(entry);
    });
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}
