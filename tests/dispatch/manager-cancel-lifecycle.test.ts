import { describe, it, expect, afterEach, vi } from "vitest";
import { createMockClient, parentContext } from "./helpers.ts";
import type { PromptAsyncSdkCall } from "./helpers.ts";
import {
  fastConfig,
  registerManagerMetricsLifecycle,
  useManagerTestFixture,
} from "./helpers/manager-fixture.ts";

const { makeManager } = useManagerTestFixture();

describe("DispatchManager", () => {
  registerManagerMetricsLifecycle();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── 3. cancelTask() ──────────────────────────────────────────

  it("cancelTask() aborts session and updates status to cancelled", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "work",
        run_in_background: true,
      },
      parentContext(),
    );

    const result = await manager.cancelTask(task.id);

    expect(result).toBe(true);
    expect(task.status).toBe("cancelled");
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(client.abort).toHaveBeenCalledTimes(1);
  });

  it("cancelTask() returns false for unknown task", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const result = await manager.cancelTask("nonexistent-task");
    expect(result).toBe(false);
  });

  it("cancelTask() returns false for completed task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    const taskRef = (manager as any).tasks.get(task.id);
    taskRef.status = "completed";

    const result = await manager.cancelTask(task.id);
    expect(result).toBe(false);
    expect(taskRef.status).toBe("completed"); // unchanged
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("cancelTask() returns false for errored task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    const taskRef = (manager as any).tasks.get(task.id);
    taskRef.status = "error";

    const result = await manager.cancelTask(task.id);
    expect(result).toBe(false);
    expect(taskRef.status).toBe("error"); // unchanged
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("cancelTask() returns false for cancelled task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    const taskRef = (manager as any).tasks.get(task.id);
    taskRef.status = "cancelled";

    const result = await manager.cancelTask(task.id);
    expect(result).toBe(false);
    expect(taskRef.status).toBe("cancelled"); // unchanged
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("cancelTask() returns false for timed out task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    const taskRef = (manager as any).tasks.get(task.id);
    taskRef.status = "timeout";

    const result = await manager.cancelTask(task.id);
    expect(result).toBe(false);
    expect(taskRef.status).toBe("timeout"); // unchanged
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("cancelTask() returns false when notification is in-flight", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    (manager as any).pendingNotifications.add(task.id);

    const result = await manager.cancelTask(task.id);
    expect(result).toBe(false);
    expect(client.abort).not.toHaveBeenCalled();
  });

  it("cancelTask() remains cancelled despite concurrent evaluateAndComplete (race prevention)", async () => {
    const client = createMockClient({
      // Simulate a session that looks "completed" to evaluateAndComplete
      sessionStatus: () =>
        Promise.resolve({ type: "idle" }),
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "assistant" },
              parts: [{ type: "text", text: "I am done working" }],
            },
          ]),
    });
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    expect(task.status).toBe("running");

    // Cancel the task — with the fix, transition to "cancelled" happens
    // before session.abort(), preventing the watchdog race.
    const cancelResult = await manager.cancelTask(task.id);
    expect(cancelResult).toBe(true);
    expect(task.status).toBe("cancelled");

    // Even if evaluateAndComplete fires after cancel (simulating a watchdog
    // timer that raced with the cancel), it should be a no-op because the
    // task status is no longer "running".
    const mgr = manager as any;
    await mgr.evaluateAndComplete(task.id, "global-sweep");
    expect(task.status).toBe("cancelled"); // Still cancelled, NOT "completed"
  });

  // ── 10. double-completion guard ──────────────────────────────

  describe("double-completion guard", () => {
    it("handleTaskCompleted twice keeps task completed and is idempotent", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      const mgr = manager as any;

      mgr.handleTaskCompleted(task.id);
      expect(task.status).toBe("completed");

      mgr.handleTaskCompleted(task.id);
      expect(task.status).toBe("completed");
    });

    it("handleTaskCompleted on error-status task is no-op", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      const mgr = manager as any;
      const t = mgr.tasks.get(task.id);
      t.status = "error";
      t.completedAt = new Date("2024-01-01");
      const origCompletedAt = t.completedAt;

      mgr.handleTaskCompleted(task.id);
      expect(t.status).toBe("error");
      expect(t.completedAt).toBe(origCompletedAt);
    });

    it("handleTaskError on completed-status task is no-op", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      const mgr = manager as any;
      mgr.handleTaskCompleted(task.id);
      expect(task.status).toBe("completed");

      mgr.handleTaskError(task.id, "some error");
      expect(task.status).toBe("completed");
      expect(task.error).toBeUndefined();
    });

    it("handleTaskTimeout on cancelled-status task is no-op", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );

      const mgr = manager as any;
      mgr.handleTaskCompleted(task.id);

      const t = mgr.tasks.get(task.id);
      t.status = "cancelled";
      t.completedAt = new Date("2024-01-01");
      const origCompletedAt = t.completedAt;

      mgr.handleTaskTimeout(task.id, "timeout reason");
      expect(t.status).toBe("cancelled");
      expect(t.completedAt).toBe(origCompletedAt);
    });
  });
});

