import { describe, it, expect, afterEach, vi } from "vitest";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import { rmSync } from "node:fs";
import {
  clearParentQueues,
  clearSentFinalNotifies,
} from "../../src/dispatch/notification.ts";
import { createMockClient, parentContext } from "./helpers.ts";
import { fastConfig, useManagerTestFixture } from "./helpers/manager-fixture.ts";

const { makeTempDir, makeManager, flushMicrotasks, makeManagerWithSweepTick } =
  useManagerTestFixture();

describe("T8: Notification outbox", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearSentFinalNotifies();
    clearParentQueues();
  });

  it("sweeper retries then prunes after task is removed from tasks map", async () => {
    let notifyAttempts = 0;
    const client = createMockClient({
      sessionPromptAsync: (call: any) => {
        const body = call?.body ?? {};
        if ("noReply" in body) {
          notifyAttempts++;
          return Promise.reject(new Error("network error"));
        }
        return Promise.resolve({ id: "prompt-1" });
      },
    });

    const { manager, sweepCb } = makeManagerWithSweepTick(client, fastConfig);
    const mgr = manager as any;
    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );
    task.status = "completed";
    task.completedAt = new Date();
    mgr.notifyOutbox.add(task.id);

    vi.useFakeTimers();
    try {
      const firstSweep = sweepCb();
      await flushMicrotasks();
      expect(notifyAttempts).toBe(1);

      await vi.advanceTimersByTimeAsync(500);
      await flushMicrotasks();
      expect(notifyAttempts).toBe(2);

      await vi.advanceTimersByTimeAsync(1000);
      await flushMicrotasks();
      expect(notifyAttempts).toBe(3);

      await vi.advanceTimersByTimeAsync(2000);
      await flushMicrotasks();
      await firstSweep;
      expect(notifyAttempts).toBe(4);
      expect(mgr.notifyOutbox.has(task.id)).toBe(true);
      expect(manager.hasFinalNotificationBeenSent(task.id)).toBe(false);

      mgr.tasks.delete(task.id);
      await sweepCb();
      expect(notifyAttempts).toBe(4);
      expect(mgr.notifyOutbox.has(task.id)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    mgr.flushPersistSync();
  });

  it("sweeper prunes tasks already notified via hasFinalNotifyBeenSent", async () => {
    const client = createMockClient();
    const { manager, sweepCb } = makeManagerWithSweepTick(client, fastConfig);
    const mgr = manager as any;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );
    task.status = "completed";
    task.completedAt = new Date();

    const result = await mgr.notifyCompletion(task, 0);
    expect(result).toBe(true);

    expect(manager.hasFinalNotificationBeenSent(task.id)).toBe(true);

    mgr.notifyOutbox.add(task.id);
    expect(mgr.notifyOutbox.has(task.id)).toBe(true);

    await sweepCb();
    expect(mgr.notifyOutbox.has(task.id)).toBe(false);

    mgr.flushPersistSync();
  });

  // Regression: a queued FINAL notification whose first send failed must be
  // retried by the sweeper EVEN WHEN unrelated tasks are inflight for the same
  // parent. A previous "defensive guard" deleted such notifications whenever
  // getInflightCount(parent) > 0, silently dropping the completion signal and
  // hanging the parent forever. Everything in the outbox is a final notification
  // by construction (materializeAndNotify only enqueues when remaining === 0), so
  // the sweeper must rely solely on hasFinalNotifyBeenSent for idempotency.
  it("sweeper retries queued final notification while an unrelated sibling is inflight", async () => {
    let finalNotifyAttempts = 0;
    const client = createMockClient({
      sessionPromptAsync: (...args: any[]) => {
        const opts = args[0] as any;
        // Count final-notification (noReply:false) attempts; always succeed so the
        // sweeper delivers on its first try. We simulate the "initial send failed"
        // state by parking the task in the outbox directly (below) rather than
        // driving notifyCompletion's slow backoff loop.
        if (opts?.body && opts.body.noReply === false) {
          finalNotifyAttempts++;
        }
        return Promise.resolve({ id: "prompt-1" });
      },
    });

    const { manager, sweepCb } = makeManagerWithSweepTick(client, fastConfig);
    const mgr = manager as any;

    // Task A is the last of its cohort → final notification. Simulate that its
    // initial send failed by parking it in the outbox without a recorded delivery.
    const taskA = await manager.launch(
      { subagent: "h", prompt: "A", run_in_background: true },
      parentContext(),
    );
    taskA.status = "completed";
    taskA.completedAt = new Date();
    mgr.notifyOutbox.add(taskA.id);
    expect(manager.hasFinalNotificationBeenSent(taskA.id)).toBe(false);
    expect(mgr.notifyOutbox.has(taskA.id)).toBe(true);

    // An UNRELATED new task for the SAME parent is now inflight.
    const taskB = await manager.launch(
      { subagent: "h", prompt: "B", run_in_background: true },
      parentContext(),
    );
    expect(taskB.status).toBe("running");
    expect(mgr.getInflightCount(taskA.parentSessionId)).toBeGreaterThan(0);

    // Sweeper must retry and deliver A's final notification — NOT drop it.
    await sweepCb();

    expect(manager.hasFinalNotificationBeenSent(taskA.id)).toBe(true);
    expect(finalNotifyAttempts).toBeGreaterThanOrEqual(1);
    expect(mgr.notifyOutbox.has(taskA.id)).toBe(false);

    mgr.flushPersistSync();
  });

  it("recover repopulates outbox from persisted v4 state", async () => {
    const tempDir = makeTempDir("manager-outbox-recover-");
    const client = createMockClient();

    const store = new TaskStateStore(tempDir);
    const tasks = new Map<string, DispatchTask>();
    const task: DispatchTask = {
      id: "bg_test",
      sessionId: "ses_test",
      parentSessionId: "ses_parent",
      status: "completed",
      agent: "helper",
      prompt: "work",
      description: "outbox recover test",
      startedAt: new Date(),
      completedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
      depth: 0,
      // Required by DispatchTask; 0 = normal priority (production default).
      priority: 0,
    };
    tasks.set(task.id, task);
    await store.save(tasks, new Set(["bg_test"]));

    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(tempDir);
    const mgr = manager as any;
    await manager.recover();

    expect(mgr.notifyOutbox.has("bg_test")).toBe(true);

    rmSync(tempDir, { recursive: true, force: true });
  });

  it("sweeper timer is cleared on flushPersistSync", () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    expect(mgr.sweeperTimer).toBeDefined();

    manager.flushPersistSync();

    expect(mgr.sweeperTimer).toBeUndefined();
  });
});

