/**
 * Computation helpers for monitor-reader.
 *
 * Pure functions that compute derived values from snapshots:
 * durations, dispatch summaries, and concurrency status.
 *
 * @module
 */

import type { MetricsSnapshot } from "../../dispatch/persistence/metrics.ts";
import type { TaskSnapshot, DispatchSummary, ConcurrencyStatus } from "./types.ts";

// ── Concurrency gauge name constants ──────────────────────────────

export const CONCURRENCY_GAUGE_ACTIVE = "concurrency_active";
export const CONCURRENCY_GAUGE_QUEUED = "concurrency_queued";
export const CONCURRENCY_GAUGE_LIMIT = "concurrency_limit";

// ── Duration calculation ──────────────────────────────────────────

export function computeDurationMs(startedAt: string | undefined, completedAt?: string): number {
  if (!startedAt) return 0;
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return 0;
  let end: number;
  if (completedAt !== undefined && completedAt !== "") {
    const parsedEnd = Date.parse(completedAt);
    if (!Number.isFinite(parsedEnd)) return 0;
    end = parsedEnd;
  } else {
    end = Date.now();
  }
  if (!Number.isFinite(end)) return 0;
  return Math.max(0, end - start);
}

// ── Dispatch summary ──────────────────────────────────────────────

/**
 * Compute a DispatchSummary from an array of TaskSnapshot objects.
 * Counts tasks by their status field. A timed-out task counts as an error
 * (matching the health verdict, which treats timeout as ERROR); an
 * awaiting-approval task counts as running because it is still active.
 */
export function computeDispatchSummary(tasks: TaskSnapshot[]): DispatchSummary {
  let pending = 0;
  let running = 0;
  let completed = 0;
  let error = 0;
  let cancelled = 0;

  for (const t of tasks) {
    switch (t.status) {
      case "pending":
        pending++;
        break;
      case "running":
      case "awaiting_approval":
        running++;
        break;
      case "completed":
        completed++;
        break;
      case "error":
      case "timeout":
        error++;
        break;
      case "cancelled":
        cancelled++;
        break;
    }
  }

  return { pending, running, completed, error, cancelled };
}

// ── Concurrency status ────────────────────────────────────────────

/**
 * Compute an aggregate ConcurrencyStatus from a MetricsSnapshot.
 *
 * Scans the metrics gauges for keys matching known concurrency gauge
 * patterns (concurrency_active, concurrency_queued, concurrency_limit)
 * and aggregates their values across all model keys.
 *
 * Returns a zeroed ConcurrencyStatus when no metrics or no concurrency
 * gauges are present.
 */
export function computeConcurrencyStatus(
  metrics: MetricsSnapshot | null | undefined,
): ConcurrencyStatus {
  const result: ConcurrencyStatus = { active: 0, limit: 0, queued: 0 };

  if (!metrics) return result;
  // Guard the boundary even though callers should pass validated metrics: a
  // malformed/null gauges record must not throw or inject NaN into totals.
  const rawGauges: unknown = metrics.gauges;
  if (typeof rawGauges !== "object" || rawGauges === null || Array.isArray(rawGauges)) {
    return result;
  }

  // Aggregate across all model keys by matching gauge name prefix
  for (const [key, rawGauge] of Object.entries(rawGauges)) {
    if (typeof rawGauge !== "object" || rawGauge === null || Array.isArray(rawGauge)) continue;
    const value = (rawGauge as { value?: unknown }).value;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (key.startsWith(CONCURRENCY_GAUGE_ACTIVE + "{") || key === CONCURRENCY_GAUGE_ACTIVE) {
      result.active += value;
    } else if (key.startsWith(CONCURRENCY_GAUGE_QUEUED + "{") || key === CONCURRENCY_GAUGE_QUEUED) {
      result.queued += value;
    } else if (key.startsWith(CONCURRENCY_GAUGE_LIMIT + "{") || key === CONCURRENCY_GAUGE_LIMIT) {
      result.limit += value;
    }
  }

  return result;
}
