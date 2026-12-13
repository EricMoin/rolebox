import { describe, expect, it, vi } from "vitest";
import { ToolService } from "../../src/core/services/tool-service.ts";
import { ExtensionService } from "../../src/core/services/extension-service.ts";
import { SERVICE_NAMES, type ServiceName } from "../../src/core/service-names.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import type { PluginContext } from "../../src/core/context.ts";
import type { PluginCoreLike } from "../../src/core/service.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";

function makeCore(services: Map<ServiceName, unknown>): PluginCoreLike {
  return {
    getService: <T>(name: ServiceName) => services.get(name) as T | undefined,
    getServices: () => new Map(),
    restartService: async () => {},
    isDegraded: () => false,
  };
}

function makeCtx(services: Map<ServiceName, unknown>): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp",
    directory: "/tmp",
    core: makeCore(services),
    bus: new EventBus(),
    capabilities: opencodeCapabilities(),
  };
}

describe("degraded dependency handling (P2-7)", () => {
  it("ToolService assembles the dispatch-independent surface when dispatch is degraded", async () => {
    const services = new Map<ServiceName, unknown>([
      [SERVICE_NAMES.dispatch, {
        isDegraded: () => true,
        getDegradedDetail: () => "session create not supported on test-host",
        getDispatchManager: () => { throw new Error("degraded"); },
        getResolvedSubagents: () => new Map(),
        getSubagentModelKey: () => new Map(),
      }],
      [SERVICE_NAMES.lsp, { getTools: () => ({}) }],
      [SERVICE_NAMES.session, { getSessionClient: () => makeSessionClient() }],
      [SERVICE_NAMES.hotReload, {}],
    ]);
    const svc = new ToolService();
    await expect(svc.init(makeCtx(services))).resolves.toBeUndefined();

    const tools = svc.getTools();
    expect(tools.hashline_read).toBeDefined();
    expect(tools.memory_write).toBeDefined();
    expect(tools.task_search).toBeUndefined();
    expect(tools.context_assemble).toBeUndefined();
    expect(svc.health().status).toBe("degraded");
    expect(svc.health().detail).toContain("dispatch");
  });

  it("ExtensionService skips the dispatch recovery bridge when dispatch is degraded", async () => {
    const getDispatchManager = vi.fn(() => {
      throw new Error("DispatchService is permanently degraded");
    });
    const services = new Map<ServiceName, unknown>([
      [SERVICE_NAMES.dispatch, {
        isDegraded: () => true,
        getDispatchManager,
      }],
    ]);
    const svc = new ExtensionService();
    await expect(svc.init(makeCtx(services))).resolves.toBeUndefined();
    expect(getDispatchManager).not.toHaveBeenCalled();
    expect(svc.health().status).toBe("healthy");

    await expect(svc.dispose()).resolves.toBeUndefined();
  });
});
