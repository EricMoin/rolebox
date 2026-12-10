import { describe, it, expect, afterEach, vi, beforeEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { HookService } from "../../src/core/services/hook-service.ts";
import { NotificationService } from "../../src/core/services/notification-service.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { MemoryStore } from "../../src/memory/store.ts";
import type { PluginContext } from "../../src/core/context.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-service-"));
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
