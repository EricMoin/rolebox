import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from "vitest";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import type { DispatchTask, NotificationPayload } from "../../src/dispatch/types.ts";
import {
  buildNotificationText,
  notifyParent,
  hasFinalNotifyBeenSent,
  NOTIFY_MAX_RETRIES,
  clearSentFinalNotifies,
  clearParentQueues,
  createNotificationState,
} from "../../src/dispatch/notification.ts";
import { metrics } from "../../src/dispatch/persistence/metrics.ts";

// ── helpers ──────────────────────────────────────────────────────

function createTask(overrides?: Partial<DispatchTask>): DispatchTask {
  return {
    id: "bg_test123",
    sessionId: "child-session-1",
    parentSessionId: "parent-session-1",
    // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
    depth: 0,
    status: "completed",
    agent: "helper",
    prompt: "do work",
    description: "Test task description",
    startedAt: new Date(Date.now() - 5000),
    completedAt: new Date(),
    progress: {
      lastUpdate: new Date(),
      toolCalls: 3,
    },
    // Required by DispatchTask; 0 = normal priority (production default).
    priority: 0,
    ...overrides,
  };
}

function createClient() {
  return {
    prompt: vi.fn(() => Promise.resolve({ id: "prompt-1" })),
  } as unknown as ISessionClient;
}

/** Flush pending microtasks without advancing fake timers. */
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

// ── tests: buildNotificationText ─────────────────────────────────

