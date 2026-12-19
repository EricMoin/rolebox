/**
 * Pi degradation tests — DispatchService and LoopService graceful degradation.
 *
 * Verifies that when a Pi-like host has hasSessionCreate=false:
 *   - DispatchService.init() resolves and marks itself degraded
 *   - DispatchService provides stub tools with clear "not available" messages
 *   - LoopService.init() resolves and marks itself degraded
 *   - Stub dispatch tools return the platform-specific "not available" message
 *   - Healthy capabilities (including an injected session client) do not degrade
 *   - Degraded service disposal is idempotent and leaves no shared caches
 *
 * @module
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DispatchService } from "../../../../src/core/services/dispatch-service.ts";
import { LoopService } from "../../../../src/core/services/loop-service.ts";
import { EventBus } from "../../../../src/core/event-bus.ts";
import { minimalCapabilities, opencodeCapabilities, piCapabilities, sessionCreateUnavailableMessage, type PlatformCapabilities } from "../../../../src/platform/capabilities.ts";
import type { PluginCoreLike } from "../../../../src/core/service.ts";
import { SERVICE_NAMES, type ServiceName } from "../../../../src/core/service-names.ts";
import { hookState } from "../../../../src/hooks/state.ts";
import type { CanonicalToolContext } from "../../../../src/platform/types.ts";

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Create a minimal PluginCore-like container for service lookups.
 * Returns both the miniCore object and the service map for registering services.
 */
function createMiniCore(): {
  core: PluginCoreLike;
  serviceMap: Map<ServiceName, any>;
} {
  const serviceMap = new Map<ServiceName, any>();
  const core: PluginCoreLike = {
    getService: <T>(name: ServiceName): T | undefined => serviceMap.get(name) as T | undefined,
    getServices: () => serviceMap,
    isDegraded: (_name: ServiceName) => false,
    restartService: async (_name: ServiceName) => {},
  };
  return { core, serviceMap };
}

/**
 * Create a minimal ISessionClient mock for tests that need session to proceed.
 * Only implements the methods strictly required by DispatchManager construction.
 */
function createMockSessionClient() {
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

/**
 * Create a minimal PluginContext for testing service initialization.
 * The `client` field is unused when services degrade, so undefined is safe.
 */
function createServiceCtx(
  core: PluginCoreLike,
  capabilities: ReturnType<typeof piCapabilities>,
  resolvedRoles?: any[],
) {
  const bus = new EventBus();
  const dir = tempDir;
  return {
    client: undefined as any,
    session: undefined as any,
    resolvedRoles: resolvedRoles ?? [],
    roleFunctionsMap: new Map(),
    rawDirectory: dir,
    directory: dir,
    core,
    bus,
    capabilities,
  };
}

/** Minimal host context for invoking a degraded stub tool. */
function stubToolContext(): CanonicalToolContext {
  return {
    sessionID: "test",
    messageID: "",
    agent: "test",
    directory: tempDir,
    worktree: tempDir,
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

/**
 * Pi with session creation disabled. The real `piCapabilities()` now reports
 * `hasSessionCreate: true` (PiProcessSessionAdapter creates child sessions),
 * so degradation tests for the no-create path use this explicit variant to
 * keep testing DispatchService/LoopService gating on the capability flag.
 */
function piWithoutSessionCreate(): PlatformCapabilities {
  return { ...piCapabilities(), hasSessionCreate: false };
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "pi-degradation-"));
});

afterEach(() => {
  hookState.managerMap.delete(tempDir);
  hookState.loopManagerMap.delete(tempDir);
  hookState.loopStoreMap.delete(tempDir);
  rmSync(tempDir, { recursive: true, force: true });
});

// ── Tests ───────────────────────────────────────────────────────────────────

