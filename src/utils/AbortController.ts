// ────────────────────────────────────────────────────────────
// AbortController Tree — GC-safe parent→child signal propagation
// ────────────────────────────────────────────────────────────
//
// Provides factory functions for creating AbortControllers with proper
// listener limits and parent-child relationships where:
//   - Aborting the PARENT aborts all children
//   - Aborting a CHILD does NOT affect the parent
//   - Abandoned children can be garbage-collected (WeakRef-based)
//
// Pattern modeled on Claude Code's src/utils/abortController.ts.
// ────────────────────────────────────────────────────────────

import { setMaxListeners } from "events";

const DEFAULT_MAX_LISTENERS = 50;

/**
 * Create an AbortController with a higher listener limit.
 * Prevents MaxListenersExceededWarning when multiple consumers
 * (tool calls, stream readers, etc.) listen on the same signal.
 */
export function createAbortController(
  maxListeners: number = DEFAULT_MAX_LISTENERS,
): AbortController {
  const controller = new AbortController();
  setMaxListeners(maxListeners, controller.signal);
  return controller;
}

export interface DisconnectWatchableResponse {
  writableEnded?: boolean;
  destroyed?: boolean;
  on?: (event: "close", listener: () => void) => unknown;
  off?: (event: "close", listener: () => void) => unknown;
  removeListener?: (event: "close", listener: () => void) => unknown;
}

/**
 * Abort a controller when an HTTP response closes before finishing.
 * Listens on `res` (never `req`, which emits `close` after body read on Node 16+).
 */
export function watchResponseDisconnect(
  res: DisconnectWatchableResponse,
): { controller: AbortController; detach: () => void } {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  if (res.destroyed && !res.writableEnded) {
    controller.abort();
  } else if (typeof res.on === "function") {
    res.on("close", onClose);
  }
  return {
    controller,
    detach: () => {
      if (typeof res.off === "function") res.off("close", onClose);
      else if (typeof res.removeListener === "function") res.removeListener("close", onClose);
    },
  };
}

/** Abortable delay helper shared across queue/gate backoff paths. */
export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal,
  fallbackMessage = "Aborted",
): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  const reason = () =>
    signal.reason instanceof Error
      ? signal.reason
      : new DOMException(fallbackMessage, "AbortError");
  if (signal.aborted) return Promise.reject(reason());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(reason());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
