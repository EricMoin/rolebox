import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LoopService } from "../../src/core/services/loop-service.ts";
import { SERVICE_NAMES } from "../../src/core/service-names.ts";
import type { PluginContext } from "../../src/core/context.ts";
import type { PluginCoreLike } from "../../src/core/service.ts";
import type { DispatchService } from "../../src/core/services/dispatch-service.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import { hookState } from "../../src/hooks/state.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  hookState.loopManagerMap.clear();
  hookState.loopStoreMap.clear();
  hookState.activeLoopManager = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-service-health-"));
  dirs.push(dir);
  return dir;
}

function makeCtx(dir: string, dispatchService: unknown): PluginContext {
  const core: PluginCoreLike = {
    getService: <T>(name: Parameters<PluginCoreLike["getService"]>[0]) =>
      (name === SERVICE_NAMES.dispatch ? dispatchService as T : undefined),
    getServices: vi.fn(() => new Map()),
    restartService: vi.fn(async () => {}),
    isDegraded: vi.fn(() => false),
  };
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: dir,
    directory: dir,
    core,
    bus: new EventBus(),
    capabilities: opencodeCapabilities(),
  };
}

function healthyDispatchService() {
  const dispatchManager = { getTask: vi.fn(() => undefined) };
  return {
    isDegraded: () => false,
    health: vi.fn(() => ({ status: "healthy" as const })),
    getDispatchManager: vi.fn(() => dispatchManager),
  };
}

describe("LoopService health()", () => {
  it("reports unhealthy before init when no coordinator exists", () => {
    const svc = new LoopService();
    expect(svc.health()).toEqual({ status: "unhealthy", detail: "LoopCoordinator not initialized" });
  });

  it("reports degraded with the dispatch reason when dispatch is missing or degraded", async () => {
    const dir = tempDir();
    const missing = new LoopService();
    await missing.init(makeCtx(dir, undefined));
    expect(missing.health()).toEqual({ status: "degraded", detail: "dispatch-service not initialized" });

    const degraded = new LoopService();
    const dispatch = {
      isDegraded: () => true,
      health: vi.fn(() => ({ status: "degraded" as const, detail: "session create unavailable" })),
      getDispatchManager: vi.fn(() => { throw new Error("degraded"); }),
    };
    await degraded.init(makeCtx(dir, dispatch));
    expect(degraded.health()).toEqual({
      status: "degraded",
      detail: "dispatch degraded: session create unavailable",
    });
  });

  it("reports healthy after a clean init and returns to uninitialized after dispose", async () => {
    const dir = tempDir();
    const svc = new LoopService();
    await svc.init(makeCtx(dir, healthyDispatchService()));

    expect(svc.health()).toEqual({ status: "healthy" });
    expect(svc.getLoopManager()).toBeDefined();
    expect(hookState.loopManagerMap.has(dir)).toBe(true);

    await svc.dispose();
    expect(svc.health()).toEqual({ status: "unhealthy", detail: "LoopCoordinator not initialized" });
    expect(hookState.loopManagerMap.has(dir)).toBe(false);
  });
});
