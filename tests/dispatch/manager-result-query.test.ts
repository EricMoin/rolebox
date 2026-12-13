import { describe, it, expect, afterEach, vi } from "vitest";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import {
  writeResultSidecar,
  resultSidecarPath,
} from "../../src/dispatch/completion/result-extractor.ts";
import { createMockClient, parentContext } from "./helpers.ts";
import {
  fastConfig,
  registerManagerMetricsLifecycle,
  useManagerTestFixture,
} from "./helpers/manager-fixture.ts";

const { makeManager, storeDirFor } = useManagerTestFixture();

describe("DispatchManager", () => {
  registerManagerMetricsLifecycle();

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── 4. getResult() ───────────────────────────────────────────

  it("getResult() extracts text from assistant messages", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "analyze",
        run_in_background: false,
      },
      parentContext(),
    );

    // Pre-populate sidecar cache — getResult reads from cache, not network
    const sidecarPath = writeResultSidecar(task.id, "Analysis:Complete.", storeDirFor(manager));
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath,
      totalChars: 21,
      hadFence: false,
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.text).toBe("Analysis:Complete.");
    expect(client.messages).not.toHaveBeenCalled();
  });

  it("getResult() returns not_found kind for unknown task", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const result = await manager.getResult("unknown");
    expect(result.kind).toBe("not_found");
    expect(result.error).toBe("Task never existed");
    expect(result.text).toBe("");
  });

  it("getResult() returns fetch_error kind when task.result has fetchError", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "analyze",
        run_in_background: false,
      },
      parentContext(),
    );

    // Set task.result with fetchError — getResult returns fetch_error from cache
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath: "",
      totalChars: 0,
      hadFence: false,
      fetchError: "Error retrieving task output: session expired",
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("fetch_error");
    expect(result.error).toContain("Error retrieving task output");
    expect(result.text).toBe("");
    expect(client.messages).not.toHaveBeenCalled();
  });

  it("T10: getResult() on continued task only returns output after messageCountAtStart boundary", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "user" as const },
              parts: [{ type: "text" as const, text: "old prompt" }],
            },
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "Old round output." }],
            },
            {
              info: { role: "user" as const },
              parts: [{ type: "text" as const, text: "continue this" }],
            },
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "Continuation output." }],
            },
          ]),
    });
    const manager = makeManager(client);

    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );

    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.messageCountAtStart = 2;
    t.status = "completed";

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.text).toBe("Continuation output.");
    expect(result.text).not.toContain("Old round output.");
  });

  it("getResult() on non-continued task returns all assistant text (regression)", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );

    const sidecarPath = writeResultSidecar(task.id, "Analysis:Complete.", storeDirFor(manager));
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.messageCountAtStart = undefined;
    t.result = {
      sidecarPath,
      totalChars: 21,
      hadFence: false,
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.text).toBe("Analysis:Complete.");
  });

  it("getResult() returns totalChars equal to full text length", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );

    const sidecarPath = writeResultSidecar(task.id, "HelloWorld", storeDirFor(manager));
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath,
      totalChars: 10,
      hadFence: false,
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.totalChars).toBe(10); // "HelloWorld".length
    expect(result.text).toBe("HelloWorld");
  });

  it("getResult() returns resultText from fenced block when ```result fence is present", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );

    const fullText = "Some preamble.\n```result\nclean output\n```\nSome postamble.";
    const sidecarPath = writeResultSidecar(task.id, fullText, storeDirFor(manager));
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath,
      totalChars: fullText.length,
      hadFence: true,
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.hadFence).toBe(true);
    expect(result.resultText).toBe("clean output");
    expect(result.text).toContain("```result");
  });

  it("getResult() returns resultText equal to raw text when no fence is present", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );

    const fullText = "Plain output without fences.";
    const sidecarPath = writeResultSidecar(task.id, fullText, storeDirFor(manager));
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath,
      totalChars: fullText.length,
      hadFence: false,
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.hadFence).toBe(false);
    expect(result.resultText).toBe(result.text);
    expect(result.resultText).toBe("Plain output without fences.");
  });

  it("getResult() non-ok kinds (not_found/expired/fetch_error) have zero totalChars and empty resultText", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const notFound = await manager.getResult("nonexistent");
    expect(notFound.kind).toBe("not_found");
    expect(notFound.totalChars).toBe(0);
    expect(notFound.hadFence).toBe(false);
    expect(notFound.resultText).toBe("");

    // expired: clean up a task then ask for its result
    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );
    manager.cleanupTask(task.id);
    const expired = await manager.getResult(task.id);
    expect(expired.kind).toBe("expired");
    expect(expired.totalChars).toBe(0);
    expect(expired.hadFence).toBe(false);
    expect(expired.resultText).toBe("");

    // fetch_error
    const clientErr = createMockClient();
    const mgr2 = makeManager(clientErr);
    const t2 = await mgr2.launch(
      { subagent: "helper", prompt: "fail", run_in_background: false },
      parentContext(),
    );
    const mgr2Any = mgr2 as any;
    const t2Ref = mgr2Any.tasks.get(t2.id);
    t2Ref.result = {
      sidecarPath: "",
      totalChars: 0,
      hadFence: false,
      fetchError: "Error retrieving task output: session expired",
      materializedAt: Date.now(),
    };
    const fetchErr = await mgr2.getResult(t2.id);
    expect(fetchErr.kind).toBe("fetch_error");
    expect(fetchErr.totalChars).toBe(0);
    expect(fetchErr.hadFence).toBe(false);
    expect(fetchErr.resultText).toBe("");
  });

  // ── 4b. getResult() cache-first + lazy fallback (T7 rewrite) ──

  it("cache-first: getResult reads from task.result sidecar, never calls network", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );
    const sidecarPath = writeResultSidecar(task.id, "cached output", storeDirFor(manager));
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath,
      totalChars: 13,
      hadFence: false,
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("ok");
    expect(result.text).toBe("cached output");
    expect(client.messages).not.toHaveBeenCalled();
  });

  it("lazy backward-compat: completed task without result materializes once, then cached", async () => {
    const client = createMockClient({
      sessionMessages: () =>
        Promise.resolve([
            {
              info: { role: "user" as const },
              parts: [{ type: "text" as const, text: "prompt" }],
            },
            {
              info: { role: "assistant" as const },
              parts: [{ type: "text" as const, text: "lazy output" }],
            },
          ]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.status = "completed";

    // First call — triggers lazy materializeResult (session.messages called once)
    const r1 = await manager.getResult(task.id);
    expect(r1.kind).toBe("ok");
    expect(r1.text).toBe("lazy output");

    // Second call — reads from cache (session.messages NOT called again)
    const r2 = await manager.getResult(task.id);
    expect(r2.kind).toBe("ok");
    expect(r2.text).toBe("lazy output");

    // session.messages called exactly once (first call only)
    expect((client.messages as any).mock.calls.length).toBe(1);
  });

  it("fetch-error: task.result with fetchError returns fetch_error kind", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "fail", run_in_background: false },
      parentContext(),
    );
    const mgr = manager as any;
    const t = mgr.tasks.get(task.id);
    t.result = {
      sidecarPath: "",
      totalChars: 0,
      hadFence: false,
      fetchError: "materialize timeout",
      materializedAt: Date.now(),
    };

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("fetch_error");
    expect(result.error).toBe("materialize timeout");
    expect(client.messages).not.toHaveBeenCalled();
  });

  it("sidecar-survival: missing task with orphaned sidecar file returns ok", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "analyze", run_in_background: false },
      parentContext(),
    );
    const taskId = task.id;

    // Clean up the task from memory
    manager.cleanupTask(taskId);

    // Write an orphaned sidecar file into the manager's own store directory
    const sidecarPath = resultSidecarPath(taskId, storeDirFor(manager));
    writeResultSidecar(taskId, "survivor output", storeDirFor(manager));

    const result = await manager.getResult(taskId);
    expect(result.kind).toBe("ok");
    expect(result.text).toBe("survivor output");
    expect(result.totalChars).toBe(15);
  });

  it("expired: cleanedUpTasks entry returns expired kind", async () => {
    const client = createMockClient();
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "p", run_in_background: false },
      parentContext(),
    );
    manager.cleanupTask(task.id);

    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("expired");
    expect(result.error).toContain("cleaned up");
  });

  it("not-found: unknown task id returns not_found kind", async () => {
    const client = createMockClient();
    const manager = makeManager(client);

    const result = await manager.getResult("never-existed");
    expect(result.kind).toBe("not_found");
    expect(result.error).toBe("Task never existed");
  });

  // ── 5. getTask() ─────────────────────────────────────────────

  it("getTask() returns undefined for unknown task", () => {
    const client = createMockClient();
    const manager = makeManager(client);

    expect(manager.getTask("nonexistent")).toBeUndefined();
  });

  it("getTask() returns the correct task by id", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      {
        subagent: "helper",
        prompt: "work",
        run_in_background: false,
      },
      parentContext(),
    );

    const found = manager.getTask(task.id);
    expect(found).toBeDefined();
    expect(found!.id).toBe(task.id);
    expect(found!.agent).toBe("helper");
  });

  // ── 6. getTasksByParent() ────────────────────────────────────

  it("getTasksByParent() returns only tasks for the given parent session", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const ctx1 = { sessionID: "parent-1", agent: "a", directory: "/tmp" };
    const ctx2 = { sessionID: "parent-2", agent: "b", directory: "/tmp" };

    const t1 = await manager.launch(
      { subagent: "h1", prompt: "p1", run_in_background: false },
      ctx1,
    );
    const t2 = await manager.launch(
      { subagent: "h2", prompt: "p2", run_in_background: false },
      ctx1,
    );
    await manager.launch(
      { subagent: "h3", prompt: "p3", run_in_background: false },
      ctx2,
    );

    const parent1Tasks = manager.getTasksByParent("parent-1");
    expect(parent1Tasks.length).toBe(2);
    expect(parent1Tasks.map((t) => t.id).sort()).toEqual(
      [t1.id, t2.id].sort(),
    );

    const parent2Tasks = manager.getTasksByParent("parent-2");
    expect(parent2Tasks.length).toBe(1);

    const emptyTasks = manager.getTasksByParent("parent-3");
    expect(emptyTasks.length).toBe(0);
  });

  it("getTasksByParent() index sync: cleanup 1 of 3 tasks, returns 2 with no stale entries", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const ctx = { sessionID: "parent-cleanup", agent: "a", directory: "/tmp" };

    const t1 = await manager.launch(
      { subagent: "h1", prompt: "p1", run_in_background: false },
      ctx,
    );
    const t2 = await manager.launch(
      { subagent: "h2", prompt: "p2", run_in_background: false },
      ctx,
    );
    const t3 = await manager.launch(
      { subagent: "h3", prompt: "p3", run_in_background: false },
      ctx,
    );

    // All 3 visible before cleanup
    expect(manager.getTasksByParent("parent-cleanup").length).toBe(3);

    // Cleanup one task
    manager.cleanupTask(t2.id);

    // Now should be 2
    const remaining = manager.getTasksByParent("parent-cleanup");
    expect(remaining.length).toBe(2);
    expect(remaining.map((t) => t.id).sort()).toEqual(
      [t1.id, t3.id].sort(),
    );

    // Internal index has no stale entries
    const index = (manager as any).parentTasksIndex as Map<string, Set<string>>;
    const taskIds = index.get("parent-cleanup");
    expect(taskIds).toBeDefined();
    expect(taskIds!.has(t1.id)).toBe(true);
    expect(taskIds!.has(t2.id)).toBe(false); // cleaned up — removed from index
    expect(taskIds!.has(t3.id)).toBe(true);
    expect(taskIds!.size).toBe(2);
  });

  it("getTasksByParent() index consistency: multiple parents each have correct subsets", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const ctxA = { sessionID: "parent-A", agent: "a", directory: "/tmp" };
    const ctxB = { sessionID: "parent-B", agent: "b", directory: "/tmp" };
    const ctxC = { sessionID: "parent-C", agent: "c", directory: "/tmp" };

    // Launch tasks interleaved across parents
    const a1 = await manager.launch(
      { subagent: "h", prompt: "a1", run_in_background: false },
      ctxA,
    );
    const b1 = await manager.launch(
      { subagent: "h", prompt: "b1", run_in_background: false },
      ctxB,
    );
    const a2 = await manager.launch(
      { subagent: "h", prompt: "a2", run_in_background: false },
      ctxA,
    );
    const c1 = await manager.launch(
      { subagent: "h", prompt: "c1", run_in_background: false },
      ctxC,
    );
    const b2 = await manager.launch(
      { subagent: "h", prompt: "b2", run_in_background: false },
      ctxB,
    );

    // Verify getTasksByParent returns correct subsets
    expect(manager.getTasksByParent("parent-A").map((t) => t.id).sort())
      .toEqual([a1.id, a2.id].sort());

    expect(manager.getTasksByParent("parent-B").map((t) => t.id).sort())
      .toEqual([b1.id, b2.id].sort());

    expect(manager.getTasksByParent("parent-C").map((t) => t.id))
      .toEqual([c1.id]);

    expect(manager.getTasksByParent("parent-D").length).toBe(0);

    // Cleanup one from parent-A, verify parent-B unaffected
    manager.cleanupTask(a1.id);
    expect(manager.getTasksByParent("parent-A").length).toBe(1);
    expect(manager.getTasksByParent("parent-A")[0].id).toBe(a2.id);
    expect(manager.getTasksByParent("parent-B").length).toBe(2);

    // Internal index reflects correct state
    const index = (manager as any).parentTasksIndex as Map<string, Set<string>>;
    expect(index.get("parent-A")!.size).toBe(1);
    expect(index.get("parent-B")!.size).toBe(2);
    expect(index.get("parent-C")!.size).toBe(1);
    expect(index.has("parent-D")).toBe(false);
  });

  // ── 7. cleanupTask() ─────────────────────────────────────────

  it("cleanupTask() removes task from manager and persisted store", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );

    const store = new TaskStateStore(storeDirFor(manager));
    await manager.flushPersist();
    expect(store.load()!.tasks.has(task.id)).toBe(true);
    expect(manager.getTask(task.id)).toBeDefined();

    manager.cleanupTask(task.id);
    expect(manager.getTask(task.id)).toBeUndefined();
    await manager.flushPersist();
    expect(store.load()!.tasks.has(task.id)).toBe(false);
  });

  it("cleanupTask → getResult() returns expired kind for cleaned-up task", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const task = await manager.launch(
      { subagent: "h", prompt: "p", run_in_background: false },
      parentContext(),
    );

    const tid = task.id;
    manager.cleanupTask(tid);
    expect(manager.getTask(tid)).toBeUndefined();

    const result = await manager.getResult(tid);
    expect(result.kind).toBe("expired");
    expect(result.error).toContain("cleaned up");
    expect(result.text).toBe("");
  });

  it("cleanupTask FIFO trim at 501 entries keeps size 500 and evicts oldest", () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    const taskIds: string[] = [];
    for (let i = 0; i < 501; i++) {
      const tid = `fifo_task_${i}`;
      taskIds.push(tid);
      mgr.tasks.set(tid, { id: tid });
      manager.cleanupTask(tid);
    }

    const cleaned = mgr.cleanedUpTasks as Map<string, number>;
    expect(cleaned.size).toBe(500);
    expect(cleaned.has(taskIds[0])).toBe(false);
    expect(cleaned.has(taskIds[500])).toBe(true);
  });

  // ── 9. bounded cleanedUpTasks ─────────────────────────────

  it("does not grow unbounded (LRU eviction at 500 entries, oldest timestamp evicted)", () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    const mgr = manager as any;
    const taskIds: string[] = [];
    for (let i = 0; i < 600; i++) {
      const tid = `task_${i}`;
      taskIds.push(tid);
      mgr.tasks.set(tid, { id: tid });
      manager.cleanupTask(tid);
    }

    const cleaned = mgr.cleanedUpTasks as Map<string, number>;
    expect(cleaned.size).toBe(500);

    // Most recent 500 entries should still be recognized
    for (let i = 100; i < 600; i++) {
      expect(cleaned.has(taskIds[i])).toBe(true);
    }

    // Oldest entries (first 100) should have been evicted
    for (let i = 0; i < 100; i++) {
      expect(cleaned.has(taskIds[i])).toBe(false);
    }
  });
});

describe("Task 17: LRU cleanedUpTasks", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("T17-1: getResult returns expired for LRU entries, not_found for evicted and unknown", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);
    const mgr = manager as any;

    // Clean up 100 tasks — all should stay in LRU (under 500 cap)
    for (let i = 0; i < 100; i++) {
      mgr.tasks.set(`task_${i}`, { id: `task_${i}`, sessionId: `ses_${i}` });
      manager.cleanupTask(`task_${i}`);
    }

    // task_50 is still in the LRU → expired
    const result50 = await manager.getResult("task_50");
    expect(result50.kind).toBe("expired");
    expect(result50.error).toContain("was cleaned up");

    // Populate 500 more to trigger LRU eviction of the oldest
    for (let i = 100; i < 600; i++) {
      mgr.tasks.set(`task_${i}`, { id: `task_${i}`, sessionId: `ses_${i}` });
      manager.cleanupTask(`task_${i}`);
    }

    // task_0 was the oldest in LRU → evicted → not_found
    const result0 = await manager.getResult("task_0");
    expect(result0.kind).toBe("not_found");

    // Truly unknown
    const resultUnknown = await manager.getResult("never_existed");
    expect(resultUnknown.kind).toBe("not_found");
  });
});
