import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { TaskWatchdogManager } from "../../src/dispatch/core/watchdog.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import { MetricsPersister } from "../../src/dispatch/persistence/metrics-persister.ts";
import { InMemoryProgressStore } from "../../src/dispatch/progress/progress-store.ts";
import { OrchestratorRuntime } from "../../src/dispatch/completion/orchestrator-runtime.ts";
import { flushStateSync } from "../../src/dispatch/persistence/persist-helpers.ts";
import {
  cleanupOrphanSidecarsAsync,
  readSidecarTail,
  readSidecarWindow,
  resultSidecarPath,
  writeResultSidecar,
} from "../../src/dispatch/completion/result-extractor.ts";
import { scheduleSidecarGC } from "../../src/dispatch/core/lifecycle-shared.ts";
import { TimeoutError } from "../../src/dispatch/core/with-timeout.ts";
import {
  GLOBAL_SWEEP_INTERVAL_MS,
  IDLE_DEBOUNCE_MS,
  OUTBOX_SWEEP_INTERVAL_MS,
  WATCHDOG_INTERVAL_MS,
} from "../../src/dispatch/config.ts";
import {
  buildNotificationText,
  createNotificationState,
  notifyParent,
} from "../../src/dispatch/notification.ts";
import { metrics } from "../../src/dispatch/persistence/metrics.ts";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.ts";
import type { TaskLifecycleDeps } from "../../src/dispatch/core/lifecycle-shared.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { createDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, makeMessage, makeSessionInfo, parentContext } from "./helpers.ts";

const harness = createDispatchTestHarness({ prefix: "p3c-dispatch-" });

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionSignalLedger.resetAll();
  await harness.disposeAll();
});

function makeManager(
  client: ISessionClient = createMockClient(),
  config: Record<string, unknown> = {},
): DispatchManager {
  return harness.newManager(client, { taskTtlMs: 60_000, ...config } as never);
}

function tempDir(prefix: string): string {
  return harness.tempStoreDir(prefix);
}

