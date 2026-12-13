import { describe, it, expect, afterEach, vi } from "vitest";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import { rmSync } from "node:fs";
import { createMockClient, parentContext } from "./helpers.ts";
import { metrics } from "../../src/dispatch/persistence/metrics.ts";
import {
  fastConfig,
  registerManagerMetricsLifecycle,
  useManagerTestFixture,
} from "./helpers/manager-fixture.ts";

const { makeTempDir, makeManager, flushMicrotasks } = useManagerTestFixture();

describe("DispatchManager", () => {
  registerManagerMetricsLifecycle();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── 1. launch() ──────────────────────────────────────────────

  it("launch() creates a task and registers with global poller when run_in_background is true", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "do background work",
        run_in_background: true,
        description: "bg task",
      },
      parentContext(),
    );

    expect(task.id).toMatch(/^bg_/);
    expect(task.status).toBe("running");
    expect(task.sessionId).toBe("test-session-1");
    expect(task.parentSessionId).toBe("parent-session-1");
    expect(task.agent).toBe("helper");
    expect(task.prompt).toBe("do background work");
    expect(task.description).toBe("bg task");
    expect(task.startedAt).toBeInstanceOf(Date);

    // Verify client calls
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(client.prompt).toHaveBeenCalledTimes(1);
  });

  it("launch() handles session create failure with error status", async () => {
    const client = createMockClient({
      sessionCreate: () => {
        throw new Error("create failed");
      },
    });
    const manager = makeManager(client, fastConfig);

    vi.useFakeTimers();
    try {
      const launchPromise = manager.launch(
        {
          subagent: "helper",
          prompt: "fail",
          run_in_background: true,
        },
        parentContext(),
      );
      await flushMicrotasks();
      expect(client.create).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(249);
      expect(client.create).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(client.create).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(250);
      const task = await launchPromise;
      await flushMicrotasks();
      expect(client.create).toHaveBeenCalledTimes(3);
      expect(task.status).toBe("error");
      expect(task.error).toBe("create failed");
    } finally {
      vi.useRealTimers();
    }
  });

  // ── 2. executeSync() ─────────────────────────────────────────

  it("executeSync() creates session, prompts, and returns result text", async () => {
    const client = createMockClient({
      sessionPrompt: () =>
        Promise.resolve({
          parts: [
            { type: "text" as const, text: "Result line 1." },
            { type: "text" as const, text: "Result line 2." },
          ],
        }),
    });
    const manager = makeManager(client);

    const result = await manager.executeSync(
      {
        subagent: "reviewer",
        prompt: "review this",
        run_in_background: false,
      },
      parentContext(),
    );

    expect(result).toBe("Result line 1.Result line 2.");
    expect(client.create).toHaveBeenCalledTimes(1);
    expect(client.promptSync).toHaveBeenCalledTimes(1);
  });

  it("executeSync() rejects when the host returns no response", async () => {
    const client = createMockClient({
      sessionPrompt: () =>
        Promise.resolve(null),
    });
    const manager = makeManager(client, fastConfig);

    const err = await manager.executeSync(
      {
        subagent: "reviewer",
        prompt: "review",
        run_in_background: false,
      },
      parentContext(),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const parsed = JSON.parse((err as Error).message);
    expect(parsed.phase).toBe("prompt");
    expect(parsed.error).toContain("no response");
  });

  it("executeSync() propagates promptSync rejection instead of returning empty success", async () => {
    const client = createMockClient({
      sessionPrompt: () => Promise.reject(new Error("host transport failed")),
    });
    const manager = makeManager(client, fastConfig);

    await expect(manager.executeSync(
      { subagent: "reviewer", prompt: "review", run_in_background: false },
      parentContext(),
    )).rejects.toThrow("host transport failed");
  });

  // ── 2b. executeSync() hardened ───────────────────────────────

  it("T8: executeSync prompt timeout aborts session", async () => {
    const client = createMockClient({
      sessionPrompt: () => new Promise<never>(() => {}), // never resolves
      sessionAbort: () => Promise.resolve(true),
    });
    const manager = makeManager(client, { ...fastConfig, syncPromptTimeoutMs: 20 });

    vi.useFakeTimers();
    try {
      const pending = expect(
        manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        ),
      ).rejects.toThrow(/timed out/);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(20);
      await pending;
      expect(client.abort).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("executeSync session create hang does not block forever", async () => {
    const client = createMockClient({
      sessionCreate: () => new Promise<never>(() => {}), // never resolves
    });
    const manager = makeManager(client, {
      ...fastConfig,
      materializeTimeoutMs: 20,
      syncPromptTimeoutMs: 5000,
    });

    vi.useFakeTimers();
    try {
      const pending = expect(
        manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        ),
      ).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(20);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  // ── 2c. executeSync metrics ──────────────────────────────────

  describe("executeSync metrics", () => {
    it("T16: executeSync inflight gauge rises during, falls after", async () => {

      let resolvePrompt!: (v: any) => void;
      const deferred = new Promise<any>((r) => { resolvePrompt = r; });

      const client = createMockClient({
        sessionPrompt: () => deferred,
      });
      const manager = makeManager(client, fastConfig);
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      // Start executeSync — it blocks at the prompt await
      const syncPromise = manager.executeSync(
        { subagent: "sync-test", prompt: "hello", run_in_background: false },
        parentContext(),
      );

      // The task enters running (and increments the gauge) before session.create.
      expect(g.peek()).toBe(baseline + 1);

      // Resolve the prompt
      resolvePrompt({
        parts: [{ type: "text", text: "done" }],
      });

      await syncPromise;

      // Gauge should be back to baseline after completion
      expect(g.peek()).toBe(baseline);
    });

    it("T16: executeSync cleans up task from this.tasks on completion", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const taskCountBefore = mgr.tasks.size;

      await manager.executeSync(
        { subagent: "sync-test", prompt: "hello", run_in_background: false },
        parentContext(),
      );

      // Sync task was added during execution but cleaned up in finally block
      expect(mgr.tasks.size).toBe(taskCountBefore);
    });

    it("T16: executeSync records dispatch_completed_total and task_duration_ms on success", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
        const client = createMockClient({
          sessionPromptSync: () => {
            vi.setSystemTime(Date.now() + 123);
            return Promise.resolve({ parts: [{ type: "text" as const, text: "done" }] });
          },
        });
        const manager = makeManager(client, fastConfig);

        const completedBefore = metrics.counter("dispatch_completed_total", { mode: "sync" }).peek();
        const histBefore = metrics.histogram("task_duration_ms", { mode: "sync" }).peek();

        await manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        );

        const completedAfter = metrics.counter("dispatch_completed_total", { mode: "sync" }).peek();
        const histAfter = metrics.histogram("task_duration_ms", { mode: "sync" }).peek();

        expect(completedAfter).toBe(completedBefore + 1);
        expect(histAfter.count).toBe(histBefore.count + 1);
        expect(histAfter.sum - histBefore.sum).toBe(123);
      } finally {
        vi.useRealTimers();
      }
    });

    it("T16: executeSync records dispatch_error_total on error", async () => {

      const client = createMockClient({
        sessionPrompt: () => Promise.reject(new Error("prompt failed")),
      });
      const manager = makeManager(client, fastConfig);

      const errorBefore = metrics.counter("dispatch_error_total", { mode: "sync" }).peek();

      await expect(
        manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        ),
      ).rejects.toThrow("prompt failed");

      const errorAfter = metrics.counter("dispatch_error_total", { mode: "sync" }).peek();
      expect(errorAfter).toBe(errorBefore + 1);
    });

    it("T16: executeSync inflight gauge balanced on error", async () => {

      const client = createMockClient({
        sessionPrompt: () => Promise.reject(new Error("prompt failed")),
      });
      const manager = makeManager(client, fastConfig);
      const g = metrics.gauge("inflight_tasks");
      const baseline = g.peek();

      await expect(
        manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        ),
      ).rejects.toThrow("prompt failed");

      // Gauge should be back to baseline even on error
      expect(g.peek()).toBe(baseline);
    });
  });

  // ── 2d. executeSync task tracking (Manager #5) ───────────────

  describe("executeSync task tracking", () => {
    it("getTask returns sync task during execution and is cancellable via cancelTask", async () => {
      // Use a never-resolving prompt (mock doesn't respect AbortSignal,
      // so we rely on a short prompt timeout to unblock after cancel).
      const client = createMockClient({
        sessionPrompt: () => new Promise<never>(() => {}),
        sessionAbort: () => Promise.resolve(true),
      });
      const manager = makeManager(client, {
        ...fastConfig,
        syncPromptTimeoutMs: 200,
      });
      const mgr = manager as any;

      vi.useFakeTimers();
      try {
        const syncPromise = manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        );

        // Let session.create resolve and executeSync reach the pending prompt.
        await flushMicrotasks();
        const syncTask = [...mgr.tasks.values()].find((t: DispatchTask) => t.mode === "sync");
        expect(syncTask?.sessionId).toBeTruthy();

        // Find the sync task by scanning this.tasks
        let syncTaskId: string | undefined;
        for (const [id, t] of mgr.tasks) {
          if (t.mode === "sync") {
            syncTaskId = id;
            break;
          }
        }
        expect(syncTaskId).toBeDefined();
        expect(syncTaskId).toMatch(/^sync_/);

        // getTask returns the sync task
        const task = manager.getTask(syncTaskId!);
        expect(task).toBeDefined();
        expect(task!.mode).toBe("sync");
        expect(task!.agent).toBe("sync-test");

        // Verify sessionToTask maps the session
        expect(task!.sessionId).toBeTruthy();
        expect(mgr.sessionToTask.get(task!.sessionId)).toBe(syncTaskId);

        // Cancel it
        const cancelled = await manager.cancelTask(syncTaskId!);
        expect(cancelled).toBe(true);

        // The mock ignores AbortSignal, so advance to the 200ms prompt timeout.
        const rejection = expect(syncPromise).rejects.toThrow();
        await vi.advanceTimersByTimeAsync(200);
        await rejection;

        // Task cleaned up from tasks
        expect(manager.getTask(syncTaskId!)).toBeUndefined();
        expect(mgr._syncControllers.has(syncTaskId!)).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("sync_timeout_ms in input overrides prompt-phase timeout", async () => {
      const client = createMockClient({
        sessionPrompt: () => new Promise<never>(() => {}),
        sessionAbort: () => Promise.resolve(true),
      });
      const manager = makeManager(client, {
        ...fastConfig,
        syncPromptTimeoutMs: 600_000,
      });

      vi.useFakeTimers();
      let err: unknown;
      try {
        const pending = manager.executeSync(
          {
            subagent: "sync-test",
            prompt: "hello",
            run_in_background: false,
            sync_timeout_ms: 20,
          },
          parentContext(),
        ).catch((e: unknown) => e);
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(20);
        err = await pending;
      } finally {
        vi.useRealTimers();
      }

      // executeSync is declared Promise<string>, so a rejected catch yields
      // `string | Error`; this path must be the Error branch.
      if (!(err instanceof Error)) throw new Error(`expected Error, got ${typeof err}`);
      const parsed = JSON.parse(err.message);
      expect(parsed.phase).toBe("prompt");
      expect(parsed.timeout_ms).toBe(20);
      expect(parsed.error).toContain("timed out");
    });

    it("sync throw produces JSON-structured error with phase field", async () => {
      const client = createMockClient({
        sessionPrompt: () => new Promise<never>(() => {}),
        sessionAbort: () => Promise.resolve(true),
      });
      const manager = makeManager(client, {
        ...fastConfig,
        syncPromptTimeoutMs: 20,
      });

      vi.useFakeTimers();
      let err: unknown;
      try {
        const pending = manager.executeSync(
          { subagent: "sync-test", prompt: "hello", run_in_background: false },
          parentContext(),
        ).catch((e: unknown) => e);
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(20);
        err = await pending;
      } finally {
        vi.useRealTimers();
      }

      if (!(err instanceof Error)) throw new Error(`expected Error, got ${typeof err}`);
      let parsed: any;
      expect(() => { parsed = JSON.parse(err.message); }).not.toThrow();
      expect(parsed.error).toBeDefined();
      expect(parsed.phase).toBe("prompt");
      expect(parsed.timeout_ms).toBe(20);
    });

    it("recover with persisted mode:sync running task marks error, no notify", async () => {
      const tempDir = makeTempDir("manager-sync-recover-");
      const client = createMockClient();

      const store = new TaskStateStore(tempDir);
      const tasks = new Map<string, DispatchTask>();
      const syncTask: DispatchTask = {
        id: "sync_recover_1",
        sessionId: "ses_sync_rec",
        parentSessionId: "ses_parent",
        status: "running",
        agent: "helper",
        prompt: "work",
        description: "sync recovery test",
        startedAt: new Date(),
        progress: { lastUpdate: new Date(), toolCalls: 0 },
        mode: "sync",
        // Required by DispatchTask; 0 = direct dispatch (no sub-dispatch).
        depth: 0,
        // Required by DispatchTask; 0 = normal priority (production default).
        priority: 0,
      };
      tasks.set(syncTask.id, syncTask);
      await store.save(tasks);

      const manager = makeManager(client, fastConfig);
      manager.setStoreDirectory(tempDir);

      await manager.recover();

      const loaded = manager.getTask("sync_recover_1");
      expect(loaded).toBeDefined();
      expect(loaded!.status).toBe("error");
      expect(loaded!.error).toBe("Sync task interrupted by restart");

      // Should NOT have notified parent
      const notifyCalls = (client.prompt as any).mock.calls.filter(
        (c: any) => c[0] === "ses_parent",
      );
      // No notification for sync tasks (parent was blocked, not waiting for notify)
      expect(notifyCalls.length).toBe(0);

      rmSync(tempDir, { recursive: true, force: true });
    });

    it("normal sync completion leaves no lingering entry in this.tasks or _syncControllers", async () => {
      const client = createMockClient();
      const manager = makeManager(client, fastConfig);
      const mgr = manager as any;

      const tasksBefore = mgr.tasks.size;
      const controllersBefore = mgr._syncControllers.size;
      const sttBefore = mgr.sessionToTask.size;

      await manager.executeSync(
        { subagent: "sync-test", prompt: "hello", run_in_background: false },
        parentContext(),
      );

      expect(mgr.tasks.size).toBe(tasksBefore);
      expect(mgr._syncControllers.size).toBe(controllersBefore);
      // sessionToTask should be unchanged (sync task's session mapping was cleaned up)
      expect(mgr.sessionToTask.size).toBe(sttBefore);
    });
  });
});
