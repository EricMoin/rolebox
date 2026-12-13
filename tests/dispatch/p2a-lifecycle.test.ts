import { afterEach, describe, expect, it, vi } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { DEFAULT_CHECKPOINT_TTL_MS, OUTBOX_SWEEP_INTERVAL_MS } from "../../src/dispatch/config.ts";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.ts";
import { sampleBudgetUsage } from "../../src/dispatch/budget/budget-sampler.ts";
import {
  DISPATCH_NOTIFICATION_MARKERS,
  HITL_APPROVAL_MARKER,
  isDispatchNotification,
} from "../../src/dispatch/notification.ts";
import {
  createDispatchApproveTool,
  createDispatchCancelTool,
  createDispatchRejectTool,
} from "../../src/dispatch/tools.ts";
import type { CanonicalToolContext } from "../../src/platform/ports/tool-factory.ts";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import type { PromptAsyncSdkCall } from "./helpers.ts";
import { createMockClient, makeIdleStatus, makeMessage, makeSessionInfo, parentContext } from "./helpers.ts";
import { createDispatchTestHarness } from "../helpers/dispatch.ts";

const harness = createDispatchTestHarness({ prefix: "p2a-lifecycle-" });

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  sessionSignalLedger.resetAll();
  await harness.disposeAll();
});

function makeManager(
  client: ReturnType<typeof createMockClient>,
  config: Record<string, unknown> = {},
): DispatchManager {
  return harness.newManager(client, { taskTtlMs: 60_000, ...config } as never);
}

function makeContext(dir: string, sessionID: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "m",
    agent: "parent-agent",
    directory: dir,
    worktree: dir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

/** Flush pending microtasks without touching real or fake timers. */
async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i++) await Promise.resolve();
}

interface RecordedPrompt {
  id: string;
  body: {
    noReply?: boolean;
    agent?: string;
    parts?: Array<{ text?: string }>;
  };
}

function recordPrompts(): { prompts: RecordedPrompt[]; override: (call: PromptAsyncSdkCall) => Promise<{ id: string }> } {
  const prompts: RecordedPrompt[] = [];
  return {
    prompts,
    override: (sdkCall) => {
      prompts.push({
        id: sdkCall?.path?.id ?? "",
        body: (sdkCall?.body ?? {}) as RecordedPrompt["body"],
      });
      return Promise.resolve({ id: `prompt-${prompts.length}` });
    },
  };
}

describe("P2-15 terminal-state completedAt invariant", () => {
  it("does not stamp completedAt on non-terminal transitions and sets it on terminal", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    expect(task.completedAt).toBeUndefined();
    expect(mgr.transition(task.id, ["running"], "awaiting_approval")).toBe(true);
    expect(task.status).toBe("awaiting_approval");
    expect(task.completedAt).toBeUndefined();

    expect(mgr.transition(task.id, ["awaiting_approval"], "completed")).toBe(true);
    expect(task.completedAt).toBeInstanceOf(Date);
  });
});