describe("P3-3 liveness re-check activity and unknown existence", () => {
  it("only treats new assistant output as recent activity (repeated error after observation becomes terminal)", async () => {
    const messages = [
      makeMessage("user", "prompt"),
      makeMessage("assistant", "earlier output"),
    ];
    const client = createMockClient({
      sessionMessages: () => Promise.resolve(messages),
      sessionStatus: () => Promise.resolve({ type: "idle" }),
      sessionGet: () => Promise.resolve(makeSessionInfo({ id: "ses_live" })),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;

    // First error: transcript has never been observed, so the assistant output
    // counts as recent activity and the error stays transient.
    await manager.handleSessionError(task.sessionId, new Error("first hiccup"));
    expect(task.status).toBe("running");
    expect(mgr.eventState.get(task.id).lastMessageCount).toBe(2);

    // Same transcript (no new output) + idle status: the error is now genuine
    // terminal failure rather than transient forever.
    await manager.handleSessionError(task.sessionId, new Error("second failure"));
    expect(task.status).toBe("error");
    expect(task.error).toBe("second failure");
  });

  it("stays transient when new assistant output arrives after the previous observation", async () => {
    const messages = [makeMessage("assistant", "first")];
    const client = createMockClient({
      sessionMessages: () => Promise.resolve(messages),
      sessionStatus: () => Promise.resolve({ type: "idle" }),
      sessionGet: () => Promise.resolve(makeSessionInfo({ id: "ses_live" })),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    await manager.handleSessionError(task.sessionId, new Error("transient 1"));
    expect(task.status).toBe("running");
    messages.push(makeMessage("assistant", "more output"));
    await manager.handleSessionError(task.sessionId, new Error("transient 2"));
    expect(task.status).toBe("running");
    expect(task.error).toBeUndefined();
  });

  it("does not treat unknown existence as confirmed deletion for error events", async () => {
    const client = createMockClient({
      sessionGet: () => Promise.resolve(null),
      sessionStatus: () => Promise.resolve({ type: "idle" }),
      sessionMessages: () => Promise.resolve([]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );

    await manager.handleSessionError(task.sessionId, new Error("provider hiccup"));
    expect(task.status).toBe("running");
    expect(task.error).toBeUndefined();
  });

  it("still allows bounded fetch-failure escalation when existence is unknown", async () => {
    const client = createMockClient({
      sessionGet: () => Promise.resolve(null),
      sessionStatus: () => Promise.resolve(null),
      sessionMessages: () => Promise.reject(new TimeoutError(5, "sdk messages")),
    });
    const manager = makeManager(client, { materializeTimeoutMs: 5 });
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;

    for (let i = 0; i < 3; i++) {
      await mgr.evaluateAndComplete(task.id, "watchdog-reconcile");
    }
    expect(task.status).toBe("error");
    expect(task.error).toContain("Cannot verify task liveness");
  });
});

describe("P3-5 async orphan sidecar sweeper", () => {
  it("cleans orphan sidecars and stale tmp files asynchronously", async () => {
    const dir = tempDir("p3c-sidecar-async-");
    const oldPath = resultSidecarPath("old-task", dir);
    writeResultSidecar("old-task", "old", dir);
    const old = new Date(Date.now() - 10_000);
    utimesSync(oldPath, old, old);

    const resultsDir = join(dir, ".rolebox", "state", "results");
    const staleTmp = join(resultsDir, "tmp-leftover.123.1.abc.tmp");
    writeFileSync(staleTmp, "tmp");
    utimesSync(staleTmp, old, old);

    const activePath = resultSidecarPath("active-task", dir);
    writeResultSidecar("active-task", "active", dir);
    utimesSync(activePath, old, old);

    const cleaned = await cleanupOrphanSidecarsAsync(dir, new Set(["active-task"]), 1_000);
    expect(cleaned).toBe(2);
    expect(existsSync(oldPath)).toBe(false);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(activePath)).toBe(true);
  });

  it("sweeper tick awaits orphan cleanup for the active store directory", async () => {
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const manager = makeManager();
    const sweepCall = (intervalSpy.mock.calls as Array<[unknown, number | undefined]>)
      .find((call) => call[1] === OUTBOX_SWEEP_INTERVAL_MS);
    intervalSpy.mockRestore();
    expect(sweepCall).toBeDefined();
    const sweepCb = sweepCall![0] as () => Promise<void>;

    const dir = harness.tempStoreDir("p3c-sweeper-");
    manager.setStoreDirectory(dir);
    const orphan = resultSidecarPath("sweep-orphan", dir);
    writeResultSidecar("sweep-orphan", "orphan", dir);
    const old = new Date(Date.now() - 10_000_000);
    utimesSync(orphan, old, old);

    await sweepCb();
    expect(existsSync(orphan)).toBe(false);
  });
});

describe("P3-20 watchdog interval validation", () => {
  it("falls back to default positive intervals for 0, negative and non-finite config", () => {
    vi.useFakeTimers();
    const onReconcile = vi.fn();
    const onDebounce = vi.fn();
    const watchdog = new TaskWatchdogManager(
      { onReconcile, onSweep: vi.fn(), onDebounceElapsed: onDebounce },
      {
        watchdogIntervalMs: 0,
        globalSweepIntervalMs: -10,
        idleDebounceMs: Number.NaN,
      },
    );
    try {
      watchdog.registerTask("task-shape");
      vi.advanceTimersByTime(10);
      expect(onReconcile).not.toHaveBeenCalled();

      vi.advanceTimersByTime(WATCHDOG_INTERVAL_MS - 10);
      expect(onReconcile).toHaveBeenCalledTimes(1);

      watchdog.startDebounce("task-shape");
      vi.advanceTimersByTime(IDLE_DEBOUNCE_MS - 1);
      expect(onDebounce).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onDebounce).toHaveBeenCalledTimes(1);

      // Global sweep also uses a valid positive fallback.
      vi.advanceTimersByTime(GLOBAL_SWEEP_INTERVAL_MS);
    } finally {
      watchdog.dispose();
    }
  });
});

describe("P3-7 flushPersistSync semantics", () => {
  it("flushStateSync flushes metrics even when state is clean and never calls dispose", () => {
    const metricsPersister = {
      persist: vi.fn().mockResolvedValue(undefined),
      flushSync: vi.fn(),
      dispose: vi.fn(),
    };
    const store = { save: vi.fn(), saveSync: vi.fn(() => true) };
    const runtime = new OrchestratorRuntime({
      store: store as never,
      metricsPersister: metricsPersister as never,
      directory: "/tmp",
      checkpointStore: {} as never,
    });
    const deps = {
      tasks: new Map(),
      notifyOutbox: new Set(),
      eventState: new Map(),
    } as never;

    flushStateSync(deps, runtime);
    expect(store.saveSync).not.toHaveBeenCalled();
    expect(metricsPersister.flushSync).toHaveBeenCalledTimes(1);
    expect(metricsPersister.dispose).not.toHaveBeenCalled();
  });

  it("manager.flushPersistSync stops the progress sweeper and flushes pending progress", async () => {
    const manager = makeManager();
    const dir = harness.storeDirs[harness.storeDirs.length - 1]!;
    const progressStore = manager.getProgressStore();
    progressStore.addProgressEvent("task_flush", {
      task_id: "task_flush",
      stage: "write",
      message: "pending",
      timestamp: new Date().toISOString(),
    });
    expect(progressStore.isSweeping()).toBe(true);

    manager.flushPersistSync();
    expect(progressStore.isSweeping()).toBe(false);
    expect(manager.isOperational()).toBe(false);
    expect(existsSync(join(dir, ".rolebox", "state", "progress", "task_flush.json"))).toBe(true);
  });
});

describe("P3-8 load has no write side effect; recovery persists migrated schema", () => {
  it("recover marks migrated state dirty and persists the upgraded schema", async () => {
    const dir = harness.tempStoreDir("p3c-migrate-");
    const taskId = "bg_migrated";
    const stateHash = (await import("../../src/utils/state-paths.ts")).shortHash(dir);
    const statePath = join(dir, ".rolebox", "state", `dispatch-${stateHash}.json`);
    mkdirSync(join(statePath, ".."), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      version: 4,
      outbox: [],
      tasks: [{
        id: taskId,
        sessionId: "ses_migrated",
        parentSessionId: "parent-migrated",
        status: "completed",
        agent: "helper",
        prompt: "work",
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        progress: { lastUpdate: new Date().toISOString(), toolCalls: 0 },
      }],
    }));

    const manager = harness.trackManager(
      new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never),
    );
    manager.setStoreDirectory(dir);
    await manager.recover();

    expect(manager.getTask(taskId)?.status).toBe("completed");
    expect((manager as any)._dirty).toBe(true);
    expect(JSON.parse(readFileSync(statePath, "utf-8")).version).toBe(4);

    await manager.flushPersist();
    expect(JSON.parse(readFileSync(statePath, "utf-8")).version).toBe(5);
  });
});

describe("P3-14 sidecar GC timer lifecycle", () => {
  it("ignores a stale GC timer after a newer result materialization and deletes the current result", () => {
    vi.useFakeTimers();
    const dir = tempDir("p3c-sidecar-gc-");
    const path = writeResultSidecar("task-gc", "body", dir);
    const task = {
      id: "task-gc",
      agent: "helper",
      result: { sidecarPath: path, totalChars: 4, hadFence: false, materializedAt: 100 },
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    } as unknown as DispatchTask;
    const tasks = new Map([[task.id, task]]);
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const deps = {
      tasks,
      sidecarGCTimers: timers,
      directory: dir,
      config: { resultRetentionMs: 1_000 },
    } as unknown as TaskLifecycleDeps;

    scheduleSidecarGC(deps, task.id);
    task.result = { ...task.result!, materializedAt: 200 };
    vi.advanceTimersByTime(1_000);
    expect(existsSync(path)).toBe(true);

    scheduleSidecarGC(deps, task.id);
    vi.advanceTimersByTime(1_000);
    expect(existsSync(path)).toBe(false);
  });

  it("reopenForContinuation clears the previous run's sidecar GC timer", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "first answer")]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    await manager.handleTaskCompleted(task.id);
    const mgr = manager as any;
    expect(mgr.sidecarGCTimers.has(task.id)).toBe(true);

    await manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    expect(mgr.sidecarGCTimers.has(task.id)).toBe(false);
  });
});

