import type { PluginService, ServiceHealth } from "../service.ts";
import { SERVICE_NAMES, type ServiceName } from "../service-names.ts";
import type { PluginContext } from "../context.ts";
import { clearToolSchemas, registerToolSchema } from "../../hooks/tool-before.ts";
import { createSubLogger } from "../../logger.ts";
import type { DispatchService } from "./dispatch-service.ts";
import type { LoopService } from "./loop-service.ts";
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

const log = createSubLogger(SERVICE_NAMES.tool);

export class ToolService implements PluginService {
  readonly name: ServiceName = SERVICE_NAMES.tool;
  readonly dependencies: readonly ServiceName[] = [SERVICE_NAMES.dispatch, SERVICE_NAMES.loop, SERVICE_NAMES.lsp, SERVICE_NAMES.session, SERVICE_NAMES.hotReload];

  private tools: Record<string, any> = {};

  async init(ctx: PluginContext): Promise<void> {
    // 1. Get dispatch tools from DispatchService
    const dispatchService = ctx.core.getService<DispatchService>(SERVICE_NAMES.dispatch);
    if (!dispatchService) throw new Error("dispatch-service not found");
    const dispatchManager = dispatchService.getDispatchManager();
    const resolvedSubagents = dispatchService.getResolvedSubagents();
    const subagentModelKey = dispatchService.getSubagentModelKey();

    // 1.6. loop_* tool registration DISABLED — prevents models from running
    // loops outside a declared graph via bare loop_* calls. LoopService
    // remains available internally; only the model-facing tools are withheld.
    // const loopService = ctx.core.getService<LoopService>("loop-service");
    // if (!loopService) throw new Error("loop-service not found");
    // const loopToolsOverride = loopService.getLoopTools();

    // 2. Get LSP tools from LspService
    const lspService = ctx.core.getService<LspService>(SERVICE_NAMES.lsp);
    if (!lspService) throw new Error("lsp-service not found");

    // 3. Get session tools from SessionService
    const sessionService = ctx.core.getService<SessionService>(SERVICE_NAMES.session);
    if (!sessionService) throw new Error("session-service not found");

    // 3.6. Get HotReloadService for P2 tools
    const hotReloadService = ctx.core.getService<HotReloadService>(SERVICE_NAMES.hotReload);
    if (!hotReloadService) throw new Error("hot-reload-service not found");
    const sessionClient = sessionService.getSessionClient();

    // 3.7. The graph orchestration surface is NOT constructed here.
    //
    // The legacy in-memory graph engine that used to back the `graph_*` tools
    // is retired: the outcome run path needs a host capability layer (a
    // protected credential store, a per-attempt dispatch adapter and a
    // completion bridge), which this service never builds. The entry that owns
    // such a layer assembles the declared-graph tool face and hands it in
    // through `ctx.outcomeGraphTools` — dsh and Pi assemble their own, and the
    // opencode entries pass theirs through this same seam. An entry that hands
    // in nothing registers no `graph_*` tool at all.


    // 4. Assemble shared canonical tools + OpenCode-only extras
    this.tools = buildCanonicalTools({
      sessionClient,
      dispatchManager,
      resolvedSubagents,
      subagentModelKey,
      resolvedRoles: ctx.resolvedRoles,
      directory: ctx.directory,
      capabilities: ctx.capabilities,
      // dispatch_* tool registration DISABLED — orchestration is
      // declared-graph only (graph_declare / graph_submit_outcome). Bare
      // dispatch calls would bypass graph budget accounting and loop caps.
      // dispatchToolsOverride: dispatchService.getTools(),
      // loop_* tool registration DISABLED (see 1.6 above).
      // loopToolsOverride,
      // Restored legacy task_* compatibility surface (thin adapters over the
      // surviving dispatch/graph/query subsystems — see task-tools.ts).
      // task_retry is withheld: it re-dispatches via reopenForContinuation and
      // would bypass graph budget/approval enforcement (bare-dispatch risk).
      taskToolsOverride: (() => {
        const { task_retry: _omitted, ...taskTools } = createTaskTools(dispatchManager, ctx.directory);
        return taskTools;
      })(),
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
        context_assemble: createContextAssembleTool({
          dispatchManager,
          sessionClient,
          resolvedRoles: ctx.resolvedRoles,
          directory: ctx.directory,
        }),
      },
    });

    // 5. Register this surface's schemas, replacing the previous generation so
    // tools removed by a hot reload no longer validate or warn.
    clearToolSchemas();
    for (const [name, def] of Object.entries(this.tools)) {
      registerToolSchema(name, (def as any).args);
    }
  }

  async dispose(): Promise<void> {
    await disposeTerminalSessions();
  }

  getTools(): Record<string, any> {
    return this.tools;
  }

  health(): ServiceHealth {
    if (Object.keys(this.tools).length === 0) {
      return { status: "unhealthy", detail: "tool surface not assembled" };
    }
    return { status: "healthy" };
  }
}
