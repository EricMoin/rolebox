import { describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { BudgetTracker } from "../../src/dispatch/budget/budget-tracker.ts";
import { FileSystemCheckpointStore } from "../../src/dispatch/checkpoint/checkpoint-store.ts";
import { DEFAULT_CONFIG, OUTBOX_SWEEP_INTERVAL_MS } from "../../src/dispatch/config.ts";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { TaskStateStore } from "../../src/dispatch/persistence/task-store.ts";
import { persistState, flushPersist } from "../../src/dispatch/persistence/persist-helpers.ts";
import { OrchestratorRuntime } from "../../src/dispatch/completion/orchestrator-runtime.ts";
import {
  ORPHAN_SIDECAR_RETENTION_MS,
  cleanupOrphanSidecars,
  resultSidecarPath,
  writeResultSidecar,
} from "../../src/dispatch/completion/result-extractor.ts";
import { shortHash } from "../../src/utils/state-paths.ts";
import { useDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, parentContext } from "./helpers.ts";

const harness = useDispatchTestHarness({
  onCleanup: () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  },
});

function tempDir(prefix: string): string {
  return harness.tempStoreDir(prefix);
}

function trackManagerAt(client: ReturnType<typeof createMockClient>, dir: string): DispatchManager {
  const manager = harness.trackManager(
    new DispatchManager(client, { taskTtlMs: 60_000 } as never),
  );
  manager.setStoreDirectory(dir);
  return manager;
}

describe("P2-19 BudgetTracker restore/record validation", () => {
  it("drops malformed restored entries and rejects invalid usage samples", () => {
    const dir = tempDir("p2a-budget-valid-");
    const stateDir = join(dir, ".rolebox", "state");
    mkdirSync(stateDir, { recursive: true });
    const path = join(stateDir, `budget-${shortHash(dir)}.json`);
    writeFileSync(path, JSON.stringify({
      version: 1,
      requestUsage: [
        ["p-valid", { inputTokens: 5, outputTokens: 2, cost: 0.25 }],
        ["p-string", { inputTokens: "10", outputTokens: 1, cost: 0 }],
        ["p-negative", { inputTokens: -1, outputTokens: 0, cost: 0 }],
        ["p-nan", { inputTokens: 0, outputTokens: Number.NaN, cost: 0 }],
        [42, { inputTokens: 1, outputTokens: 1, cost: 1 }],
        null,
      ],
      sessionUsage: [
        ["s-valid", { inputTokens: 3, outputTokens: 4, cost: 0.5 }],
        ["s-bad", { outputTokens: 4 }],
      ],
    }));

    const tracker = new BudgetTracker(DEFAULT_CONFIG, dir);
    try {
      expect(tracker.getRequestUsage("p-valid").inputTokens).toBe(5);
      expect(tracker.getRequestUsage("p-string").inputTokens).toBe(0);
      expect(tracker.getRequestUsage("p-negative").inputTokens).toBe(0);
      expect(tracker.getRequestUsage("p-nan").inputTokens).toBe(0);
      expect(tracker.getSessionUsage("s-valid").inputTokens).toBe(3);
      expect(tracker.getSessionUsage("s-bad").inputTokens).toBe(0);

      tracker.recordUsage("s-new", "p-new", { input: Number.NaN, output: 1 }, 0);
      tracker.recordUsage("s-new", "p-new", { input: -5, output: 1 }, 0);
      tracker.recordUsage("s-new", "p-new", { input: 1, output: 1 }, Number.POSITIVE_INFINITY);
      expect(tracker.getSessionUsage("s-new").inputTokens).toBe(0);
      expect(tracker.getRequestUsage("p-new").inputTokens).toBe(0);

      tracker.recordUsage("s-new", "p-new", { input: 7, output: 3 }, 0.1);
      expect(tracker.getSessionUsage("s-new")).toEqual({ inputTokens: 7, outputTokens: 3, cost: 0.1 });
      expect(tracker.getRequestUsage("p-new")).toEqual({ inputTokens: 7, outputTokens: 3, cost: 0.1 });
    } finally {
      tracker.dispose();
    }
  });

  it("persists deletions and validates per-role budget limit overrides", () => {
    const dir = tempDir("p2a-budget-del-");
    const tracker = new BudgetTracker(DEFAULT_CONFIG, dir);
    try {
      tracker.recordUsage("s1", "p1", { input: 10, output: 2 }, 0.5);
      tracker.recordUsage("s2", "p2", { input: 3, output: 1 }, 0.1);
      expect(tracker.isRequestBudgetExceeded("p1", { ...DEFAULT_CONFIG, maxInputTokensPerRequest: 5 }).exceeded).toBe(true);
      expect(tracker.isRequestBudgetExceeded("p1", { ...DEFAULT_CONFIG, maxInputTokensPerRequest: 100 }).exceeded).toBe(false);

      tracker.removeSession("s1");
      tracker.removeRequest("p1");
      tracker.persist();
      const parsed = JSON.parse(readFileSync(
        join(dir, ".rolebox", "state", `budget-${shortHash(dir)}.json`),
        "utf-8",
      ));
      expect(parsed.sessionUsage.map(([key]: [string]) => key)).toEqual(["s2"]);
      expect(parsed.requestUsage.map(([key]: [string]) => key)).toEqual(["p2"]);
    } finally {
      tracker.dispose();
    }
  });
});