describe("P3-15 manager resource ownership", () => {
  it("setStoreDirectory unlocks the previous store and releases its lock file", async () => {
    const dirA = harness.tempStoreDir("p3c-lock-a-");
    const dirB = harness.tempStoreDir("p3c-lock-b-");
    const manager = harness.trackManager(
      new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never),
      dirB,
    );
    manager.setStoreDirectory(dirA);
    await manager.recover();
    const stateA = join(dirA, ".rolebox", "state");
    expect(readdirSync(stateA).some((f) => /^dispatch-.*\.json\.lock$/.test(f))).toBe(true);

    manager.setStoreDirectory(dirB);
    expect(readdirSync(stateA).filter((f) => /^dispatch-.*\.json\.lock$/.test(f))).toEqual([]);
  });

  it("recovery accounts running tasks in the inflight gauge and transition releases it", async () => {
    const dir = harness.tempStoreDir("p3c-gauge-");
    const store = new TaskStateStore(dir);
    const task: DispatchTask = {
      id: "bg_recovered_running",
      sessionId: "ses_recovered",
      parentSessionId: "parent-gauge",
      depth: 0,
      status: "running",
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };
    await store.save(new Map([[task.id, task]]));
    const client = createMockClient({
      sessionGet: () => Promise.resolve(makeSessionInfo({ id: task.sessionId })),
    });
    const manager = harness.trackManager(
      new DispatchManager(client, { taskTtlMs: 60_000 } as never),
      dir,
    );
    manager.setStoreDirectory(dir);
    const gauge = metrics.gauge("inflight_tasks");
    const baseline = gauge.peek();
    try {
      await manager.recover();
      expect(gauge.peek()).toBe(baseline + 1);
      expect(manager.getInflightCount("parent-gauge")).toBe(1);
    } finally {
      (manager as any).transition(task.id, ["running"], "completed");
      expect(gauge.peek()).toBe(baseline);
    }
  });
});

