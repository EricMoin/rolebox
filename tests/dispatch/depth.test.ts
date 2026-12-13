import { createMockClient } from "./helpers.ts";
import { describe, it, expect, afterEach } from "vitest";
import { createPathsMockPayload } from "../helpers/paths-mock.ts";
import { vi } from "vitest";
import { clearSentFinalNotifies, clearParentQueues } from "../../src/dispatch/notification.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { createDispatchTestHarness } from "../helpers/dispatch.ts";

const harness = createDispatchTestHarness({ prefix: "dispatch-depth-" });

afterEach(async () => {
  clearSentFinalNotifies();
  clearParentQueues();
  await harness.disposeAll();
});

// ── T1: computeDepth returns 0/1/2 correctly ────────────────────────

describe("T1: computeDepth returns 0/1/2 correctly", () => {
  it("returns 0 for unknown session (no parent task)", () => {
    const manager = makeDepthManager();
    const mgr = manager as any;
    expect(mgr.computeDepth("unknown-session")).toBe(0);
  });

  it("returns 1 when parent session maps to a depth-0 task", () => {
    const manager = makeDepthManager();
    const mgr = manager as any;

    // Register a depth-0 parent task
    const parentTask = makeDepthTask({ id: "root-task", depth: 0, sessionId: "ses_root" });
    mgr.tasks.set("root-task", parentTask);
    mgr.sessionToTask.set("ses_root", "root-task");

    expect(mgr.computeDepth("ses_root")).toBe(1);
  });

  it("returns 2 for grandchild (parent depth=1)", () => {
    const manager = makeDepthManager();
    const mgr = manager as any;

    // Chain: ses_root -> root-task (depth=0) -> ses_child -> child-task (depth=1)
    const rootTask = makeDepthTask({ id: "root-task", depth: 0, sessionId: "ses_root" });
    const childTask = makeDepthTask({ id: "child-task", depth: 1, sessionId: "ses_child" });

    mgr.tasks.set("root-task", rootTask);
    mgr.tasks.set("child-task", childTask);
    mgr.sessionToTask.set("ses_root", "root-task");
    mgr.sessionToTask.set("ses_child", "child-task");

    expect(mgr.computeDepth("ses_child")).toBe(2);
  });

  it("returns 0 when parentTaskId exists but task not in map", () => {
    const manager = makeDepthManager();
    const mgr = manager as any;

    mgr.sessionToTask.set("orphan-session", "missing-task");
    // No task in this.tasks — should fall back to 0
    expect(mgr.computeDepth("orphan-session")).toBe(0);
  });
});

// ── T2: sync dispatch at depth 1 THROWS ────────────────────────────

describe("T2: sync dispatch at depth 1 THROWS", () => {
  it("throws 'Synchronous dispatch forbidden' when parent has depth > 0", async () => {
    const manager = makeDepthManager();
    const mgr = manager as any;
    const ctx = { sessionID: "deep-session", agent: "deep-agent", directory: "/tmp" };

    // Map deep-session to a task with depth=1
    const deepTask = makeDepthTask({ id: "deep-task", depth: 1, sessionId: "deep-session" });
    mgr.tasks.set("deep-task", deepTask);
    mgr.sessionToTask.set("deep-session", "deep-task");

    await expect(
      manager.executeSync(
        { subagent: "helper", prompt: "should fail", run_in_background: false },
        ctx,
      ),
    ).rejects.toThrow(/Synchronous dispatch forbidden/);
  });
});

// ── T3: sync dispatch at depth 0 ALLOWED ────────────────────────────

describe("T3: sync dispatch at depth 0 ALLOWED", () => {
  it("returns the sync result when no parent task exists (depth guard passes)", async () => {
    const manager = makeDepthManager();
    const ctx = { sessionID: "shallow-session", agent: "shallow-agent", directory: "/tmp" };

    const result = await manager.executeSync(
      { subagent: "helper", prompt: "work", run_in_background: false },
      ctx,
    );

    expect(result).toBe("Hello from subagent");
  });
});