describe("P2-18 handleSessionDeleted budget cleanup ownership", () => {
  it("clears child session usage but not the parent request budget, and clears both for a parent delete", async () => {
    const dir = tempDir("p2a-session-del-");
    const manager = trackManagerAt(createMockClient(), dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-budget" }),
    );
    const tracker = manager.getBudgetTracker();
    tracker.recordUsage(task.sessionId, "parent-budget", { input: 12, output: 4 }, 0.3);
    await manager.handleSessionDeleted(task.sessionId);
    expect(tracker.getSessionUsage(task.sessionId).inputTokens).toBe(0);
    expect(tracker.getRequestUsage("parent-budget").inputTokens).toBe(12);
    await manager.handleSessionDeleted("parent-budget");
    expect(tracker.getRequestUsage("parent-budget").inputTokens).toBe(0);
  });
});

describe("P2-16 persistence dirty-state failure recovery", () => {
  it("keeps dirty state on a failed save, retries with backoff, and clears only after success", async () => {
    vi.useFakeTimers();
    const save = vi.fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const deps = {
      tasks: new Map(),
      notifyOutbox: new Set<string>(),
      eventState: new Map(),
    } as any;
    const metricsPersister = {
      persist: vi.fn().mockResolvedValue(undefined),
      flushSync: vi.fn(),
      dispose: vi.fn(),
    };
    const runtime = new OrchestratorRuntime({
      store: { save, saveSync: vi.fn() },
      metricsPersister,
      directory: "",
      checkpointStore: {},
    } as never);

    persistState(deps, runtime);
    expect(runtime.dirty).toBe(true);
    expect(runtime.persistTimer).toBeDefined();

    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(1);
    expect(runtime.dirty).toBe(true);
    expect(runtime.persistFailures).toBe(1);
    expect(runtime.persistTimer).toBeDefined();

    await vi.advanceTimersByTimeAsync(500);
    await Promise.resolve();
    expect(save).toHaveBeenCalledTimes(2);
    expect(runtime.dirty).toBe(false);
    expect(runtime.persistFailures).toBe(0);

    // flushPersist failure throws and retains dirty state for a later retry.
    runtime.setStore({ save: vi.fn().mockResolvedValue(false), saveSync: vi.fn() } as never);
    persistState(deps, runtime);
    await expect(flushPersist(deps, runtime)).rejects.toThrow(/Failed to persist dispatch state/);
    expect(runtime.dirty).toBe(true);

    runtime.setStore({ save: vi.fn().mockResolvedValue(true), saveSync: vi.fn() } as never);
    await expect(flushPersist(deps, runtime)).resolves.toBeUndefined();
    expect(runtime.dirty).toBe(false);
  });

  it("TaskStateStore reports write failures as false instead of swallowing silently", async () => {
    const dir = tempDir("p2a-store-fail-");
    // Make the state directory path uncreatable (a file where .rolebox must be).
    writeFileSync(join(dir, ".rolebox"), "not a directory");
    const store = new TaskStateStore(dir);
    const task = {
      id: "bg_store_fail",
      sessionId: "ses",
      parentSessionId: "parent",
      depth: 0,
      status: "running" as const,
      agent: "helper",
      prompt: "work",
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };
    await expect(store.save(new Map([[task.id, task]]))).resolves.toBe(false);
    expect(store.saveSync(new Map([[task.id, task]]))).toBe(false);
  });
});

