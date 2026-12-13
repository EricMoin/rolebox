import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { configureLogging, createMemorySink } from "../../src/log/index.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readRuntimeState } from "../../src/hooks/state-reader.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "state-reader-test-"));
}

function writeStateFile(stateDir: string, prefix: string, content: object): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, `${prefix}-testhash123.json`), JSON.stringify(content, null, 2), "utf-8");
}

// ── Permission: defensive reading ────────────────────────────────────────────

describe("readRuntimeState — defensive / permission checks", () => {
  it("returns empty state when .rolebox/state/ does not exist", () => {
    const dir = makeTempDir();
    try {
      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toEqual([]);
      expect(state.functionSessions).toEqual([]);
      expect(state.loops).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns empty state for empty state directory", () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, ".rolebox", "state"), { recursive: true });
      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toEqual([]);
      expect(state.functionSessions).toEqual([]);
      expect(state.loops).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gracefully handles corrupt JSON files", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "dispatch-test.json"), "not valid json", "utf-8");

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Dispatch state edge cases ────────────────────────────────────────────────

describe("readRuntimeState — dispatch state edges", () => {
  it("handles null tasks field", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", { version: 5, tasks: null });

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles tasks with missing fields", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [
          { id: "t1" }, // no agent, status, startedAt
          { agent: "agent-a" }, // no id, status
          {}, // completely empty
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toHaveLength(3);
      expect(state.dispatchTasks[0].id).toBe("t1");
      expect(state.dispatchTasks[0].agent).toBe("unknown");
      expect(state.dispatchTasks[0].status).toBe("unknown");
      expect(state.dispatchTasks[0].startedAt).toBeUndefined();
      expect(state.dispatchTasks[1].id).toBe("unknown");
      expect(state.dispatchTasks[2].id).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Function state edge cases ────────────────────────────────────────────────

describe("readRuntimeState — function state edges", () => {
  it("handles null sessions field", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "fnstate", { version: 1, sessions: null });

      const state = readRuntimeState(dir);
      expect(state.functionSessions).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles sessions with null fns", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          { sessionId: "s1", fns: null },
          { sessionId: "s2", fns: [{ name: "fn1", state: { phase: "active" } }] },
        ],
      });

      const state = readRuntimeState(dir);
      // s1 should be filtered out (fns is null)
      expect(state.functionSessions).toHaveLength(1);
      expect(state.functionSessions[0].sessionId).toBe("s2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles fns with null name", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          {
            sessionId: "s1",
            fns: [
              { name: null, state: { phase: "active" } },
              { name: "fn2", state: { phase: "complete" } },
            ],
          },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.functionSessions).toHaveLength(1);
      expect(state.functionSessions[0].functions).toHaveLength(1); // null-name filtered out
      expect(state.functionSessions[0].functions[0].name).toBe("fn2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles fns with missing state", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          {
            sessionId: "s1",
            fns: [
              { name: "fn1" }, // no state
              { name: "fn2", state: null },
            ],
          },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.functionSessions).toHaveLength(1);
      expect(state.functionSessions[0].functions).toHaveLength(2);
      expect(state.functionSessions[0].functions[0].phase).toBe("unknown");
      expect(state.functionSessions[0].functions[1].phase).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Loop state edge cases ───────────────────────────────────────────────────

describe("readRuntimeState — loop state edges", () => {
  it("handles null loops field", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "loops", { version: 1, loops: null });

      const state = readRuntimeState(dir);
      expect(state.loops).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles loops with null state", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "loops", {
        version: 1,
        loops: [
          { id: "l1", state: null },
          { id: "l2", state: { agent: "agent-a", current: 1, total: 3, phase: "dispatching" } },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.loops).toHaveLength(1);
      expect(state.loops[0].id).toBe("l2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles loops with missing fields", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "loops", {
        version: 1,
        loops: [
          { id: "l1", state: {} }, // empty state
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.loops).toHaveLength(1);
      expect(state.loops[0].agent).toBe("unknown");
      expect(state.loops[0].current).toBe(0);
      expect(state.loops[0].total).toBe(0);
      expect(state.loops[0].phase).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Full read tests ──────────────────────────────────────────────────────────

describe("readRuntimeState — full reads", () => {
  it("maps dispatch task fields including optional startedAt", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [
          {
            id: "bg_abc123",
            agent: "emperor--jinyiwei",
            status: "running",
            startedAt: "2026-07-04T10:30:00Z",
          },
          {
            id: "bg_def456",
            agent: "emperor--validator",
            status: "pending",
          },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toHaveLength(2);
      expect(state.dispatchTasks[0]).toEqual({
        id: "bg_abc123",
        agent: "emperor--jinyiwei",
        status: "running",
        startedAt: "2026-07-04T10:30:00Z",
      });
      expect(state.dispatchTasks[1]).toEqual({
        id: "bg_def456",
        agent: "emperor--validator",
        status: "pending",
        startedAt: undefined,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps function session fields and phases", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          {
            sessionId: "sess_001",
            fns: [
              { name: "plan", state: { phase: "active" } },
              { name: "execute", state: { phase: "complete" } },
            ],
          },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.functionSessions).toHaveLength(1);
      expect(state.functionSessions[0].sessionId).toBe("sess_001");
      expect(state.functionSessions[0].functions).toEqual([
        { name: "plan", phase: "active" },
        { name: "execute", phase: "complete" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps loop state fields", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "loops", {
        version: 1,
        loops: [
          {
            id: "loop_001",
            state: {
              agent: "emperor--chancellor",
              current: 2,
              total: 5,
              phase: "awaiting_worker",
            },
          },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.loops).toHaveLength(1);
      expect(state.loops[0]).toEqual({
        id: "loop_001",
        agent: "emperor--chancellor",
        current: 2,
        total: 5,
        phase: "awaiting_worker",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("normalizes malformed field types instead of leaking objects", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [
          null,
          42,
          {
            id: { bad: true },
            agent: ["agent"],
            status: 7,
            startedAt: { when: 1 },
          },
          { id: "good", agent: "a", status: "running", startedAt: "2026-01-01T00:00:00Z" },
        ],
      });
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          null,
          {
            sessionId: "s-bad",
            fns: [
              null,
              { name: { bad: true }, state: { phase: "active" } },
              { name: "fn1", state: { phase: { bad: true } } },
            ],
          },
        ],
      });
      writeStateFile(stateDir, "loops", {
        version: 1,
        loops: [
          null,
          { id: { bad: true }, state: { agent: ["a"], current: "x", total: null, phase: 5 } },
        ],
      });

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toHaveLength(2);
      expect(state.dispatchTasks[0]).toEqual({
        id: "unknown",
        agent: "unknown",
        status: "unknown",
        startedAt: undefined,
      });
      expect(state.dispatchTasks[1].id).toBe("good");
      expect(state.functionSessions).toEqual([
        { sessionId: "s-bad", functions: [{ name: "fn1", phase: "unknown" }] },
      ]);
      expect(state.loops).toEqual([
        { id: "unknown", agent: "unknown", current: 0, total: 0, phase: "unknown" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges function sessions with the same session id across files", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "fnstate-a", {
        version: 1,
        sessions: [{
          sessionId: "shared",
          fns: [{ name: "fn-a", state: { phase: "active" } }, { name: "dup", state: { phase: "old" } }],
        }],
      });
      writeStateFile(stateDir, "fnstate-b", {
        version: 1,
        sessions: [{
          sessionId: "shared",
          fns: [{ name: "fn-b", state: { phase: "complete" } }, { name: "dup", state: { phase: "new" } }],
        }],
      });
      const state = readRuntimeState(dir);
      expect(state.functionSessions).toEqual([{
        sessionId: "shared",
        functions: [
          { name: "fn-a", phase: "active" },
          { name: "dup", phase: "new" },
          { name: "fn-b", phase: "complete" },
        ],
      }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads all three state types from files", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", { version: 5, tasks: [{ id: "t1", agent: "a", status: "running" }] });
      writeStateFile(stateDir, "fnstate", { version: 1, sessions: [{ sessionId: "s2", fns: [{ name: "fn1", state: { phase: "active" } }] }] });
      writeStateFile(stateDir, "loops", { version: 1, loops: [{ id: "l1", state: { agent: "c", current: 1, total: 5, phase: "dispatching" } }] });

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toHaveLength(1);
      expect(state.functionSessions).toHaveLength(1);
      expect(state.loops).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles corrupt JSON files without hiding other files", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "dispatch-bad.json"), "this is not valid json", "utf-8");
      writeFileSync(
        join(stateDir, "dispatch-good.json"),
        JSON.stringify({ version: 5, tasks: [{ id: "kept", agent: "a", status: "running" }] }),
        "utf-8",
      );

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks.map((t) => t.id)).toEqual(["kept"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles non-JSON files in state directory", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      mkdirSync(stateDir, { recursive: true });
      // Non-JSON files should be ignored
      writeFileSync(join(stateDir, "README.md"), "# state directory", "utf-8");
      writeFileSync(join(stateDir, "data.bin"), Buffer.from([0, 1, 2]), "utf-8");

      const state = readRuntimeState(dir);
      expect(state.dispatchTasks).toEqual([]);
      expect(state.functionSessions).toEqual([]);
      expect(state.loops).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readRuntimeState — warning paths", () => {
  it("warns on a non-ENOENT state directory failure while returning empty state", () => {
    const dir = makeTempDir();
    const logState = beginLogTest();
    const sink = createMemorySink({ capacity: 16 });
    configureLogging({ sinks: [sink], level: "debug" });
    try {
      // `.rolebox/state` is a file, so readdirSync fails with ENOTDIR.
      mkdirSync(join(dir, ".rolebox"), { recursive: true });
      writeFileSync(join(dir, ".rolebox", "state"), "not a directory", "utf-8");
      const state = readRuntimeState(dir);
      expect(state).toEqual({ dispatchTasks: [], functionSessions: [], loops: [] });
      expect(sink.records().some((record) =>
        record.channel === "hook:state-reader" &&
        record.level === "warn" &&
        record.message.includes("directory"))).toBe(true);
    } finally {
      endLogTest(logState);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns when session scope could not read every dispatch source", () => {
    const dir = makeTempDir();
    const logState = beginLogTest();
    const sink = createMemorySink({ capacity: 16 });
    configureLogging({ sinks: [sink], level: "debug" });
    try {
      const stateDir = join(dir, ".rolebox", "state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, "dispatch-broken.json"), "{not json", "utf-8");
      const state = readRuntimeState(dir, { sessionID: "me" });
      expect(state).toEqual({ dispatchTasks: [], functionSessions: [], loops: [] });
      const record = sink.records().find((item) =>
        item.channel === "hook:state-reader" && item.message.includes("scope is incomplete"));
      expect(record).toBeDefined();
      expect(record?.fields?.sessionID).toBe("me");
    } finally {
      endLogTest(logState);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Deliberate exclusions ────────────────────────────────────────────────────

describe("readRuntimeState — deliberate exclusions", () => {
  it("ignores the dsh activerole- sidecar (a platform-specific domain)", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "activerole", {
        version: 1,
        sessions: [{ sessionId: "s1", roleId: "role-a", updatedAt: 1 }],
      });

      const state = readRuntimeState(dir);

      // The sidecar is deliberately excluded from every reader section; its
      // observability is served by the dsh routes, not this generic reader.
      expect(state.dispatchTasks).toEqual([]);
      expect(state.functionSessions).toEqual([]);
      expect(state.loops).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readRuntimeState — multiple files and session scope", () => {
  it("aggregates every state file instead of reading only the first", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch-a", {
        version: 5,
        tasks: [{ id: "task-a", agent: "a", status: "running", parentSessionId: "s" }],
      });
      writeStateFile(stateDir, "dispatch-b", {
        version: 5,
        tasks: [{ id: "task-b", agent: "b", status: "pending", parentSessionId: "s" }],
      });
      const state = readRuntimeState(dir);
      expect(state.dispatchTasks.map((t) => t.id).sort()).toEqual(["task-a", "task-b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters to a session scope when supplied", () => {
    const dir = makeTempDir();
    try {
      const stateDir = join(dir, ".rolebox", "state");
      writeStateFile(stateDir, "dispatch", {
        version: 5,
        tasks: [
          { id: "mine", agent: "a", status: "running", parentSessionId: "me" },
          { id: "theirs", agent: "b", status: "running", parentSessionId: "other" },
        ],
      });
      writeStateFile(stateDir, "fnstate", {
        version: 1,
        sessions: [
          { sessionId: "me", fns: [{ name: "mine", state: { phase: "active" } }] },
          { sessionId: "other", fns: [{ name: "theirs", state: { phase: "active" } }] },
        ],
      });
      writeStateFile(stateDir, "loops", {
        version: 1,
        loops: [
          { id: "l-mine", state: { originSessionId: "me", agent: "a", current: 1, total: 2, phase: "dispatching" } },
          { id: "l-theirs", state: { originSessionId: "other", agent: "b", current: 1, total: 2, phase: "dispatching" } },
        ],
      });
      const state = readRuntimeState(dir, { sessionID: "me" });
      expect(state.dispatchTasks.map((t) => t.id)).toEqual(["mine"]);
      expect(state.functionSessions.map((s) => s.sessionId)).toEqual(["me"]);
      expect(state.loops.map((l) => l.id)).toEqual(["l-mine"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
