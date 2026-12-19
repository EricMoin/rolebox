import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DispatchService } from "../../src/core/services/dispatch-service.ts";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { createMockClient } from "../dispatch/helpers.ts";
import { __resetForTest } from "../../src/logger.ts";
import { hookState } from "../../src/hooks/state.ts";
import { minimalCapabilities, opencodeCapabilities, piCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
// CanonicalToolContext fixture, shared with the tests/asset tool call sites
// (same convention as the ../dispatch/helpers.ts import above).
import { makeToolContext } from "../helpers/tool-context.ts";

// ── helpers ────────────────────────────────────────────────────────

function makeContext(overrides?: Partial<PluginContext>): PluginContext {
  const suffix = Math.random().toString(36).slice(2);
  return {
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp/dsp-test-" + suffix,
    directory: "/tmp/dsp-test-" + suffix,
    core: undefined as any,
    bus: undefined as any,
    ...overrides,
    // Required on PluginContext (src/core/context.ts:14,40), and restated after
    // the Partial<PluginContext> spread that would redeclare them as optional.
    session: overrides?.session ?? makeSessionClient(),
    capabilities: overrides?.capabilities ?? opencodeCapabilities(),
  };
}

// ── tests ──────────────────────────────────────────────────────────

describe("DispatchService", () => {
  beforeEach(() => {
    __resetForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    __resetForTest();
  });

  describe("degraded init", () => {
    it("sets degraded=true when hasSessionCreate=false and no sessionClient", async () => {
      const svc = new DispatchService();
      const ctx = makeContext({
        // A Pi-like host whose session-create capability is false must still
        // degrade DispatchService (gating remains keyed on the flag).
        capabilities: { ...piCapabilities(), hasSessionCreate: false },
      });
      await svc.init(ctx);

      expect(svc.isDegraded()).toBe(true);
      expect(svc.getDegradedDetail()).toContain("session create not supported");
    });

    it("getTools() returns stub tools when degraded", async () => {
      const svc = new DispatchService();
      const ctx = makeContext({
        capabilities: {
          hasSessionCreate: false,
          platformId: "pi",
        } as any,
      });
      await svc.init(ctx);

      const tools = svc.getTools();
      expect(tools.dispatch).toBeDefined();
      expect(tools.dispatch_output).toBeDefined();
      expect(tools.dispatch_cancel).toBeDefined();
      expect(tools.dispatch_metrics).toBeDefined();
      expect(tools.dispatch_status).toBeDefined();

      const result = await tools.dispatch.execute({}, makeToolContext());
      expect(result).toContain("not available");
    });

    it("health() reports degraded when degraded", async () => {
      const svc = new DispatchService();
      const ctx = makeContext({
        capabilities: { hasSessionCreate: false, platformId: "pi" } as any,
      });
      await svc.init(ctx);

      const h = svc.health();
      expect(h.status).toBe("degraded");
    });

    it("getDispatchManager() throws when degraded", async () => {
      const svc = new DispatchService();
      const ctx = makeContext({
        capabilities: { hasSessionCreate: false, platformId: "pi" } as any,
      });
      await svc.init(ctx);

      expect(() => svc.getDispatchManager()).toThrow("permanently degraded");
    });

    it("stub tools name the declared platform instead of a hard-coded host", async () => {
      const svc = new DispatchService();
      const ctx = makeContext({ capabilities: minimalCapabilities("test-host") });
      await svc.init(ctx);

      const result = await svc.getTools().dispatch.execute({}, makeToolContext());
      expect(result).toContain("test-host");
      expect(result).not.toContain("Pi");
      expect(result).not.toContain("opencode");
    });
  });

  describe("healthy init (injected sessionClient)", () => {
    it("getDispatchManager() returns a manager and health() reports healthy", async () => {
      const mockClient = createMockClient();
      const svc = new DispatchService({ sessionClient: mockClient });
      const ctx = makeContext();
      await svc.init(ctx);

      const mgr = svc.getDispatchManager();
      expect(mgr).toBeDefined();
      expect(mgr.constructor.name).toBe("DispatchManager");

      const h = svc.health();
      expect(h.status).toBe("healthy");
    });

    it("getTools() returns real dispatch tools when healthy", async () => {
      const mockClient = createMockClient();
      const svc = new DispatchService({ sessionClient: mockClient });
      const ctx = makeContext();
      await svc.init(ctx);

      const tools = svc.getTools() as Record<string, any>;

      // The five restored dispatch_* tools are present.
      for (const key of ["dispatch", "dispatch_output", "dispatch_status", "dispatch_cancel", "dispatch_metrics"]) {
        expect(tools[key]).toBeDefined();
      }

      // dispatch_metrics exec returns a metrics summary (does not need a task).
      const metricsResult = await tools.dispatch_metrics.execute({ format: "summary", export_path: undefined });
      expect(metricsResult).toContain("Dispatch Metrics");

      // dispatch_status with no tasks returns the "no tasks" summary, not an error.
      const statusResult = await tools.dispatch_status.execute(
        { task_id: undefined },
        { sessionID: "sess-healthy-test", messageID: "", agent: "", directory: ctx.directory, worktree: "", abort: new AbortController().signal, metadata: () => {}, ask: async () => {} },
      );
      expect(statusResult).toContain("Task Status");
    });
  });

  describe("subagent maps", () => {
    it("getResolvedSubagents and getSubagentModelKey return filled maps with roles", async () => {
      const mockClient = createMockClient();
      const svc = new DispatchService({ sessionClient: mockClient });
      const ctx = makeContext({
        resolvedRoles: [
          {
            id: "test-role",
            config: { model: "gpt-4" },
            prompt: "",
            skills: [],
            functions: [],
            references: [],
            subagents: [
              {
                id: "child-agent",
                config: {},
                prompt: "",
                skills: [],
                functions: [],
                references: [],
                subagents: [],
                parentId: "test-role",
                inheritedFrom: {},
              },
            ],
          },
        ] as any,
      });
      await svc.init(ctx);

      const resolved = svc.getResolvedSubagents();
      expect(resolved.has("child-agent")).toBe(true);
      expect(resolved.get("child-agent")!.parentFullId).toBe("test-role");

      const modelKeys = svc.getSubagentModelKey();
      expect(modelKeys.has("child-agent")).toBe(true);
    });
  });

  describe("health variations", () => {
    it("returns unhealthy when dispatchManager is undefined", async () => {
      // Access health() without calling init — manager is undefined
      const svc = new DispatchService();
      // Bypass degraded — reach the manager-not-initialized branch
      // We test this via reflection: health() checks !this.dispatchManager
      // The service starts without being initialized, so !dispatchManager is true
      // but degraded is also false, so we get "unhealthy"
      const h = svc.health();
      expect(h.status).toBe("unhealthy");
      expect(h.detail).toContain("DispatchManager not initialized");
    });
  });

  describe("flushPersistSync (exit path)", () => {
    it("does nothing before init even if a manager is cached", () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-flush-preinit-"));
      const cached = { flushPersistSync: vi.fn() };
      hookState.managerMap.set(dir, cached as any);
      const svc = new DispatchService();
      try {
        svc.flushPersistSync();
        expect(cached.flushPersistSync).not.toHaveBeenCalled();
        expect(svc.health()).toEqual({ status: "unhealthy", detail: "DispatchManager not initialized" });
      } finally {
        hookState.managerMap.delete(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("does nothing when degraded even if a manager is cached", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-flush-degraded-"));
      const svc = new DispatchService();
      try {
        await svc.init(makeContext({
          rawDirectory: dir,
          directory: dir,
          capabilities: { hasSessionCreate: false, platformId: "pi" } as any,
        }));
        expect(svc.isDegraded()).toBe(true);
        const cached = { flushPersistSync: vi.fn() };
        hookState.managerMap.set(dir, cached as any);

        svc.flushPersistSync();

        expect(cached.flushPersistSync).not.toHaveBeenCalled();
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(dir);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("delegates to the manager exactly once when healthy", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-flush-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      const mockManager = {
        dispose: vi.fn(async () => {}),
        updateDispatchConfigs: vi.fn(() => {}),
        isOperational: vi.fn(() => true),
        flushPersistSync: vi.fn(() => {}),
      };
      hookState.managerMap.set(ctx.rawDirectory, mockManager as any);
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        await svc.init(ctx);
        svc.flushPersistSync();
        expect(mockManager.flushPersistSync).toHaveBeenCalledTimes(1);
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("restart teardown", () => {
    it("dispose() evicts the cached manager so init() rebuilds a fresh one", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-restart-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        await svc.init(ctx);
        const maps = svc.getResolvedSubagents();
        const m1 = svc.getDispatchManager();
        expect((m1 as any).store.readOnly).toBe(false);

        await svc.dispose();
        expect(hookState.managerMap.has(ctx.rawDirectory)).toBe(false);

        await svc.init(ctx);
        const m2 = svc.getDispatchManager();
        expect(m2).not.toBe(m1);
        // Fresh store re-acquired the state lock (the old manager released it)
        expect((m2 as any).store.readOnly).toBe(false);
        // Map identity preserved for dispatch tool closures
        expect(svc.getResolvedSubagents()).toBe(maps);
        expect(svc.health().status).toBe("healthy");
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("dispose() disposes and evicts a cached injected manager", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-injected-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      const mockManager = {
        dispose: vi.fn(async () => {}),
        updateDispatchConfigs: vi.fn(() => {}),
        isOperational: vi.fn(() => true),
      };
      hookState.managerMap.set(ctx.rawDirectory, mockManager as any);
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        await svc.init(ctx);
        expect(svc.getDispatchManager()).toBe(mockManager as any);

        await svc.dispose();
        expect(mockManager.dispose).toHaveBeenCalledTimes(1);
        expect(hookState.managerMap.has(ctx.rawDirectory)).toBe(false);
      } finally {
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("health() reports unhealthy when the periodic pipeline has stopped", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-health-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        await svc.init(ctx);
        expect(svc.health().status).toBe("healthy");

        // Simulate a zombie: timers stopped but the manager is still cached
        svc.getDispatchManager().flushPersistSync();

        const h = svc.health();
        expect(h.status).toBe("unhealthy");
        expect(h.detail).toContain("periodic pipeline");
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("health() is config-aware: a configured budget limit with a disarmed sampler is unhealthy", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-health-budget-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      // Pre-seed the cache so init() reuses a manager with a budget limit set.
      const manager = new DispatchManager(createMockClient(), { maxCostPerRequest: 1 });
      manager.setStoreDirectory(dir);
      hookState.managerMap.set(ctx.rawDirectory, manager);
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        await svc.init(ctx);
        // Configured limit + armed sampler → healthy.
        expect(svc.health().status).toBe("healthy");

        // Disarm ONLY the budget sampler — the outbox sweeper keeps running.
        expect(manager.isBudgetSamplerArmed()).toBe(true);
        manager.stopBudgetSampler();
        expect(manager.isBudgetSamplerArmed()).toBe(false);
        expect(manager.sweeperTimer).toBeDefined();

        const h = svc.health();
        expect(h.status).toBe("unhealthy");
        expect(h.detail).toContain("periodic pipeline");
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("health() stays healthy with no budget limits configured (sampler legitimately absent)", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-health-nobudget-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        await svc.init(ctx);
        const manager = svc.getDispatchManager();
        expect(manager.isBudgetSamplerArmed()).toBe(false);
        expect(manager.isOperational()).toBe(true);
        expect(svc.health().status).toBe("healthy");
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("recover() failure does not latch — a later successful recover reports healthy", async () => {
      const dir = mkdtempSync(join(tmpdir(), "dsp-recover-"));
      const ctx = makeContext({ rawDirectory: dir, directory: dir });
      const svc = new DispatchService({ sessionClient: createMockClient() });

      try {
        // A regular FILE where the state directory belongs makes
        // TaskStateStore.tryLock() fail (ENOTDIR) → createDispatchManager
        // returns recoverError instead of throwing.
        writeFileSync(join(dir, ".rolebox"), "not a directory", "utf-8");

        await svc.init(ctx);
        expect(svc.health().status).toBe("degraded");
        expect(svc.health().detail).toContain("recover() failed");

        rmSync(join(dir, ".rolebox"), { force: true });
        await svc.dispose();

        await svc.init(ctx);
        expect(svc.health().status).toBe("healthy");
      } finally {
        await svc.dispose();
        hookState.managerMap.delete(ctx.rawDirectory);
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});


describe("DispatchService lifecycle transitions (P2-14)", () => {
  it("healthy -> degraded re-init releases the old manager and resets state", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-transition-"));
    const healthyCtx = makeContext({ rawDirectory: dir, directory: dir });
    const degradedCtx = makeContext({
      rawDirectory: dir,
      directory: dir,
      capabilities: { hasSessionCreate: false, platformId: "pi" } as any,
    });
    const svc = new DispatchService();
    try {
      await svc.init(healthyCtx);
      const first = svc.getDispatchManager();
      const disposeSpy = vi.spyOn(first, "dispose");
      expect(hookState.managerMap.get(dir)).toBe(first);

      await svc.init(degradedCtx);
      expect(disposeSpy).toHaveBeenCalledTimes(1);
      expect(hookState.managerMap.has(dir)).toBe(false);
      expect(svc.isDegraded()).toBe(true);
      expect(svc.health().status).toBe("degraded");
      expect(svc.getResolvedSubagents().size).toBe(0);

      await svc.init(healthyCtx);
      expect(svc.isDegraded()).toBe(false);
      expect(svc.health().status).toBe("healthy");
      expect(svc.getDispatchManager()).not.toBe(first);
    } finally {
      await svc.dispose();
      hookState.managerMap.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("degrades -> healthy re-init clears the previous degraded verdict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-recovery-"));
    const degradedCtx = makeContext({
      rawDirectory: dir,
      directory: dir,
      capabilities: { hasSessionCreate: false, platformId: "pi" } as any,
    });
    const healthyCtx = makeContext({ rawDirectory: dir, directory: dir });
    const svc = new DispatchService();
    try {
      await svc.init(degradedCtx);
      expect(svc.isDegraded()).toBe(true);

      await svc.init(healthyCtx);
      expect(svc.isDegraded()).toBe(false);
      expect(svc.health().status).toBe("healthy");
      expect(svc.getDispatchManager()).toBeDefined();
    } finally {
      await svc.dispose();
      hookState.managerMap.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores the cached manager's recover-failed verdict on cache reuse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-recover-reuse-"));
    // A regular file where the state directory belongs makes recover() fail.
    writeFileSync(join(dir, ".rolebox"), "not a directory", "utf-8");
    const ctx = makeContext({ rawDirectory: dir, directory: dir });
    const svc1 = new DispatchService();
    const svc2 = new DispatchService();
    try {
      await svc1.init(ctx);
      expect(svc1.health().status).toBe("degraded");
      expect(hookState.managerMap.has(dir)).toBe(true);

      await svc2.init(ctx);
      expect(svc2.health().status).toBe("degraded");
      expect(svc2.health().detail).toContain("recover() failed");
    } finally {
      await svc2.dispose();
      hookState.managerMap.delete(dir);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dispose resets the degraded flag so health reports uninitialized", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dsp-dispose-degraded-"));
    const svc = new DispatchService();
    try {
      await svc.init(makeContext({
        rawDirectory: dir,
        directory: dir,
        capabilities: { hasSessionCreate: false, platformId: "pi" } as any,
      }));
      expect(svc.isDegraded()).toBe(true);
      await svc.dispose();
      expect(svc.isDegraded()).toBe(false);
      expect(svc.health()).toEqual({ status: "unhealthy", detail: "DispatchManager not initialized" });
      expect(svc.getTools()).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