describe("HITL marker, cancel, approve and reject tools", () => {
  it("includes the HITL marker in the dispatch notification marker table", () => {
    expect(DISPATCH_NOTIFICATION_MARKERS).toContain(HITL_APPROVAL_MARKER);
    expect(isDispatchNotification(`<system-reminder>${HITL_APPROVAL_MARKER} task: bg_x</system-reminder>`)).toBe(true);
  });

  it("pauses into awaiting_approval without completedAt and a HITL reminder classified as dispatch notification", async () => {
    const recorded = recordPrompts();
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "approval needed")]),
      sessionStatus: () => Promise.resolve(makeIdleStatus()),
      sessionPromptAsync: recorded.override,
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    sessionSignalLedger.record(task.sessionId, "need_approval", { reason: "deploy" });
    await (manager as any).evaluateAndComplete(task.id, "watchdog-reconcile");
    expect(task.status).toBe("awaiting_approval");
    expect(task.completedAt).toBeUndefined();
    const hitlPrompt = recorded.prompts.find((p) =>
      (p.body.parts?.[0]?.text ?? "").includes(HITL_APPROVAL_MARKER),
    );
    expect(hitlPrompt).toBeDefined();
    expect(isDispatchNotification(hitlPrompt!.body.parts?.[0]?.text ?? "")).toBe(true);
  });

  it("cancelTask cancels an awaiting_approval task, clears HITL signals and fires listeners once", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "approval needed")]),
      sessionStatus: () => Promise.resolve(makeIdleStatus()),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    sessionSignalLedger.record(task.sessionId, "need_approval", { reason: "deploy" });
    await (manager as any).evaluateAndComplete(task.id, "watchdog-reconcile");
    expect(task.status).toBe("awaiting_approval");

    const events: Array<[string, string]> = [];
    manager.onTaskTerminated(task.id, (id, status) => events.push([id, status]));
    expect(await manager.cancelTask(task.id)).toBe(true);
    expect(task.status).toBe("cancelled");
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(sessionSignalLedger.getHitlSignal(task.sessionId)).toBeNull();
    expect(events).toEqual([[task.id, "cancelled"]]);
    expect(client.abort).toHaveBeenCalledWith(task.sessionId);

    const dir = harness.tempStoreDir("p2a-cancel-tool-");
    const cancelTool = createDispatchCancelTool(manager);
    const text = String(await cancelTool.execute({ task_id: task.id } as never, makeContext(dir, "parent-session-1")));
    expect(text).toContain("already cancelled");
    expect(text).not.toContain("not found");
  });

  it("approve_task/reject_task tools enforce ownership and resolve a HITL pause", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "approval needed")]),
      sessionStatus: () => Promise.resolve(makeIdleStatus()),
    });
    const manager = makeManager(client);
    const dir = harness.tempStoreDir("p2a-hitl-tools-");

    const taskA = await manager.launch(
      { subagent: "helper", prompt: "work A", run_in_background: true },
      parentContext({ sessionID: "parent-A" }),
    );
    sessionSignalLedger.record(taskA.sessionId, "need_approval", {});
    await (manager as any).evaluateAndComplete(taskA.id, "watchdog-reconcile");
    expect(taskA.status).toBe("awaiting_approval");

    const approve = createDispatchApproveTool(manager);
    const reject = createDispatchRejectTool(manager);
    const foreign = String(await approve.execute({ task_id: taskA.id } as never, makeContext(dir, "parent-B")));
    expect(foreign).toContain("not found");

    const approved = String(await approve.execute({ task_id: taskA.id } as never, makeContext(dir, "parent-A")));
    expect(approved).toContain("approved");
    expect(taskA.status).toBe("completed");
    const again = String(await approve.execute({ task_id: taskA.id } as never, makeContext(dir, "parent-A")));
    expect(again).toContain("not awaiting approval");

    const taskB = await manager.launch(
      { subagent: "helper", prompt: "work B", run_in_background: true },
      parentContext({ sessionID: "parent-A" }),
    );
    sessionSignalLedger.record(taskB.sessionId, "need_approval", {});
    await (manager as any).evaluateAndComplete(taskB.id, "watchdog-reconcile");
    expect(taskB.status).toBe("awaiting_approval");
    const rejected = String(await reject.execute(
      { task_id: taskB.id, reason: "not now" } as never,
      makeContext(dir, "parent-A"),
    ));
    expect(rejected).toContain("rejected");
    expect(taskB.status).toBe("error");
    expect(taskB.error).toBe("not now");
  });
});

