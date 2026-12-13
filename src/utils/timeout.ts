// ── Timeout Guard Utility ──────────────────────────────────────────
//
// Provides a reusable `withTimeout` wrapper to protect external client
// API calls from hanging indefinitely.
//
// Timeout is configurable via:
//   1. `ROLEBOX_CLIENT_TIMEOUT_MS` environment variable
//   2. The `DEFAULT_TIMEOUT_MS` constant (30s fallback)

import type { Logger } from "../logger.ts";

/**
 * Default timeout for external client API calls (30 seconds).
 * Override with `ROLEBOX_CLIENT_TIMEOUT_MS` env var.
 */
export const DEFAULT_TIMEOUT_MS = (() => {
  const env = process.env.ROLEBOX_CLIENT_TIMEOUT_MS;
  if (env) {
    const n = parseInt(env, 10);
    if (!isNaN(n) && n > 0) return n;
  }
  return 30_000;
})();

/** Sentinel used to distinguish this wrapper's timeout from caller errors. */
class TimeoutSignalError extends Error {
  constructor(label: string) {
    super(`Timed out waiting for ${label}`);
    this.name = "TimeoutSignalError";
  }
}

/**
 * Wraps a promise with a timeout guard.
 *
 * - If the promise settles within `ms`: returns the resolved value.
 * - If the timeout fires first: logs a warning with `label` and returns `null`.
 * - If the underlying promise rejects: re-throws the error (caller's
 *   existing try/catch handles it). Only the wrapper's own sentinel timeout
 *   produces `null`; an upstream error is never swallowed based on its message.
 *
 * @param promise - The promise to guard.
 * @param ms      - Timeout in milliseconds.
 * @param label   - Human-readable label for log messages.
 * @param log     - Logger instance used to emit warning on timeout.
 * @returns The resolved value, or `null` if the timeout elapsed.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
  log: Logger,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = new TimeoutSignalError(label);
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError), ms);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } catch (err) {
    if (err === timeoutError) {
      log.warn(`[timeout] ${label} timed out after ${ms}ms`);
      return null;
    }
    // Non-timeout error — re-throw so the caller's existing catch handles it
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
