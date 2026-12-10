import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import { COMPLETED_SYNC_TTL_MS } from "../../src/dispatch/config.ts";
import { pruneCompletedSyncSessions } from "../../src/dispatch/core/lifecycle-shared.ts";
import { metrics } from "../../src/dispatch/persistence/metrics.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const dirs: string[] = [];
const managers: DispatchManager[] = [];
afterEach(async () => {
  for (const manager of managers.splice(0)) {
    try { await manager.dispose(); } catch {}
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeManager(config: Record<string, unknown> = {}, client = createMockClient()): DispatchManager {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-hardening-"));
  dirs.push(dir);
  const manager = new DispatchManager(client, { taskTtlMs: 60_000, ...config } as any);
  manager.setStoreDirectory(dir);
  managers.push(manager);
  return manager;
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-state-"));
  dirs.push(dir);
  return dir;
}

describe("request-level budget enforcement", () => {
  it("rejects background launch before creating a session", async () => {
    const client = createMockClient();
    const manager = makeManager({ maxInputTokensPerRequest: 5 }, client);
    manager.getBudgetTracker().recordUsage("old", "parent-session-1", { input: 10, output: 0 }, 0);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    expect(task.status).toBe("error");
    expect(task.error).toContain("Request budget exhausted");
    expect(client.create).not.toHaveBeenCalled();
  });

  it("rejects sync dispatch with a structured budget phase", async () => {
    const client = createMockClient();
    const manager = makeManager({ maxCostPerRequest: 0.5 }, client);
    manager.getBudgetTracker().recordUsage("old", "parent-session-1", { input: 0, output: 0 }, 1);
    const err = await manager.executeSync(
      { subagent: "helper", prompt: "work", run_in_background: false },
      parentContext(),
    ).catch((e: unknown) => e) as Error;
    expect(JSON.parse(err.message).phase).toBe("budget");
    expect(client.create).not.toHaveBeenCalled();
  });

  it("rejects reopening a task while leaving it terminal", async () => {
    const manager = makeManager();
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    (manager as any).config.maxInputTokensPerRequest = 1;
    manager.getBudgetTracker().recordUsage("old", "parent-session-1", { input: 2, output: 0 }, 0);
    await expect(manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    )).rejects.toThrow(/Request budget exhausted/);
    expect(task.status).toBe("completed");
  });
});

describe("reopenForContinuation lifecycle ordering", () => {
  it("arms watchdog and persists before prompting and clears prior cleanup timer", async () => {
    let observed = { registered: false, persisted: false, status: "" };
    const mgrRef: { current?: DispatchManager } = {};
    const client = createMockClient({
      sessionPromptAsync: async (call: any) => {
        if (call?.body?.parts?.[0]?.text === "continue") {
          const mgr: any = mgrRef.current;
          const task = [...mgr.tasks.values()][0];
          observed = {
            registered: mgr.watchdog.getRegisteredTaskIds().includes(task.id),
            persisted: mgr._dirty === true || mgr._persistTimer !== undefined,
            status: task.status,
          };
        }
        return { id: "prompt" };
      },
    });
    const manager = makeManager({}, client);
    mgrRef.current = manager;
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    await manager.handleTaskCompleted(task.id);
    await manager.flushPersist();
    expect((manager as any).cleanupTimers.has(task.id)).toBe(true);
    const reopened = await manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    expect(reopened.status).toBe("running");
    expect((manager as any).cleanupTimers.has(task.id)).toBe(false);
    expect(observed).toEqual({ registered: true, persisted: true, status: "running" });
  });

  it("does not mutate a task whose status changed while messages were awaited", async () => {
    let release!: (value: unknown[]) => void;
    const messages = new Promise<unknown[]>((resolve) => { release = resolve; });
    const client = createMockClient({ sessionMessages: () => messages });
    const manager = makeManager({}, client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    const beforeStarted = task.startedAt;
    const opening = manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    await Promise.resolve();
    (manager as any).transition(task.id, ["completed"], "cancelled");
    release([]);
    await expect(opening).rejects.toThrow(/cannot be reopened/);
    expect(task.status).toBe("cancelled");
    expect(task.startedAt).toBe(beforeStarted);
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it("releases a reopened task to error when prompt fails", async () => {
    const client = createMockClient({
      sessionPromptAsync: async (call: any) => {
        if (call?.body?.parts?.[0]?.text === "continue") throw new Error("spawn failed");
        return { id: "prompt" };
      },
    });
    const manager = makeManager({}, client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    await manager.handleTaskCompleted(task.id);
    await expect(manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    )).rejects.toThrow("spawn failed");
    expect(task.status).toBe("error");
    expect(task.error).toContain("spawn failed");
    expect(manager.getInflightCount(task.parentSessionId)).toBe(0);
    expect((manager as any).watchdog.getRegisteredTaskIds()).not.toContain(task.id);
    expect((manager as any).cleanupTimers.has(task.id)).toBe(true);
  });
});

describe("inflight bookkeeping", () => {
  it("recomputes the oldest running child when the oldest finishes", async () => {
    const manager = makeManager();
    const t1 = await manager.launch({ subagent: "helper", prompt: "1", run_in_background: true }, parentContext());
    const t2 = await manager.launch({ subagent: "helper", prompt: "2", run_in_background: true }, parentContext());
    t1.startedAt = new Date(Date.now() - 10_000);
    t2.startedAt = new Date(Date.now() - 5_000);
    (manager as any).oldestStartedAtByParent.set(t1.parentSessionId, t1.startedAt.getTime());
    (manager as any).transition(t1.id, ["running"], "completed");
    expect((manager as any).oldestStartedAtByParent.get(t1.parentSessionId)).toBe(t2.startedAt.getTime());
  });

  it("does not decrement the process gauge for a pending task that never incremented it", async () => {
    const manager = makeManager();
    const mgr = manager as any;
    const gauge = metrics.gauge("inflight_tasks");
    const baseline = gauge.peek();
    const task: DispatchTask = {
      id: "bg_pending_gauge",
      sessionId: "ses_pending_gauge",
      parentSessionId: "parent-pending-gauge",
      depth: 0,
      status: "pending",
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };
    mgr.tasks.set(task.id, task);
    await mgr.handleTaskCompleted(task.id);
    expect(task.status).toBe("completed");
    expect(gauge.peek()).toBe(baseline);
    expect(manager.getInflightCount(task.parentSessionId)).toBe(0);
  });
});

describe("recovery and periodic state maintenance", () => {
  it("rebuilds the parent task index from persisted tasks", async () => {
    const dir = tempDir();
    const store = new TaskStateStore(dir);
    const task: DispatchTask = {
      id: "bg_recovered_idx",
      sessionId: "ses_done",
      parentSessionId: "parent-index",
      depth: 0,
      status: "completed",
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      completedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };
    await store.save(new Map([[task.id, task]]));
    const manager = makeManager();
    manager.setStoreDirectory(dir);
    await manager.recover();
    expect(manager.getTasksByParent("parent-index").map((t) => t.id)).toEqual([task.id]);
  });

  it("evicts expired completed-sync continuations on the sweeper tick", async () => {
    const callbacks: Array<() => unknown> = [];
    const original = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => unknown) => {
      callbacks.push(fn);
      return { unref() {} } as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    let manager: DispatchManager | undefined;
    try {
      manager = makeManager();
      const mgr = manager as any;
      const sweeper = callbacks[callbacks.length - 1];
      expect(sweeper).toBeDefined();
      mgr.completedSyncSessions.set("sync_old", "ses_old");
      mgr.completedSyncOwners.set("sync_old", "parent");
      mgr.completedSyncSessionsSetAt.set("sync_old", Date.now() - COMPLETED_SYNC_TTL_MS - 1);
      mgr.completedSyncSessions.set("sync_new", "ses_new");
      mgr.completedSyncOwners.set("sync_new", "parent");
      mgr.completedSyncSessionsSetAt.set("sync_new", Date.now());
      await sweeper();
      expect(mgr.completedSyncSessions.has("sync_old")).toBe(false);
      expect(mgr.completedSyncOwners.has("sync_old")).toBe(false);
      expect(mgr.completedSyncSessions.get("sync_new")).toBe("ses_new");
    } finally {
      globalThis.setInterval = original;
      if (manager) await manager.dispose();
    }
  });
});

describe("session existence and failure reasons", () => {
  it("does not declare 'Session no longer exists' for an unverifiable null lookup", async () => {
    const client = createMockClient({
      sessionStatus: () => Promise.resolve(null),
      sessionGet: () => Promise.resolve(null),
      sessionMessages: () => Promise.resolve([{
        info: { role: "assistant", id: "m1", finish: "stop" },
        parts: [{ type: "text", text: "done" }],
      }]),
    });
    const manager = makeManager({}, client);
    const task = await manager.launch({ subagent: "helper", prompt: "work", run_in_background: true }, parentContext());
    await (manager as any).evaluateAndComplete(task.id, "global-sweep");
    expect(task.status).not.toBe("error");
    expect(task.error ?? "").not.toContain("Session no longer exists");
  });

  it("returns the real task error from getResult for failed tasks", async () => {
    const manager = makeManager();
    const task = await manager.launch({ subagent: "helper", prompt: "work", run_in_background: true }, parentContext());
    (manager as any).handleTaskError(task.id, "provider exploded");
    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("expired");
    expect(result.error).toBe("provider exploded");
  });
});

describe("sync continuation ownership", () => {
  it("rejects a completed sync session continuation from another parent", async () => {
    const client = createMockClient();
    const manager = makeManager({}, client);
    await manager.executeSync(
      { subagent: "helper", prompt: "work", run_in_background: false },
      parentContext({ sessionID: "parent-A" }),
    );
    const syncTaskId = [...(manager as any).completedSyncSessions.keys()][0];
    expect(syncTaskId).toBeDefined();
    await expect(manager.executeSync(
      { subagent: "helper", prompt: "continue", run_in_background: false, session_id: syncTaskId },
      parentContext({ sessionID: "parent-B" }),
    )).rejects.toThrow(/not found or has no session/);
    const result = await manager.executeSync(
      { subagent: "helper", prompt: "continue", run_in_background: false, session_id: syncTaskId },
      parentContext({ sessionID: "parent-A" }),
    );
    expect(result).toBe("Hello from subagent");
  });

  it("refreshes continuation TTL and owner after each successful sync continuation", async () => {
    const manager = makeManager();
    const context = parentContext({ sessionID: "parent-ttl" });
    await manager.executeSync(
      { subagent: "helper", prompt: "work", run_in_background: false },
      context,
    );
    const mgr = manager as any;
    const syncTaskId = [...mgr.completedSyncSessions.keys()][0] as string;
    expect(syncTaskId).toBeDefined();
    mgr.completedSyncSessionsSetAt.set(syncTaskId, Date.now() - COMPLETED_SYNC_TTL_MS - 1);
    mgr.completedSyncOwners.set(syncTaskId, "parent-ttl");
    const before = mgr.completedSyncSessionsSetAt.get(syncTaskId) as number;
    await manager.executeSync(
      { subagent: "helper", prompt: "continue", run_in_background: false, session_id: syncTaskId },
      context,
    );
    const refreshed = mgr.completedSyncSessionsSetAt.get(syncTaskId) as number;
    expect(refreshed).toBeGreaterThan(before);
    expect(mgr.completedSyncOwners.get(syncTaskId)).toBe("parent-ttl");
    expect(pruneCompletedSyncSessions(
      mgr.completedSyncSessions,
      mgr.completedSyncSessionsSetAt,
      COMPLETED_SYNC_TTL_MS,
      Date.now(),
      mgr.completedSyncOwners,
    )).toBe(0);
    expect(mgr.completedSyncSessions.has(syncTaskId)).toBe(true);
    await expect(manager.executeSync(
      { subagent: "helper", prompt: "again", run_in_background: false, session_id: syncTaskId },
      parentContext({ sessionID: "parent-other" }),
    )).rejects.toThrow(/not found or has no session/);
  });
});