describe("reopenForContinuation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reopens a completed task: reuses session, no new session.create, re-prompts, poller re-registered", async () => {
    const sessionCreate: any[] = [];
    const promptAsyncCalls: PromptAsyncSdkCall[] = [];
    const msgResult = [
      { info: { role: "user" }, parts: [{ type: "text", text: "hello" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] },
    ];

    const client = createMockClient({
      sessionCreate: () => {
        sessionCreate.push({});
        return Promise.resolve({ id: "ses_original" });
      },
      sessionPromptAsync: (args) => {
        // createMockClient forwards the SDK-format call; record it as-is.
        promptAsyncCalls.push(args);
        return Promise.resolve({ id: "prompt-1" });
      },
      sessionMessages: () => Promise.resolve(msgResult),
    });
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const t1 = await manager.launch(
      { subagent: "helper", prompt: "do it", run_in_background: true },
      parentContext(),
    );
    expect(t1.status).toBe("running");
    const originalSessionId = t1.sessionId;

    await manager.handleTaskCompleted(t1.id);
    expect(t1.status).toBe("completed");

    // leaveRunning → flushPersistSync disposes the watchdog.
    // Re-enable it for reopenForContinuation to re-register.
    (mgr.watchdog as any).disposed = false;
    (mgr.watchdog as any).registeredTasks.clear();

    const createCountBefore = sessionCreate.length;

    const t2 = await manager.reopenForContinuation(
      t1.id,
      { subagent: "helper", prompt: "continue this", run_in_background: true },
      parentContext(),
    );

    expect(t2.status).toBe("running");
    expect(t2.sessionId).toBe(originalSessionId);

    // No new session.create
    expect(sessionCreate.length).toBe(createCountBefore);

    // Last promptAsync call targets the original session (reopen)
    const lastCall = promptAsyncCalls[promptAsyncCalls.length - 1];
    expect(lastCall.path.id).toBe(originalSessionId);
    expect(lastCall.body.parts[0].text).toBe("continue this");

    // messageCountAtStart set (2 messages in msgResult)
    expect(t2.messageCountAtStart).toBe(2);

    expect(mgr.watchdog.getRegisteredTaskIds().length).toBe(1);

    // Task state reset
    expect(t2.startedAt).toBeInstanceOf(Date);
    expect(t2.progress.toolCalls).toBe(0);
    expect(t2.error).toBeUndefined();
    expect(t2.completedAt).toBeUndefined();
  });

  it("throws when session_id points to non-existent task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    await expect(
      manager.reopenForContinuation(
        "nonexistent",
        { subagent: "helper", prompt: "p", run_in_background: true },
        parentContext(),
      ),
    ).rejects.toThrow("not found");
  });

  it("throws when session_id points to cleaned-up task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const t1 = await manager.launch(
      { subagent: "helper", prompt: "do it", run_in_background: true },
      parentContext(),
    );
    mgr.handleTaskCompleted(t1.id);
    manager.cleanupTask(t1.id);

    await expect(
      manager.reopenForContinuation(
        t1.id,
        { subagent: "helper", prompt: "p", run_in_background: true },
        parentContext(),
      ),
    ).rejects.toThrow("cleaned up");
  });

  it("throws when session_id subagent mismatches", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const t1 = await manager.launch(
      { subagent: "helper", prompt: "do it", run_in_background: true },
      parentContext(),
    );
    mgr.handleTaskCompleted(t1.id);

    await expect(
      manager.reopenForContinuation(
        t1.id,
        { subagent: "different-agent", prompt: "p", run_in_background: true },
        parentContext(),
      ),
    ).rejects.toThrow("agent mismatch");
  });

  it("reopens from error status back to running", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([]),
    });
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const t1 = await manager.launch(
      { subagent: "helper", prompt: "do it", run_in_background: true },
      parentContext(),
    );
    mgr.handleTaskError(t1.id, "something broke");
    expect(t1.status).toBe("error");

    const t2 = await manager.reopenForContinuation(
      t1.id,
      { subagent: "helper", prompt: "retry", run_in_background: true },
      parentContext(),
    );

    expect(t2.status).toBe("running");
    expect(t2.error).toBeUndefined();
  });

  it("reopens from timeout status back to running", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([]),
    });
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const t1 = await manager.launch(
      { subagent: "helper", prompt: "do it", run_in_background: true },
      parentContext(),
    );
    mgr.handleTaskTimeout(t1.id, "timeout reason");
    expect(t1.status).toBe("timeout");

    const t2 = await manager.reopenForContinuation(
      t1.id,
      { subagent: "helper", prompt: "retry", run_in_background: true },
      parentContext(),
    );

    expect(t2.status).toBe("running");
    expect(t2.error).toBeUndefined();
  });
});
