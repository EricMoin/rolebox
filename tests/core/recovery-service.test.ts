import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink } from "../../src/log/sinks/memory.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RecoveryService } from "../../src/core/services/recovery-service.ts";
import { PluginCore } from "../../src/core/plugin-core.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import { StartupChecker } from "../../src/recovery/startup-check.ts";
import { mergeRecoveryConfigs } from "../../src/recovery/config.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import type { PluginContext } from "../../src/core/context.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  RecoveryService.__resetNotifiedQuarantine();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "recovery-service-test-"));
  dirs.push(dir);
  return dir;
}

function roleWithRecovery(id: string, recovery: unknown) {
  return {
    id,
    config: { name: id, description: id, prompt: id, hooks: { recovery } },
    prompt: id,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  };
}

function makeContext(core: PluginCore, dir: string): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: dir,
    directory: dir,
    core,
    bus: new EventBus(),
    capabilities: opencodeCapabilities(),
  };
}

describe("RecoveryService configuration and startup", () => {
  describe("health()", () => {
    it("reports degraded only for a high abort rate over enough attempts", async () => {
      const dir = tmpDir();
      const svc = new RecoveryService();
      const core = new PluginCore();
      await svc.init(makeContext(core, dir));
      try {
        const engine = svc.getRecoveryEngine();
        expect(engine).toBeDefined();
        const base = engine!.getMetrics();
        const metrics = vi.spyOn(engine!, "getMetrics");

        metrics.mockReturnValue({ ...base, totalAttempts: 20, abortedChains: 5 });
        expect(svc.health()).toEqual({ status: "healthy" });

        metrics.mockReturnValue({ ...base, totalAttempts: 10, abortedChains: 10 });
        expect(svc.health()).toEqual({ status: "healthy" });

        metrics.mockReturnValue({ ...base, totalAttempts: 20, abortedChains: 15 });
        expect(svc.health()).toEqual({ status: "degraded", detail: "high abort rate: 15/20" });
      } finally {
        await svc.dispose();
      }
    });
  });

  it("merges raw recovery configs from every role in stable role-id order", () => {
    expect(mergeRecoveryConfigs([
      { enabled: true, edit_error: { chain: [{ strategy: "abort" }] } },
      { enabled: false, json_error: { chain: [{ strategy: "remind_and_retry" }] } },
      null,
    ])).toEqual({
      enabled: false,
      edit_error: { chain: [{ strategy: "abort" }] },
      json_error: { chain: [{ strategy: "remind_and_retry" }] },
    });
  });

  it("applies categories from all roles instead of only the first config", async () => {
    const dir = tmpDir();
    const svc = new RecoveryService();
    const core = new PluginCore();
    const ctx = makeContext(core, dir);
    ctx.resolvedRoles = [
      roleWithRecovery("zeta", {
        enabled: true,
        edit_error: { chain: [{ strategy: "abort", config: { message: "edit" } }] },
      }),
      roleWithRecovery("alpha", {
        json_error: { chain: [{ strategy: "remind_and_retry", config: { reminder_text: "json" } }] },
      }),
    ] as never[];
    await svc.init(ctx);
    const config = (svc as any).recoveryEngine.config;
    expect(config.chains.edit_error.chain[0].strategy).toBe("abort");
    expect(config.chains.json_error.chain[0].strategy).toBe("remind_and_retry");
    // sorted order means alpha (defaults false? absent) then zeta explicit true
    expect(config.enabled).toBe(true);
  });

  it("runs the startup check exactly once and reports quarantines through service health", async () => {
    const dir = tmpDir();
    const stateDir = join(dir, ".rolebox", "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "loops-bad.json"), "not-json{{{", "utf-8");
    const spy = vi.spyOn(StartupChecker, "checkAll");
    const core = new PluginCore();
    const svc = new RecoveryService();
    core.registerService(svc);
    await core.init(makeContext(core, dir));

    expect(spy).toHaveBeenCalledTimes(1);
    expect(svc.getStartupHealth()?.quarantined).toContain("loops-bad.json");
    expect(svc.health().status).toBe("degraded");
    await core.dispose();
  });
});


describe("RecoveryService lifecycle (P2-17)", () => {
  function roleWithBuiltinFlags(id: string, builtin: Record<string, boolean>) {
    return {
      id,
      config: { name: id, description: id, prompt: id, hooks: { builtin } },
      prompt: id,
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    };
  }

  it("tears down the previous engine on re-init and clears it when recovery is disabled", async () => {
    const dir = tmpDir();
    const svc = new RecoveryService();
    const core = new PluginCore();
    const ctx = makeContext(core, dir);

    await svc.init(ctx);
    const engine = svc.getRecoveryEngine();
    expect(engine).toBeDefined();
    expect(svc.getBuiltInHookRegistry()).toBeDefined();
    const disposeSpy = vi.spyOn(engine!, "dispose");

    const disabledCtx = makeContext(core, dir);
    disabledCtx.resolvedRoles = [roleWithBuiltinFlags("r", { recovery: false })] as never[];
    await svc.init(disabledCtx);

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(svc.getRecoveryEngine()).toBeUndefined();
    expect(svc.getBuiltInHookRegistry()).toBeUndefined();
    expect(svc.health()).toEqual({ status: "healthy", detail: "recovery engine not created" });
  });

  it("logs dispose failures without throwing and clears exposed fields", async () => {
    const dir = tmpDir();
    const svc = new RecoveryService();
    const core = new PluginCore();
    await svc.init(makeContext(core, dir));

    const engine = svc.getRecoveryEngine()!;
    vi.spyOn(engine, "dispose").mockRejectedValue(new Error("engine close failed"));

    await expect(svc.dispose()).resolves.toBeUndefined();
    expect(svc.getRecoveryEngine()).toBeUndefined();
    expect(svc.getBuiltInHookRegistry()).toBeUndefined();
  });

  it("warns for quarantined state independently in each workspace", async () => {
    RecoveryService.__resetNotifiedQuarantine();
    const logState = beginLogTest();
    const memory = createMemorySink({ capacity: 64 });
    configureLogging({ sinks: [memory], level: "debug" });
    try {
      const dirs = [tmpDir(), tmpDir()];
      for (const dir of dirs) {
        const stateDir = join(dir, ".rolebox", "state");
        mkdirSync(stateDir, { recursive: true });
        writeFileSync(join(stateDir, "loops-bad.json"), "not-json{{{", "utf-8");
      }
      const core = new PluginCore();
      for (const dir of dirs) {
        const svc = new RecoveryService();
        await svc.init(makeContext(core, dir));
        await svc.dispose();
      }
      const warnings = memory.records().filter(
        (record) => record.level === "warn" && record.message.includes("State files quarantined during startup"),
      );
      expect(warnings).toHaveLength(2);
    } finally {
      endLogTest(logState);
    }
  });
});