describe("P3-17 reopenForContinuation robustness", () => {
  it("rejects reopening a task that never established a session", async () => {
    const client = createMockClient({
      sessionCreate: () => { throw new Error("create failed"); },
    });
    const manager = makeManager(client, { createRetryAttempts: 1 });
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    expect(task.status).toBe("error");
    expect(task.sessionId).toBe("");
    (client.messages as ReturnType<typeof vi.fn>).mockClear();

    await expect(manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    )).rejects.toThrow(/has no session/);
    expect(client.messages).not.toHaveBeenCalled();
  });

  it("resets the full event state on reopen (failures, message count, pendingConfirm)", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([
        makeMessage("assistant", "old"),
        makeMessage("assistant", "old-2"),
      ]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    expect(mgr.transition(task.id, ["running"], "completed")).toBe(true);
    const es = mgr.eventState.get(task.id);
    es.consecutiveFetchFailures = 2;
    es.lastMessageCount = 5;
    es.pendingConfirm = { messageCount: 5, at: Date.now() };
    es.hasProducedOutput = true;

    await manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    const next = mgr.eventState.get(task.id);
    expect(next.consecutiveFetchFailures).toBe(0);
    expect(next.lastMessageCount).toBe(0);
    expect(next.pendingConfirm).toBeUndefined();
    expect(next.hasProducedOutput).toBe(false);
    expect(next.messageCountAtStart).toBe(2);
  });
});

