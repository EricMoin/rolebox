import { describe, expect, it } from "vitest";
import { computeSnapshotHealth } from "../../../src/platform/state/health.ts";
import type { MonitorSnapshot, TaskSnapshot } from "../../../src/platform/state/types.ts";

function task(overrides: Partial<TaskSnapshot> & { id: string }): TaskSnapshot {
  return {
    status: "running",
    agent: "reviewer",
    startedAt: "2024-01-01T00:00:00Z",
    durationMs: 0,
    depth: 0,
    mode: "background",
    ...overrides,
  };
}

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

describe("computeSnapshotHealth", () => {
  it("treats timeout, fetch failures and loop errors as ERROR", () => {
    expect(computeSnapshotHealth(snapshot({
      tasks: [task({ id: "timeout", status: "timeout" })],
    }))).toBe("ERROR");
    expect(computeSnapshotHealth(snapshot({
      tasks: [task({ id: "fetch", consecutiveFetchFailures: 1 })],
    }))).toBe("ERROR");
    expect(computeSnapshotHealth(snapshot({
      loops: [{
        originSessionId: "sess-1",
        agent: "reviewer",
        phase: "error",
        current: 1,
        total: 1,
        mode: "inherit",
        elapsedMs: 0,
      }],
    }))).toBe("ERROR");
  });

  it("treats active and awaiting-approval rows as ACTIVE", () => {
    expect(computeSnapshotHealth(snapshot({
      tasks: [task({ id: "approval", status: "awaiting_approval" })],
    }))).toBe("ACTIVE");
    expect(computeSnapshotHealth(snapshot({
      activeFunctions: [{ sessionId: "sess-1", agentId: null, name: "fn", phase: "active", continuationCount: 0 }],
    }))).toBe("ACTIVE");
    expect(computeSnapshotHealth(snapshot({
      graphSessions: [{
        sessionId: "sess-1",
        agentId: "reviewer",
        status: "active",
        frontier: [],
        completed: [],
        iterationCount: 1,
      }],
    }))).toBe("ACTIVE");
  });

  it("applies the same session scope to errors and activity", () => {
    const scoped = snapshot({
      tasks: [
        task({ id: "other-error", status: "error", sessionId: "sess-other" }),
        task({ id: "mine", status: "running", sessionId: "sess-1" }),
      ],
    });
    const scope = { sessionScope: new Set(["sess-1"]), currentSessionId: "sess-1" };
    expect(computeSnapshotHealth(scoped, scope)).toBe("ACTIVE");
    expect(computeSnapshotHealth(snapshot({
      tasks: [task({ id: "current-error", status: "error", sessionId: "sess-current" })],
    }), { sessionScope: new Set(["sess-1"]), currentSessionId: "sess-current" })).toBe("ERROR");
  });

  it("ignores global summary/concurrency counters without scoped rows", () => {
    expect(computeSnapshotHealth(snapshot({
      dispatchSummary: { pending: 4, running: 2, completed: 0, error: 0, cancelled: 0 },
      concurrency: { active: 3, limit: 10, queued: 1 },
    }))).toBe("IDLE");
  });

  it("applies currentSessionId scope consistently to functions and graphs", () => {
    const scope = { sessionScope: new Set(["sess-1"]), currentSessionId: "sess-current" };
    expect(computeSnapshotHealth(snapshot({
      activeFunctions: [{
        sessionId: "sess-current",
        agentId: null,
        name: "fn",
        phase: "active",
        continuationCount: 0,
      }],
    }), scope)).toBe("ACTIVE");
    expect(computeSnapshotHealth(snapshot({
      graphSessions: [{
        sessionId: "sess-current",
        agentId: "reviewer",
        status: "active",
        frontier: [],
        completed: [],
        iterationCount: 1,
      }],
    }), scope)).toBe("ACTIVE");
  });

  it("excludes empty session ids from functions and graphs when scoped", () => {
    const scope = { sessionScope: new Set(["sess-1"]) };
    expect(computeSnapshotHealth(snapshot({
      activeFunctions: [{
        sessionId: "",
        agentId: null,
        name: "fn",
        phase: "active",
        continuationCount: 0,
      }],
      graphSessions: [{
        sessionId: "",
        agentId: "reviewer",
        status: "active",
        frontier: [],
        completed: [],
        iterationCount: 1,
      }],
    }), scope)).toBe("IDLE");
  });
});
