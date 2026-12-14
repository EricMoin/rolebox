import { beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync } from "node:fs";

import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import {
  createDispatchTestHarness,
  useDispatchTestHarness,
} from "./dispatch.ts";
import { createTempDir, removeTempTree } from "./temp-dirs.ts";

function inertClient(): ISessionClient {
  return {
    list: async () => [],
    get: async () => null,
    messages: async () => [],
    children: async () => [],
    todo: async () => [],
    diff: async () => [],
    fork: async () => null,
    status: async () => null,
    prompt: async () => null,
    promptSync: async () => null,
    create: async () => null,
    abort: async () => false,
  };
}

const autoHarness = useDispatchTestHarness();
let autoStoreDir = "";
const autoDisposed = vi.fn();

describe.sequential("dispatch test harness auto cleanup", () => {
  beforeEach(() => {
    // A shuffled run may start with either test. If a tracked store exists,
    // the helper's afterEach must have disposed its manager and removed it
    // before this test begins.
    if (autoStoreDir !== "") {
      expect(existsSync(autoStoreDir)).toBe(false);
      expect(autoDisposed).toHaveBeenCalledTimes(1);
    }
    autoDisposed.mockClear();
    autoStoreDir = autoHarness.tempStoreDir();
    autoHarness.trackManager({ dispose: autoDisposed });
  });

  it("tracks a temp store and manager", () => {
    expect(existsSync(autoStoreDir)).toBe(true);
  });

  it("disposes the manager and removes the store between tests", () => {
    expect(existsSync(autoStoreDir)).toBe(true);
  });
});

describe("shared dispatch harness", () => {
  it("constructs a DispatchManager with an isolated temp store and disposes it with the directory", async () => {
    const harness = createDispatchTestHarness({ prefix: "rolebox-dispatch-helper-test-" });
    const manager = harness.newManager(inertClient(), { taskTtlMs: 60_000 });
    try {
      expect(manager).toBeInstanceOf(DispatchManager);
      expect(harness.managers).toEqual([manager]);
      expect(harness.storeDirs).toHaveLength(1);
      const storeDir = harness.storeDirs[0]!;
      expect(existsSync(storeDir)).toBe(true);
      expect((manager as unknown as { _directory: string })._directory).toBe(storeDir);
    } finally {
      await harness.disposeAll();
    }
    expect(harness.managers).toEqual([]);
    expect(harness.storeDirs).toEqual([]);
    // A second disposal is a clean no-op.
    await expect(harness.disposeAll()).resolves.toBeUndefined();
  });

  it("runs manager disposal and onCleanup before removing directories", async () => {
    const events: string[] = [];
    let dir = "";
    const harness = createDispatchTestHarness({
      onCleanup: () => {
        events.push(`cleanup:${existsSync(dir)}`);
      },
    });
    dir = harness.tempStoreDir();
    mkdirSync(`${dir}/nested`, { recursive: true });
    harness.trackManager({
      async dispose() {
        events.push(`manager:${existsSync(dir)}`);
      },
    }, dir);

    await harness.disposeAll();
    expect(events).toEqual(["manager:true", "cleanup:true"]);
    expect(existsSync(dir)).toBe(false);
  });

  it("aggregates dispose failures by default while still cleaning directories, and can tolerate them", async () => {
    const failingDir = createTempDir("rolebox-dispatch-precreated-");
    const strict = createDispatchTestHarness();
    strict.trackManager({
      async dispose() {
        throw new Error("flush failed");
      },
    }, failingDir);
    const error = await strict.disposeAll().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AggregateError);
    expect((error as Error).message).toContain("flush failed");
    expect(existsSync(failingDir)).toBe(false);

    const toleratedDir = createTempDir("rolebox-dispatch-tolerated-");
    const tolerated = createDispatchTestHarness({ tolerateDisposeErrors: true });
    tolerated.trackManager({
      async dispose() {
        throw new Error("deliberate dispose failure");
      },
    }, toleratedDir);
    try {
      // onCleanup failures are NOT tolerated: directory removal still happens
      // and the cleanup failure surfaces.
      const withCleanupFailure = createDispatchTestHarness({
        tolerateDisposeErrors: true,
        onCleanup: () => {
          throw new Error("cleanup failed");
        },
      });
      const ownDir = withCleanupFailure.tempStoreDir();
      withCleanupFailure.trackManager({ dispose: () => { throw new Error("ignored"); } }, ownDir);
      await expect(withCleanupFailure.disposeAll()).rejects.toThrow("cleanup failed");
      expect(existsSync(ownDir)).toBe(false);

      await expect(tolerated.disposeAll()).resolves.toBeUndefined();
      expect(existsSync(toleratedDir)).toBe(false);
    } finally {
      removeTempTree(failingDir);
      removeTempTree(toleratedDir);
    }
  });

  it("trackManager affects a pre-existing directory once and snapshots stay read-only", async () => {
    const externalDir = createTempDir("rolebox-dispatch-external-");
    const harness = createDispatchTestHarness();
    try {
      const disposed = vi.fn();
      harness.trackManager({ dispose: disposed }, externalDir);
      harness.trackManager({ dispose: disposed }, externalDir);
      const dirs = harness.storeDirs;
      expect(dirs).toEqual([externalDir]);
      harness.tempStoreDir();
      // Snapshot returned earlier does not observe later mutations.
      expect(dirs).toEqual([externalDir]);
    } finally {
      await harness.disposeAll();
    }
    expect(existsSync(externalDir)).toBe(false);
  });
});
