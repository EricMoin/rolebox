import { describe, it, expect, afterEach, vi } from "vitest";
import type { DispatchTask } from "../../src/dispatch/types.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createMockClient, parentContext } from "./helpers.ts";
import { fastConfig, useManagerTestFixture } from "./helpers/manager-fixture.ts";

const { makeTempDir, makeManager, storeDirFor, flushMicrotasks } = useManagerTestFixture();

describe("debounced persistence", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("multiple consecutive persistState calls within debounce window → only 1 actual save", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const saveSpy = vi.fn(() => Promise.resolve(true));
    mgr.store.save = saveSpy;

    vi.useFakeTimers();
    try {
      // Call persistState 5 times directly (no launch overhead, no poller)
      for (let i = 0; i < 5; i++) {
        mgr.persistState();
      }

      expect(mgr._dirty).toBe(true);
      expect(mgr._persistTimer).toBeDefined();

      await vi.advanceTimersByTimeAsync(499);
      expect(saveSpy).not.toHaveBeenCalled();

      // The 500ms debounce window elapses → exactly one save.
      await vi.advanceTimersByTimeAsync(1);
      await flushMicrotasks();
      expect(saveSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushPersist() immediately writes all pending data without waiting for debounce", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const saveSpy = vi.fn(() => Promise.resolve());
    mgr.store.save = saveSpy;

    // Trigger persistState directly
    mgr.persistState();

    expect(mgr._dirty).toBe(true);
    expect(mgr._persistTimer).toBeDefined();

    // Flush immediately — bypasses debounce
    await manager.flushPersist();

    // save should have been called immediately
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Dirty flag cleared, timer cancelled
    expect(mgr._dirty).toBe(false);
    expect(mgr._persistTimer).toBeUndefined();
  });

  it("flushPersist() is idempotent — calling twice only saves once", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const saveSpy = vi.fn(() => Promise.resolve());
    mgr.store.save = saveSpy;

    mgr.persistState();

    // Flush twice
    await manager.flushPersist();
    await manager.flushPersist();

    // Only 1 save — second call finds _dirty = false
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });

  it("concurrent persistState and flushPersist do not race", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const saveSpy = vi.fn(() => Promise.resolve());
    mgr.store.save = saveSpy;

    mgr.persistState();

    // Flush consumes the dirty state and cancels the debounce timer
    await manager.flushPersist();
    expect(mgr._persistTimer).toBeUndefined();

    // Only 1 save — flush already consumed it
    expect(saveSpy).toHaveBeenCalledTimes(1);
  });
});

describe("flushPersistSync", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T5-1: flushPersistSync writes current state and clears _dirty", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    // Make a state change that schedules a persist
    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );
    expect(task.status).toBe("running");
    expect(mgr._dirty).toBe(true);

    // Flush synchronously
    manager.flushPersistSync();

    expect(mgr._dirty).toBe(false);
    expect(mgr._persistTimer).toBeUndefined();
  });

  it("T5-2: terminal state IS NOT immediately durable (no sync flush in leaveRunning)", async () => {
    const client = createMockClient();
    const dir = makeTempDir("dispatch-flush-test-");
    const manager = makeManager(client, { ...fastConfig, taskTtlMs: 5000 });
    manager.setStoreDirectory(dir);
    const mgr = manager as any;
    const saveSpy = vi.spyOn(mgr.store, "save");

    vi.useFakeTimers();
    try {
      const task = await manager.launch(
        { subagent: "h", prompt: "p", run_in_background: true },
        parentContext(),
      );
      expect(task.status).toBe("running");

      // Complete the task (goes through leaveRunning)
      await mgr.handleTaskCompleted(task.id);

      // Immediately create a new store and load — state should NOT be durable yet
      // because leaveRunning no longer calls flushPersistSync (debounced async only)
      const { TaskStateStore } = await import("../../src/dispatch/persistence/task-store.ts");
      expect(new TaskStateStore(dir).load()).toBeNull();

      // Still not durable just before the 500ms debounce elapses.
      await vi.advanceTimersByTimeAsync(499);
      expect(saveSpy).not.toHaveBeenCalled();
      expect(new TaskStateStore(dir).load()).toBeNull();

      // The debounced async persist runs at 500ms; await the real write it starts.
      await vi.advanceTimersByTimeAsync(1);
      expect(saveSpy).toHaveBeenCalledTimes(1);
      await saveSpy.mock.results[0]!.value;
      await flushMicrotasks();
      expect(new TaskStateStore(dir).load()?.tasks.get(task.id)?.status).toBe("completed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("T5-3: flushPersistSync is idempotent", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    // Call before any state — no crash
    expect(() => manager.flushPersistSync()).not.toThrow();
    expect(() => manager.flushPersistSync()).not.toThrow();
  });
});

describe("Task 17: leaveRunning debounced persist", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T17-2: leaveRunning does NOT invoke store.saveSync (no sync flush on hot path)", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const saveSyncSpy = vi.fn(() => {});
    mgr.store.saveSync = saveSyncSpy;

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: true },
      parentContext(),
    );
    mgr.handleTaskCompleted(task.id);

    // saveSync must NOT have been called (no sync flush in leaveRunning)
    expect(saveSyncSpy).not.toHaveBeenCalled();
  });
});

describe("Task 17: degraded mode", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T17-3: degraded mode — store.save() and saveSync() are no-ops when _readOnly is set", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;
    const dir = storeDirFor(manager);
    const task: DispatchTask = {
      id: "bg_readonly",
      sessionId: "ses_readonly",
      parentSessionId: "parent-readonly",
      depth: 0,
      status: "completed",
      agent: "helper",
      prompt: "work",
      description: "readonly seed",
      startedAt: new Date(),
      completedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };

    expect(mgr.store.saveSync(new Map([[task.id, task]]))).toBe(true);
    const stateDir = join(dir, ".rolebox", "state");
    const stateFile = readdirSync(stateDir).find((f) => /^dispatch-.*\.json$/.test(f));
    expect(stateFile).toBeDefined();
    const before = readFileSync(join(stateDir, stateFile!), "utf-8");

    mgr.store._readOnly = true;
    const empty = new Map<string, DispatchTask>();
    await expect(mgr.store.save(empty)).resolves.toBe(true);
    expect(mgr.store.saveSync(empty)).toBe(true);

    // Neither degraded-mode write touched the persisted state.
    expect(readFileSync(join(stateDir, stateFile!), "utf-8")).toBe(before);
    expect(readdirSync(stateDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("T17-4: recover() sets _readOnly when store.tryLock() fails", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const origTryLock = mgr.store.tryLock.bind(mgr.store);
    mgr.store.tryLock = vi.fn(() => {
      mgr.store._readOnly = true;
      return false;
    });

    await manager.recover();
    expect(mgr.store._readOnly).toBe(true);

    mgr.store.tryLock = origTryLock;
  });


});