describe("P3-19 sync continuation shared session resources", () => {
  it("preserves shared session signal ledger entries and restores previous session routing", async () => {
    const client = createMockClient({
      sessionPromptSync: () => Promise.resolve({ parts: [{ type: "text", text: "sync done" }] }),
    });
    const manager = makeManager(client);
    const ctx = parentContext({ sessionID: "parent-sync-shared" });
    await manager.executeSync(
      { subagent: "helper", prompt: "first", run_in_background: false },
      ctx,
    );
    const mgr = manager as any;
    const syncTaskId = [...mgr.completedSyncSessions.keys()][0] as string;
    const sessionId = mgr.completedSyncSessions.get(syncTaskId) as string;
    sessionSignalLedger.record(sessionId, "answer", { ok: true });

    await manager.executeSync(
      { subagent: "helper", prompt: "continue", run_in_background: false, session_id: syncTaskId },
      ctx,
    );
    expect(sessionSignalLedger.hasSignal(sessionId, "answer")).toBe(true);
    expect(mgr.completedSyncSessions.get(syncTaskId)).toBe(sessionId);

    // A background task's session mapping is restored after a sync
    // continuation borrows the same session.
    const bg = await manager.launch(
      { subagent: "helper", prompt: "bg", run_in_background: true },
      ctx,
    );
    expect(mgr.sessionToTask.get(bg.sessionId)).toBe(bg.id);
    await manager.executeSync(
      { subagent: "helper", prompt: "continue bg", run_in_background: false, session_id: bg.id },
      ctx,
    );
    expect(mgr.sessionToTask.get(bg.sessionId)).toBe(bg.id);
  });
});

