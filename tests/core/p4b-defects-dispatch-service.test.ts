import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

describe("DispatchService startup state GC lifecycle (P4B defects)", () => {
  let logState: { env: Record<string, string | undefined>; dir: string };
  let memory: MemorySink;
  const dirs: string[] = [];

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    logState = beginLogTest();
    memory = createMemorySink({ capacity: 128 });
    configureLogging({ sinks: [memory], level: "debug" });
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      hookState.managerMap.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    }
    endLogTest(logState);
    vi.restoreAllMocks();
  });

  it("does not emit a state-gc ENOENT warning when the state directory is absent", async () => {
    const dir = makeDir("p4b-dsp-missing-");
    seedCachedManager(dir);
    const service = new DispatchService({ sessionClient: makeSessionClient() });

    await service.init(makeContext(dir));
    await flushEventLoop();

    const stateGcRecords = memory.records().filter((record) => record.channel === "state-gc");
    expect(stateGcRecords).toEqual([]);

    await service.dispose();
  });

  it("drains the startup cleanup before dispose resolves so removing the workspace does not warn", async () => {
    const dir = makeDir("p4b-dsp-drain-");
    const stateDir = join(dir, ".rolebox", "state");
    mkdirSync(stateDir, { recursive: true });
    const expiredFile = join(stateDir, "dispatch-expired.json");
    writeFileSync(expiredFile, "{}", "utf-8");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(expiredFile, tenDaysAgo, tenDaysAgo);
    seedCachedManager(dir);
    const service = new DispatchService({ sessionClient: makeSessionClient() });

    await service.init(makeContext(dir));
    await service.dispose();

    // dispose awaited the tracked GC task, so the expired file is already gone.
    expect(existsSync(expiredFile)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
    await flushEventLoop();

    const warnings = memory
      .records()
      .filter((record) => record.channel === "state-gc" && (record.level === "warn" || record.level === "error"));
    expect(warnings).toEqual([]);
  });
});