// ── T4: background dispatch at any depth allowed ────────────────────

describe("T4: background dispatch at any depth allowed", () => {
  it.each([
    { parentDepth: 1, sessionId: "mid-session" },
    { parentDepth: 2, sessionId: "deep2-session" },
  ])("allows background launch from a depth-$parentDepth parent", async ({ parentDepth, sessionId }) => {
    const manager = makeDepthManager();
    const mgr = manager as any;
    const ctx = { sessionID: sessionId, agent: "parent-agent", directory: "/tmp" };
    const parentTask = makeDepthTask({
      id: `parent-task-${parentDepth}`,
      depth: parentDepth,
      sessionId,
    });
    mgr.tasks.set(parentTask.id, parentTask);
    mgr.sessionToTask.set(sessionId, parentTask.id);

    const task = await manager.launch(
      { subagent: "helper", prompt: "bg-deep", run_in_background: true },
      ctx,
    );

    expect(task.status).toBe("running");
    expect(task.depth).toBe(parentDepth + 1);
    expect(task.sessionId).toBeTruthy();
    expect(task.error).toBeUndefined();
  });
});

// ── T5: depth survives serialize→recover ────────────────────────────

describe("T5: depth survives serialize→recover", () => {
  it("preserves depth through save→load round-trip", async () => {
    const dir = harness.tempStoreDir("depth-test-");

    vi.resetModules();
    vi.doMock("../../src/cli/paths", () => createPathsMockPayload({
      getDataDir: () => dir,
    }));

    const { TaskStateStore } = await import("../../src/dispatch/persistence/task-store.ts");

    const store = new TaskStateStore(dir);
    const task = makeDepthTask({ id: "persist-test", depth: 2, sessionId: "ses_persist" });
    const tasks = new Map([[task.id, task]]);
    await store.save(tasks);

    const loaded = store.load();
    expect(loaded).not.toBeNull();

    const restored = loaded!.tasks.get("persist-test");
    expect(restored).toBeDefined();
    expect(restored!.depth).toBe(2);
  });

  it("defaults depth to 0 for tasks saved before v5 schema", async () => {
    const dir = harness.tempStoreDir("depth-default-test-");

    vi.resetModules();
    vi.doMock("../../src/cli/paths", () => createPathsMockPayload({
      getDataDir: () => dir,
    }));

    const { TaskStateStore } = await import("../../src/dispatch/persistence/task-store.ts");

    const store = new TaskStateStore(dir);
    const task = makeDepthTask({ id: "no-depth-task", sessionId: "ses_old" });
    // Create task without explicit depth to simulate pre-v5 data
    const taskNoDepth = { ...task } as any;
    delete taskNoDepth.depth;

    const tasks = new Map([["no-depth-task", taskNoDepth as DispatchTask]]);
    await store.save(tasks);

    const loaded = store.load();
    expect(loaded).not.toBeNull();

    const restored = loaded!.tasks.get("no-depth-task");
    expect(restored).toBeDefined();
    // Should default to 0
    expect(restored!.depth).toBe(0);
  });
});

// ── Helpers ─────────────────────────────────────────────────────────

function makeDepthManager() {
  const client = createMockClient();
  return harness.newManager(client, {
    taskTtlMs: 60_000,
  } as any);
}

function makeDepthTask(overrides: Partial<DispatchTask> & Record<string, unknown> = {}): DispatchTask {
  return {
    id: "bg_test123",
    sessionId: "ses_abc",
    parentSessionId: "ses_parent",
    depth: 0,
    status: "running",
    agent: "test-agent",
    prompt: "do something",
    startedAt: new Date(),
    progress: { lastUpdate: new Date(), toolCalls: 0 },
    // Required by DispatchTask; 0 = normal priority (production default).
    priority: 0,
    ...overrides,
  };
}