describe("P3-21 failure notification wording and epoch cleanup", () => {
  it("renders actionable failure text instead of promising a future notification", async () => {
    const intermediate = buildNotificationText({
      taskId: "bg_fail",
      description: "failing task",
      duration: "1s",
      status: "error",
      remainingTasks: 2,
    });
    expect(intermediate).toContain("[BACKGROUND TASK COMPLETED]");
    expect(intermediate).toContain("status: error");
    expect(intermediate).toContain("2 task(s) still in progress");
    expect(intermediate).not.toContain("You'll be notified when all complete");

    const final = buildNotificationText({
      taskId: "bg_fail",
      description: "failing task",
      duration: "1s",
      status: "timeout",
      remainingTasks: 0,
    });
    expect(final).toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect(final).toContain("status: timeout");
    expect(final).toContain("ended with status 'timeout'");
  });

  it("sends failure notifications with siblings remaining as deduped noReply:false reminders", async () => {
    const client = { prompt: vi.fn(async () => ({ id: "p" })) } as unknown as ISessionClient;
    const state = createNotificationState();
    const task = {
      id: "bg_failure_notify",
      sessionId: "ses",
      parentSessionId: "parent",
      depth: 0,
      status: "error" as const,
      agent: "helper",
      prompt: "work",
      description: "bad task",
      startedAt: new Date(Date.now() - 1000),
      completedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };
    expect(await notifyParent(client, task, 1, { state })).toBe(true);
    expect(await notifyParent(client, task, 1, { state })).toBe(true);
    expect(client.prompt).toHaveBeenCalledTimes(1);
    const call = (client.prompt as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(call[1].noReply).toBe(false);
    expect(call[1].parts[0].text).toContain("status: error");
    expect(state.hasSent(task.id)).toBe(true);
  });

  it("deletes task notification epochs on cleanup while forget() keeps bumping them", async () => {
    const manager = makeManager();
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const state = (manager as any).notificationState;
    state.forget(task.id);
    state.forget(task.id);
    expect(state.epoch(task.id)).toBe(2);

    manager.cleanupTask(task.id);
    expect(state.epoch(task.id)).toBe(0);
    expect((state as any).epochs.has(task.id)).toBe(false);
  });
});

describe("P3-22 getResult incomplete kind, lazy retry and sidecar GC", () => {
  it("returns incomplete (not expired) for active tasks", async () => {
    const manager = makeManager();
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("incomplete");
    expect(result.error).toContain("running");
    expect(result.totalChars).toBe(0);
    expect(result.resultText).toBe("");
  });

  it("does not cache a lazy fetch failure and retries on the next read", async () => {
    let fail = true;
    const client = createMockClient({
      sessionMessages: () => fail
        ? Promise.reject(new TimeoutError(10, "lazy materialize"))
        : Promise.resolve([makeMessage("assistant", "recovered output")]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    expect(mgr.transition(task.id, ["running"], "completed")).toBe(true);

    const first = await manager.getResult(task.id);
    expect(first.kind).toBe("fetch_error");
    expect(task.result).toBeUndefined();

    fail = false;
    const second = await manager.getResult(task.id);
    expect(second.kind).toBe("ok");
    expect(second.text).toBe("recovered output");
    expect(task.result).toBeDefined();
    expect(mgr.sidecarGCTimers.has(task.id)).toBe(true);
  });
});

describe("P3-23 sidecar window parameter clamping", () => {
  it("clamps negative offset/limit and tail counts", () => {
    const dir = tempDir("p3c-window-");
    const content = "0123456789";
    const path = writeResultSidecar("window-clamp", content, dir);
    expect(readSidecarWindow(path, -5, 3)).toBe("012");
    expect(readSidecarWindow(path, 0, -3)).toBe("");
    expect(readSidecarTail(path, -4)).toBe("");
    expect(readSidecarTail(path, 4)).toBe("6789");
  });
});

describe("P3-30 metrics persister failure propagation and disposal", () => {
  it("rejects persist() on write failure and recovers on the next call", async () => {
    const dir = tempDir("p3c-metrics-fail-");
    writeFileSync(join(dir, ".rolebox"), "blocker");
    const persister = new MetricsPersister(dir, { enabled: true });
    await expect(persister.persist()).rejects.toThrow();

    rmSync(join(dir, ".rolebox"), { force: true });
    await expect(persister.persist()).resolves.toBeUndefined();
    const files = readdirSync(join(dir, ".rolebox", "state"));
    expect(files.some((f) => f.startsWith("metrics-") && f.endsWith(".json"))).toBe(true);
  });

  it("dispose() flushes once and repeated dispose calls are no-ops", () => {
    const dir = tempDir("p3c-metrics-dispose-");
    const persister = new MetricsPersister(dir, { enabled: true });
    expect(() => persister.dispose()).not.toThrow();
    expect(() => persister.dispose()).not.toThrow();
    const files = readdirSync(join(dir, ".rolebox", "state"));
    const eventLog = files.find((f) => f.startsWith("metrics-events-"));
    expect(eventLog).toBeDefined();
    const lines = readFileSync(join(dir, ".rolebox", "state", eventLog!), "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);
  });
});

describe("P3-31 progress store path sanitation", () => {
  it("confines unsafe task IDs to the progress directory and keeps safe IDs unchanged", () => {
    const dir = tempDir("p3c-progress-path-");
    const store = new InMemoryProgressStore(dir);
    try {
      store.addProgressEvent("../escape", {
        task_id: "../escape",
        stage: "write",
        message: "body",
        timestamp: new Date().toISOString(),
      });
      store.flushSync();
      const progressDir = join(dir, ".rolebox", "state", "progress");
      const files = readdirSync(progressDir);
      expect(files).toHaveLength(1);
      expect(files[0]!.endsWith(".json")).toBe(true);
      expect(existsSync(join(dir, ".rolebox", "state", "escape.json"))).toBe(false);
      expect(existsSync(join(dir, ".rolebox", "escape.json"))).toBe(false);
      store.clearProgress("../escape");
      expect(readdirSync(progressDir)).toEqual([]);

      store.addProgressEvent("task_safe", {
        task_id: "task_safe",
        stage: "write",
        message: "safe",
        timestamp: new Date().toISOString(),
      });
      store.flushSync();
      expect(existsSync(join(progressDir, "task_safe.json"))).toBe(true);
    } finally {
      store.dispose();
    }
  });
});
