import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DispatchService } from "../../src/core/services/dispatch-service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import type { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { hookState } from "../../src/hooks/state.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink, type MemorySink } from "../../src/log/sinks/memory.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { makeSessionClient } from "./helpers.ts";

const gc = vi.hoisted(() => ({
  calls: [] as string[],
  impl: (_stateDir: string): Promise<{ removed: number }> => Promise.resolve({ removed: 0 }),
}));

vi.mock("../../src/dispatch/persistence/state-gc.ts", () => ({
  cleanExpiredState: vi.fn((stateDir: string) => {
    gc.calls.push(stateDir);
    return gc.impl(stateDir);
  }),
}));

function makeContext(directory: string): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: directory,
    directory,
    core: undefined as never,
    bus: undefined as never,
    capabilities: opencodeCapabilities(),
  };
}

function seedCachedManager(directory: string): {
  dispose: ReturnType<typeof vi.fn>;
  updateDispatchConfigs: ReturnType<typeof vi.fn>;
} {
  const manager = {
    dispose: vi.fn(async () => {}),
    updateDispatchConfigs: vi.fn(),
  };
  hookState.managerMap.set(directory, manager as unknown as DispatchManager);
  return manager;
}

async function flushEventLoop(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("DispatchService state GC error containment and draining (P4B defects)", () => {
  let logState: { env: Record<string, string | undefined>; dir: string };
  let memory: MemorySink;
  let dir: string;
  let manager: { dispose: ReturnType<typeof vi.fn>; updateDispatchConfigs: ReturnType<typeof vi.fn> };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };

  beforeEach(() => {
    logState = beginLogTest();
    memory = createMemorySink({ capacity: 128 });
    configureLogging({ sinks: [memory], level: "debug" });
    gc.calls = [];
    gc.impl = () => Promise.resolve({ removed: 0 });
    unhandled.length = 0;
    process.on("unhandledRejection", onUnhandled);
    dir = mkdtempSync(join(tmpdir(), "p4b-dsp-gc-"));
    manager = seedCachedManager(dir);
  });

  afterEach(async () => {
    process.off("unhandledRejection", onUnhandled);
    hookState.managerMap.delete(dir);
    rmSync(dir, { recursive: true, force: true });
    endLogTest(logState);
    vi.restoreAllMocks();
  });

  function createStateDir(): string {
    const stateDir = join(dir, ".rolebox", "state");
    mkdirSync(stateDir, { recursive: true });
    return stateDir;
  }

  it("skips the cleanup call when the state directory does not exist", async () => {
    const service = new DispatchService({ sessionClient: makeSessionClient() });
    await service.init(makeContext(dir));
    await flushEventLoop();

    expect(gc.calls).toEqual([]);
    await service.dispose();
  });

  it("catches a rejected cleanup, logs it on dispatch-service, and does not leak an unhandled rejection", async () => {
    createStateDir();
    gc.impl = () => Promise.reject(new Error("gc permission denied"));
    const service = new DispatchService({ sessionClient: makeSessionClient() });

    await service.init(makeContext(dir));
    await flushEventLoop();

    const failure = memory
      .records()
      .find(
        (record) =>
          record.channel === "dispatch-service" &&
          record.level === "warn" &&
          record.fields.error === "gc permission denied",
      );
    expect(failure?.message).toContain("state cleanup failed");
    expect(unhandled).toEqual([]);
    await expect(service.dispose()).resolves.toBeUndefined();
  });

  it("treats an ENOENT cleanup rejection as a benign shutdown race without warning", async () => {
    createStateDir();
    const enoent = Object.assign(new Error("state directory vanished"), { code: "ENOENT" });
    gc.impl = () => Promise.reject(enoent);
    const service = new DispatchService({ sessionClient: makeSessionClient() });

    await service.init(makeContext(dir));
    await flushEventLoop();

    const warnings = memory
      .records()
      .filter((record) => record.channel === "dispatch-service" && record.level === "warn");
    expect(warnings).toEqual([]);
    expect(unhandled).toEqual([]);
    await expect(service.dispose()).resolves.toBeUndefined();
  });

  it("drains an in-flight cleanup before releasing the manager and resolving dispose", async () => {
    const stateDir = createStateDir();
    let resolveCleanup!: (value: { removed: number }) => void;
    gc.impl = () =>
      new Promise<{ removed: number }>((resolve) => {
        resolveCleanup = resolve;
      });
    const service = new DispatchService({ sessionClient: makeSessionClient() });
    await service.init(makeContext(dir));
    expect(gc.calls).toEqual([stateDir]);

    let disposed = false;
    const disposal = service.dispose().then(() => {
      disposed = true;
    });
    await flushEventLoop();
    expect(disposed).toBe(false);
    // The manager's state lock must stay intact until the GC scan settles.
    expect(manager.dispose).not.toHaveBeenCalled();

    resolveCleanup({ removed: 0 });
    await disposal;
    expect(manager.dispose).toHaveBeenCalledTimes(1);
    expect(disposed).toBe(true);
  });
});
