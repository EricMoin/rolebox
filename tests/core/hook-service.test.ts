import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HookService } from "../../src/core/services/hook-service.ts";
import { NotificationService } from "../../src/core/services/notification-service.ts";
import { hookState } from "../../src/hooks/state.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { MemoryStore } from "../../src/memory/store.ts";
import type { PluginContext } from "../../src/core/context.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-service-"));
  hookState.roleAutoActivateMap.clear();
  hookState.roleLockedMap.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

function makeCore(services: Map<string, unknown>): any {
  return {
    getService: vi.fn((name: string) => services.get(name)),
    getServices: vi.fn(() => new Map()),
    restartService: vi.fn(async () => {}),
    isDegraded: vi.fn(() => false),
  };
}

describe("HookService notification ownership", () => {
  it("routes lifecycle notifications only through the EventBus subscription", async () => {
    const dispatchManager = {
      handleChatMessage: vi.fn(),
      handleSessionError: vi.fn(async () => {}),
      handleSessionDeleted: vi.fn(async () => {}),
      handleMessageUpdated: vi.fn(),
      handleSessionIdle: vi.fn(),
      handleSessionStatus: vi.fn(),
      isSyncSession: vi.fn(() => false),
      getInflightCount: vi.fn(() => 0),
      getTasksByParent: vi.fn(() => []),
    };
    const services = new Map<string, unknown>([
      ["dispatch-service", { getDispatchManager: () => dispatchManager, getResolvedSubagents: () => undefined }],
      ["loop-service", { getLoopManager: () => ({ isLoopSession: () => false, getLoopState: () => null, isActiveLoopOrigin: () => false }) }],
      ["recovery-service", {
        getRecoveryEngine: () => undefined,
        getBuiltInHookRegistry: () => undefined,
        getBuiltinConfig: () => ({}),
      }],
      ["extension-service", { getExtensionRegistry: () => undefined }],
      ["tool-service", { getTools: () => ({}) }],
    ]);
    const bus = new EventBus();
    const session = makeSessionClient();
    const ctx: PluginContext = {
      session,
      resolvedRoles: [],
      roleFunctionsMap: new Map(),
      rawDirectory: dir,
      directory: dir,
      core: makeCore(services),
      bus,
      capabilities: opencodeCapabilities(),
      normalizeEvent: (event) => event as never,
    };
    const notifications = new NotificationService();
    await notifications.init(ctx);
    const manager = notifications.getNotificationManager()!;
    const chatSpy = vi.spyOn(manager, "handleChatMessage").mockImplementation(() => {});
    const errorSpy = vi.spyOn(manager, "handleSessionError").mockImplementation(() => {});
    const hooks = new HookService();
    await hooks.init(ctx);
    expect((hooks as unknown as { deps: { notificationManager?: unknown } }).deps.notificationManager)
      .toBeUndefined();

    const handlers = hooks.getHandlers() as Record<string, (...args: any[]) => Promise<void>>;
    await handlers["chat.message"](
      { agent: "role-a", sessionID: "sess-1" },
      { parts: [{ type: "text", text: "hello" }] },
    );
    expect(chatSpy).toHaveBeenCalledTimes(1);

    await handlers.event({ event: { type: "session.error", properties: { sessionID: "sess-1", error: "boom" } } });
    expect(errorSpy).toHaveBeenCalledTimes(1);

    await hooks.dispose();
    await notifications.dispose();
  });
});


describe("HookService memory summary store", () => {
  it("lazily opens one store and closes it exactly once on dispose", async () => {
    const services = new Map<string, unknown>([
      ["dispatch-service", {
        getDispatchManager: () => ({ isSyncSession: () => false, getInflightCount: () => 0, getTasksByParent: () => [] }),
        getResolvedSubagents: () => undefined,
      }],
      ["loop-service", { getLoopManager: () => ({ isLoopSession: () => false, getLoopState: () => null, isActiveLoopOrigin: () => false }) }],
      ["tool-service", { getTools: () => ({}) }],
    ]);
    const ctx: PluginContext = {
      session: makeSessionClient(),
      resolvedRoles: [],
      roleFunctionsMap: new Map(),
      rawDirectory: dir,
      directory: dir,
      core: makeCore(services),
      bus: new EventBus(),
      capabilities: opencodeCapabilities(),
      normalizeEvent: (event) => event as never,
    };
    const hooks = new HookService();
    await hooks.init(ctx);
    const deps = (hooks as unknown as { deps: HookDeps }).deps;
    const first = deps.memoryStoreProvider!();
    expect(deps.memoryStoreProvider!()).toBe(first);
    const close = vi.spyOn(first as MemoryStore, "close");
    await hooks.dispose();
    expect(close).toHaveBeenCalledTimes(1);
    await hooks.dispose();
    expect(close).toHaveBeenCalledTimes(1);
  });
});


