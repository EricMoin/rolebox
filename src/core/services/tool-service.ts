import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import { clearToolSchemas, registerToolSchema } from "../../hooks/tool-before.ts";
import { createSubLogger } from "../../logger.ts";
import type { DispatchService } from "./dispatch-service.ts";
import type { LspService } from "./lsp-service.ts";
import type { SessionService } from "./session-service.ts";
import { createSkillComposeTool } from "../../asset/skill-compose.ts";
import { createAssetHotReloadTool } from "../../asset/hot-reload.ts";
import { createContextAssembleTool } from "../../dispatch/query/context-assemble.ts";
import { createTaskTools } from "../../dispatch/query/task-tools.ts";
import { createFunctionGraphTool } from "../../function/function-graph.ts";
import type { HotReloadService } from "./hot-reload-service.ts";
import { buildCanonicalTools } from "../../platform/tool-assembly.ts";
import { disposeTerminalSessions } from "../../terminal/session-registry.ts";
import { optionalDispatchManager } from "./dependency-access.ts";
import type { CanonicalToolDef } from "../../platform/types.ts";

const log = createSubLogger(SERVICE_NAMES.tool);

export class ToolService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.tool;
  readonly dependencies: readonly ServiceName[] = [SERVICE_NAMES.dispatch, SERVICE_NAMES.loop, SERVICE_NAMES.lsp, SERVICE_NAMES.session, SERVICE_NAMES.hotReload];

  private tools: Record<string, CanonicalToolDef> = {};
  private degradedDetail?: string;

  async init(ctx: PluginContext): Promise<void> {
    this.degradedDetail = undefined;
    // 1. Get dispatch tools from DispatchService. On a capability-degraded
    // host dispatch has no manager: keep assembling the dispatch-independent
    // tool surface instead of failing the whole tool service.
    const dispatchService = ctx.core.getService<DispatchService>(SERVICE_NAMES.dispatch);
    if (!dispatchService) throw new Error("dispatch-service not found");
    const dispatchManager = optionalDispatchManager(ctx.core);
    if (!dispatchManager) {
      this.degradedDetail = dispatchService.isDegraded?.()
        ? "dispatch service degraded — dispatch-dependent tools omitted"
        : "dispatch manager unavailable — dispatch-dependent tools omitted";
      log.warn("ToolService initializing without DispatchManager", { detail: this.degradedDetail });
    }
    const resolvedSubagents = dispatchService.getResolvedSubagents();
    const subagentModelKey = dispatchService.getSubagentModelKey();

    // loop_* tool registration is intentionally withheld: models must run loops
    // through a declared graph rather than bare loop_* calls. LoopService
    // remains available internally; only the model-facing tools are withheld.

    // 2. Get LSP tools from LspService
    const lspService = ctx.core.getService<LspService>(SERVICE_NAMES.lsp);
    if (!lspService) throw new Error("lsp-service not found");

    // 3. Get session tools from SessionService
    const sessionService = ctx.core.getService<SessionService>(SERVICE_NAMES.session);
    if (!sessionService) throw new Error("session-service not found");

    // 4. Resolve HotReloadService and session client for tool assembly.
    const hotReloadService = ctx.core.getService<HotReloadService>(SERVICE_NAMES.hotReload);
    if (!hotReloadService) throw new Error("hot-reload-service not found");
    const sessionClient = sessionService.getSessionClient() ?? ctx.session;

    // 5. The graph orchestration surface is NOT constructed here.
    //
    // The legacy in-memory graph engine that used to back the `graph_*` tools
    // is retired: the outcome run path needs a host capability layer (a
    // protected credential store, a per-attempt dispatch adapter and a
    // completion bridge), which this service never builds. The entry that owns
    // such a layer assembles the declared-graph tool face and hands it in
    // through `ctx.outcomeGraphTools` — dsh and Pi assemble their own, and the
    // opencode entries pass theirs through this same seam. An entry that hands
    // in nothing registers no `graph_*` tool at all.

    // 6. Assemble shared canonical tools + OpenCode-only extras
    this.tools = buildCanonicalTools({
      sessionClient,
      dispatchManager,
      resolvedSubagents,
      subagentModelKey,
      resolvedRoles: ctx.resolvedRoles,
      roleFunctionsMap: ctx.roleFunctionsMap,
      directory: ctx.directory,
      capabilities: ctx.capabilities,
      // dispatch_* tool registration is intentionally disabled — orchestration
      // is declared-graph only (graph_declare / graph_submit_outcome). Bare
      // dispatch calls would bypass graph budget accounting and loop caps; the
      // loop_* surface is withheld for the same reason.
      // The legacy task_* compatibility surface is restored below (thin
      // adapters over the surviving dispatch/query subsystems — see
      // task-tools.ts). task_retry is withheld: it re-dispatches via
      // reopenForContinuation and would bypass graph budget/approval
      // enforcement (bare-dispatch risk).
      ...(dispatchManager
        ? {
          taskToolsOverride: (() => {
            const { task_retry: _omitted, ...taskTools } = createTaskTools(dispatchManager, ctx.directory);
            return taskTools;
          })(),
        }
        : {}),
      // Declared-graph tool face from the host's outcome capability layer
      // (undefined for a host without one: then no graph_* tool registers).
      outcomeGraphTools: ctx.outcomeGraphTools,
      extraTools: {
        // LSP tools are OpenCode-only
        ...lspService.getTools(),
        // OpenCode-only function/asset extras
        function_graph: createFunctionGraphTool(ctx.resolvedRoles),
        skill_compose: createSkillComposeTool(ctx.resolvedRoles),
        asset_hot_reload: createAssetHotReloadTool(hotReloadService),
        ...(dispatchManager
          ? {
            context_assemble: createContextAssembleTool({
              dispatchManager,
              sessionClient,
              resolvedRoles: ctx.resolvedRoles,
              directory: ctx.directory,
            }),
          }
          : {}),
      },
    });

    // 7. Register this surface's schemas, replacing the previous generation so
    // tools removed by a hot reload no longer validate or warn.
    clearToolSchemas();
    for (const [name, def] of Object.entries(this.tools)) {
      registerToolSchema(name, def.args);
    }
  }

  async dispose(): Promise<void> {
    await disposeTerminalSessions();
  }

  getTools(): Record<string, CanonicalToolDef> {
    return this.tools;
  }

  health(): ServiceHealth {
    if (Object.keys(this.tools).length === 0) {
      return { status: "unhealthy", detail: "tool surface not assembled" };
    }
    if (this.degradedDetail) {
      return { status: "degraded", detail: this.degradedDetail };
    }
    return { status: "healthy" };
  }
}