describe("P2-14 checkpoint validation and isolation", () => {
  it("filters corrupt entries in reads/cleanup/save and isolates a structurally corrupt file on save", async () => {
    const dir = tempDir("p2a-checkpoint-");
    const store = new FileSystemCheckpointStore(dir);
    const cpDir = join(dir, ".rolebox", "state", "checkpoints");
    mkdirSync(cpDir, { recursive: true });
    const filePath = join(cpDir, "task-mixed.json");
    const now = Date.now();
    writeFileSync(filePath, JSON.stringify([
      null,
      { task_id: "task-mixed", checkpoint_id: "bad-missing" },
      {
        task_id: "task-mixed",
        checkpoint_id: "cp-valid-old",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(now - 10_000).toISOString(),
        ttl_ms: 86_400_000,
      },
      {
        task_id: "task-mixed",
        checkpoint_id: "cp-valid-new",
        phase: "p",
        completed_items: [],
        remaining_items: [],
        created_at: new Date(now - 1_000).toISOString(),
        ttl_ms: 86_400_000,
      },
    ]));

    const list = await store.listCheckpoints("task-mixed");
    expect(list.map((c) => c.checkpoint_id)).toEqual(["cp-valid-new", "cp-valid-old"]);
    const latest = await store.getLatestCheckpoint("task-mixed");
    expect(latest?.checkpoint_id).toBe("cp-valid-new");

    await store.cleanupExpired(5_000);
    const afterCleanup = await store.listCheckpoints("task-mixed");
    expect(afterCleanup.map((c) => c.checkpoint_id)).toEqual(["cp-valid-new"]);

    // Corrupt JSON file is isolated instead of being silently overwritten.
    const corruptPath = join(cpDir, "task-corrupt.json");
    writeFileSync(corruptPath, "{not json");
    await store.saveCheckpoint("task-corrupt", {
      task_id: "task-corrupt",
      checkpoint_id: "cp-new",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: new Date().toISOString(),
      ttl_ms: 60_000,
    });
    const files = readdirSync(cpDir);
    expect(files.some((f) => f.startsWith("task-corrupt.json.corrupt-"))).toBe(true);
    expect((await store.listCheckpoints("task-corrupt")).map((c) => c.checkpoint_id)).toEqual(["cp-new"]);

    // Non-ENOENT read errors must not clobber the path with a fresh array.
    const dirAsFile = join(cpDir, "task-isdir.json");
    mkdirSync(dirAsFile, { recursive: true });
    await expect(store.saveCheckpoint("task-isdir", {
      task_id: "task-isdir",
      checkpoint_id: "cp-x",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: new Date().toISOString(),
      ttl_ms: 60_000,
    })).rejects.toThrow();
    expect(readdirSync(dirAsFile)).toEqual([]);
  });
});

describe("P2-14 checkpoint cleanup continues past a bad file", () => {
  it("does not abort cleanup when one checkpoint path is unreadable", async () => {
    const dir = tempDir("p2a-checkpoint-continue-");
    const store = new FileSystemCheckpointStore(dir);
    const cpDir = join(dir, ".rolebox", "state", "checkpoints");
    mkdirSync(cpDir, { recursive: true });
    // A directory named like a checkpoint file forces EISDIR on read.
    mkdirSync(join(cpDir, "bad.json"));
    writeFileSync(join(cpDir, "good.json"), JSON.stringify([{
      task_id: "good",
      checkpoint_id: "cp-expired",
      phase: "p",
      completed_items: [],
      remaining_items: [],
      created_at: new Date(Date.now() - 60_000).toISOString(),
      ttl_ms: 1_000,
    }]));
    await expect(store.cleanupExpired(1_000)).resolves.toBeUndefined();
    expect(readdirSync(cpDir)).not.toContain("good.json");
  });
});

