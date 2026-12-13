import { afterEach, describe, expect, it, vi } from "vitest";
import { ExtensionService } from "../../src/core/services/extension-service.ts";
import { ExtensionRegistry } from "../../src/extensions/index.ts";
import { SERVICE_NAMES, type ServiceName } from "../../src/core/service-names.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import type { PluginContext } from "../../src/core/context.ts";
import type { PluginCoreLike } from "../../src/core/service.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink } from "../../src/log/sinks/memory.ts";

function makeCore(services: Map<ServiceName, unknown> = new Map()): PluginCoreLike {
  return {
    getService: <T>(name: ServiceName) => services.get(name) as T | undefined,
    getServices: () => new Map(),
    restartService: async () => {},
    isDegraded: () => false,
  };
}

function makeContext(core: PluginCoreLike = makeCore()): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: "/tmp",
    directory: "/tmp",
    core,
    bus: new EventBus(),
    capabilities: opencodeCapabilities(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ExtensionService lifecycle cleanup", () => {
  it("disposes the previous registry on re-init and clears the registry on dispose", async () => {
    const svc = new ExtensionService();
    await svc.init(makeContext());
    const oldRegistry = svc.getExtensionRegistry()!;
    const disposeSpy = vi.spyOn(oldRegistry, "dispose");

    await svc.init(makeContext());

    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(svc.getExtensionRegistry()).toBeDefined();
    expect(svc.getExtensionRegistry()).not.toBe(oldRegistry);

    await svc.dispose();
    expect(svc.getExtensionRegistry()).toBeUndefined();
    expect(svc.health()).toEqual({
      status: "unhealthy",
      detail: "ExtensionRegistry not initialized",
    });
  });

  it("logs a registry dispose failure without throwing and still clears the registry", async () => {
    const logState = beginLogTest();
    const memory = createMemorySink({ capacity: 16 });
    configureLogging({ sinks: [memory], level: "debug" });
    try {
      const svc = new ExtensionService();
      await svc.init(makeContext());
      const registry = svc.getExtensionRegistry()!;
      vi.spyOn(registry, "dispose").mockRejectedValue(new Error("dispose boom"));

      await expect(svc.dispose()).resolves.toBeUndefined();

      expect(svc.getExtensionRegistry()).toBeUndefined();
      expect(memory.records().some((record) =>
        record.level === "warn" && record.message.includes("ExtensionRegistry dispose failed"),
      )).toBe(true);
    } finally {
      endLogTest(logState);
    }
  });

  it("skips loaded recovery strategies without an execute function", async () => {
    const registerStrategy = vi.fn();
    const unregisterStrategy = vi.fn();
    const unregisterPattern = vi.fn();
    const engine = {
      registerStrategy,
      getStrategyRegistry: () => ({ unregister: unregisterStrategy }),
      getPatternRegistry: () => ({ unregister: unregisterPattern }),
      getMetrics: () => ({}),
    };
    const services = new Map<ServiceName, unknown>([
      [SERVICE_NAMES.recovery, { getRecoveryEngine: () => engine }],
    ]);
    vi.spyOn(ExtensionRegistry.prototype, "getLoadedStrategies").mockReturnValue(new Map([
      ["bad", { name: "bad", execute: "not-a-function" }],
      ["good", { name: "good", execute: vi.fn() }],
    ]) as never);

    const svc = new ExtensionService();
    await svc.init(makeContext(makeCore(services)));

    expect(registerStrategy).toHaveBeenCalledTimes(1);
    expect(registerStrategy.mock.calls[0]![0]).toMatchObject({ name: "good" });
    await svc.dispose();
    expect(unregisterStrategy).toHaveBeenCalledWith("good");
  });
});