describe("P2-8 launch/reopen failure terminal pipeline", () => {
  it("marks a pre-run create failure terminal, persists cleanup, and notifies with real remaining count", async () => {
    const recorded = recordPrompts();
    let failCreate = false;
    const client = createMockClient({
      sessionCreate: () => {
        if (failCreate) throw new Error("create exploded");
        return Promise.resolve(makeSessionInfo({ id: "ses_running" }));
      },
      sessionPromptAsync: recorded.override,
    });
    const manager = makeManager(client, { createRetryAttempts: 1 });
    const sibling = await manager.launch(
      { subagent: "helper", prompt: "sibling", run_in_background: true },
      parentContext({ sessionID: "parent-1" }),
    );
    expect(sibling.status).toBe("running");
    failCreate = true;
    const failed = await manager.launch(
      { subagent: "helper", prompt: "fail", run_in_background: true },
      parentContext({ sessionID: "parent-1" }),
    );
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("create exploded");
    expect(failed.completedAt).toBeInstanceOf(Date);
    expect(manager.getInflightCount("parent-1")).toBe(1);
    expect((manager as any).watchdog.getRegisteredTaskIds()).not.toContain(failed.id);
    expect((manager as any).cleanupTimers.has(failed.id)).toBe(true);

    await flushMicrotasks();
    const failurePrompt = recorded.prompts.find((p) =>
      (p.body.parts?.[0]?.text ?? "").includes(failed.id),
    );
    expect(failurePrompt).toBeDefined();
    const text = failurePrompt?.body.parts?.[0]?.text ?? "";
    expect(text).toContain("1 task(s) still in progress");
    expect(text).not.toContain("[ALL BACKGROUND TASKS COMPLETE]");
  });

  it("spawn failure (prompt returns null) notifies final parent + adds outbox when no siblings remain", async () => {
    const recorded = recordPrompts();
    let calls = 0;
    const client = createMockClient({
      sessionPromptAsync: (call: PromptAsyncSdkCall) => {
        calls++;
        if (calls === 1) return Promise.resolve({ id: "spawn" });
        return recorded.override(call);
      },
    });
    // First promptAsync call is the worker spawn and will return null.
    (client.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(() => Promise.resolve(null));
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    expect(task.status).toBe("error");
    expect(task.error).toContain("Failed to spawn");
    expect(task.completedAt).toBeInstanceOf(Date);
    const mgr = manager as any;
    expect(mgr.notifyOutbox.has(task.id)).toBe(true);
    expect(mgr.cleanupTimers.has(task.id)).toBe(true);
    await flushMicrotasks();
    expect(mgr.notificationState.hasSent(task.id)).toBe(true);
  });

  it("reopen prompt failure releases the task through the shared terminal pipeline", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    await manager.handleTaskCompleted(task.id);
    const listener = vi.fn();
    (client.prompt as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      manager.onTaskTerminated(task.id, listener);
      return Promise.reject(new Error("reopen spawn failed"));
    });
    await expect(manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    )).rejects.toThrow("reopen spawn failed");
    expect(task.status).toBe("error");
    expect(task.error).toContain("reopen spawn failed");
    expect(task.completedAt).toBeInstanceOf(Date);
    expect(manager.getInflightCount(task.parentSessionId)).toBe(0);
    expect((manager as any).watchdog.getRegisteredTaskIds()).not.toContain(task.id);
    expect(listener).toHaveBeenCalledWith(task.id, "error");
    expect((manager as any).cleanupTimers.has(task.id)).toBe(true);
  });
});