describe("P2-12 atomic sidecar writes and orphan tmp cleanup", () => {
  it("cleans stale temp files alongside orphan sidecars and leaves no tmp after writes", () => {
    const dir = tempDir("p2a-sidecar-tmp-");
    const path = writeResultSidecar("task-live", "body", dir);
    const resultsDir = join(dir, ".rolebox", "state", "results");
    expect(readdirSync(resultsDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(path)).toBe(true);

    const staleTmp = join(resultsDir, "task-old.txt.123.1.abc.tmp");
    writeFileSync(staleTmp, "stale");
    const old = new Date(Date.now() - ORPHAN_SIDECAR_RETENTION_MS - 60_000);
    utimesSync(staleTmp, old, old);
    const orphanPath = resultSidecarPath("task-orphan", dir);
    writeResultSidecar("task-orphan", "orphan", dir);
    utimesSync(orphanPath, old, old);

    const cleaned = cleanupOrphanSidecars(dir, new Set(["task-live"]), ORPHAN_SIDECAR_RETENTION_MS);
    expect(cleaned).toBe(2);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(orphanPath)).toBe(false);
    expect(existsSync(path)).toBe(true);
  });
});

describe("P2-13 sidecar read errors are structured", () => {
  it("returns fetch_error instead of throwing when the cached sidecar is unreadable", async () => {
    const dir = tempDir("p2a-sidecar-err-");
    const manager = trackManagerAt(createMockClient(), dir);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const resultsDir = join(dir, ".rolebox", "state", "results");
    mkdirSync(resultsDir, { recursive: true });
    // Point result.sidecarPath at a directory to force EISDIR on read.
    (task as any).status = "completed";
    (task as any).result = {
      sidecarPath: resultsDir,
      totalChars: 10,
      hadFence: false,
      materializedAt: Date.now(),
    };
    const result = await manager.getResult(task.id);
    expect(result.kind).toBe("fetch_error");
    expect(result.error).toContain("Failed to read result sidecar");
  });
});

describe("P2-1/P2-2 checkpoint store retarget and sweeper TTL", () => {
  it("keeps orchestrator checkpoint cleanup pointed at the active workspace", async () => {
    const dirA = tempDir("p2a-orch-cp-a-");
    const dirB = tempDir("p2a-orch-cp-b-");
    const manager = harness.trackManager(
      new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never),
    );
    manager.setStoreDirectory(dirA);
    manager.setStoreDirectory(dirB);
    expect((manager as any).orchestrator.checkpointStore).toBe(manager.getCheckpointStore());
    expect((manager as any).orchestrator.directory).toBe(dirB);
  });
});

describe("P2-13 sweeper sidecar read failure isolation", () => {
  it("catches an unreadable sidecar and still sends/clears the outbox entry", async () => {
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const dir = tempDir("p2a-sweeper-sidecar-");
    const manager = harness.trackManager(
      new DispatchManager(createMockClient(), { taskTtlMs: 60_000 } as never),
    );
    const sweepCall = (intervalSpy.mock.calls as Array<[unknown, number | undefined]>)
      .find((call) => call[1] === OUTBOX_SWEEP_INTERVAL_MS);
    intervalSpy.mockRestore();
    expect(sweepCall).toBeDefined();
    const sweepCb = sweepCall![0] as () => Promise<void>;
    manager.setStoreDirectory(dir);

    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext({ sessionID: "parent-sweep" }),
    );
    (manager as any).transition(task.id, ["running"], "completed");
    const resultsDir = join(dir, ".rolebox", "state", "results");
    mkdirSync(resultsDir, { recursive: true });
    task.result = {
      sidecarPath: resultsDir,
      totalChars: 10,
      hadFence: false,
      materializedAt: Date.now(),
    };
    const mgr = manager as any;
    mgr.notifyOutbox.add(task.id);
    await expect(sweepCb()).resolves.toBeUndefined();
    expect(manager.hasFinalNotificationBeenSent(task.id)).toBe(true);
    expect(mgr.notifyOutbox.has(task.id)).toBe(false);
  });
});
