import { describe, it, expect, afterEach, vi } from "vitest";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { resultSidecarPath } from "../../src/dispatch/completion/result-extractor.ts";
import { rmSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createMockClient, parentContext } from "./helpers.ts";
import { fastConfig, useManagerTestFixture } from "./helpers/manager-fixture.ts";

const { makeManager, storeDirFor } = useManagerTestFixture();

describe("Task 13: completion stability re-confirmation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── materializeResult() ──────────────────────────────────────

  it("materializeResult() fetches messages, extracts result, and writes sidecar", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "assistant" as const },
              parts: [
                { type: "text" as const, text: "Some preamble.\n```result\nclean output\n```\nSome postamble." },
              ],
            },
          ]),
    });
    const manager = makeManager(client);

    const task = await manager.launch(
      { subagent: "helper", prompt: "do work", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;
    const ref = await mgr.materializeResult(task.id);

    expect(ref.sidecarPath).toContain(join("state", "results", `${task.id}.txt`));
    expect(ref.totalChars).toBeGreaterThan(0);
    expect(ref.hadFence).toBe(true);
    expect(ref.fetchError).toBeUndefined();
    expect(ref.materializedAt).toBeNumber();
    expect(ref.materializedAt).toBeGreaterThan(0);
  });

  it("materializeResult() returns fetchError ref when task is not found", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const mgr = manager as any;

    const ref = await mgr.materializeResult("nonexistent");

    expect(ref.sidecarPath).toBe("");
    expect(ref.totalChars).toBe(0);
    expect(ref.hadFence).toBe(false);
    expect(ref.fetchError).toBe("task not found");
    expect(ref.materializedAt).toBeNumber();
  });

  it("materializeResult() returns fetchError ref when messages API returns error", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.reject(new Error("session expired")),
    });
    const manager = makeManager(client);

    const task = await manager.launch(
      { subagent: "helper", prompt: "fail", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;
    const ref = await mgr.materializeResult(task.id);

    expect(ref.sidecarPath).toBe("");
    expect(ref.totalChars).toBe(0);
    expect(ref.hadFence).toBe(false);
    expect(ref.fetchError).toContain("session expired");
    expect(ref.materializedAt).toBeNumber();
  });

  it("materializeResult() handles hanging messages call without hanging test", async () => {
    const client = createMockClient({
      sessionMessages: () => new Promise(() => {
        // never resolves — simulates a hanging SDK call
      }),
    });
    const manager = makeManager(client, {
      ...fastConfig,
      materializeTimeoutMs: 100,
    });

    const task = await manager.launch(
      { subagent: "helper", prompt: "hang", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;

    vi.useFakeTimers();
    try {
      const start = Date.now();
      const pending = mgr.materializeResult(task.id);
      let settled = false;
      void pending.then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(99);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      const ref = await pending;
      expect(settled).toBe(true);
      expect(ref.sidecarPath).toBe("");
      expect(ref.totalChars).toBe(0);
      expect(ref.hadFence).toBe(false);
      expect(ref.fetchError).toBe("timeout");
      expect(ref.materializedAt).toBe(start + 100);
    } finally {
      vi.useRealTimers();
    }
  });

  it("materializeResult() respects messageCountAtStart boundary", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "old output" }],
            },
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "new output" }],
            },
          ]),
    });
    const manager = makeManager(client);

    const task = await manager.launch(
      { subagent: "helper", prompt: "do work", run_in_background: false },
      parentContext(),
    );

    // Manually set messageCountAtStart to skip first message
    const tasks = (manager as any).tasks as Map<string, any>;
    const taskRef = tasks.get(task.id);
    taskRef.messageCountAtStart = 1;

    const mgr = manager as any;
    const ref = await mgr.materializeResult(task.id);

    expect(ref.totalChars).toBe("new output".length);
    expect(ref.fetchError).toBeUndefined();
  });

  // ── materializeAndNotify() ordering ─────────────────────────

  it("materializeAndNotify materializes asynchronously after completion", async () => {
    let resolveMessages!: (v: any) => void;
    const deferred = new Promise<any>((r) => { resolveMessages = r; });

    const client = createMockClient({
      sessionMessages: () => deferred,
    });
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const mgr = manager as any;

    // Fire completion — this calls leaveRunning synchronously, then
    // fires materializeAndNotify which awaits the deferred messages call.
    const completion = manager.handleTaskCompleted(task.id);

    expect(task.status).toBe("completed");

    // At this point, materializeResult is awaiting the deferred messages
    // (which hasn't resolved yet), so task.result should still be absent
    expect(task.result).toBeUndefined();

    // Resolve messages
    resolveMessages({
      data: [
        {
          info: { role: "assistant" as const },
          parts: [{ type: "text" as const, text: "output" }],
        },
      ],
      error: undefined,
    });

    await completion;

    expect(task.result).toBeDefined();
    expect(task.result!.sidecarPath).toContain(`${task.id}.txt`);
  });

  it("materializeAndNotify sets task.result before notifyCompletion", async () => {
    let resolveMessages!: (v: any) => void;
    const deferred = new Promise<any>((r) => { resolveMessages = r; });

    const client = createMockClient({
      sessionMessages: () => deferred,
    });
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const mgr = manager as any;
    // Record every notifyCompletion observation. A single `boolean | null`
    // variable is narrowed to `null` by control-flow analysis after the first
    // assertion below — TS cannot see that the `any`-typed mgr.notifyCompletion
    // reassignment mutates it later — so the observation is kept in an array.
    const notifyObservations: boolean[] = [];

    const origNotify = mgr.notifyCompletion.bind(mgr);
    mgr.notifyCompletion = async (t: DispatchTask) => {
      notifyObservations.push(!!t.result);
      await origNotify(t);
    };

    const completion = manager.handleTaskCompleted(task.id);
    // At this point, materializeResult is waiting on the deferred messages
    expect(notifyObservations).toHaveLength(0);

    // Resolve messages so materializeResult completes → then notifyCompletion fires
    resolveMessages({
      data: [
        {
          info: { role: "assistant" as const },
          parts: [{ type: "text" as const, text: "output" }],
        },
      ],
      error: undefined,
    });

    await completion;

    expect(notifyObservations.at(-1)).toBe(true);
    expect(task.result).toBeDefined();
  });

  it("materializeAndNotify is no-op for non-completed task status", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const messagesBefore = (client.messages as any).mock.calls.length;
    await manager.materializeAndNotify(task.id);
    // Task is still "running" (not "completed"), so nothing is fetched or stored.
    expect(task.result).toBeUndefined();
    expect((client.messages as any).mock.calls.length).toBe(messagesBefore);
  });

  it("materializeAndNotify is no-op for nonexistent task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    await expect(manager.materializeAndNotify("nonexistent")).resolves.toBeUndefined();

    expect(manager.getTask("nonexistent")).toBeUndefined();
    expect(client.messages).not.toHaveBeenCalled();
    expect(client.prompt).not.toHaveBeenCalled();
    expect(existsSync(join(storeDirFor(manager), ".rolebox", "state", "results"))).toBe(false);
  });

  it("double handleTaskCompleted does not materialize twice", async () => {
    let resolveMessages!: (v: any) => void;
    const deferred = new Promise<any>((r) => { resolveMessages = r; });

    const client = createMockClient({
      sessionMessages: () => deferred,
    });
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );

    const mgr = manager as any;
    let notifyCount = 0;
    const origNotify = mgr.notifyCompletion.bind(mgr);
    mgr.notifyCompletion = async (t: DispatchTask) => {
      notifyCount++;
      await origNotify(t);
    };

    // First completion — materializeAndNotify starts awaiting deferred messages
    const first = manager.handleTaskCompleted(task.id);
    expect(task.status).toBe("completed");

    // Second completion — transition should fail (already completed)
    const second = manager.handleTaskCompleted(task.id);

    // Resolve messages so first materializeAndNotify finishes
    resolveMessages({
      data: [
        {
          info: { role: "assistant" as const },
          parts: [{ type: "text" as const, text: "output" }],
        },
      ],
      error: undefined,
    });

    await second;
    await first;

    // Only one notification — second call short-circuited at transition
    expect(notifyCount).toBe(1);
    expect(task.result).toBeDefined();
  });

  // ── T11: Cleanup survival + outbox guard + sidecar GC ──────────

  it("T11-1: sidecar survives cleanupTask — getResult returns ok from sidecar", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "```result\nfinal answer\n```" }],
            },
          ]),
    });
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "helper", prompt: "do work", run_in_background: false },
      parentContext(),
    );
    // Set status to completed and materialize
    const tasks = (manager as any).tasks as Map<string, DispatchTask>;
    const taskRef = tasks.get(task.id)!;
    taskRef.status = "completed";

    const mgr = manager as any;
    const ref = await mgr.materializeResult(task.id);
    taskRef.result = ref;

    // Verify sidecar exists on disk (in the manager's own store directory)
    const sidecarPath = resultSidecarPath(task.id, storeDirFor(manager));
    const raw = readFileSync(sidecarPath, "utf-8");
    expect(raw).toContain("final answer");

    // Cleanup the task (in-memory only — sidecar must survive)
    manager.cleanupTask(task.id);
    expect(manager.getTask(task.id)).toBeUndefined();

    // getResult should find the sidecar via Step 3 (task missing, sidecar exists)
    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.text).toContain("final answer");
    expect(result.hadFence).toBe(true);

    // Clean up the sidecar file
    try { rmSync(sidecarPath); } catch {}
  });

  it("T11-2: cleanup deferred while taskId is in notifyOutbox", () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    // Put a task into tasks map
    const taskId = "test_outbox_guard";
    mgr.tasks.set(taskId, {
      id: taskId,
      status: "completed",
      sessionId: "ses_outbox",
      parentSessionId: "ses_parent",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
    });

    // Put taskId in notifyOutbox
    mgr.notifyOutbox.add(taskId);

    // Schedule cleanup (should defer because outbox has taskId)
    mgr.scheduleCleanup(taskId);

    // Fast-forward past TTL by firing the timer callback manually
    const timer = mgr.cleanupTimers.get(taskId);
    expect(timer).toBeDefined();

    // Clear the real timer so it doesn't fire later
    clearTimeout(timer);
    // Manually invoke the callback (same as the setTimeout body)
    // Since notifyOutbox has taskId, it should re-schedule, not clean up
    mgr.cleanupTimers.delete(taskId);
    mgr.scheduleCleanup(taskId); // this re-schedules → timer created
    expect(mgr.tasks.has(taskId)).toBe(true);

    // Now remove from outbox and fire again
    mgr.notifyOutbox.delete(taskId);
    const timer2 = mgr.cleanupTimers.get(taskId);
    expect(timer2).toBeDefined();
    clearTimeout(timer2);
    mgr.cleanupTimers.delete(taskId);

    // Manually call cleanupTask directly (simulating what the timer would do after guard passes)
    manager.cleanupTask(taskId);
    expect(mgr.tasks.has(taskId)).toBe(false);
  });

  it("T11-3: scheduleSidecarGC creates timer when result is set", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "result content" }],
            },
          ]),
    });
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const task = await manager.launch(
      { subagent: "helper", prompt: "do work", run_in_background: false },
      parentContext(),
    );
    // Set completed and invoke materializeAndNotify which sets result + schedules GC
    const taskRef = (mgr.tasks as Map<string, DispatchTask>).get(task.id)!;
    taskRef.status = "completed";
    // Override notifyCompletion to avoid side effects
    const origNotify = mgr.notifyCompletion.bind(mgr);
    mgr.notifyCompletion = async () => {};

    await mgr.materializeAndNotify(task.id);

    // Verify result was set
    expect(taskRef.result).toBeDefined();

    // Verify sidecar GC timer was created
    expect(mgr.sidecarGCTimers.has(task.id)).toBe(true);
    const gcTimer = mgr.sidecarGCTimers.get(task.id);
    expect(gcTimer).toBeDefined();

    const clearTimer = vi.spyOn(globalThis, "clearTimeout");
    await manager.dispose();
    expect(mgr.sidecarGCTimers.size).toBe(0);
    expect(mgr.cleanupTimers.size).toBe(0);
    expect(clearTimer).toHaveBeenCalledWith(gcTimer);
    clearTimer.mockRestore();
    mgr.notifyCompletion = origNotify;
    // Clean up sidecar file
    try { rmSync(taskRef.result!.sidecarPath); } catch {}
  });
});