describe("P2-9 materializeAndNotify/reopen race", () => {
  it("discards stale materialization and notification after a task is reopened", async () => {
    let releaseMessages!: (value: unknown[]) => void;
    const pendingMessages = new Promise<unknown[]>((resolve) => { releaseMessages = resolve; });
    let messageCalls = 0;
    const recorded = recordPrompts();
    const client = createMockClient({
      sessionMessages: () => {
        messageCalls++;
        if (messageCalls === 1) return pendingMessages;
        return Promise.resolve([]);
      },
      sessionPromptAsync: recorded.override,
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    (manager as any).transition(task.id, ["running"], "completed");

    const mgr = manager as any;
    const materializePromise = mgr.materializeAndNotify(task.id);
    // Let materializeAndNotify reach the pending client.messages call.
    await Promise.resolve();
    expect(messageCalls).toBe(1);

    const reopened = await manager.reopenForContinuation(
      task.id,
      { subagent: "helper", prompt: "continue", run_in_background: true },
      parentContext(),
    );
    expect(reopened.status).toBe("running");
    const promptsBeforeRelease = recorded.prompts.length;

    releaseMessages([makeMessage("assistant", "stale answer")]);
    await materializePromise;

    expect(task.status).toBe("running");
    expect(task.result).toBeUndefined();
    expect(recorded.prompts.length).toBe(promptsBeforeRelease);
    expect(recorded.prompts.some((p) =>
      (p.body.parts?.[0]?.text ?? "").includes("stale answer"),
    )).toBe(false);
  });
});

describe("P2-10/P2-11 sync task unified state machine", () => {
  it("transitions sync tasks through running, counts them inflight, and releases the gauge", async () => {
    let resolvePrompt!: (value: unknown) => void;
    const deferred = new Promise((resolve) => { resolvePrompt = resolve; });
    let onPromptSync!: () => void;
    const promptSyncReached = new Promise<void>((resolve) => { onPromptSync = resolve; });
    const client = createMockClient({
      sessionPromptSync: () => {
        onPromptSync();
        return deferred;
      },
    });
    const manager = makeManager(client);
    const mgr = manager as any;
    const syncPromise = manager.executeSync(
      { subagent: "sync-agent", prompt: "work", run_in_background: false },
      parentContext({ sessionID: "parent-sync" }),
    );
    await promptSyncReached;
    let syncTask: any;
    for (const task of mgr.tasks.values()) {
      if (task.mode === "sync") syncTask = task;
    }
    expect(syncTask).toBeDefined();
    expect(syncTask.status).toBe("running");
    expect(manager.getInflightCount("parent-sync")).toBe(1);
    // Event-driven evaluator paths stay out of sync-owned lifecycle.
    manager.handleMessageUpdated(syncTask.sessionId);
    await (manager as any).evaluateAndComplete(syncTask.id, "global-sweep");
    expect(syncTask.status).toBe("running");

    // Budget sampler now sees the running sync task.
    const deps = mgr.orchestrator.d as any;
    deps.client.messages = vi.fn(() => Promise.resolve([]));
    await sampleBudgetUsage(deps);
    expect(deps.client.messages).toHaveBeenCalled();

    resolvePrompt({ parts: [{ type: "text", text: "done" }] });
    await expect(syncPromise).resolves.toBe("done");
    expect(manager.getInflightCount("parent-sync")).toBe(0);
    expect(manager.getTask(syncTask.id)).toBeUndefined();
  });

  it("cancels a running sync task through the running transition", async () => {
    const client = createMockClient({
      sessionAbort: () => Promise.resolve(true),
    });
    let onPromptStarted!: () => void;
    const promptStarted = new Promise<void>((resolve) => { onPromptStarted = resolve; });
    (client.promptSync as ReturnType<typeof vi.fn>).mockImplementation(
      (_id: string, opts?: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          onPromptStarted();
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const manager = makeManager(client);
    const mgr = manager as any;
    const events: Array<[string, string]> = [];
    const syncPromise = manager.executeSync(
      { subagent: "sync-agent", prompt: "work", run_in_background: false },
      parentContext({ sessionID: "parent-sync" }),
    );
    await promptStarted;
    let syncTaskId: string | undefined;
    for (const [id, task] of mgr.tasks) {
      if (task.mode === "sync") syncTaskId = id;
    }
    expect(syncTaskId).toBeDefined();
    manager.onTaskTerminated(syncTaskId!, (id, status) => events.push([id, status]));
    expect(await manager.cancelTask(syncTaskId!)).toBe(true);
    await expect(syncPromise).rejects.toThrow("aborted");
    expect(events).toEqual([[syncTaskId, "cancelled"]]);
    expect(manager.getTask(syncTaskId!)).toBeUndefined();
    expect(manager.getInflightCount("parent-sync")).toBe(0);
  });

  it("handles abort rejection during prompt timeout and empty-create errors without lying timeout_ms", async () => {
    const client = createMockClient({
      sessionPrompt: () => new Promise(() => {}),
      sessionAbort: () => Promise.reject(new Error("abort transport failed")),
    });
    const manager = makeManager(client, { syncPromptTimeoutMs: 20 });

    vi.useFakeTimers();
    let err: unknown;
    try {
      const pending = manager.executeSync(
        { subagent: "sync-agent", prompt: "work", run_in_background: false },
        parentContext(),
      ).catch((e: unknown) => e);
      // Let session.create resolve and arm the 20ms prompt timeout.
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(19);
      let settled = false;
      void pending.then(() => { settled = true; });
      await flushMicrotasks();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      err = await pending;
      // Let the rejected abort promise settle; an unhandled rejection would surface.
      await flushMicrotasks();
    } finally {
      vi.useRealTimers();
    }

    expect(err).toBeInstanceOf(Error);
    const parsed = JSON.parse((err as Error).message);
    expect(parsed.phase).toBe("prompt");
    expect(client.abort).toHaveBeenCalled();

    const nullClient = createMockClient({ sessionCreate: () => Promise.resolve(null) });
    const nullManager = makeManager(nullClient);
    const createErr = await nullManager.executeSync(
      { subagent: "sync-agent", prompt: "work", run_in_background: false },
      parentContext(),
    ).catch((e: unknown) => e);
    const createParsed = JSON.parse((createErr as Error).message);
    expect(createParsed.phase).toBe("session");
    expect(createParsed.error).toContain("empty response");
    expect(createParsed.timeout_ms).toBeUndefined();
  });
});

describe("P2-25 recovery notification ordering", () => {
  it("notifies a lost session with the remaining alive sibling count and persists outbox for final failure", async () => {
    const dir = harness.tempStoreDir("p2a-recovery-");
    const { TaskStateStore } = await import("../../src/dispatch/persistence/task-store.ts");
    const store = new TaskStateStore(dir);
    const tasks = new Map<string, DispatchTask>();
    const base = {
      parentSessionId: "parent-recover",
      status: "running" as const,
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      depth: 0,
      priority: 0,
    };
    tasks.set("bg_alive", { ...base, id: "bg_alive", sessionId: "ses_alive", description: "alive sibling" });
    tasks.set("bg_dead", { ...base, id: "bg_dead", sessionId: "ses_dead", description: "dead worker" });
    await store.save(tasks);

    const recorded = recordPrompts();
    const client = createMockClient({
      sessionGet: (id: string) => id === "ses_alive"
        ? Promise.resolve(makeSessionInfo({ id }))
        : Promise.resolve(null),
      sessionPromptAsync: recorded.override,
    });
    const manager = harness.trackManager(
      new DispatchManager(client, { taskTtlMs: 60_000 } as never),
    );
    manager.setStoreDirectory(dir);
    await manager.recover();

    expect(manager.getInflightCount("parent-recover")).toBe(1);
    const dead = manager.getTask("bg_dead");
    expect(dead?.status).toBe("error");
    expect(dead?.completedAt).toBeInstanceOf(Date);
    await flushMicrotasks();
    expect(manager.hasFinalNotificationBeenSent("bg_dead")).toBe(true);
    const notice = recorded.prompts.find((p) =>
      (p.body.parts?.[0]?.text ?? "").includes("bg_dead"),
    );
    const text = notice?.body.parts?.[0]?.text ?? "";
    expect(text).toContain("1 task(s) still in progress");
    expect(text).not.toContain("[ALL BACKGROUND TASKS COMPLETE]");
    expect((manager as any).notifyOutbox.has("bg_dead")).toBe(false);

    // Single dead task with no alive siblings adds the final failure to the
    // persisted outbox even if the immediate notification succeeds.
    const dir2 = harness.tempStoreDir("p2a-recovery-2-");
    const store2 = new TaskStateStore(dir2);
    const only: DispatchTask = { ...base, id: "bg_only_dead", sessionId: "ses_gone", description: "only dead" };
    await store2.save(new Map([[only.id, only]]));
    const manager2 = harness.trackManager(new DispatchManager(
      createMockClient({ sessionGet: () => Promise.resolve(null) }),
      { taskTtlMs: 60_000 } as never,
    ));
    manager2.setStoreDirectory(dir2);
    await manager2.recover();
    expect((manager2 as any).notifyOutbox.has("only")).toBe(false);
    expect((manager2 as any).notifyOutbox.has("bg_only_dead")).toBe(true);
    expect(manager2.getTask("bg_only_dead")?.status).toBe("error");
  });
});

describe("P2-1/P2-2 orchestrator checkpoint store retarget and TTL", () => {
  it("updates the orchestrator checkpoint store when setStoreDirectory changes workspaces", async () => {
    const dirA = harness.tempStoreDir("p2a-cp-a-");
    const dirB = harness.tempStoreDir("p2a-cp-b-");
    const manager = harness.trackManager(
      new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never),
    );
    manager.setStoreDirectory(dirA);
    const storeA = manager.getCheckpointStore();
    await storeA.saveCheckpoint("bg_cp", {
      task_id: "bg_cp",
      checkpoint_id: "cp-a",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: new Date().toISOString(),
      ttl_ms: 60_000,
    });
    manager.setStoreDirectory(dirB);
    const storeB = manager.getCheckpointStore();
    expect(storeB).not.toBe(storeA);
    expect((manager as any).orchestrator.checkpointStore).toBe(storeB);
    await storeB.saveCheckpoint("bg_cp", {
      task_id: "bg_cp",
      checkpoint_id: "cp-b",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: new Date().toISOString(),
      ttl_ms: 60_000,
    });

    const deleteSpy = vi.spyOn(storeB, "deleteCheckpoint");
    manager.cleanupTask("bg_cp");
    expect(deleteSpy).toHaveBeenCalledWith("bg_cp");
    await deleteSpy.mock.results[0]!.value;
    expect(await storeA.getLatestCheckpoint("bg_cp")).not.toBeNull();
    expect(await storeB.getLatestCheckpoint("bg_cp")).toBeNull();
  });

  it("runs periodic checkpoint cleanup with the checkpoint TTL, not the task TTL", async () => {
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const manager = harness.trackManager(
      new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never),
    );
    const sweepCall = (intervalSpy.mock.calls as Array<[unknown, number | undefined]>)
      .find((call) => call[1] === OUTBOX_SWEEP_INTERVAL_MS);
    intervalSpy.mockRestore();
    expect(sweepCall).toBeDefined();
    const sweepCb = sweepCall![0] as () => Promise<void>;
    const dir = harness.tempStoreDir("p2a-sweep-ttl-");
    manager.setStoreDirectory(dir);
    const cleanupSpy = vi.spyOn(manager.getCheckpointStore(), "cleanupExpired").mockResolvedValue(undefined);
    await sweepCb();
    expect(cleanupSpy).toHaveBeenCalledWith(DEFAULT_CHECKPOINT_TTL_MS);
  });
});
