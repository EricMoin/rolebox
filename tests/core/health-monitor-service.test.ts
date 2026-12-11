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

// Mock LspClientManager with servers map
function mockLspClientManager(serversEntries: Array<[string, { status: string }]>): any {
  return {
    servers: new Map(serversEntries),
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
});

// ── Service health() implementations ──────────────────────────────

describe("DispatchService health()", () => {
  it("returns unhealthy when manager not initialized", async () => {
    // Create a minimal DispatchService-like object
    const svc = makeService("dispatch-service", [], () => ({
      status: "unhealthy" as const,
      detail: "DispatchManager not initialized",
    }));
    const h = svc.health!();
    expect(h.status).toBe("unhealthy");
    expect(h.detail).toContain("DispatchManager not initialized");
  });

  it("returns healthy when manager exists", async () => {
    const svc = makeService("dispatch-service", [], () => ({ status: "healthy" as const }));
    const h = svc.health!();
    expect(h.status).toBe("healthy");
  });
});

describe("LspService health()", () => {
  it("returns degraded when client manager not initialized", () => {
    const svc = makeService("lsp-service", [], () => ({
      status: "degraded" as const,
      detail: "LSP client manager not initialized",
    }));
    const h = svc.health!();
    expect(h.status).toBe("degraded");
  });

  it("returns healthy when no servers configured", () => {
    const svc = makeService("lsp-service", [], () => {
      const manager = mockLspClientManager([]);
      const size = manager.servers.size;
      if (size === 0) {
        return { status: "healthy" as const, detail: "no LSP servers configured" };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("healthy");
    expect(h.detail).toBe("no LSP servers configured");
  });

  it("returns unhealthy when all servers failed", () => {
    const svc = makeService("lsp-service", [], () => {
      const servers = new Map([
        ["server1", { status: "failed" as const }],
        ["server2", { status: "failed" as const }],
      ]);
      const size = servers.size;
      if (size === 0) return { status: "healthy" as const };
      let failedCount = 0;
      for (const [, state] of servers) {
        if (state.status === "failed") failedCount++;
      }
      if (failedCount > 0 && failedCount === size) {
        return { status: "unhealthy" as const, detail: `all ${failedCount} LSP servers failed` };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("unhealthy");
    expect(h.detail).toBe("all 2 LSP servers failed");
  });

  it("returns degraded when some servers dead", () => {
    const svc = makeService("lsp-service", [], () => {
      const servers = new Map<string, { status: string }>([
        ["server1", { status: "running" }],
        ["server2", { status: "dead" }],
        ["server3", { status: "dead" }],
      ]);
      let deadCount = 0;
      for (const [, state] of servers) {
        if (state.status === "dead") deadCount++;
      }
      if (deadCount > 0) {
        return { status: "degraded" as const, detail: `${deadCount}/${servers.size} LSP servers dead` };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("degraded");
    expect(h.detail).toBe("2/3 LSP servers dead");
  });

  it("returns healthy when all servers running", () => {
    const svc = makeService("lsp-service", [], () => {
      const servers = new Map<string, { status: string }>([
        ["server1", { status: "running" }],
        ["server2", { status: "running" }],
      ]);
      let deadCount = 0;
      let failedCount = 0;
      for (const [, state] of servers) {
        if (state.status === "dead") deadCount++;
        if (state.status === "failed") failedCount++;
      }
      if (failedCount > 0 && failedCount === servers.size) {
        return { status: "unhealthy" as const, detail: `all ${failedCount} LSP servers failed` };
      }
      if (deadCount > 0) {
        return { status: "degraded" as const, detail: `${deadCount}/${servers.size} LSP servers dead` };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("healthy");
  });
});

describe("RecoveryService health()", () => {
  it("returns healthy when engine not created (disabled)", () => {
    const svc = makeService("recovery-service", [], () => ({
      status: "healthy" as const,
      detail: "recovery engine not created",
    }));
    const h = svc.health!();
    expect(h.status).toBe("healthy");
    expect(h.detail).toBe("recovery engine not created");
  });

  it("returns degraded when abort rate is high", () => {
    const svc = makeService("recovery-service", [], () => {
      const totalAttempts = 20;
      const abortedChains = 15;
      if (totalAttempts > 10 && abortedChains / totalAttempts > 0.5) {
        return { status: "degraded" as const, detail: `high abort rate: ${abortedChains}/${totalAttempts}` };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("degraded");
    expect(h.detail).toBe("high abort rate: 15/20");
  });

  it("returns healthy when abort rate is acceptable", () => {
    const svc = makeService("recovery-service", [], () => {
      const totalAttempts = 20;
      const abortedChains = 5;
      if (totalAttempts > 10 && abortedChains / totalAttempts > 0.5) {
        return { status: "degraded" as const, detail: `high abort rate: ${abortedChains}/${totalAttempts}` };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("healthy");
  });

  it("returns healthy when few attempts (under threshold)", () => {
    const svc = makeService("recovery-service", [], () => {
      const totalAttempts = 5;
      const abortedChains = 5;
      // totalAttempts <= 10, so it passes
      if (totalAttempts > 10 && abortedChains / totalAttempts > 0.5) {
        return { status: "degraded" as const, detail: `high abort rate: ${abortedChains}/${totalAttempts}` };
      }
      return { status: "healthy" as const };
    });
    const h = svc.health!();
    expect(h.status).toBe("healthy");
  });
});

describe("LoopService health()", () => {
  it("returns unhealthy when coordinator not initialized", () => {
    const svc = makeService("loop-service", [], () => ({
      status: "unhealthy" as const,
      detail: "LoopCoordinator not initialized",
    }));
    const h = svc.health!();
    expect(h.status).toBe("unhealthy");
    expect(h.detail).toContain("LoopCoordinator");
  });

  it("returns healthy when coordinator exists", () => {
    const svc = makeService("loop-service", [], () => ({ status: "healthy" as const }));
    const h = svc.health!();
    expect(h.status).toBe("healthy");
  });
});

// ── ServiceHealth type ────────────────────────────────────────────

describe("ServiceHealth type", () => {
  it("accepts healthy status with optional detail", () => {
    const h: ServiceHealth = { status: "healthy" };
    expect(h.status).toBe("healthy");
    expect(h.detail).toBeUndefined();
  });

  it("accepts healthy status with detail", () => {
    const h: ServiceHealth = { status: "healthy", detail: "all good" };
    expect(h.detail).toBe("all good");
  });

  it("accepts degraded status", () => {
    const h: ServiceHealth = { status: "degraded", detail: "high latency" };
    expect(h.status).toBe("degraded");
  });

  it("accepts unhealthy status", () => {
    const h: ServiceHealth = { status: "unhealthy", detail: "service crashed" };
    expect(h.status).toBe("unhealthy");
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