describe("DispatchService — Pi graceful degradation", () => {
  it("init() with hasSessionCreate=false resolves and marks itself degraded", async () => {
    const { core, serviceMap } = createMiniCore();
    const svc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, svc);
    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await expect(svc.init(ctx)).resolves.toBeUndefined();

    expect(svc.isDegraded()).toBe(true);
    expect(svc.health().status).toBe("degraded");
  });

  it("health() detail names the degraded platform", async () => {
    const { core, serviceMap } = createMiniCore();
    const svc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, svc);
    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await svc.init(ctx);
    const health = svc.health();

    expect(health.status).toBe("degraded");
    expect(health.detail).toContain("pi");
  });

  it("getDispatchManager() throws when degraded", async () => {
    const { core, serviceMap } = createMiniCore();
    const svc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, svc);
    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await svc.init(ctx);

    expect(() => svc.getDispatchManager()).toThrow("permanently degraded");
  });

  it.each([
    "dispatch",
    "dispatch_output",
    "dispatch_cancel",
    "dispatch_metrics",
    "dispatch_status",
  ] as const)("stub %s tool returns the not-available message", async (toolName) => {
    const { core, serviceMap } = createMiniCore();
    const svc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, svc);
    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await svc.init(ctx);
    const tools = svc.getTools();

    const tool = tools[toolName];
    expect(tool).toBeDefined();
    const result = await tool!.execute({}, stubToolContext());
    expect(result).toBe(sessionCreateUnavailableMessage("pi"));
  });

});

describe("DispatchService — normal capabilities (no degradation)", () => {
  it("init() with opencodeCapabilities does not degrade", async () => {
    const { core, serviceMap } = createMiniCore();
    const svc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, svc);

    const ctx = createServiceCtx(core, opencodeCapabilities());
    ctx.session = createMockSessionClient() as any;

    // With a valid session client and full capabilities, init should succeed
    // and the service should NOT be degraded.
    try {
      await svc.init(ctx);
      expect(svc.isDegraded()).toBe(false);
    } finally {
      await svc.dispose();
    }
  });

  it("init() with minimal capabilities but an injected session client does not degrade", async () => {
    const { core, serviceMap } = createMiniCore();
    const sessionClient = createMockSessionClient() as any;
    const svc = new DispatchService({ sessionClient });
    serviceMap.set(SERVICE_NAMES.dispatch, svc);

    // The degradation guard checks the CONSTRUCTOR-injected client, so a host
    // with no session-create capability is still survivable when one is given.
    const ctx = createServiceCtx(core, minimalCapabilities("test-host"));
    ctx.session = createMockSessionClient() as any;

    try {
      await svc.init(ctx);
      expect(svc.isDegraded()).toBe(false);
    } finally {
      await svc.dispose();
    }
  });
});

describe("LoopService — Pi graceful degradation", () => {
  it("init() resolves and marks itself degraded when dispatch is degraded", async () => {
    const { core, serviceMap } = createMiniCore();
    const dispatchSvc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchSvc);
    const loopSvc = new LoopService();
    serviceMap.set(SERVICE_NAMES.loop, loopSvc);

    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await dispatchSvc.init(ctx);
    await expect(loopSvc.init(ctx)).resolves.toBeUndefined();

    expect(loopSvc.isDegraded()).toBe(true);
    expect(loopSvc.health().status).toBe("degraded");
  });

  it("health() detail mentions dispatch when degraded", async () => {
    const { core, serviceMap } = createMiniCore();
    const dispatchSvc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchSvc);
    const loopSvc = new LoopService();
    serviceMap.set(SERVICE_NAMES.loop, loopSvc);

    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await dispatchSvc.init(ctx);
    await loopSvc.init(ctx);

    const health = loopSvc.health();
    expect(health.detail).toContain("dispatch");
  });

  it("getLoopManager() throws when degraded", async () => {
    const { core, serviceMap } = createMiniCore();
    const dispatchSvc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchSvc);
    const loopSvc = new LoopService();
    serviceMap.set(SERVICE_NAMES.loop, loopSvc);

    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await dispatchSvc.init(ctx);
    await loopSvc.init(ctx);

    expect(() => loopSvc.getLoopManager()).toThrow("degraded");
  });

  it("getLoopStore() throws when degraded", async () => {
    const { core, serviceMap } = createMiniCore();
    const dispatchSvc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchSvc);
    const loopSvc = new LoopService();
    serviceMap.set(SERVICE_NAMES.loop, loopSvc);

    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await dispatchSvc.init(ctx);
    await loopSvc.init(ctx);

    expect(() => loopSvc.getLoopStore()).toThrow("degraded");
  });

});