describe("HookService degraded dependency handling (P2-7)", () => {
  it("assembles a reduced handler surface when dispatch and loop are degraded", async () => {
    const services = new Map<string, unknown>([
      ["dispatch-service", {
        isDegraded: () => true,
        getDispatchManager: () => { throw new Error("degraded"); },
        getResolvedSubagents: () => new Map(),
      }],
      ["loop-service", {
        isDegraded: () => true,
        getLoopManager: () => { throw new Error("degraded"); },
      }],
      ["tool-service", { getTools: () => ({ demo: { description: "demo" } }) }],
    ]);
    const bus = new EventBus();
    const emitted: Array<{ event: string; payload: any }> = [];
    bus.on("event:session.idle", (payload: any) => { emitted.push({ event: "event:session.idle", payload }); });
    bus.on("hook:chat.message", (payload: any) => { emitted.push({ event: "hook:chat.message", payload }); });

    const ctx: PluginContext = {
      session: makeSessionClient(),
      resolvedRoles: [] as any,
      roleFunctionsMap: new Map(),
      rawDirectory: dir,
      directory: dir,
      core: makeCore(services),
      bus,
      capabilities: opencodeCapabilities(),
      normalizeEvent: (raw) => raw as never,
    };
    const hooks = new HookService();
    await expect(hooks.init(ctx)).resolves.toBeUndefined();

    expect(hooks.health().status).toBe("degraded");
    expect(hooks.health().detail).toContain("dispatch");
    const handlers = hooks.getHandlers() as Record<string, (...args: any[]) => Promise<void>>;
    expect((handlers.tool as any).demo).toBeDefined();

    await handlers.event({ event: { type: "session.idle", properties: { sessionID: "sess-1", agent: "a" } } });
    await handlers["chat.message"]({ sessionID: "sess-1", agent: "a" }, { parts: [] });
    expect(emitted).toEqual([
      { event: "event:session.idle", payload: { sessionID: "sess-1", agent: "a", properties: { sessionID: "sess-1", agent: "a" } } },
      { event: "hook:chat.message", payload: { sessionID: "sess-1", agent: "a" } },
    ]);

    await hooks.dispose();
    expect(hooks.health()).toEqual({ status: "unhealthy", detail: "hook handlers not assembled" });
    expect(Object.keys(hooks.getHandlers())).toEqual([]);
  });
});

describe("HookService lifecycle and process-wide role maps (P2-16)", () => {
  function healthyServices() {
    const dispatchManager = { getTasksByParent: () => [] };
    return new Map<string, unknown>([
      ["dispatch-service", {
        getDispatchManager: () => dispatchManager,
        getResolvedSubagents: () => undefined,
      }],
      ["loop-service", { getLoopManager: () => ({}) }],
      ["tool-service", { getTools: () => ({ demo: { description: "demo" } }) }],
    ]);
  }

  function makeServiceCtx(resolvedRoles: any[]): PluginContext {
    return {
      session: makeSessionClient(),
      resolvedRoles,
      roleFunctionsMap: new Map(),
      rawDirectory: dir,
      directory: dir,
      core: makeCore(healthyServices()),
      bus: new EventBus(),
      capabilities: opencodeCapabilities(),
      normalizeEvent: (event) => event as never,
    };
  }

  it("does not clear another core's role maps and removes only owned entries on dispose", async () => {
    const hooksA = new HookService();
    const hooksB = new HookService();
    await hooksA.init(makeServiceCtx([
      { id: "role-a", config: { auto_activate: ["fa"] }, locked: true },
      { id: "role-locked", config: { auto_activate: [] }, locked: true },
      { id: "role-plain", config: {} },
    ] as any));
    await hooksB.init(makeServiceCtx([
      { id: "role-b", config: { auto_activate: ["fb"] }, locked: false },
    ] as any));

    expect(hookState.roleAutoActivateMap.get("role-a")).toEqual(["fa"]);
    expect(hookState.roleAutoActivateMap.get("role-b")).toEqual(["fb"]);
    expect(hookState.roleAutoActivateMap.has("role-locked")).toBe(false);
    expect(hookState.roleAutoActivateMap.has("role-plain")).toBe(false);
    expect(hookState.roleLockedMap.get("role-a")).toBe(true);
    expect(hookState.roleLockedMap.get("role-b")).toBe(false);
    expect(hookState.roleLockedMap.get("role-locked")).toBe(true);
    expect(hookState.roleLockedMap.has("role-plain")).toBe(false);

    await hooksB.dispose();
    expect(hookState.roleAutoActivateMap.has("role-a")).toBe(true);
    expect(hookState.roleAutoActivateMap.has("role-b")).toBe(false);
    expect(hookState.roleLockedMap.has("role-a")).toBe(true);
    expect(hookState.roleLockedMap.get("role-locked")).toBe(true);

    await hooksA.dispose();
    expect(hookState.roleAutoActivateMap.has("role-a")).toBe(false);
    expect(hookState.roleLockedMap.has("role-a")).toBe(false);
    expect(hookState.roleLockedMap.has("role-locked")).toBe(false);
  });

  it("re-init closes the previous memory store and dispose clears handlers", async () => {
    const hooks = new HookService();
    await hooks.init(makeServiceCtx([]));
    const firstDeps = (hooks as unknown as { deps: HookDeps }).deps;
    const firstStore = firstDeps.memoryStoreProvider!() as MemoryStore;
    const closeFirst = vi.spyOn(firstStore, "close");

    await hooks.init(makeServiceCtx([]));
    expect(closeFirst).toHaveBeenCalledTimes(1);

    const secondDeps = (hooks as unknown as { deps: HookDeps }).deps;
    expect(secondDeps).not.toBe(firstDeps);
    expect(hooks.health().status).toBe("healthy");

    await hooks.dispose();
    expect(hooks.health()).toEqual({ status: "unhealthy", detail: "hook handlers not assembled" });
    expect((hooks as unknown as { deps?: HookDeps }).deps).toBeUndefined();
  });
});
