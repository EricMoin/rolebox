import { describe, it, expect, afterEach, vi } from "vitest";
import type { Message } from "../../src/session/types.ts";
import {
  clearParentQueues,
  clearSentFinalNotifies,
} from "../../src/dispatch/notification.ts";
import { MAX_CONSECUTIVE_FETCH_FAILURES } from "../../src/dispatch/config.ts";
import { TimeoutError } from "../../src/dispatch/core/with-timeout.ts";
import {
  createMockClient,
  makeIdleStatus,
  makeMessage,
  parentContext,
} from "./helpers.ts";
import {
  fastConfig,
  registerManagerMetricsLifecycle,
  useManagerTestFixture,
} from "./helpers/manager-fixture.ts";

const { makeManager, flushMicrotasks } = useManagerTestFixture();

describe("DispatchManager", () => {
  registerManagerMetricsLifecycle();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── 8. handleSessionIdle() ────────────────────────────────────

  it("handleSessionIdle swallows messages API error", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.reject(new Error("network failure")),
    });
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;
    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "some-session-id";
    taskRef.status = "running";
    taskRef.startedAt = new Date(Date.now() - 10000);
    mgr.sessionToTask.set("some-session-id", task.id);

    await expect(manager.handleSessionIdle("some-session-id")).resolves.toBeUndefined();
    expect(taskRef.status).toBe("running");
  });

  it("handleSessionIdle defers when elapsed < minRuntimeMs", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;
    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "early-session";
    taskRef.status = "running";
    taskRef.startedAt = new Date(Date.now());
    mgr.sessionToTask.set("early-session", task.id);

    const messagesSpy = client.messages;

    await manager.handleSessionIdle("early-session");

    expect(messagesSpy).not.toHaveBeenCalled();
    expect(taskRef.status).toBe("running");
  });

  it("handleSessionIdle skips debounce when the last assistant finish is a tool-related reason", async () => {
    for (const finish of ["tool-calls", "tool_use", "toolUse"]) {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: false },
        parentContext(),
      );

      const mgr = manager as any;
      const taskRef = mgr.tasks.get(task.id);
      const watchdog = mgr.watchdog;
      taskRef.sessionId = `tool-session-${finish}`;
      taskRef.status = "running";
      taskRef.startedAt = new Date(Date.now() - 6000);
      mgr.sessionToTask.set(taskRef.sessionId, task.id);
      watchdog.registerTask(task.id);

      client.messages = vi.fn(() =>
        Promise.resolve<Message[]>([
          {
            info: {
              id: "a1",
              sessionID: "test-session-1",
              role: "assistant",
              time: { created: 0 },
              finish,
            },
            parts: [
              {
                id: "p1",
                sessionID: "test-session-1",
                messageID: "a1",
                type: "text",
                text: "calling a tool",
              },
            ],
          },
        ]),
      );

      await manager.handleSessionIdle(taskRef.sessionId);
      expect(watchdog.isDebouncing(task.id)).toBe(false);
      expect(taskRef.status).toBe("running");
    }
  });

  it("handleSessionIdle skips debounce for an in-flight tool part", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );
    const mgr = manager as any;
    const taskRef = mgr.tasks.get(task.id);
    const watchdog = mgr.watchdog;
    taskRef.sessionId = "inflight-tool-session";
    taskRef.status = "running";
    taskRef.startedAt = new Date(Date.now() - 6000);
    mgr.sessionToTask.set(taskRef.sessionId, task.id);
    watchdog.registerTask(task.id);

    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([
        {
          info: {
            id: "a1",
            sessionID: "test-session-1",
            role: "assistant",
            time: { created: 0 },
            finish: "end_turn",
          },
          parts: [
            {
              id: "p1",
              sessionID: "test-session-1",
              messageID: "a1",
              type: "tool",
              state: "running",
            },
          ],
        },
      ]),
    );

    await manager.handleSessionIdle(taskRef.sessionId);
    expect(watchdog.isDebouncing(task.id)).toBe(false);
    expect(taskRef.status).toBe("running");
  });

  it("handleSessionIdle starts debounce then completes on trigger when elapsed >= minRuntimeMs and assistant output exists", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;
    const taskRef = mgr.tasks.get(task.id);
    const watchdog = mgr.watchdog;
    taskRef.sessionId = "mature-session";
    taskRef.status = "running";
    taskRef.startedAt = new Date(Date.now() - 6000);
    mgr.sessionToTask.set("mature-session", task.id);
    watchdog.registerTask(task.id);

    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([makeMessage("assistant", "done")]),
    );
    client.status = vi.fn(() => Promise.resolve(makeIdleStatus()));

    await manager.handleSessionIdle("mature-session");

    expect(watchdog.isDebouncing(task.id)).toBe(true);
    expect(taskRef.status).toBe("running");

    // First debounce → records pendingConfirm, re-arms (Task 13 re-confirmation)
    await watchdog.triggerDebounce(task.id);
    expect(taskRef.status).toBe("running");

    // Second debounce → stable, completes
    await watchdog.triggerDebounce(task.id);
    expect(taskRef.status).toBe("completed");
  });

  // ── 11. handleSessionIdle race-guard ──────────────────────────

  describe("handleSessionIdle race-guard", () => {
    it("direct completion wins during idle debounce — idle debounce no-ops", async () => {
      const client = createMockClient();
      let resolveMessages!: (v: any) => void;
      const deferred = new Promise<any>((r) => { resolveMessages = r; });

      const sessionMessagesMock = vi.fn(() => deferred);
      client.messages = sessionMessagesMock;

      const manager = makeManager(client, fastConfig);

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );
      const mgr = manager as any;
      const t = mgr.tasks.get(task.id);
      t.sessionId = "idle-session";
      t.startedAt = new Date(Date.now() - 10000);
      mgr.sessionToTask.set("idle-session", task.id);

      // Call handleSessionIdle — it will suspend at messages await
      const idlePromise = manager.handleSessionIdle("idle-session");

      // While suspended, direct complete via handleTaskCompleted
      mgr.handleTaskCompleted(task.id);
      expect(t.status).toBe("completed");

      // Now resolve the deferred — idle resumes, starts debounce
      resolveMessages([
        { info: { role: "assistant" }, parts: [{ type: "text", text: "done" }] },
      ]);
      await idlePromise;

      // After idle resumes: status still completed
      expect(t.status).toBe("completed");
    });

    it("second handleSessionIdle for same task is a no-op while already debouncing", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);

      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );
      const mgr = manager as any;
      const watchdog = mgr.watchdog;
      const t = mgr.tasks.get(task.id);
      t.sessionId = "idle-session-2";
      t.startedAt = new Date(Date.now() - 10000);
      mgr.sessionToTask.set("idle-session-2", task.id);
      watchdog.registerTask(task.id);

      client.messages = vi.fn(() =>
        Promise.resolve<Message[]>([makeMessage("assistant", "done")]),
      );
      client.status = vi.fn(() => Promise.resolve(makeIdleStatus()));
      await manager.handleSessionIdle("idle-session-2");
      expect(watchdog.isDebouncing(task.id)).toBe(true);
      expect(t.status).toBe("running");

      // Second idle — should no-op (already debouncing)
      await manager.handleSessionIdle("idle-session-2");
      expect(watchdog.isDebouncing(task.id)).toBe(true);

      // First debounce → records pendingConfirm, re-arms (Task 13 re-confirmation)
      await watchdog.triggerDebounce(task.id);
      expect(t.status).toBe("running");

      // Second debounce → stable, completes
      await watchdog.triggerDebounce(task.id);
      expect(t.status).toBe("completed");
    });
  });
});