describe("Pi degraded services — disposal", () => {
  it("disposes idempotently and leaves no shared service caches behind", async () => {
    const { core, serviceMap } = createMiniCore();
    const dispatchSvc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchSvc);
    const loopSvc = new LoopService();
    serviceMap.set(SERVICE_NAMES.loop, loopSvc);
    const ctx = createServiceCtx(core, piWithoutSessionCreate());

    await dispatchSvc.init(ctx);
    await loopSvc.init(ctx);
    await dispatchSvc.dispose();
    await loopSvc.dispose();

    expect(dispatchSvc.isDegraded()).toBe(false);
    expect(dispatchSvc.health()).toEqual({
      status: "unhealthy",
      detail: "DispatchManager not initialized",
    });
    expect(dispatchSvc.getTools()).toEqual({});
    expect(hookState.managerMap.has(ctx.rawDirectory)).toBe(false);
    expect(hookState.loopManagerMap.has(ctx.rawDirectory)).toBe(false);
    expect(hookState.loopStoreMap.has(ctx.rawDirectory)).toBe(false);

    await expect(dispatchSvc.dispose()).resolves.toBeUndefined();
    await expect(loopSvc.dispose()).resolves.toBeUndefined();
  });
});

describe("PiLightweightServiceStack — integration", () => {
  it("accepts external dispatch stub tools from degraded services", async () => {
    // Import inside test to avoid top-level import issues
    const { PiLightweightServiceStack } = await import("../../../../src/platform/adapters/pi/service-stack.ts");

    const { core, serviceMap } = createMiniCore();
    const dispatchSvc = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchSvc);
    const ctx = createServiceCtx(core, piWithoutSessionCreate());
    await dispatchSvc.init(ctx);

    const dispatchStubTools = dispatchSvc.getTools();

    // Create a minimal mock for pi
    const registeredTools: any[] = [];
    const piMock = {
      registerTool: (def: any) => {
        registeredTools.push(def);
      },
    };

    const stack = new PiLightweightServiceStack({
      pi: piMock,
      resolvedRoles: [],
      dispatchTools: dispatchStubTools,
    });

    const count = await stack.init();
    expect(count).toBeGreaterThan(0);

    // Restored (post-Phase-C) behavior: buildCanonicalTools merges
    // dispatchToolsOverride, so the dispatch stub tools from the degraded
    // service ARE registered on the Pi path as unavailable stubs.
    const dispatchNames = ["dispatch", "dispatch_output", "dispatch_cancel", "dispatch_metrics", "dispatch_status"];
    const registeredNames = registeredTools.map((t: any) => t.name);
    for (const name of dispatchNames) {
      expect(registeredNames).toContain(name);
    }
  });
});

describe("Pi degraded services — pairing", () => {
  it("initializes both degraded services and exposes five unavailable dispatch stubs", async () => {
    // This tests the full flow used in pi-extension.ts
    const { core, serviceMap } = createMiniCore();
    const capabilities = piWithoutSessionCreate();

    const dispatchService = new DispatchService();
    serviceMap.set(SERVICE_NAMES.dispatch, dispatchService);

    const loopService = new LoopService();
    serviceMap.set(SERVICE_NAMES.loop, loopService);

    const ctx = createServiceCtx(core, capabilities);

    // Init dispatch — should degrade
    await dispatchService.init(ctx);
    expect(dispatchService.health().status).toBe("degraded");

    // Init loop — should skip
    await loopService.init(ctx);
    expect(loopService.health().status).toBe("degraded");

    // Both stub tools should be available
    const dispatchTools = dispatchService.getTools();
    expect(Object.keys(dispatchTools).length).toBe(5);
    for (const tool of Object.values(dispatchTools)) {
      const result = await (tool as any).execute();
      expect(result).toContain("not available");
    }
  });
});
