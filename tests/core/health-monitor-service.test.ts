import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { PluginCore } from "../../src/core/plugin-core.ts";
import type { PluginService, ServiceHealth } from "../../src/core/service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { HealthMonitorService } from "../../src/core/services/health-monitor-service.ts";
import { ServiceSupervisor, type ServiceRestartState } from "../../src/core/service-supervisor.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import { fakeServiceName, fakeServiceNames } from "../helpers/service-names.ts";
import { __resetForTest } from "../../src/logger.ts";

// ── helpers ────────────────────────────────────────────────────────

function makeService(name: string, deps: string[] = [], healthFn?: () => ServiceHealth): PluginService {
  return {
    name: fakeServiceName(name),
    dependencies: fakeServiceNames(deps),
    init: vi.fn(() => Promise.resolve()),
    dispose: vi.fn(() => Promise.resolve()),
    ...(healthFn ? { health: healthFn } : {}),
  };
}

// Only the concrete PluginCore exposes getBus() (src/core/plugin-core.ts:51);
// PluginCoreLike deliberately omits it, as src/core/composition.ts:132 assumes
// when it builds the real context from a concrete core.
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

// ── HealthMonitorService ───────────────────────────────────────────

describe("HealthMonitorService", () => {
  let originalEnv: Record<string, string | undefined>;

  beforeEach(() => {
    __resetForTest();
    originalEnv = { ...process.env };
    // Default: enable health check with fast interval for tests
    process.env.ROLEBOX_HEALTH_CHECK_INTERVAL_MS = "100";
  });

  afterEach(() => {
    // Restore original env vars
    for (const key of Object.keys(originalEnv)) {
      if (process.env[key] !== originalEnv[key]) {
        if (originalEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalEnv[key];
        }
      }
    }
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) {
        delete process.env[key];
      }
    }
    vi.restoreAllMocks();
    __resetForTest();
  });

  // ── init / dispose ─────────────────────────────────────────────

  it("starts timer on init when enabled", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    core.registerService(monitor);
    await core.init(makeContext(core));

    const h = monitor.health!();
    expect(h.status).toBe("healthy");
    await core.dispose();
  });

  it("is disabled when ROLEBOX_HEALTH_CHECK=false", async () => {
    process.env.ROLEBOX_HEALTH_CHECK = "false";
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    core.registerService(monitor);
    await core.init(makeContext(core));

    const h = monitor.health!();
    expect(h.status).toBe("healthy");
    expect(h.detail).toBe("disabled");
    await core.dispose();
  });

  it("is disabled when ROLEBOX_HEALTH_CHECK=0", async () => {
    process.env.ROLEBOX_HEALTH_CHECK = "0";
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    core.registerService(monitor);
    await core.init(makeContext(core));

    const h = monitor.health!();
    expect(h.status).toBe("healthy");
    expect(h.detail).toBe("disabled");
    await core.dispose();
  });

  it("uses custom interval from env var", async () => {
    process.env.ROLEBOX_HEALTH_CHECK_INTERVAL_MS = "500";
    delete process.env.ROLEBOX_HEALTH_CHECK;

    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    core.registerService(monitor);
    await core.init(makeContext(core));

    const h = monitor.health!();
    expect(h.status).toBe("healthy");
    await core.dispose();
  });

  it("clears interval on dispose", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    core.registerService(monitor);
    await core.init(makeContext(core));

    await core.dispose();

    const h = monitor.health!();
    expect(h.status).toBe("degraded");
    expect(h.detail).toBe("timer not running");
  });

  it("returns degraded when timer is not running", async () => {
    const monitor = new HealthMonitorService();
    const h = monitor.health!();
    expect(h.status).toBe("degraded");
    expect(h.detail).toBe("timer not running");
  });

  // ── health() polling ────────────────────────────────────────────

  it("calls health() on services that define it", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();

    // Track call count manually
    let healthCallCount = 0;
    const healthySvc = makeService("healthy-svc", [], () => {
      healthCallCount++;
      return { status: "healthy" as const };
    });

    core.registerService(healthySvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    await expect.poll(() => healthCallCount, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    await core.dispose();
  });

  it("does not call health() on services without it", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const noHealthSvc = makeService("no-health-svc");
    const sentinelHealth = vi.fn(() => ({ status: "healthy" as const }));
    const sentinelSvc = makeService("sentinel-svc", [], sentinelHealth);
    core.registerService(noHealthSvc);
    core.registerService(sentinelSvc);
    core.registerService(monitor);
    const noHealthInit = noHealthSvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>;
    const getSupervisor = vi.spyOn(core, "getSupervisor");
    await core.init(makeContext(core));
    const startupInitCalls = noHealthInit.mock.calls.length;

    await expect.poll(() => sentinelHealth.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    expect(noHealthInit.mock.calls.length).toBe(startupInitCalls);
    expect(noHealthSvc.dispose).not.toHaveBeenCalled();
    expect(getSupervisor).not.toHaveBeenCalled();
    expect(monitor.health!().status).toBe("healthy");

    await core.dispose();
  });

  it("skips self during health check to avoid recursive restart", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const sentinelHealth = vi.fn(() => ({ status: "healthy" as const }));
    const sentinelSvc = makeService("sentinel-svc", [], sentinelHealth);
    // Monitor is registered before the sentinel so the sentinel being checked
    // proves the monitor's own entry was already visited (and skipped).
    core.registerService(monitor);
    core.registerService(sentinelSvc);
    await core.init(makeContext(core));
    expect(monitor.health!().status).toBe("healthy");
    const selfHealth = vi.spyOn(monitor, "health");
    const restartService = vi.spyOn(core, "restartService");

    await expect.poll(() => sentinelHealth.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    expect(selfHealth).not.toHaveBeenCalled();
    expect(restartService).not.toHaveBeenCalled();
    await core.dispose();
  });

  // ── restart unhealthy services ────────────────────────────────

  it("restarts unhealthy services via core.restartService", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const unhealthySvc = makeService("unhealthy-svc", [], () => ({ status: "unhealthy" as const, detail: "test failure" }));

    core.registerService(unhealthySvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Clear init call counts from the init phase
    const init = unhealthySvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>;
    init.mockClear();
    (unhealthySvc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    await expect.poll(() => init.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    // The service should have been disposed and re-initialized
    expect(unhealthySvc.dispose).toHaveBeenCalled();

    await core.dispose();
  });

  it("does not restart healthy services", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const health = vi.fn(() => ({ status: "healthy" as const }));
    const healthySvc = makeService("healthy-svc", [], health);

    core.registerService(healthySvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Clear init call counts
    const init = healthySvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>;
    init.mockClear();
    (healthySvc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    await expect.poll(() => health.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    // Healthy service should NOT have been restarted
    expect(healthySvc.dispose).not.toHaveBeenCalled();
    expect(init).not.toHaveBeenCalled();

    await core.dispose();
  });

  it("does not restart degraded services (only unhealthy)", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const health = vi.fn(() => ({ status: "degraded" as const, detail: "running low on memory" }));
    const degradedSvc = makeService("degraded-svc", [], health);

    core.registerService(degradedSvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Clear init call counts
    const init = degradedSvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>;
    init.mockClear();
    (degradedSvc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    await expect.poll(() => health.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    // Degraded service should NOT have been restarted
    expect(degradedSvc.dispose).not.toHaveBeenCalled();
    expect(init).not.toHaveBeenCalled();

    await core.dispose();
  });

  it("handles health() that throws", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const throwingSvc = makeService("throwing-svc", [], () => {
      throw new Error("panic");
    });

    core.registerService(throwingSvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Clear init call counts
    const init = throwingSvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>;
    init.mockClear();
    (throwingSvc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    await expect.poll(() => init.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    // The service should have been restarted since throwing is treated as unhealthy
    expect(throwingSvc.dispose).toHaveBeenCalled();

    await core.dispose();
  });

  // ── supervisor delegation ─────────────────────────────────────

  it("skips restart when supervisor is in backoff", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();

    // Arrange: mock supervisor that simulates backoff state
    const backoffState: ServiceRestartState = {
      attempts: 1,
      status: "backoff",
      firstAttemptTime: Date.now() - 5_000,
      lastAttemptTime: Date.now() - 5_000,
      backoffUntil: Date.now() + 60_000,
    };
    const mockTryRestart = vi.fn(() => Promise.resolve());
    const mockGetStatus = vi.fn((): ServiceRestartState => backoffState);
    core.getSupervisor = vi.fn(() => {
      const supervisor = new ServiceSupervisor(core);
      supervisor.tryRestart = mockTryRestart;
      supervisor.getStatus = mockGetStatus;
      return supervisor;
    });

    const unhealthySvc = makeService("unhealthy-svc", [], () => ({ status: "unhealthy" as const, detail: "down" }));

    core.registerService(unhealthySvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Clear init call counts from init phase
    (unhealthySvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
    (unhealthySvc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    await expect.poll(() => mockTryRestart.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    // Supervisor was consulted
    expect(mockTryRestart).toHaveBeenCalledWith("unhealthy-svc");

    // But since supervisor is in backoff, core.restartService is NOT called,
    // so dispose/init should NOT have been called
    expect(unhealthySvc.dispose).not.toHaveBeenCalled();
    expect(unhealthySvc.init).not.toHaveBeenCalled();

    await core.dispose();
  });

  it("emits permanently_degraded event when supervisor budget exhausted", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();

    // Arrange: mock supervisor that reports permanently_degraded after tryRestart
    const mutableState: ServiceRestartState = {
      attempts: 0,
      status: "ok",
      firstAttemptTime: 0,
      lastAttemptTime: 0,
      backoffUntil: 0,
    };
    const mockTryRestart = vi.fn(async () => {
      mutableState.status = "permanently_degraded";
      mutableState.attempts = 3;
    });
    const mockGetStatus = vi.fn((): ServiceRestartState => mutableState);
    core.getSupervisor = vi.fn(() => {
      const supervisor = new ServiceSupervisor(core);
      supervisor.tryRestart = mockTryRestart;
      supervisor.getStatus = mockGetStatus;
      return supervisor;
    });

    // Listen for the degraded event
    const degradedEvents: Array<{ name: string; diagnostics?: string }> = [];
    core.getBus().on("service.permanently_degraded", (payload: any) => {
      degradedEvents.push(payload);
    });

    const unhealthySvc = makeService("unhealthy-svc", [], () => ({ status: "unhealthy" as const, detail: "crashed" }));

    core.registerService(unhealthySvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    await expect.poll(() => degradedEvents.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    expect(mockTryRestart).toHaveBeenCalledWith("unhealthy-svc");
    const ev = degradedEvents[0];
    expect(ev.name).toBe("unhealthy-svc");
    expect(ev.diagnostics).toBe("crashed");

    await core.dispose();
  });

  it("catches supervisor errors and continues polling", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();

    // Arrange: mock supervisor that throws on tryRestart
    const mockTryRestart = vi.fn(() => Promise.reject(new Error("supervisor panic")));
    const mockGetStatus = vi.fn((): ServiceRestartState => ({
      attempts: 0,
      status: "ok",
      firstAttemptTime: 0,
      lastAttemptTime: 0,
      backoffUntil: 0,
    }));
    core.getSupervisor = vi.fn(() => {
      const supervisor = new ServiceSupervisor(core);
      supervisor.tryRestart = mockTryRestart;
      supervisor.getStatus = mockGetStatus;
      return supervisor;
    });

    // Track health check calls via a counter on a second service
    let healthyCallCount = 0;
    const healthySvc = makeService("healthy-svc", [], () => {
      healthyCallCount++;
      return { status: "healthy" as const };
    });
    const unhealthySvc = makeService("unhealthy-svc", [], () => ({ status: "unhealthy" as const, detail: "down" }));

    core.registerService(healthySvc);
    core.registerService(unhealthySvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Clear init call counts
    (unhealthySvc.init as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();
    (unhealthySvc.dispose as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockClear();

    await expect.poll(() => mockTryRestart.mock.calls.length, { timeout: 2_000, interval: 10 }).toBeGreaterThanOrEqual(1);

    // The supervisor throw should not crash the monitor -
    // healthy service continues to be checked, and supervisor was consulted
    expect(healthyCallCount).toBeGreaterThanOrEqual(1);
    expect(mockTryRestart).toHaveBeenCalledWith("unhealthy-svc");

    await core.dispose();
  });

  // ── P2-8: timer lifecycle, reentrancy, degraded-host monitoring ──

  it("repeated init clears the previous interval instead of leaking timers", async () => {
    vi.useFakeTimers();
    process.env.ROLEBOX_HEALTH_CHECK_INTERVAL_MS = "100";
    try {
      const core = new PluginCore();
      const monitor = new HealthMonitorService();
      let healthCalls = 0;
      const probe = makeService("probe", [], () => {
        healthCalls++;
        return { status: "healthy" as const };
      });
      core.registerService(probe);
      core.registerService(monitor);
      const ctx = makeContext(core);

      await monitor.init(ctx);
      await monitor.init(ctx);
      await vi.advanceTimersByTimeAsync(100);
      expect(healthCalls).toBe(1);

      await monitor.dispose();
      await vi.advanceTimersByTimeAsync(300);
      expect(healthCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes check passes so a slow restart is not entered concurrently", async () => {
    vi.useFakeTimers();
    process.env.ROLEBOX_HEALTH_CHECK_INTERVAL_MS = "100";
    try {
      const core = new PluginCore();
      const monitor = new HealthMonitorService();
      let releaseRestart!: () => void;
      const restartGate = new Promise<void>((resolve) => { releaseRestart = resolve; });
      const tryRestart = vi.fn(async () => {
        await restartGate;
      });
      core.getSupervisor = vi.fn(() => ({
        tryRestart,
        getStatus: () => ({
          attempts: 0,
          status: "ok" as const,
          firstAttemptTime: 0,
          lastAttemptTime: 0,
          backoffUntil: 0,
        }),
      }) as unknown as ServiceSupervisor);

      const unhealthy = makeService("unhealthy", [], () => ({ status: "unhealthy" as const, detail: "down" }));
      core.registerService(unhealthy);
      core.registerService(monitor);
      const ctx = makeContext(core);

      await monitor.init(ctx);
      await vi.advanceTimersByTimeAsync(100);
      expect(tryRestart).toHaveBeenCalledTimes(1);

      // Several more intervals elapse while the first restart is still running.
      await vi.advanceTimersByTimeAsync(500);
      expect(tryRestart).toHaveBeenCalledTimes(1);

      releaseRestart();
      await vi.advanceTimersByTimeAsync(0);
      await monitor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-init resets a previously disabled generation", async () => {
    const core = new PluginCore();
    const monitor = new HealthMonitorService();
    const ctx = makeContext(core);

    process.env.ROLEBOX_HEALTH_CHECK = "false";
    await monitor.init(ctx);
    expect(monitor.health()).toEqual({ status: "healthy", detail: "disabled" });

    delete process.env.ROLEBOX_HEALTH_CHECK;
    await monitor.init(ctx);
    expect(monitor.health()).toEqual({ status: "healthy" });
    await monitor.dispose();
  });

  it("starts monitoring even when hook-service failed to initialize", async () => {
    const core = new PluginCore();
    const hookSvc = makeService("hook-service");
    hookSvc.init = vi.fn(() => Promise.reject(new Error("hook init failed")));
    const monitor = new HealthMonitorService();
    core.registerService(hookSvc);
    core.registerService(monitor);

    await core.init(makeContext(core));

    expect(core.isDegraded(hookSvc.name)).toBe(true);
    expect(monitor.health()).toEqual({ status: "healthy" });
    await core.dispose();
  });
});

// ── Integration with PluginCore ──────────────────────────────────

describe("HealthMonitorService integration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("initializes in correct order (last after hook-service)", async () => {
    const core = new PluginCore();
    const initOrder: string[] = [];

    const svcA = makeService("a", []);
    const origInitA = svcA.init;
    svcA.init = vi.fn(async (ctx: PluginContext) => {
      initOrder.push("a");
      return origInitA.call(svcA, ctx);
    });

    const svcB = makeService("b", ["a"]);
    const origInitB = svcB.init;
    svcB.init = vi.fn(async (ctx: PluginContext) => {
      initOrder.push("b");
      return origInitB.call(svcB, ctx);
    });

    const hookSvc = makeService("hook-service", ["b"]);
    const origInitH = hookSvc.init;
    hookSvc.init = vi.fn(async (ctx: PluginContext) => {
      initOrder.push("hook-service");
      return origInitH.call(hookSvc, ctx);
    });

    const monitor = new HealthMonitorService();
    const origMonitorInit = monitor.init.bind(monitor);
    monitor.init = vi.fn(async (ctx: PluginContext) => {
      initOrder.push("health-monitor-service");
      return origMonitorInit(ctx);
    });

    core.registerService(svcA);
    core.registerService(svcB);
    core.registerService(hookSvc);
    core.registerService(monitor);
    await core.init(makeContext(core));

    // Monitor should come last due to its dependency on hook-service
    expect(initOrder).toEqual(["a", "b", "hook-service", "health-monitor-service"]);
    await core.dispose();
  });
});