describe("buildNotificationText", () => {
  it("intermediate format when remainingTasks > 0 — contains [BACKGROUND TASK COMPLETED]", () => {
    const payload: NotificationPayload = {
      taskId: "bg_abc",
      description: "code review task",
      duration: "3.2s",
      status: "completed",
      remainingTasks: 2,
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("<system-reminder>");
    expect(text).toContain("[BACKGROUND TASK COMPLETED]");
    expect(text).toContain("task: bg_abc");
    expect(text).toContain("desc: code review task");
    expect(text).toContain("dur: 3.2s");
    expect(text).toContain("status: completed");
    expect(text).toContain("2 task(s) still in progress");
    expect(text).toContain("</system-reminder>");
    expect(text).not.toContain("[ALL BACKGROUND TASKS COMPLETE]");
  });

  it("final format when remainingTasks === 0 — contains [ALL BACKGROUND TASKS COMPLETE]", () => {
    const payload: NotificationPayload = {
      taskId: "bg_abc",
      description: "lint fix",
      duration: "12.5s",
      status: "completed",
      remainingTasks: 0,
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("<system-reminder>");
    expect(text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(text).toContain("task: lint fix");
    expect(text).toContain("dur: 12.5s");
    expect(text).toContain("All background tasks have finished");
    expect(text).toContain("</system-reminder>");
    expect(text).not.toContain("[BACKGROUND TASK COMPLETED]");
  });

  it("falls back to taskId when description is undefined", () => {
    const payload: NotificationPayload = {
      taskId: "bg_xyz",
      description: undefined,
      duration: "1.0s",
      status: "error",
      remainingTasks: 0,
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("task: bg_xyz");
    expect(text).toContain("dur: 1.0s");
  });

  it("intermediate format uses description as label in remaining message", () => {
    const payload: NotificationPayload = {
      taskId: "bg_task1",
      description: "lint check",
      duration: "2.1s",
      status: "completed",
      remainingTasks: 3,
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("3 task(s) still in progress");
    expect(text).toContain("lint check");
  });

  it("final notification includes result text when provided", () => {
    const payload: NotificationPayload = {
      taskId: "bg_res",
      description: "test task",
      duration: "5.0s",
      status: "completed",
      remainingTasks: 0,
      resultText: "some result",
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(text).toContain("```result");
    expect(text).toContain("some result");
    expect(text).toContain("</system-reminder>");
    expect(text).toContain('dispatch_output(task_id="bg_res")');
    expect(text).not.toContain("graph_status");
  });

  it("final notification without resultText falls back to legacy format", () => {
    const payload: NotificationPayload = {
      taskId: "bg_nr",
      description: "no result",
      duration: "3.0s",
      status: "completed",
      remainingTasks: 0,
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(text).toContain("All background tasks have finished");
    expect(text).not.toContain("```result");
    expect(text).not.toContain("graph_status");
  });

  it("intermediate notification ignores resultText", () => {
    const payload: NotificationPayload = {
      taskId: "bg_int",
      description: "intermediate",
      duration: "2.0s",
      status: "completed",
      remainingTasks: 1,
      resultText: "should not appear",
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("[BACKGROUND TASK COMPLETED]");
    expect(text).not.toContain("```result");
    expect(text).not.toContain("should not appear");
    expect(text).toContain("1 task(s) still in progress");
  });

  it("result text truncated at 4000 chars", () => {
    const longText = "X".repeat(5000);
    const payload: NotificationPayload = {
      taskId: "bg_trunc",
      description: "truncation test",
      duration: "1.0s",
      status: "completed",
      remainingTasks: 0,
      resultText: longText,
    };

    const text = buildNotificationText(payload);

    expect(text).toContain("```result");
    // First 4000 chars should be present
    expect(text).toContain("X".repeat(4000));
    // Truncation note should be present and not leak graph-only tool guidance
    expect(text).toContain("result truncated");
    expect(text).not.toContain("graph_status");
    // The full 5000 chars should NOT be present
    expect(text).not.toContain("X".repeat(5000));
  });
});

// ── tests: notifyParent ──────────────────────────────────────────

describe("notifyParent", () => {
  it("leaves graph worker completion and failure notifications to the graph", async () => {
    const client = createClient();
    for (const status of ["completed", "error", "cancelled", "timeout"] as const) {
      expect(await notifyParent(client, createTask({ status, suppressCompletionNotification: true }), 0)).toBe(true);
    }
    expect(client.prompt).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearSentFinalNotifies();
    clearParentQueues();
    metrics.reset();
  });

  it("calls promptAsync with notification text containing [BACKGROUND TASK COMPLETED] for intermediate", async () => {
    const client = createClient();
    const task = createTask({ status: "completed" });

    await notifyParent(client, task, 2);

    expect(client.prompt).toHaveBeenCalledTimes(1);

    const callId = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][0];
    const callOpts = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][1];
    expect(callId).toBe("parent-session-1");
    expect(callOpts.parts[0].type).toBe("text");
    expect(callOpts.parts[0].text).toContain("[BACKGROUND TASK COMPLETED]");
    expect(callOpts.parts[0].text).toContain(task.id);
    expect(callOpts.noReply).toBe(true);
  });

  it("calls promptAsync with noReply: false for final notification (remainingCount === 0)", async () => {
    const client = createClient();
    const task = createTask({ status: "completed" });

    await notifyParent(client, task, 0);

    expect(client.prompt).toHaveBeenCalledTimes(1);

    const callId = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][0];
    const callOpts = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][1];
    expect(callOpts.parts[0].text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(callOpts.noReply).toBe(false);
  });

  it("includes task ID, description, duration, and status in notification text", async () => {
    const client = createClient();
    const task = createTask({
      id: "bg_check123",
      description: "Running type check",
      status: "completed",
      startedAt: new Date(Date.now() - 30_000),
      completedAt: new Date(),
    });

    await notifyParent(client, task, 1);

    expect(client.prompt).toHaveBeenCalledTimes(1);

    const callId = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][0];
    const callOpts = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][1];
    const text: string = callOpts.parts[0].text;

    expect(text).toContain("bg_check123");
    expect(text).toContain("Running type check");
    expect(text).toContain("completed");
    // duration should be computed from startedAt to completedAt — 30s
    expect(text).toContain("30.0s");
  });

  it("notifyParent passes resultText through to notification payload", async () => {
    const client = createClient();
    const task = createTask({ status: "completed" });

    await notifyParent(client, task, 0, undefined, "custom result text");

    expect(client.prompt).toHaveBeenCalledTimes(1);

    const callId = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][0];
    const callOpts = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls[0][1];
    const text: string = callOpts.parts[0].text;

    expect(text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(text).toContain("```result");
    expect(text).toContain("custom result text");
    expect(text).not.toContain("All background tasks have finished");
  });

  it("does not throw when promptAsync fails", async () => {
    const client = {
      prompt: vi.fn(() => Promise.reject(new Error("network error"))),
    } as unknown as ISessionClient;

    const task = createTask();

    const result = await notifyParent(client, task, 0, { maxRetries: 0 });

    // should not have thrown — error is caught internally
    expect(result).toBe(false);
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it("serial queue continues after rejection — next notify to same parent still runs", async () => {
    const client = createClient();
    const promptAsyncMock = client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>;

    // First call rejects (simulates promptAsync failure)
    promptAsyncMock.mockImplementationOnce(() => Promise.reject(new Error("network error")));

    const task1 = createTask({ id: "first" });
    const task2 = createTask({ id: "second" });

    await notifyParent(client, task1, 2);
    await notifyParent(client, task2, 0);

    // Both notifies should have been attempted; second one not blocked by first rejection
    expect(promptAsyncMock).toHaveBeenCalledTimes(2);
  });

  it("resolves remainingCount at send time — enqueue with inflight=2, send with inflight=0 → ALL COMPLETE", async () => {
    const client = createClient();
    const task = createTask({ status: "completed" });

    let inflight = 2;

    // Enqueue notification with callback that reads inflight at send time.
    // At enqueue time inflight=2, but by the time doNotify fires inflight=0.
    const first = notifyParent(client, task, () => inflight);

    // Synchronously drop inflight before any microtask fires.
    inflight = 0;

    // Enqueue a second notification to ensure serial queue flushes both.
    const task2 = createTask({ id: "task-2" });
    const second = notifyParent(client, task2, () => inflight);

    await Promise.all([first, second]);

    const calls = (client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls;
    expect(calls).toHaveLength(2);

    // Both notifications were resolved at send time (inflight=0).
    expect(calls[0][1].parts[0].text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(calls[1][1].parts[0].text).toContain("[ALL BACKGROUND TASKS COMPLETE]");
  });

  it("notifications to the same parent execute in FIFO order", async () => {
    const client = createClient();
    const promptAsyncMock = client.prompt as ReturnType<typeof vi.fn<(...args: any[]) => any>>;

    const taskA = createTask({ id: "task-A", description: "first" });
    const taskB = createTask({ id: "task-B", description: "second" });
    const taskC = createTask({ id: "task-C", description: "third" });

    // Fire all three in quick succession (same tick) — same parent session
    await Promise.all([
      notifyParent(client, taskA, 2),
      notifyParent(client, taskB, 1),
      notifyParent(client, taskC, 0),
    ]);

    expect(promptAsyncMock).toHaveBeenCalledTimes(3);

    // Verify FIFO order: calls[0]/calls[1] use intermediate format
    // (task ID in task field); calls[2] uses final format
    // (description in task field).
    const calls = (promptAsyncMock as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls;
    expect(calls[0][1].parts[0].text).toContain("task-A");
    expect(calls[1][1].parts[0].text).toContain("task-B");
    expect(calls[2][1].parts[0].text).toContain("third");
  });
});

// ── tests: notifyParent retry + idempotency ────────────────────────

describe("notifyParent retry and idempotency", () => {
  let prevMetricsEnv: string | undefined;
  const metricsInitiallyEnabled = Boolean(process.env.ROLEBOX_METRICS);

  beforeAll(() => {
    prevMetricsEnv = process.env.ROLEBOX_METRICS;
    process.env.ROLEBOX_METRICS = "1";
    metrics.setEnabled(true);
    metrics.reset();
  });

  afterAll(() => {
    metrics.reset();
    metrics.setEnabled(metricsInitiallyEnabled);
    if (prevMetricsEnv === undefined) {
      delete process.env.ROLEBOX_METRICS;
    } else {
      process.env.ROLEBOX_METRICS = prevMetricsEnv;
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    metrics.reset();
    clearSentFinalNotifies();
    clearParentQueues();
  });

  it("retries final notification with bounded exponential backoff, succeeds eventually", async () => {
    vi.useFakeTimers();
    let callCount = 0;
    const promptAsyncMock = vi.fn(async () => {
      callCount++;
      if (callCount <= 2) throw new Error("transient error");
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ status: "completed" });

    const pending = notifyParent(client, task, 0, {
      maxRetries: 3,
      baseDelayMs: 10,
      maxDelayMs: 50,
    });
    await flushMicrotasks();
    expect(promptAsyncMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10);
    await flushMicrotasks();
    expect(promptAsyncMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    expect(promptAsyncMock).toHaveBeenCalledTimes(3);

    await expect(pending).resolves.toBe(true);
    expect(metrics.counter("notify_sent_total").peek()).toBe(1);
    expect(metrics.counter("notify_retry_total").peek()).toBe(2);
    expect(metrics.counter("notify_failed_total").peek()).toBe(0);
  });

  it("increments notify_failed_total on final give-up after all retries exhausted", async () => {
    vi.useFakeTimers();
    const promptAsyncMock = vi.fn(async () => {
      throw new Error("persistent error");
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ status: "completed" });

    const pending = notifyParent(client, task, 0, {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 50,
    });
    await flushMicrotasks();
    expect(promptAsyncMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10);
    await flushMicrotasks();
    expect(promptAsyncMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();

    await expect(pending).resolves.toBe(false);
    expect(promptAsyncMock).toHaveBeenCalledTimes(3);
    expect(metrics.counter("notify_retry_total").peek()).toBe(2);
    expect(metrics.counter("notify_failed_total").peek()).toBe(1);
    expect(metrics.counter("notify_sent_total").peek()).toBe(0);
  });

  it("final notification is idempotent — second call for same taskId is no-op", async () => {
    const promptAsyncMock = vi.fn(async () => {
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ id: "bg_idem_test", status: "completed" });

    await notifyParent(client, task, 0);
    await notifyParent(client, task, 0);

    expect(promptAsyncMock).toHaveBeenCalledTimes(1);
  });

  it("intermediate (remaining>0) notification is NOT deduped — multiple sends allowed", async () => {
    const promptAsyncMock = vi.fn(async () => {
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ id: "bg_intermediate", status: "completed" });

    await notifyParent(client, task, 2);
    await notifyParent(client, task, 2);

    expect(promptAsyncMock).toHaveBeenCalledTimes(2);

    const calls = (promptAsyncMock as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls;
    expect(calls[0][1].noReply).toBe(true);
    expect(calls[1][1].noReply).toBe(true);
  });

  it("per-parent ordering preserved when final notification is slow", async () => {
    const order: string[] = [];
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { markFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });

    const promptAsyncMock = vi.fn(async (id: string, opts: any) => {
      const text = opts.parts[0].text;
      if (text.includes("first-task")) {
        order.push("A-start");
        markFirstStarted();
        await gate;
        order.push("A-end");
      } else if (text.includes("second-task")) {
        order.push("B");
      }
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const taskA = createTask({ id: "task-A", description: "first-task" });
    const taskB = createTask({ id: "task-B", description: "second-task" });

    const first = notifyParent(client, taskA, 0);
    const second = notifyParent(client, taskB, 0);
    await firstStarted;
    expect(order).toEqual(["A-start"]);

    releaseFirst();
    await Promise.all([first, second]);

    expect(promptAsyncMock).toHaveBeenCalledTimes(2);
    expect(order).toEqual(["A-start", "A-end", "B"]);
  });

  it("uses default retry constants when opts omitted", async () => {
    vi.useFakeTimers();
    expect(NOTIFY_MAX_RETRIES).toBe(3);

    let callCount = 0;
    const promptAsyncMock = vi.fn(async () => {
      callCount++;
      if (callCount <= NOTIFY_MAX_RETRIES) throw new Error("fail");
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ status: "completed" });

    const pending = notifyParent(client, task, 0);
    await flushMicrotasks();
    expect(promptAsyncMock).toHaveBeenCalledTimes(1);

    // Default exponential backoff: 500ms, 1000ms, 2000ms.
    for (const [delayMs, expectedCalls] of [
      [499, 1],
      [1, 2],
      [999, 2],
      [1, 3],
      [1999, 3],
      [1, 4],
    ] as const) {
      await vi.advanceTimersByTimeAsync(delayMs);
      await flushMicrotasks();
      expect(promptAsyncMock).toHaveBeenCalledTimes(expectedCalls);
    }

    await expect(pending).resolves.toBe(true);
    expect(promptAsyncMock).toHaveBeenCalledTimes(NOTIFY_MAX_RETRIES + 1);
    expect(metrics.counter("notify_sent_total").peek()).toBe(1);
  });

  it("retry delay obeys maxDelayMs upper bound", async () => {
    vi.useFakeTimers();
    const timestamps: number[] = [];
    const promptAsyncMock = vi.fn(async () => {
      timestamps.push(Date.now());
      if (timestamps.length <= 3) throw new Error("fail");
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ status: "completed" });

    const pending = notifyParent(client, task, 0, {
      maxRetries: 3,
      baseDelayMs: 100,
      maxDelayMs: 150,
    });
    await flushMicrotasks();
    expect(timestamps).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(99);
    await flushMicrotasks();
    expect(timestamps).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(timestamps).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(149);
    await flushMicrotasks();
    expect(timestamps).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(timestamps).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(149);
    await flushMicrotasks();
    expect(timestamps).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(timestamps).toHaveLength(4);

    await expect(pending).resolves.toBe(true);
    const delays = timestamps.slice(1).map((t, i) => t - timestamps[i]);
    expect(delays).toEqual([100, 150, 150]);
    for (const delay of delays) {
      expect(delay).toBeLessThanOrEqual(150);
    }
  });

  it("returns false when all retries are exhausted and does NOT add to sentFinalNotifies", async () => {
    vi.useFakeTimers();
    const promptAsyncMock = vi.fn(async () => {
      throw new Error("persistent failure");
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ id: "bg_fail_test", status: "completed" });

    const pending = notifyParent(client, task, 0, {
      maxRetries: 2,
      baseDelayMs: 10,
      maxDelayMs: 50,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(20);
    await flushMicrotasks();
    const result = await pending;

    expect(result).toBe(false);
    expect(hasFinalNotifyBeenSent(task.id)).toBe(false);
  });

  it("returns true on successful final send and hasFinalNotifyBeenSent returns true", async () => {
    const promptAsyncMock = vi.fn(async () => {
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ id: "bg_success_test", status: "completed" });

    const result = await notifyParent(client, task, 0);

    expect(result).toBe(true);
    expect(hasFinalNotifyBeenSent(task.id)).toBe(true);
  });

  it("second notifyParent call returns true immediately without calling promptAsync again", async () => {
    const promptAsyncMock = vi.fn(async () => {
      return { data: undefined, error: undefined };
    });

    const client = {
      prompt: promptAsyncMock,
    } as unknown as ISessionClient;

    const task = createTask({ id: "bg_idem2", status: "completed" });

    const result1 = await notifyParent(client, task, 0);
    const result2 = await notifyParent(client, task, 0);

    expect(result1).toBe(true);
    expect(result2).toBe(true);
    expect(hasFinalNotifyBeenSent(task.id)).toBe(true);
    expect(promptAsyncMock).toHaveBeenCalledTimes(1);
  });
});

describe("NotificationState isolation and bounds", () => {
  it("keeps dedup state independent per manager", async () => {
    const client = createClient();
    const task = createTask({ id: "bg_isolated" });
    const stateA = createNotificationState();
    const stateB = createNotificationState();
    expect(await notifyParent(client, task, 0, { state: stateA })).toBe(true);
    expect(await notifyParent(client, task, 0, { state: stateB })).toBe(true);
    await notifyParent(client, task, 0, { state: stateA });
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(stateA.hasSent(task.id)).toBe(true);
    expect(stateB.hasSent(task.id)).toBe(true);
  });

  it("returns true after a successful intermediate notification", async () => {
    const client = createClient();
    const result = await notifyParent(client, createTask({ status: "completed" }), 2);
    expect(result).toBe(true);
  });

  it("bounds remembered final-notification ids and returns a copy", () => {
    const state = createNotificationState(2);
    state.markSent("a");
    state.markSent("b");
    state.markSent("c");
    expect(state.hasSent("a")).toBe(false);
    expect(state.hasSent("b")).toBe(true);
    expect(state.hasSent("c")).toBe(true);
    const snapshot = state.getSentFinalNotifies();
    snapshot.clear();
    expect(state.hasSent("c")).toBe(true);
    state.dispose();
    expect(state.hasSent("c")).toBe(false);
  });

  it("forget clears the dedup entry and invalidates stale notify epochs", () => {
    const state = createNotificationState();
    const staleEpoch = state.epoch("task-reopen");
    state.markSent("task-reopen", staleEpoch);
    expect(state.hasSent("task-reopen")).toBe(true);
    state.forget("task-reopen");
    expect(state.hasSent("task-reopen")).toBe(false);
    expect(state.epoch("task-reopen")).toBeGreaterThan(staleEpoch);
    // A send queued for the previous run cannot mark the reopened task sent.
    expect(state.markSent("task-reopen", staleEpoch)).toBe(false);
    expect(state.hasSent("task-reopen")).toBe(false);
    expect(state.markSent("task-reopen", state.epoch("task-reopen"))).toBe(true);
    expect(state.hasSent("task-reopen")).toBe(true);
    state.dispose();
  });
});
