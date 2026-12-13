import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PluginCore } from "../../src/core/plugin-core.ts";
import { DispatchService } from "../../src/core/services/dispatch-service.ts";
import { LoopService } from "../../src/core/services/loop-service.ts";
import { RecoveryService } from "../../src/core/services/recovery-service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { StartupChecker } from "../../src/recovery/startup-check.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";

// ── helpers ────────────────────────────────────────────────────────

// Only the concrete PluginCore exposes getBus() (src/core/plugin-core.ts:51);
// PluginCoreLike deliberately omits it, as src/core/composition.ts:132 assumes
// when it builds the real context from a concrete core.
function makeContext(core: PluginCore, dir?: string): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: dir ?? "/tmp/test-graceful",
    directory: dir ?? "/tmp/test-graceful",
    core,
    bus: core.getBus(),
    capabilities: opencodeCapabilities(),
  };
}

// ── DispatchService tests ───────────────────────────────────────────

describe("DispatchService graceful degradation", () => {
  it("health() returns degraded before init", () => {
    const svc = new DispatchService();
    const health = svc.health();
    expect(health.status).toBe("unhealthy");
    expect(health.detail).toContain("not initialized");
  });
});

// ── Critical service flags ─────────────────────────────────────────

describe("critical services", () => {
  it.each([
    ["DispatchService", () => new DispatchService()],
    ["LoopService", () => new LoopService()],
    ["RecoveryService", () => new RecoveryService()],
  ])("%s has critical = true", (_name, makeService) => {
    expect(makeService().critical).toBe(true);
  });
});

// ── RecoveryService tests ───────────────────────────────────────────

describe("RecoveryService graceful degradation", () => {
  afterAll(() => {
    RecoveryService.__resetNotifiedQuarantine();
  });

  it("handles a clean startup successfully", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graceful-recovery-"));
    try {
      // Create a clean state directory
      mkdirSync(join(dir, ".rolebox", "state"), { recursive: true });

      const core = new PluginCore();
      const recoveryService = new RecoveryService();
      core.registerService(recoveryService);
      await core.init(makeContext(core, dir));

      const startupHealth = recoveryService.getStartupHealth();
      expect(startupHealth).toBeDefined();
      expect(startupHealth!.healthy).toBe(true);

      const health = recoveryService.health();
      expect(health.status).toBe("healthy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles recovery with quarantined files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graceful-recovery2-"));
    try {
      const stateDir = join(dir, ".rolebox", "state");
      mkdirSync(stateDir, { recursive: true });

      // Write a corrupt state file that will be quarantined
      writeFileSync(join(stateDir, "loops-bad.json"), "not-json-at-all{{{", "utf-8");

      const health = StartupChecker.checkAll(dir, stateDir);
      expect(health.healthy).toBe(false);
      expect(health.quarantined.length).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
