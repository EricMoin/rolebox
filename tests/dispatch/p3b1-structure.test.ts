import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ManagedInterval,
  ExclusiveRunner,
  cancelKeyedTimeout,
  clearKeyedTimeouts,
  scheduleKeyedTimeout,
} from "../../src/dispatch/core/timer-utils.ts";
import { TaskWatchdogManager } from "../../src/dispatch/core/watchdog.ts";
import { resolveCancellationPlan } from "../../src/dispatch/core/task-cancellation.ts";
import { OrchestratorRuntime } from "../../src/dispatch/completion/orchestrator-runtime.ts";
import * as completionEvaluator from "../../src/dispatch/completion/completion-evaluator.ts";
import {
  fetchEvaluationSnapshot,
  observeEvaluationSnapshot,
} from "../../src/dispatch/completion/evaluator-steps.ts";
import type { TaskEventState, SessionMessageSnapshot } from "../../src/dispatch/types.ts";
import type { TaskLifecycleDeps } from "../../src/dispatch/core/lifecycle-shared.ts";
import { makeTask, makeMessage } from "./helpers.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeEventState(overrides: Partial<TaskEventState> = {}): TaskEventState {
  return {
    lastMessageCount: 0,
    lastProgressUpdate: 0,
    hasProducedOutput: false,
    messageCountAtStart: 0,
    lastEventAt: 0,
    consecutiveFetchFailures: 0,
    ...overrides,
  };
}

