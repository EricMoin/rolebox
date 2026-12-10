import { describe, expect, it } from "vitest";
import { computeHealthState } from "../../../src/cli/commands/renderer/table-helpers.ts";
import type { MonitorSnapshot } from "../../../src/platform/state/types.ts";

function snapshot(overrides: Partial<MonitorSnapshot>): MonitorSnapshot {
  return {
    projectDir: "/test",
    timestamp: "2024-01-01T00:00:00Z",
    tasks: [],
    activeFunctions: [],
    loops: [],
    graphSessions: [],
    engineGraphs: [],
    graphEvents: [],
    dispatchSummary: { pending: 0, running: 0, completed: 0, error: 0, cancelled: 0 },
    concurrency: { active: 0, limit: 0, queued: 0 },
    ...overrides,
  };
}

const baseTask = {
  id: "task",
  agent: "reviewer",
  startedAt: "2024-01-01T00:00:00Z",
  durationMs: 0,
  depth: 0,
  mode: "background" as const,
};

describe("CLI health uses shared snapshot semantics", () => {
  it("marks timeout, fetch failures and errors as ERROR", () => {
    expect(computeHealthState(snapshot({ tasks: [{ ...baseTask, status: "timeout" }] })).state).toBe("ERROR");
    expect(computeHealthState(snapshot({ tasks: [{ ...baseTask, status: "error" }] })).state).toBe("ERROR");
    expect(computeHealthState(snapshot({
      tasks: [{ ...baseTask, status: "running", consecutiveFetchFailures: 2 }],
    })).state).toBe("ERROR");
  });

  it("marks running, pending and awaiting approval as ACTIVE", () => {
    expect(computeHealthState(snapshot({ tasks: [{ ...baseTask, status: "running" }] })).state).toBe("ACTIVE");
    expect(computeHealthState(snapshot({ tasks: [{ ...baseTask, status: "pending" }] })).state).toBe("ACTIVE");
    expect(computeHealthState(snapshot({ tasks: [{ ...baseTask, status: "awaiting_approval" }] })).state).toBe("ACTIVE");
    expect(computeHealthState(snapshot({})).state).toBe("IDLE");
  });
});
