import { describe, it, expect, afterEach, vi } from "vitest";
import { rmSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createMockClient } from "./helpers.ts";
import { fastConfig, useManagerTestFixture } from "./helpers/manager-fixture.ts";

const { makeManager, makeTempDir } = useManagerTestFixture();

describe("dispose", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stops the watchdog, releases the state lock, and is idempotent", async () => {
    const client = createMockClient();
    const dir = makeTempDir("dispatch-dispose-test-");
    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(dir);

    try {
      await manager.recover();

      // recover() acquires the state lock — exactly one lock file under state/
      const stateDir = join(dir, ".rolebox", "state");
      const lockFiles = readdirSync(stateDir).filter((f) => /^dispatch-.*\.json\.lock$/.test(f));
      expect(lockFiles).toHaveLength(1);
      const lockPath = join(stateDir, lockFiles[0]);

      await manager.dispose();

      // Watchdog timers stopped, lock released
      expect((manager as any).watchdog.disposed).toBe(true);
      expect(existsSync(lockPath)).toBe(false);

      // A second dispose() is a safe no-op
      await expect(manager.dispose()).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases the watchdog and the state lock even when the flush throws", async () => {
    const client = createMockClient();
    const dir = makeTempDir("dispatch-dispose-throw-");
    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(dir);

    try {
      await manager.recover();

      // recover() acquires the state lock — exactly one lock file under state/
      const stateDir = join(dir, ".rolebox", "state");
      const lockFiles = readdirSync(stateDir).filter((f) => /^dispatch-.*\.json\.lock$/.test(f));
      expect(lockFiles).toHaveLength(1);
      const lockPath = join(stateDir, lockFiles[0]);

      // A throwing flush must not skip the release tail
      (manager as any).metricsPersister.persist = async () => {
        throw new Error("persist failed");
      };

      await expect(manager.dispose()).rejects.toThrow("persist failed");
      expect((manager as any).watchdog.disposed).toBe(true);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isOperational() tracks the periodic pipeline", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    // Both sweeper timers are armed at construction
    expect(manager.isOperational()).toBe(true);

    // flushPersistSync stops the outbox sweeper (and the watchdog)
    manager.flushPersistSync();
    expect(manager.isOperational()).toBe(false);

    await manager.dispose();
    expect(manager.isOperational()).toBe(false);
  });

  it("isOperational() requires the budget sampler once a budget limit is configured", async () => {
    const client = createMockClient();
    const manager = makeManager(client, { ...fastConfig, maxCostPerRequest: 1 });

    try {
      // A configured limit arms the sampler — the pipeline is live.
      expect(manager.isOperational()).toBe(true);

      // Disarm ONLY the budget sampler; the outbox sweeper stays armed, so a
      // config-blind predicate would keep reporting operational.
      expect(manager.isBudgetSamplerArmed()).toBe(true);
      manager.stopBudgetSampler();
      expect(manager.isBudgetSamplerArmed()).toBe(false);
      expect(manager.sweeperTimer).toBeDefined();

      expect(manager.isOperational()).toBe(false);
    } finally {
      await manager.dispose();
    }
  });

  it("isOperational() stays true with no budget limits configured (no false unhealthy)", async () => {
    const client = createMockClient();
    const manager = makeManager(client, fastConfig);

    try {
      // startBudgetSampler legitimately returns no timer when no limit is set.
      expect(manager.isBudgetSamplerArmed()).toBe(false);
      expect(manager.isOperational()).toBe(true);
    } finally {
      await manager.dispose();
    }
  });

  it("flushes a pending progress write and clears its debounce timer on dispose", async () => {
    const client = createMockClient();
    const dir = makeTempDir("dispatch-dispose-progress-");
    const manager = makeManager(client, fastConfig);
    manager.setStoreDirectory(dir);

    try {
      const progressStore = manager.getProgressStore();
      progressStore.addProgressEvent("task_progress_dispose", {
        task_id: "task_progress_dispose",
        stage: "write",
        message: "pending write",
        timestamp: new Date().toISOString(),
      });
      expect((progressStore as any).debounceTimers.size).toBe(1);

      await manager.dispose();

      // Pending event flushed to disk, and no debounce handle can fire later.
      const filePath = join(dir, ".rolebox", "state", "progress", "task_progress_dispose.json");
      expect(existsSync(filePath)).toBe(true);
      expect((progressStore as any).debounceTimers.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