describe("shared timer lifecycle primitives", () => {
  it("ManagedInterval starts idempotently, ticks, stops, and rejects starts after dispose", () => {
    vi.useFakeTimers();
    const onTick = vi.fn();
    const timer = new ManagedInterval({ intervalMs: 100, onTick });

    timer.start();
    timer.start();
    expect(timer.isActive()).toBe(true);
    expect(timer.timerHandle).toBeDefined();

    vi.advanceTimersByTime(200);
    expect(onTick).toHaveBeenCalledTimes(2);

    timer.stop();
    expect(timer.isActive()).toBe(false);
    vi.advanceTimersByTime(200);
    expect(onTick).toHaveBeenCalledTimes(2);

    timer.start();
    vi.advanceTimersByTime(100);
    expect(onTick).toHaveBeenCalledTimes(3);

    timer.dispose();
    expect(timer.isActive()).toBe(false);
    timer.start();
    expect(timer.isActive()).toBe(false);
    vi.advanceTimersByTime(200);
    expect(onTick).toHaveBeenCalledTimes(3);
  });

  it("ManagedInterval skips overlapping async ticks until the previous tick settles", async () => {
    const pendingResolvers: Array<() => void> = [];
    const onTick = vi.fn(
      () => new Promise<void>((resolve) => { pendingResolvers.push(resolve); }),
    );
    const onSkip = vi.fn();
    const timer = new ManagedInterval({
      intervalMs: 1_000,
      onTick,
      onSkip,
      onError: vi.fn(),
    });

    const first = timer.runTick();
    expect(onTick).toHaveBeenCalledTimes(1);
    await timer.runTick();
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(onSkip).toHaveBeenCalledTimes(1);

    pendingResolvers.shift()!();
    await first;
    const second = timer.runTick();
    expect(onTick).toHaveBeenCalledTimes(2);
    pendingResolvers.shift()!();
    await second;
    timer.dispose();
  });

  it("ManagedInterval isolates sync and async tick failures through onError", async () => {
    const onError = vi.fn();
    const throwing = new ManagedInterval({
      intervalMs: 1_000,
      onTick: () => { throw new Error("sync boom"); },
      onError,
    });
    await expect(throwing.runTick()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);

    const rejectingError = vi.fn(async () => { throw new Error("async boom"); });
    const rejecting = new ManagedInterval({
      intervalMs: 1_000,
      onTick: rejectingError,
      onError,
    });
    await expect(rejecting.runTick()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(2);
    // Guard released after failure: the next tick runs again.
    await expect(rejecting.runTick()).resolves.toBeUndefined();
    expect(rejectingError).toHaveBeenCalledTimes(2);
    throwing.dispose();
    rejecting.dispose();
  });

  it("ExclusiveRunner tracks ownership", () => {
    const gate = new ExclusiveRunner();
    expect(gate.inFlight).toBe(false);
    expect(gate.tryStart()).toBe(true);
    expect(gate.inFlight).toBe(true);
    expect(gate.tryStart()).toBe(false);
    gate.finish();
    expect(gate.inFlight).toBe(false);
    expect(gate.tryStart()).toBe(true);
    gate.finish();
  });

  it("keyed timeouts replace, cancel, clear, and remove their map entry before firing", () => {
    vi.useFakeTimers();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const first = vi.fn();
    const second = vi.fn();

    scheduleKeyedTimeout(timers, "same", 50, first);
    const firstHandle = timers.get("same");
    scheduleKeyedTimeout(timers, "same", 50, second);
    expect(timers.get("same")).not.toBe(firstHandle);

    vi.advanceTimersByTime(50);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(timers.has("same")).toBe(false);

    const cancelled = vi.fn();
    scheduleKeyedTimeout(timers, "cancel", 20, cancelled);
    cancelKeyedTimeout(timers, "cancel");
    expect(timers.has("cancel")).toBe(false);
    vi.advanceTimersByTime(20);
    expect(cancelled).not.toHaveBeenCalled();

    const a = vi.fn();
    const b = vi.fn();
    scheduleKeyedTimeout(timers, "a", 20, a);
    scheduleKeyedTimeout(timers, "b", 20, b);
    clearKeyedTimeouts(timers);
    expect(timers.size).toBe(0);
    vi.advanceTimersByTime(20);
    expect(a).not.toHaveBeenCalled();
    expect(b).not.toHaveBeenCalled();
  });
});

describe("watchdog re-entrancy protection", () => {
  it("skips a second callback for the same task while the first is still in flight", async () => {
    const resolvers: Array<() => void> = [];
    const onReconcile = vi.fn(
      () => new Promise<void>((resolve) => { resolvers.push(resolve); }),
    );
    const watchdog = new TaskWatchdogManager(
      { onReconcile, onSweep: vi.fn(), onDebounceElapsed: vi.fn() },
      { watchdogIntervalMs: 60_000, globalSweepIntervalMs: 60_000, idleDebounceMs: 60_000 },
    );
    try {
      watchdog.registerTask("task-1");
      const first = watchdog.triggerWatchdog("task-1") as Promise<void>;
      expect(onReconcile).toHaveBeenCalledTimes(1);

      await watchdog.triggerWatchdog("task-1");
      expect(onReconcile).toHaveBeenCalledTimes(1);

      resolvers.shift()!();
      await first;

      const second = watchdog.triggerWatchdog("task-1") as Promise<void>;
      expect(onReconcile).toHaveBeenCalledTimes(2);
      resolvers.shift()!();
      await second;
    } finally {
      watchdog.dispose();
    }
  });

  it("absorbs callback errors and releases the guard for the next invocation", async () => {
    const onSweep = vi.fn()
      .mockRejectedValueOnce(new Error("sweep failed"))
      .mockResolvedValueOnce(undefined);
    const watchdog = new TaskWatchdogManager(
      { onReconcile: vi.fn(), onSweep, onDebounceElapsed: vi.fn() },
      { watchdogIntervalMs: 60_000, globalSweepIntervalMs: 60_000, idleDebounceMs: 60_000 },
    );
    try {
      watchdog.registerTask("task-1");
      await watchdog.triggerSweep();
      await watchdog.triggerSweep();
      expect(onSweep).toHaveBeenCalledTimes(2);
    } finally {
      watchdog.dispose();
    }
  });
});

describe("orchestrator runtime state encapsulation", () => {
  it("tracks dirty versions, persistence failures, and timer lifecycle", () => {
    const runtime = new OrchestratorRuntime({
      store: {} as never,
      metricsPersister: {} as never,
      directory: "/workspace/a",
      checkpointStore: {} as never,
    });

    expect(runtime.dirty).toBe(false);
    runtime.markDirty();
    const firstVersion = runtime.dirtyVersion;
    runtime.markDirty();
    expect(runtime.dirty).toBe(true);
    expect(runtime.dirtyVersion).toBe(firstVersion + 1);
    expect(runtime.markCleanIfVersion(firstVersion)).toBe(false);
    expect(runtime.dirty).toBe(true);
    expect(runtime.markCleanIfVersion(runtime.dirtyVersion)).toBe(true);
    expect(runtime.dirty).toBe(false);

    expect(runtime.recordPersistFailure()).toBe(1);
    expect(runtime.recordPersistFailure()).toBe(2);
    expect(runtime.persistFailures).toBe(2);
    runtime.resetPersistFailures();
    expect(runtime.persistFailures).toBe(0);

    runtime.setDirectory("/workspace/b");
    expect(runtime.directory).toBe("/workspace/b");

    vi.useFakeTimers();
    const onExpire = vi.fn();
    runtime.schedulePersistTimer(10, onExpire);
    runtime.schedulePersistTimer(10, onExpire);
    expect(runtime.hasPersistTimer).toBe(true);
    expect(runtime.persistTimer).toBeDefined();
    vi.advanceTimersByTime(10);
    expect(onExpire).toHaveBeenCalledTimes(1);
    expect(runtime.hasPersistTimer).toBe(false);

    runtime.schedulePersistTimer(10, onExpire);
    runtime.cancelPersistTimer();
    vi.advanceTimersByTime(10);
    expect(onExpire).toHaveBeenCalledTimes(1);
  });
});

describe("cancellation branch planning", () => {
  it("maps pending, sync-running and running/awaiting_approval to their legacy branch options", () => {
    expect(resolveCancellationPlan(makeTask({ status: "pending" }))).toEqual({
      from: ["pending"],
      reason: "pending",
      notifyParent: true,
    });

    // Pending takes precedence over sync mode, preserving the legacy order.
    expect(resolveCancellationPlan(makeTask({ status: "pending", mode: "sync" }))).toEqual({
      from: ["pending"],
      reason: "pending",
      notifyParent: true,
    });

    expect(resolveCancellationPlan(makeTask({ status: "running", mode: "sync" }))).toEqual({
      from: ["pending", "running"],
      reason: "sync",
      notifyParent: false,
      abortSession: false,
      scheduleCleanup: false,
      persist: false,
      abortSync: true,
    });

    const runningPlan = {
      from: ["pending", "running", "awaiting_approval"],
      notifyParent: true,
      abortSession: true,
      clearHitlSignals: true,
    };
    expect(resolveCancellationPlan(makeTask({ status: "running" }))).toEqual(runningPlan);
    expect(resolveCancellationPlan(makeTask({ status: "awaiting_approval" }))).toEqual(runningPlan);
  });
});

describe("completion evaluator split", () => {
  it("keeps the public completion-evaluator facade exports", () => {
    const expected = [
      "evaluateAndComplete",
      "handleSessionIdle",
      "handleSessionStatus",
      "handleMessageUpdated",
      "handleSessionError",
      "handleSessionDeleted",
      "handleTaskCompleted",
      "handleTaskError",
      "handleTaskTimeout",
      "approveTask",
      "rejectTask",
    ];
    for (const name of expected) {
      expect(completionEvaluator).toHaveProperty(name);
      expect(typeof (completionEvaluator as Record<string, unknown>)[name]).toBe("function");
    }
  });

  it("observeEvaluationSnapshot records transcript state, resets failures, and scopes messages", () => {
    const task = makeTask({
      id: "task-scope",
      status: "running",
      messageCountAtStart: 1,
    });
    const eventState = makeEventState({
      consecutiveFetchFailures: 3,
      messageCountAtStart: 1,
    });
    const messages = [
      makeMessage("assistant", "prior run"),
      makeMessage("assistant", "current run"),
    ] as unknown as SessionMessageSnapshot[];
    const deps = {
      tasks: new Map([[task.id, task]]),
    } as unknown as TaskLifecycleDeps;

    const scoped = observeEvaluationSnapshot(deps, task, eventState, messages);
    expect(scoped).toHaveLength(1);
    expect(eventState.consecutiveFetchFailures).toBe(0);
    expect(eventState.lastMessageCount).toBe(2);
  });

  it("fetchEvaluationSnapshot returns snapshots and classifies timeouts", async () => {
    const okDeps = {
      client: {
        messages: vi.fn(async () => [makeMessage("assistant", "done")]),
        status: vi.fn(async () => ({ type: "idle" })),
      },
    } as unknown as TaskLifecycleDeps;
    const ok = await fetchEvaluationSnapshot(okDeps, "ses", 100);
    expect(ok.kind).toBe("ok");
    if (ok.kind === "ok") {
      expect(ok.snapshot.messages).toHaveLength(1);
      expect(ok.snapshot.status).toEqual({ type: "idle" });
    }

    vi.useFakeTimers();
    const timeoutDeps = {
      client: {
        messages: vi.fn(() => new Promise(() => {})),
        status: vi.fn(),
      },
    } as unknown as TaskLifecycleDeps;
    const pending = fetchEvaluationSnapshot(timeoutDeps, "ses", 100);
    await vi.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toEqual({ kind: "timeout" });
  });
});
