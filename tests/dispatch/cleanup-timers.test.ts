import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_CLEANUP_DEFERRALS,
  scheduleTaskCleanup,
  scheduleSidecarGC,
  type TaskLifecycleDeps,
} from "../../src/dispatch/core/lifecycle-shared.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("shared task cleanup scheduling", () => {
  it("defers while a notification is pending and bounds rescheduling", () => {
    vi.useFakeTimers();
    const cleanupTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingNotifications = new Set(["task"]);
    const notifyOutbox = new Set<string>();
    const onCleanup = vi.fn();
    const deps = {
      taskId: "task",
      ttlMs: 10,
      cleanupTimers,
      pendingNotifications,
      notifyOutbox,
      onCleanup,
    };
    scheduleTaskCleanup(deps);
    vi.advanceTimersByTime(10);
    expect(onCleanup).not.toHaveBeenCalled();
    expect(cleanupTimers.size).toBe(1);
    for (let i = 1; i < MAX_CLEANUP_DEFERRALS; i++) {
      vi.advanceTimersByTime(10);
    }
    expect(onCleanup).toHaveBeenCalledTimes(1);
    expect(onCleanup).toHaveBeenCalledWith("task");
  });

  it("cleans up on the first expiry when no notification is pending", () => {
    vi.useFakeTimers();
    const onCleanup = vi.fn();
    scheduleTaskCleanup({
      taskId: "task",
      ttlMs: 10,
      cleanupTimers: new Map(),
      pendingNotifications: new Set(),
      notifyOutbox: new Set(),
      onCleanup,
    });
    vi.advanceTimersByTime(10);
    expect(onCleanup).toHaveBeenCalledWith("task");
  });

  it("uses unref'd timers and replaces an existing sidecar GC timer", () => {
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const task = {
      id: "task",
      result: { sidecarPath: "", totalChars: 0, hadFence: false, materializedAt: Date.now() },
    };
    const deps = {
      tasks: new Map([["task", task]]),
      sidecarGCTimers: timers,
      directory: process.cwd(),
      config: { resultRetentionMs: 60_000 },
    } as unknown as TaskLifecycleDeps;
    scheduleSidecarGC(deps, "task");
    const first = timers.get("task")!;
    scheduleSidecarGC(deps, "task");
    const second = timers.get("task")!;
    expect(second).not.toBe(first);
    expect(second.hasRef()).toBe(false);
    clearTimeout(second);
    timers.clear();
  });
});
