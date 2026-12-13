import { describe, it, expect, beforeEach, vi } from "vitest";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import { rmSync, readdirSync, existsSync } from "node:fs";
import {
  clearParentQueues,
  clearSentFinalNotifies,
} from "../../src/dispatch/notification.ts";
import { join } from "node:path";
import {
  createMockClient,
  makeSessionInfo,
  parentContext,
} from "./helpers.ts";
import { resultSidecarPath } from "../../src/dispatch/completion/result-extractor.ts";
import {
  fastConfig,
  lazyFetchConfig,
  useManagerTestFixture,
} from "./helpers/manager-fixture.ts";

const { makeTempDir, makeManager, storeDirFor, flushMicrotasks } = useManagerTestFixture();

describe("recover()", () => {
  function createTempDir(): string {
    return makeTempDir("manager-recover-test-");
  }

  beforeEach(() => {
    clearParentQueues();
    clearSentFinalNotifies();
  });

  it("recover() with no persisted state is a no-op", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const notifySpy = vi.spyOn(manager, "notifyCompletion");
    const dir = storeDirFor(manager);

    await manager.recover();

    expect(client.get).not.toHaveBeenCalled();
    expect(notifySpy).not.toHaveBeenCalled();
    expect((manager as any).tasks.size).toBe(0);
    expect(manager.getTasksByParent("parent-session-1")).toEqual([]);
    const stateDir = join(dir, ".rolebox", "state");
    const dispatchStateFiles = existsSync(stateDir)
      ? readdirSync(stateDir).filter((f) => /^dispatch-.*\.json$/.test(f))
      : [];
    expect(dispatchStateFiles).toEqual([]);
  });

  it("recover() restores running tasks and re-registers them with poller", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();

    // Manually persist tasks via TaskStateStore
    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const runningTask: DispatchTask = {
      id: "bg_recovered",
      sessionId: "ses_alive",
      parentSessionId: "ses_parent",
      status: "running",
      agent: "helper",
      prompt: "work",
      description: "recovered task",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(runningTask.id, runningTask);
    await store.save(tasks);

    // Create manager simulating restart
    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);

    await manager.recover();

    // Running task should be in memory
    const loaded = manager.getTask("bg_recovered");
    expect(loaded).toBeDefined();
    expect(loaded!.status).toBe("running");

    // Poller should have the running task registered
    expect((manager as any).watchdog.getRegisteredTaskIds().length).toBe(1);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover() marks dead sessions as error", async () => {
    const tempDir = createTempDir();
    const client = createMockClient({
      sessionGet: () =>
        Promise.resolve(null), // dead session returns null
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const runningTask: DispatchTask = {
      id: "bg_dead",
      sessionId: "ses_dead",
      parentSessionId: "ses_parent",
      status: "running",
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(runningTask.id, runningTask);
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);

    await manager.recover();

    const loaded = manager.getTask("bg_dead");
    expect(loaded).toBeDefined();
    expect(loaded!.status).toBe("error");
    expect(loaded!.error).toContain("Session lost");
    expect(loaded!.error).toContain("re-dispatch with dispatch");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover() handles session.get API error gracefully", async () => {
    const tempDir = createTempDir();
    const client = createMockClient({
      sessionGet: () => {
        throw new Error("connection failed");
      },
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const runningTask: DispatchTask = {
      id: "bg_err",
      sessionId: "ses_err",
      parentSessionId: "ses_parent",
      status: "running",
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(runningTask.id, runningTask);
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);

    await manager.recover();

    const loaded = manager.getTask("bg_err");
    expect(loaded).toBeDefined();
    expect(loaded!.status).toBe("error");
    expect(loaded!.error).toContain("verification failed");
    expect(loaded!.error).toContain("re-dispatch with dispatch");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover() removes pending tasks and notifies parent with lost task list", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const pendingTask: DispatchTask = {
      id: "bg_pending",
      sessionId: "ses_pending",
      parentSessionId: "ses_parent",
      status: "pending",
      agent: "helper",
      prompt: "work",
      description: "my pending work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(pendingTask.id, pendingTask);
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);

    await manager.recover();

    // Pending task is removed
    expect(manager.getTask("bg_pending")).toBeUndefined();

    // Parent was notified about the lost pending task
    expect(client.prompt).toHaveBeenCalled();
    const notifyCalls = (client.prompt as any).mock.calls;
    const lostPendingCall = notifyCalls.find(
      (c: any) => c[1]?.parts?.[0]?.text?.includes("PENDING TASKS DROPPED"),
    );
    expect(lostPendingCall).toBeDefined();
    const notifyText: string = lostPendingCall[1].parts[0].text;
    expect(notifyText).toContain("my pending work");
    expect(notifyText).toContain("re-dispatch");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover() groups multiple pending tasks by parent and sends one notification per parent", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    for (let i = 0; i < 3; i++) {
      const pt: DispatchTask = {
        id: `bg_pen_${i}`,
        sessionId: `ses_p${i}`,
        parentSessionId: "ses_parent",
        status: "pending",
        agent: "helper",
        prompt: "work",
        description: `pending task ${i}`,
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(pt.id, pt);
    }
    // Another parent with one pending task
    const otherParentTask: DispatchTask = {
      id: "bg_other",
      sessionId: "ses_other",
      parentSessionId: "ses_other_parent",
      status: "pending",
      agent: "helper",
      prompt: "work",
      description: "other parent pending",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(otherParentTask.id, otherParentTask);
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);

    await manager.recover();

    // All pending tasks removed
    expect(manager.getTask("bg_pen_0")).toBeUndefined();
    expect(manager.getTask("bg_other")).toBeUndefined();

    // Two notification calls: one for ses_parent, one for ses_other_parent
    const notifyCalls = (client.prompt as any).mock.calls.filter(
      (c: any) => c[1]?.parts?.[0]?.text?.includes("PENDING TASKS DROPPED"),
    );
    expect(notifyCalls.length).toBe(2);

    // Two notification calls — one per parent
    const parentCall = notifyCalls.find(
      (c: any) => c[0] === "ses_parent",
    );
    expect(parentCall).toBeDefined();
    const parentText: string = parentCall[1].parts[0].text;
    expect(parentText).toContain("count: 3");
    expect(parentText).toContain("pending task 0");
    expect(parentText).toContain("pending task 2");

    // Other parent: should list 1 task
    const otherCall = notifyCalls.find(
      (c: any) => c[0] === "ses_other_parent",
    );
    expect(otherCall).toBeDefined();
    const otherText: string = otherCall[1].parts[0].text;
    expect(otherText).toContain("count: 1");
    expect(otherText).toContain("other parent pending");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover registers all running tasks with poller", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();
    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    for (let i = 0; i < 3; i++) {
      const t: DispatchTask = {
        id: `bg_rec_${i}`,
        sessionId: `ses_${i}`,
        parentSessionId: "ses_parent",
        status: "running",
        agent: "helper",
        prompt: "work",
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(t.id, t);
    }
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    const mgr = manager as any;
    expect(mgr.watchdog.getRegisteredTaskIds().length).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(manager.getTask(`bg_rec_${i}`)?.status).toBe("running");
    }

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("inflight counter reflects recovered running tasks", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();
    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    for (let i = 0; i < 3; i++) {
      const t: DispatchTask = {
        id: `bg_inf_${i}`,
        sessionId: `ses_${i}`,
        parentSessionId: "ses_parent",
        status: "running",
        agent: "helper",
        prompt: "work",
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(t.id, t);
    }
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    const mgr = manager as any;
    expect(mgr.getInflightCount("ses_parent")).toBe(3);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("inflight counter only counts re-attached tasks — dead sessions excluded", async () => {
    const tempDir = createTempDir();

    // 5 running tasks, 3 sessions dead, 2 alive
    const sessionData = new Set(["ses_1", "ses_2"]);
    const client = createMockClient({
      sessionGet: (sid: string) => {
        if (sessionData.has(sid)) {
          return Promise.resolve(makeSessionInfo({ id: sid }));
        }
        return Promise.resolve(null); // dead session returns null
      },
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    for (let i = 1; i <= 5; i++) {
      const t: DispatchTask = {
        id: `bg_rec_${i}`,
        sessionId: `ses_${i}`,
        parentSessionId: "ses_parent",
        status: "running",
        agent: "helper",
        prompt: "work",
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(t.id, t);
    }
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    const mgr = manager as any;
    // Only ses_1 and ses_2 re-attached — getInflightCount must be 2, not 5
    expect(mgr.getInflightCount("ses_parent")).toBe(2);

    // Dead ones are errored
    for (let i = 3; i <= 5; i++) {
      const t = manager.getTask(`bg_rec_${i}`);
      expect(t?.status).toBe("error");
    }

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("after recovery, completing a task decrements inflight and notifies with correct remaining count", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();
    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    for (let i = 0; i < 2; i++) {
      const t: DispatchTask = {
        id: `bg_notify_${i}`,
        sessionId: `ses_notify_${i}`,
        parentSessionId: "ses_parent",
        status: "running",
        agent: "helper",
        prompt: "work",
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(t.id, t);
    }
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    const mgr = manager as any;

    // Both re-attached — inflight should be 2
    expect(mgr.getInflightCount("ses_parent")).toBe(2);

    // Complete task 0
    const task0 = manager.getTask("bg_notify_0");
    expect(task0?.status).toBe("running");
    mgr.handleTaskCompleted("bg_notify_0");

    // After leaveRunning, inflight decremented to 1
    expect(mgr.getInflightCount("ses_parent")).toBe(1);
    expect(manager.getTask("bg_notify_0")!.status).toBe("completed");

    // Complete task 1 — should reach 0 and clean up entry
    mgr.handleTaskCompleted("bg_notify_1");
    expect(mgr.getInflightCount("ses_parent")).toBe(0);
    expect(manager.getTask("bg_notify_1")!.status).toBe("completed");

    rmSync(tempDir, { recursive: true, force: true });
  });

  // ── 11b. Task 11: authoritative inflight rebuild + terminal notify ──

  it("Task-11: authoritative getInflightCount after recovery", async () => {
    const tempDir = createTempDir();

    // 5 running tasks across 2 parents: parent-A has 3 tasks, parent-B has 2
    // sessions ses_a1, ses_a3, ses_b1 alive; ses_a2, ses_b2 dead
    const aliveSessions = new Set(["ses_a1", "ses_a3", "ses_b1"]);
    const client = createMockClient({
      sessionGet: (sid: string) => {
        if (aliveSessions.has(sid)) {
          return Promise.resolve(makeSessionInfo({ id: sid }));
        }
        return Promise.resolve(null); // dead session returns null
      },
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();

    const taskDefs = [
      { id: "bg_a1", sid: "ses_a1", parent: "parent-A" },
      { id: "bg_a2", sid: "ses_a2", parent: "parent-A" },
      { id: "bg_a3", sid: "ses_a3", parent: "parent-A" },
      { id: "bg_b1", sid: "ses_b1", parent: "parent-B" },
      { id: "bg_b2", sid: "ses_b2", parent: "parent-B" },
    ];
    for (const td of taskDefs) {
      const t: DispatchTask = {
        id: td.id,
        sessionId: td.sid,
        parentSessionId: td.parent,
        status: "running",
        agent: "helper",
        prompt: "work",
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(t.id, t);
    }
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    const mgr = manager as any;

    // Authoritative: only actually re-attached running tasks count
    expect(mgr.getInflightCount("parent-A")).toBe(2); // ses_a1, ses_a3 alive; ses_a2 dead
    expect(mgr.getInflightCount("parent-B")).toBe(1); // ses_b1 alive; ses_b2 dead

    // Dead sessions are errored
    expect(manager.getTask("bg_a2")!.status).toBe("error");
    expect(manager.getTask("bg_b2")!.status).toBe("error");

    // Alive sessions are running
    expect(manager.getTask("bg_a1")!.status).toBe("running");
    expect(manager.getTask("bg_a3")!.status).toBe("running");
    expect(manager.getTask("bg_b1")!.status).toBe("running");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("Task-11: session-lost on recover → parent notified via notifyCompletion", async () => {
    const tempDir = createTempDir();
    const client = createMockClient({
      sessionGet: () =>
        Promise.resolve(null), // session lost → null
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const task: DispatchTask = {
      id: "bg_session_lost",
      sessionId: "ses_dead",
      parentSessionId: "ses_parent",
      status: "running",
      agent: "helper",
      prompt: "work",
      description: "session-lost notify test",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(task.id, task);
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    // Task is errored
    const loaded = manager.getTask("bg_session_lost");
    expect(loaded!.status).toBe("error");
    expect(loaded!.error).toContain("Session lost");

    // Flush the async notification through the queue.
    await flushMicrotasks();
    const notifyCalls = (client.prompt as any).mock.calls;
    const completionCall = notifyCalls.find(
      (c: any) => c[0] === "ses_parent" && c[1]?.noReply === false,
    );
    expect(completionCall).toBeDefined();
    const notifyText: string = completionCall[1].parts[0].text;
    expect(notifyText).toContain("session-lost notify test");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("Task-11: verification-failed on recover → parent notified via notifyCompletion", async () => {
    const tempDir = createTempDir();
    const client = createMockClient({
      sessionGet: () => {
        throw new Error("connection failed");
      },
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const task: DispatchTask = {
      id: "bg_verify_fail",
      sessionId: "ses_broken",
      parentSessionId: "ses_parent",
      status: "running",
      agent: "helper",
      prompt: "work",
      description: "verify-failed notify test",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(task.id, task);
    await store.save(tasks);

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    // Task is errored
    const loaded = manager.getTask("bg_verify_fail");
    expect(loaded!.status).toBe("error");
    expect(loaded!.error).toContain("verification failed");

    // Flush the async notification.
    await flushMicrotasks();
    const notifyCalls = (client.prompt as any).mock.calls;
    const completionCall = notifyCalls.find(
      (c: any) => c[0] === "ses_parent" && c[1]?.noReply === false,
    );
    expect(completionCall).toBeDefined();
    const notifyText: string = completionCall[1].parts[0].text;
    expect(notifyText).toContain("verify-failed notify test");

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover() does NOT eagerly fetch for completed tasks without result (v3 backward compat)", async () => {
    const tempDir = createTempDir();
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "recovered lazy output" }],
            },
          ]),
    });

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const completedTask: DispatchTask = {
      id: "bg_v3_completed",
      sessionId: "ses_v3",
      parentSessionId: "ses_parent",
      status: "completed",
      agent: "helper",
      prompt: "work",
      description: "v3 completed task without result",
      startedAt: new Date(Date.now() - 60000),
      completedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(completedTask.id, completedTask);
    await store.save(tasks);

    (client.messages as any).mock.calls.length = 0;

    const manager = makeManager(client, lazyFetchConfig);
    manager.setStoreDirectory(tempDir);
    await manager.recover();

    expect((client.messages as any).mock.calls.length).toBe(0);

    const sidecarPath = resultSidecarPath("bg_v3_completed", storeDirFor(manager));
    expect(existsSync(sidecarPath)).toBe(false);

    const result = await manager.getResult("bg_v3_completed");
    expect(result.kind).toBe("ok");
    expect(result.text).toBe("recovered lazy output");

    expect((client.messages as any).mock.calls.length).toBe(1);
    expect(existsSync(sidecarPath)).toBe(true);

    const loaded = manager.getTask("bg_v3_completed");
    expect(loaded?.result).toBeDefined();

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("recover() restores outbox and sweeper is running", async () => {
    const tempDir = createTempDir();
    const client = createMockClient();

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const task: DispatchTask = {
      id: "bg_outbox",
      sessionId: "ses_out",
      parentSessionId: "ses_parent",
      status: "completed",
      agent: "helper",
      prompt: "work",
      description: "outbox sweeper test",
      startedAt: new Date(),
      completedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(task.id, task);
    await store.save(tasks, new Set(["bg_outbox"]));

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    const mgr = manager as any;
    await manager.recover();

    expect(mgr.notifyOutbox.has("bg_outbox")).toBe(true);

    expect(mgr.sweeperTimer).toBeDefined();

    rmSync(tempDir, { recursive: true, force: true });
  });
});
