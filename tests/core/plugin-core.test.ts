import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PluginCore, DescriptiveCycleError } from "../../src/core/plugin-core.ts";
import { ServiceSupervisor } from "../../src/core/service-supervisor.ts";
import type { PluginService } from "../../src/core/service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import { fakeServiceName, fakeServiceNames } from "../helpers/service-names.ts";

// ── helpers ────────────────────────────────────────────────────────

function makeService(name: string, deps: string[] = []): PluginService {
  return {
    name: fakeServiceName(name),
    dependencies: fakeServiceNames(deps),
    init: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(() => Promise.resolve()),
  };
}

// The fixture needs the core's own event bus, which only the concrete
// PluginCore exposes (getBus(), src/core/plugin-core.ts:51) — PluginCoreLike
// deliberately omits it, exactly as src/core/composition.ts:132 relies on the
// concrete class when it builds the real context.
function makeContext(core: PluginCore): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp",
    directory: "/tmp",
    core,
    bus: core.getBus(),
    capabilities: opencodeCapabilities(),
  };
}

// ── tests ──────────────────────────────────────────────────────────

describe("PluginCore", () => {
  it("owns a ServiceSupervisor for supervised service restarts", () => {
    const core = new PluginCore();
    expect(core.getSupervisor()).toBeInstanceOf(ServiceSupervisor);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("restartService", () => {
    it("restarts the target service", async () => {
      const core = new PluginCore();
      const svc = makeService("alpha");
      core.registerService(svc);
      await core.init(makeContext(core));

      // Reset call counts from init
      (svc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

      await core.restartService(svc.name);

      expect(svc.dispose).toHaveBeenCalledTimes(1);
      expect(svc.init).toHaveBeenCalledTimes(1);
    });

    it("cascades restart to dependent services", async () => {
      const core = new PluginCore();
      const svcB = makeService("b", ["a"]);
      const svcA = makeService("a");
      core.registerService(svcA);
      core.registerService(svcB);
      await core.init(makeContext(core));

      // Reset call counts
      (svcA.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svcA.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svcB.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svcB.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

      // Restart A — B depends on A, so both should restart
      await core.restartService(svcA.name);

      // A is restarted
      expect(svcA.dispose).toHaveBeenCalledTimes(1);
      expect(svcA.init).toHaveBeenCalledTimes(1);

      // B is also restarted (dependent)
      expect(svcB.dispose).toHaveBeenCalledTimes(1);
      expect(svcB.init).toHaveBeenCalledTimes(1);

      // Two-phase restart: dependents dispose before their dependency, then
      // init runs in forward topological order.
      const aDisposeOrder = (svcA.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.invocationCallOrder[0];
      const bDisposeOrder = (svcB.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.invocationCallOrder[0];
      const aInitOrder = (svcA.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.invocationCallOrder[0];
      const bInitOrder = (svcB.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.invocationCallOrder[0];
      expect(bDisposeOrder).toBeLessThan(aDisposeOrder);
      expect(aDisposeOrder).toBeLessThan(aInitOrder);
      expect(aInitOrder).toBeLessThan(bInitOrder);
    });

    it("does not restart services that do not depend on the target", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      const svcC = makeService("c"); // independent
      core.registerService(svcA);
      core.registerService(svcC);
      await core.init(makeContext(core));

      (svcA.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svcA.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svcC.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svcC.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

      await core.restartService(svcA.name);

      // A restarted
      expect(svcA.dispose).toHaveBeenCalledTimes(1);
      expect(svcA.init).toHaveBeenCalledTimes(1);

      // C should NOT be restarted
      expect(svcC.dispose).not.toHaveBeenCalled();
      expect(svcC.init).not.toHaveBeenCalled();
    });

    it("handles missing service gracefully (no throw)", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      core.registerService(svcA);
      await core.init(makeContext(core));

      // Should not throw
      await core.restartService(fakeServiceName("nonexistent"));
      expect(svcA.dispose).not.toHaveBeenCalled();
    });

    it("catches dispose errors and continues restart", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      svcA.dispose = vi.fn(() => Promise.reject(new Error("dispose boom")));
      core.registerService(svcA);
      await core.init(makeContext(core));

      (svcA.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

      // Should not throw despite dispose failure
      await core.restartService(svcA.name);

      // Init should still be called after failed dispose
      expect(svcA.init).toHaveBeenCalledTimes(1);
    });

    it("is a no-op when core has no context (not yet initialized)", async () => {
      const core = new PluginCore();
      const svc = makeService("alpha");
      core.registerService(svc);

      // Not yet initialized — no ctx
      await core.restartService(svc.name);
      expect(svc.dispose).not.toHaveBeenCalled();
      expect(svc.init).not.toHaveBeenCalled();
    });

    it("propagates re-init errors instead of swallowing them", async () => {
      const core = new PluginCore();
      let initCalls = 0;
      const svcA = makeService("a");
      svcA.init = vi.fn(() => {
        initCalls++;
        // First call is from core.init() — succeeds
        // Second call is from restartService — fails
        if (initCalls >= 2) {
          return Promise.reject(new Error("init boom"));
        }
        return Promise.resolve();
      });
      core.registerService(svcA);
      await core.init(makeContext(core));

      (svcA.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

      // The re-init error should propagate and mark the service degraded.
      await expect(core.restartService(svcA.name)).rejects.toThrow("init boom");
      expect(core.isDegraded(svcA.name)).toBe(true);
    });

    it("clears a service's degraded flag after a successful restart", async () => {
      const core = new PluginCore();
      let attempts = 0;
      const svc = makeService("flaky");
      svc.init = vi.fn(async () => {
        attempts++;
        if (attempts === 1) throw new Error("first init fails");
      });
      core.registerService(svc);

      await core.init(makeContext(core));
      expect(core.isDegraded(svc.name)).toBe(true);

      await core.restartService(svc.name);
      expect(core.isDegraded(svc.name)).toBe(false);
      expect(svc.health).toBeUndefined();
    });

    it("refuses restartService after dispose", async () => {
      const core = new PluginCore();
      const svc = makeService("alpha");
      core.registerService(svc);
      await core.init(makeContext(core));
      await core.dispose();

      (svc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
      (svc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

      await core.restartService(svc.name);
      expect(svc.init).not.toHaveBeenCalled();
      expect(svc.dispose).not.toHaveBeenCalled();
    });

    it("serializes concurrent restart requests without interleaving phases", async () => {
      const core = new PluginCore();
      const events: string[] = [];
      const svc = makeService("alpha");
      svc.init = vi.fn(async () => {
        events.push("init");
      });
      svc.dispose = vi.fn(async () => {
        events.push("dispose");
      });
      core.registerService(svc);
      await core.init(makeContext(core));
      events.length = 0;

      await Promise.all([core.restartService(svc.name), core.restartService(svc.name)]);

      expect(events).toEqual(["dispose", "init", "dispose", "init"]);
    });

    it("waits for an in-flight restart before disposing", async () => {
      const core = new PluginCore();
      const events: string[] = [];
      let releaseInit!: () => void;
      const initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
      let initCalls = 0;
      const svc = makeService("alpha");
      svc.init = vi.fn(async () => {
        initCalls++;
        events.push(`init:${initCalls}`);
        if (initCalls === 2) await initGate;
      });
      svc.dispose = vi.fn(async () => {
        events.push("dispose");
      });
      core.registerService(svc);
      await core.init(makeContext(core));
      events.length = 0;

      const restart = core.restartService(svc.name);
      // Let the restart run its dispose await and enter the gated init.
      for (let i = 0; i < 10 && events.length < 2; i++) {
        await Promise.resolve();
      }
      expect(events).toEqual(["dispose", "init:2"]);

      const dispose = core.dispose();
      await Promise.resolve();
      // The restart is blocked in its init phase; dispose must not run yet.
      expect(events).toEqual(["dispose", "init:2"]);
      releaseInit();
      await Promise.all([restart, dispose]);
      expect(events).toEqual(["dispose", "init:2", "dispose"]);
    });
  });

  describe("init resilience", () => {
    it("rejects when a critical service fails to init", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      svcA.critical = true;
      svcA.init = vi.fn(() => Promise.reject(new Error("critical boom")));
      core.registerService(svcA);

      await expect(core.init(makeContext(core))).rejects.toThrow("critical boom");
    });

    it("disposes already initialized services in reverse order when a critical init fails", async () => {
      const core = new PluginCore();
      const disposed: string[] = [];
      const svcA = makeService("a");
      svcA.dispose = vi.fn(async () => { disposed.push("a"); });
      const svcB = makeService("b");
      svcB.dispose = vi.fn(async () => { disposed.push("b"); });
      const svcCritical = makeService("critical");
      svcCritical.critical = true;
      svcCritical.init = vi.fn(async () => { throw new Error("critical boom"); });
      core.registerService(svcA);
      core.registerService(svcB);
      core.registerService(svcCritical);

      await expect(core.init(makeContext(core))).rejects.toThrow("critical boom");
      expect(disposed).toEqual(["b", "a"]);

      // Follow-up dispose is a no-op instead of double-disposing.
      await core.dispose();
      expect(disposed).toEqual(["b", "a"]);
    });

    it("resolves when an optional (non-critical) service fails to init, marking it degraded", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      svcA.init = vi.fn(() => Promise.reject(new Error("optional boom")));
      core.registerService(svcA);

      await expect(core.init(makeContext(core))).resolves.toBeUndefined();
      expect(core.isDegraded(svcA.name)).toBe(true);
    });

    it("skips downstream services when their dependency is degraded", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      svcA.init = vi.fn(() => Promise.reject(new Error("optional boom")));
      const svcB = makeService("b", ["a"]);
      const bInit = vi.fn(() => Promise.resolve());
      svcB.init = bInit;
      core.registerService(svcA);
      core.registerService(svcB);

      await expect(core.init(makeContext(core))).resolves.toBeUndefined();
      expect(core.isDegraded(svcA.name)).toBe(true);
      expect(core.isDegraded(svcB.name)).toBe(true);
      expect(bInit).not.toHaveBeenCalled();
    });

    it("does not skip independent services when an unrelated service degrades", async () => {
      const core = new PluginCore();
      const svcA = makeService("a");
      svcA.init = vi.fn(() => Promise.reject(new Error("optional boom")));
      const svcC = makeService("c"); // independent
      const cInit = vi.fn(() => Promise.resolve());
      svcC.init = cInit;
      core.registerService(svcA);
      core.registerService(svcC);

      await expect(core.init(makeContext(core))).resolves.toBeUndefined();
      expect(core.isDegraded(svcA.name)).toBe(true);
      expect(core.isDegraded(svcC.name)).toBe(false);
      expect(cInit).toHaveBeenCalledTimes(1);
    });

    it("rejects a critical service even when an optional service degraded earlier", async () => {
      const core = new PluginCore();
      const svcOptional = makeService("optional");
      svcOptional.init = vi.fn(() => Promise.reject(new Error("optional boom")));
      const svcCritical = makeService("critical");
      svcCritical.critical = true;
      svcCritical.init = vi.fn(() => Promise.reject(new Error("critical boom")));
      core.registerService(svcOptional);
      core.registerService(svcCritical);

      await expect(core.init(makeContext(core))).rejects.toThrow("critical boom");
      expect(svcOptional.init).toHaveBeenCalledTimes(1);
      expect(svcOptional.dispose).toHaveBeenCalledTimes(1);
      expect(svcCritical.init).toHaveBeenCalledTimes(1);
    });
  });

  describe("topoSort", () => {
    it("throws a descriptive error on circular dependencies", async () => {
      const core = new PluginCore();
      // A depends on B, B depends on A — direct cycle
      const svcA = makeService("a", ["b"]);
      const svcB = makeService("b", ["a"]);
      core.registerService(svcA);
      core.registerService(svcB);

      try {
        await core.init(makeContext(core));
        // If we reach here, no error was thrown
        expect.unreachable("Expected topoSort to throw on circular dependency");
      } catch (err) {
        expect(err).toBeInstanceOf(DescriptiveCycleError);
        expect((err as DescriptiveCycleError).cycleMembers).toEqual(expect.arrayContaining(["a", "b"]));
        const msg = (err as Error).message;
        expect(msg).toContain("Circular dependency detected among services");
        expect(msg).toContain("a");
        expect(msg).toContain("b");
      }
    });

    it("throws on indirect circular dependency (A->B->C->A)", async () => {
      const core = new PluginCore();
      const svcA = makeService("a", ["b"]);
      const svcB = makeService("b", ["c"]);
      const svcC = makeService("c", ["a"]);
      core.registerService(svcA);
      core.registerService(svcB);
      core.registerService(svcC);

      try {
        await core.init(makeContext(core));
        expect.unreachable("Expected topoSort to throw on circular dependency");
      } catch (err) {
        expect(err).toBeInstanceOf(DescriptiveCycleError);
        expect((err as DescriptiveCycleError).cycleMembers).toEqual(expect.arrayContaining(["a", "b", "c"]));
        const msg = (err as Error).message;
        expect(msg).toContain("Circular dependency detected among services");
        expect(msg).toContain("a");
        expect(msg).toContain("b");
        expect(msg).toContain("c");
      }
    });

    it("does not break on a diamond dependency (non-circular)", async () => {
      const core = new PluginCore();
      // D depends on B and C; B and C depend on A — diamond, no cycle
      const svcA = makeService("a");
      const svcB = makeService("b", ["a"]);
      const svcC = makeService("c", ["a"]);
      const svcD = makeService("d", ["b", "c"]);
      core.registerService(svcA);
      core.registerService(svcB);
      core.registerService(svcC);
      core.registerService(svcD);

      await expect(core.init(makeContext(core))).resolves.toBeUndefined();
      expect(core.isDegraded(svcA.name)).toBe(false);
      expect(core.isDegraded(svcB.name)).toBe(false);
      expect(core.isDegraded(svcC.name)).toBe(false);
      expect(core.isDegraded(svcD.name)).toBe(false);
    });
  });
});
