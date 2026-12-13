import { describe, expect, it } from "vitest";
import {
  computeConcurrencyStatus,
  computeDispatchSummary,
  computeDurationMs,
} from "../../../src/platform/state/compute.ts";
import type { MetricsSnapshot } from "../../../src/dispatch/persistence/metrics.ts";
import type { DispatchTaskStatusRecord } from "../../../src/platform/state/validation.ts";
import type { TaskSnapshot } from "../../../src/platform/state/types.ts";

function task(id: string, status: TaskSnapshot["status"]): TaskSnapshot {
  return {
    id,
    status,
    agent: "reviewer",
    startedAt: "2024-01-01T00:00:00Z",
    durationMs: 0,
    depth: 0,
    mode: "background",
  };
}

// A Record keyed by the production status union makes the table exhaustive at
// compile time: adding a DispatchTaskStatusRecord without updating this file
// fails typecheck:tests instead of leaving an untested status.
const STATUS_EXPECTATIONS: Record<DispatchTaskStatusRecord, ReturnType<typeof computeDispatchSummary>> = {
  pending: { pending: 1, running: 0, completed: 0, error: 0, cancelled: 0 },
  running: { pending: 0, running: 1, completed: 0, error: 0, cancelled: 0 },
  awaiting_approval: { pending: 0, running: 1, completed: 0, error: 0, cancelled: 0 },
  completed: { pending: 0, running: 0, completed: 1, error: 0, cancelled: 0 },
  error: { pending: 0, running: 0, completed: 0, error: 1, cancelled: 0 },
  cancelled: { pending: 0, running: 0, completed: 0, error: 0, cancelled: 1 },
  timeout: { pending: 0, running: 0, completed: 0, error: 1, cancelled: 0 },
};

const STATUS_CASES = (Object.keys(STATUS_EXPECTATIONS) as DispatchTaskStatusRecord[]).map(
  (status) => ({ status, expected: STATUS_EXPECTATIONS[status] }),
);

describe("computeDispatchSummary", () => {
  it.each(STATUS_CASES)("counts $status", ({ status, expected }) => {
    expect(computeDispatchSummary([task(`task-${status}`, status)])).toEqual(expected);
  });

  it("counts a timeout as an error beside error/completed rows", () => {
    expect(
      computeDispatchSummary([
        task("t-timeout", "timeout"),
        task("t-error", "error"),
        task("t-completed", "completed"),
      ]),
    ).toEqual({ pending: 0, running: 0, completed: 1, error: 2, cancelled: 0 });
  });

});

describe("computeDurationMs", () => {
  it("returns a finite duration for valid timestamps and 0 for invalid ones", () => {
    expect(computeDurationMs("2024-01-01T00:00:00Z", "2024-01-01T00:01:00Z")).toBe(60_000);
    expect(computeDurationMs("not-a-date", "2024-01-01T00:01:00Z")).toBe(0);
    expect(computeDurationMs("2024-01-01T00:00:00Z", "not-a-date")).toBe(0);
    expect(computeDurationMs(undefined)).toBe(0);
    expect(computeDurationMs("2024-01-01T00:00:00Z")).toBeGreaterThan(0);
  });
});

describe("computeConcurrencyStatus hardening", () => {
  it("guards null/array gauges and non-finite values", () => {
    expect(computeConcurrencyStatus(null)).toEqual({ active: 0, limit: 0, queued: 0 });
    expect(computeConcurrencyStatus({
      counters: {},
      gauges: null,
      histograms: {},
    } as unknown as MetricsSnapshot)).toEqual({ active: 0, limit: 0, queued: 0 });
    expect(computeConcurrencyStatus({
      counters: {},
      gauges: [],
      histograms: {},
    } as unknown as MetricsSnapshot)).toEqual({ active: 0, limit: 0, queued: 0 });
    const status = computeConcurrencyStatus({
      counters: {},
      gauges: {
        concurrency_active: { value: 2 },
        concurrency_queued: { value: Number.NaN },
        concurrency_limit: { value: 5 },
        malformed: null,
      },
      histograms: {},
    } as unknown as MetricsSnapshot);
    expect(status).toEqual({ active: 2, limit: 5, queued: 0 });
  });
});
