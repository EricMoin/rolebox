import { describe, expect, it } from "vitest";
import { computeDispatchSummary } from "../../../src/platform/state/compute.ts";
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

const STATUS_CASES: ReadonlyArray<{
  readonly status: DispatchTaskStatusRecord;
  readonly expected: ReturnType<typeof computeDispatchSummary>;
}> = [
  { status: "pending", expected: { pending: 1, running: 0, completed: 0, error: 0, cancelled: 0 } },
  { status: "running", expected: { pending: 0, running: 1, completed: 0, error: 0, cancelled: 0 } },
  { status: "awaiting_approval", expected: { pending: 0, running: 1, completed: 0, error: 0, cancelled: 0 } },
  { status: "completed", expected: { pending: 0, running: 0, completed: 1, error: 0, cancelled: 0 } },
  { status: "error", expected: { pending: 0, running: 0, completed: 0, error: 1, cancelled: 0 } },
  { status: "cancelled", expected: { pending: 0, running: 0, completed: 0, error: 0, cancelled: 1 } },
  { status: "timeout", expected: { pending: 0, running: 0, completed: 0, error: 1, cancelled: 0 } },
];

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

  it("covers every DispatchTaskStatusRecord value in the table", () => {
    expect(new Set(STATUS_CASES.map((entry) => entry.status)).size).toBe(7);
  });
});