describe("Task 13: completion stability re-confirmation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── 13. task-terminated listeners ─────────────────────────

  describe("task-terminated listeners", () => {
    it("register then complete fires callback with correct (taskId, status)", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);

      await mgr.handleTaskCompleted(task.id);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "completed");
    });

    it("a throwing listener does not prevent other listeners from firing", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const throwing = vi.fn(() => {
        throw new Error("listener boom");
      });
      const healthy = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, throwing);
      manager.onTaskTerminated(task.id, healthy);

      await mgr.handleTaskCompleted(task.id);

      expect(throwing).toHaveBeenCalledTimes(1);
      expect(healthy).toHaveBeenCalledTimes(1);
      expect(healthy).toHaveBeenCalledWith(task.id, "completed");
    });

    it("fire-once: after notify, listeners set is cleared", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);

      await mgr.handleTaskCompleted(task.id);
      expect(callback).toHaveBeenCalledTimes(1);

      // After fire-once, the map entry should be deleted
      expect(mgr.taskTerminatedListeners.has(task.id)).toBe(false);

      // Calling handleTaskCompleted again (no-op since already terminal)
      // should NOT trigger the callback again
      await mgr.handleTaskCompleted(task.id);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it("removeTaskTerminatedListener prevents callback from firing", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);
      manager.removeTaskTerminatedListener(task.id, callback);

      await mgr.handleTaskCompleted(task.id);

      expect(callback).not.toHaveBeenCalled();
    });

    it("task error fires listener with error status", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);

      mgr.handleTaskError(task.id, "something broke");

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "error");
    });

    it("task timeout fires listener with timeout status", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);

      mgr.handleTaskTimeout(task.id, "timed out");

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "timeout");
    });

    it("cancel fires listener with cancelled status", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);

      await manager.cancelTask(task.id);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "cancelled");
    });

    it("notifyTerminated with no listeners is a no-op", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      // No listener registered — completion still succeeds synchronously.
      await manager.handleTaskCompleted(task.id);
      expect(task.status).toBe("completed");
      expect(task.completedAt).toBeInstanceOf(Date);
      expect(mgr.taskTerminatedListeners.has(task.id)).toBe(false);
      expect(mgr.taskTerminatedListeners.size).toBe(0);
    });

    it("listen-after-terminate: already-completed task fires callback once (async)", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      // Make the task already completed (simulating task finishing
      // before the loop coordinator registers its listener)
      mgr.handleTaskCompleted(task.id);
      expect(task.status).toBe("completed");

      // Register the terminated listener AFTER the task is already terminal
      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);

      // Callback must NOT have fired synchronously (async delivery)
      expect(callback).toHaveBeenCalledTimes(0);

      // Flush microtasks — the immediate-fire microtask fires here
      await Promise.resolve(); // flush the immediate-fire microtask
      expect(callback).toHaveBeenCalledTimes(1);

      // Callback fires exactly once with the correct status
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "completed");

      // Listener set is cleaned up (fire-once semantics)
      expect(mgr.taskTerminatedListeners.has(task.id)).toBe(false);
    });

    it("listen-after-terminate: error task fires callback once (async)", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      mgr.handleTaskError(task.id, "something broke");
      expect(task.status).toBe("error");

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);
      expect(callback).toHaveBeenCalledTimes(0); // not sync

      await Promise.resolve(); // flush the immediate-fire microtask
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "error");

      // Fire-once: listener set cleaned up
      expect(mgr.taskTerminatedListeners.has(task.id)).toBe(false);
    });

    it("listen-after-terminate: cancelled task fires callback once (async)", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      await manager.cancelTask(task.id);
      expect(task.status).toBe("cancelled");

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);
      expect(callback).toHaveBeenCalledTimes(0); // not sync

      await Promise.resolve(); // flush the immediate-fire microtask
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "cancelled");
    });

    it("listen-after-terminate: timeout task fires callback once (async)", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );

      mgr.handleTaskTimeout(task.id, "timed out");
      expect(task.status).toBe("timeout");

      const callback = vi.fn((taskId: string, status: string) => {});
      manager.onTaskTerminated(task.id, callback);
      expect(callback).toHaveBeenCalledTimes(0); // not sync

      await Promise.resolve(); // flush the immediate-fire microtask
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback).toHaveBeenCalledWith(task.id, "timeout");
    });

  });
});
