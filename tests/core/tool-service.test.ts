import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ToolService } from "../../src/core/services/tool-service.ts";
import { DispatchService } from "../../src/core/services/dispatch-service.ts";
import { LspService } from "../../src/core/services/lsp-service.ts";
import { SessionService } from "../../src/core/services/session-service.ts";
import { clearToolSchemas } from "../../src/hooks/tool-before.ts";
import { hookState } from "../../src/hooks/state.ts";
import { SERVICE_NAMES, type ServiceName } from "../../src/core/service-names.ts";
import type { PluginCoreLike } from "../../src/core/service.ts";
import type { PluginContext } from "../../src/core/context.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import { opencodeCapabilities } from "../../src/platform/capabilities.ts";
import { makeSessionClient } from "./helpers.ts";

const TASK_KEYS = ["task_budget", "task_chronology", "task_export", "task_graph", "task_search"];
const WITHHELD_KEYS = [
  "task_retry",
  "dispatch",
  "dispatch_output",
  "dispatch_status",
  "dispatch_cancel",
  "dispatch_metrics",
  "loop_start",
  "loop_status",
  "loop_list",
  "loop_history",
  "loop_output",
  "loop_cancel",
];

const dirs: string[] = [];
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  clearToolSchemas();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    hookState.managerMap.delete(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

async function fixture(): Promise<{ tools: ToolService; ctx: PluginContext }> {
  const dir = mkdtempSync(join(tmpdir(), "tool-service-"));
  dirs.push(dir);
  const session = makeSessionClient();
  const dispatchService = new DispatchService({ sessionClient: session });
  const lspService = new LspService();
  const sessionService = new SessionService();
  const services = new Map<ServiceName, unknown>([
    [SERVICE_NAMES.dispatch, dispatchService],
    [SERVICE_NAMES.lsp, lspService],
    [SERVICE_NAMES.session, sessionService],
    [SERVICE_NAMES.hotReload, { triggerReload: vi.fn(async () => ({ kind: "disabled" })) }],
  ]);
  const core: PluginCoreLike = {
    getService: vi.fn((name: ServiceName) => services.get(name) as never),
    getServices: vi.fn(() => new Map()),
    restartService: vi.fn(async () => {}),
    isDegraded: vi.fn(() => false),
  };
  const ctx: PluginContext = {
    session,
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: dir,
    directory: dir,
    core,
    bus: new EventBus(),
    capabilities: opencodeCapabilities(),
  };

  await dispatchService.init(ctx);
  await lspService.init(ctx);
  await sessionService.init(ctx);
  const tools = new ToolService();
  await tools.init(ctx);
  cleanup = async () => {
    await tools.dispose();
    await dispatchService.dispose();
    clearToolSchemas();
  };
  return { tools, ctx };
}

function toolContext(ctx: PluginContext) {
  return {
    sessionID: "sess-tool-surface-test",
    messageID: "",
    agent: "",
    directory: ctx.directory,
    worktree: "",
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

describe("ToolService surface", () => {
  it("assembles the healthy task surface and withholds retry, dispatch_* and loop_* tools", async () => {
    const { tools } = await fixture();
    const surface = tools.getTools();

    for (const key of TASK_KEYS) {
      expect(surface[key]).toBeDefined();
      expect(typeof surface[key].execute).toBe("function");
    }
    for (const key of WITHHELD_KEYS) {
      expect(surface[key]).toBeUndefined();
    }
    expect(surface.context_assemble).toBeDefined();
    expect(surface.asset_hot_reload).toBeDefined();
    expect(tools.health()).toEqual({ status: "healthy" });
  });

  it("executes task tools against the real dispatch manager", async () => {
    const { tools, ctx } = await fixture();
    const surface = tools.getTools() as Record<string, { execute: (input: unknown, context: unknown) => Promise<string> }>;

    await expect(surface.task_search.execute({ query: "anything" }, toolContext(ctx)))
      .resolves.toContain("No dispatch tasks found.");
    await expect(surface.task_chronology.execute({}, toolContext(ctx)))
      .resolves.toContain("No tasks found.");
  });
});