describe("Task 13: completion stability re-confirmation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T13-1: false-positive guard — message count grows between re-confirmations, task stays running", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;
    const watchdog = mgr.watchdog;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "idle-session-1";
    taskRef.status = "running";
    taskRef.startedAt = new Date(Date.now() - 10000);
    mgr.sessionToTask.set("idle-session-1", task.id);
    watchdog.registerTask(task.id);

    // First setup: idle session with 1 assistant message
    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([makeMessage("assistant", "done")]),
    );
    client.status = vi.fn(() => Promise.resolve(makeIdleStatus()));

    // First debounce elapse → records pendingConfirm, re-arms
    watchdog.startDebounce(task.id);
    await watchdog.triggerDebounce(task.id);
    expect(taskRef.status).toBe("running");
    expect(watchdog.isDebouncing(task.id)).toBe(true);

    // Verify pendingConfirm was recorded
    const es = mgr.eventState.get(task.id);
    expect(es.pendingConfirm).toBeDefined();
    expect(es.pendingConfirm.messageCount).toBe(1);

    // Change mock: model produced more messages (count grew from 1 → 3)
    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([
        makeMessage("assistant", "done"),
        makeMessage("assistant", "more"),
        makeMessage("assistant", "extra"),
      ]),
    );

    // Second debounce elapse → pendingConfirm check fails (msgCount 1 → 3)
    await watchdog.triggerDebounce(task.id);
    expect(taskRef.status).toBe("running");

    // pendingConfirm cleared
    const es2 = mgr.eventState.get(task.id);
    expect(es2.pendingConfirm).toBeUndefined();

    // Cleanup
    mgr.handleTaskCompleted(task.id);
  });

  it("T13-2: true completion — message count stable across both debounce elapses", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;
    const watchdog = mgr.watchdog;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "idle-session-2";
    taskRef.status = "running";
    taskRef.startedAt = new Date(Date.now() - 10000);
    mgr.sessionToTask.set("idle-session-2", task.id);
    watchdog.registerTask(task.id);

    // Stable: session idle, 1 assistant message
    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([makeMessage("assistant", "done")]),
    );
    client.status = vi.fn(() => Promise.resolve(makeIdleStatus()));

    // First debounce elapse → records pendingConfirm, re-arms
    watchdog.startDebounce(task.id);
    await watchdog.triggerDebounce(task.id);
    expect(taskRef.status).toBe("running");
    expect(watchdog.isDebouncing(task.id)).toBe(true);

    const es1 = mgr.eventState.get(task.id);
    expect(es1.pendingConfirm).toBeDefined();

    // Second debounce elapse → same mocks, same msgCount → completed
    await watchdog.triggerDebounce(task.id);
    expect(taskRef.status).toBe("completed");

    // pendingConfirm cleared after completion
    const es2 = mgr.eventState.get(task.id);
    expect(es2.pendingConfirm).toBeUndefined();
  });

  it("T13-3: session gone — verifyExistence returns missing, task errored + notified", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true, description: "gone-task" },
      parentContext(),
    );

    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "gone-session";
    taskRef.status = "running";
    mgr.sessionToTask.set("gone-session", task.id);
    mgr.watchdog.registerTask(task.id);

    // Client returns no new messages (session still stable)
    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([makeMessage("assistant", "hello")]),
    );
    // status() returns null — session gone, not found
    client.status = vi.fn(() => Promise.resolve(null));

    // Mock verifyExistence → "missing"
    mgr.sessionMonitor.verifyExistence = vi.fn(() => Promise.resolve("missing" as const));

    // Trigger via idle-debounce (only evaluateAndComplete examines sessionStatus for gone check)
    mgr.watchdog.startDebounce(task.id);
    await mgr.watchdog.triggerDebounce(task.id);

    expect(taskRef.status).toBe("error");
    expect(taskRef.error).toContain("no longer exists");

    // Cleanup
    mgr.watchdog.unregisterTask(task.id);
  });

  it("T13-4: session uncertain — verifyExistence returns exists, task stays running", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "uncertain-session";
    taskRef.status = "running";
    mgr.sessionToTask.set("uncertain-session", task.id);
    mgr.watchdog.registerTask(task.id);

    // status() returns data WITHOUT the task's session
    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([makeMessage("assistant", "hello")]),
    );
    client.status = vi.fn(() => Promise.resolve(makeIdleStatus()));

    // Mock verifyExistence → "exists"
    mgr.sessionMonitor.verifyExistence = vi.fn(() => Promise.resolve("exists" as const));

    // Trigger via idle-debounce
    mgr.watchdog.startDebounce(task.id);
    await mgr.watchdog.triggerDebounce(task.id);

    expect(taskRef.status).toBe("running");

    // Cleanup
    mgr.handleTaskCompleted(task.id);
  });

  it("T13-5: absent status + session exists + output → completes and notifies parent (regression: bg task hung in running)", async () => {
    clearSentFinalNotifies();
    clearParentQueues();
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true, description: "idle-not-in-status-map" },
      parentContext(),
    );

    const taskRef = mgr.tasks.get(task.id);
    taskRef.sessionId = "idle-session";
    taskRef.status = "running";
    mgr.sessionToTask.set("idle-session", task.id);
    mgr.watchdog.registerTask(task.id);

    client.messages = vi.fn(() =>
      Promise.resolve<Message[]>([makeMessage("assistant", "done")]),
    );
    // Finished child is absent from the status map (server omits idle sessions).
    client.status = vi.fn(() => Promise.resolve(makeIdleStatus()));
    mgr.sessionMonitor.verifyExistence = vi.fn(() => Promise.resolve("exists" as const));

    await mgr.watchdog.triggerWatchdog(task.id);

    expect(taskRef.status).toBe("completed");
    await flushMicrotasks();
    const notifyCalls = (client.prompt as any).mock.calls.filter(
      (c: any) => c[0] === "parent-session-1",
    );
    expect(notifyCalls.length).toBeGreaterThan(0);

    mgr.watchdog.unregisterTask(task.id);
  });

  // ── 20. evaluateAndComplete consecutive-fetch-failure escalation ──

  describe("evaluateAndComplete consecutive fetch failures", () => {
    it("single fetch failure increments counter but does NOT escalate to error", async () => {
      // Mock session.messages() to reject with TimeoutError (simulates a fetch failure)
      const client = createMockClient({
        sessionMessages: () => Promise.reject(new TimeoutError(20, "test")),
      });
      const manager = makeManager(client, {
        ...fastConfig,
        materializeTimeoutMs: 20,
      });

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );
      expect(task.status).toBe("running");

      const mgr = manager as any;

      // First evaluateAndComplete — single failure
      await mgr.evaluateAndComplete(task.id, "watchdog-reconcile");

      // Task should still be running (single failure, no escalation)
      expect(task.status).toBe("running");
      const es = mgr.eventState.get(task.id);
      expect(es).toBeDefined();
      expect(es.consecutiveFetchFailures).toBe(1);
    });

    it(`${MAX_CONSECUTIVE_FETCH_FAILURES} consecutive failures escalate to error`, async () => {
      const client = createMockClient({
        sessionMessages: () => Promise.reject(new TimeoutError(20, "test")),
      });
      const manager = makeManager(client, {
        ...fastConfig,
        materializeTimeoutMs: 20,
      });

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );
      expect(task.status).toBe("running");

      const mgr = manager as any;

      // Fail N-1 times — task should still be running
      for (let i = 1; i < MAX_CONSECUTIVE_FETCH_FAILURES; i++) {
        await mgr.evaluateAndComplete(task.id, "watchdog-reconcile");
        expect(task.status).toBe("running");
      }

      // Nth failure triggers escalation
      await mgr.evaluateAndComplete(task.id, "watchdog-reconcile");
      expect(task.status).toBe("error");
      expect(task.error).toContain("Cannot verify task liveness");
      expect(task.error).toContain(`${MAX_CONSECUTIVE_FETCH_FAILURES} consecutive`);
    });

    it("successful fetch after failures resets counter to 0", async () => {
      // Track calls: start with failing promise, switch to success after N failures
      let callCount = 0;
      const failuresBeforeSuccess = 2;

      const client = createMockClient({
        sessionMessages: () => {
          callCount++;
          if (callCount <= failuresBeforeSuccess) {
            return Promise.reject(new TimeoutError(20, "test")); // reject immediately → TimeoutError
          }
          // Successful response
          return Promise.resolve([]);
        },
      });
      const manager = makeManager(client, {
        ...fastConfig,
        materializeTimeoutMs: 20,
      });

      const task = await manager.launch(
        { subagent: "helper", prompt: "work", run_in_background: true },
        parentContext(),
      );
      expect(task.status).toBe("running");

      const mgr = manager as any;

      // Fail N times
      for (let i = 0; i < failuresBeforeSuccess; i++) {
        await mgr.evaluateAndComplete(task.id, "watchdog-reconcile");
      }

      // Counter should be at N, task still running
      let es = mgr.eventState.get(task.id);
      expect(es.consecutiveFetchFailures).toBe(failuresBeforeSuccess);
      expect(task.status).toBe("running");

      // Now call with successful fetch — counter resets
      await mgr.evaluateAndComplete(task.id, "watchdog-reconcile");

      es = mgr.eventState.get(task.id);
      expect(es.consecutiveFetchFailures).toBe(0);
      expect(task.status).toBe("running");
    });
  });
});
