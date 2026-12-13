import { resolveDshSessionContext, type DshContextAgent as DshMemoryAgent, type DshContextOptions as DshMemoryOptions } from "../context/session-context.ts";
import { isAbsolute } from "node:path";
import { buildMemoryContextSections, joinMemoryContextSections } from "../../../../memory/context.ts";
import { MemoryStore } from "../../../../memory/store.ts";
import { MEMORY_TOOL_NAMES, memoryToolEnabled } from "../../../../memory/tool-policy.ts";
import { workerTaskToolAllowed } from "../../../../graph/host/tool-binding.ts";
import { showWorkflowOverview } from "../context/workflow-disclosure.ts";
import type { DshWorkerStartupTools } from "../execution/graph-worker.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";

const log = createSubLogger("dsh-memory");
const DSH_MEMORY_WORKFLOW_TOOLS = [...MEMORY_TOOL_NAMES, "session_list", "session_read"] as const;

/**
 * Tool aliases are rewritten only in the structured workflow section: stored
 * summary titles/content are user data and must not be rewritten even when
 * they mention a memory tool name.
 */
const WORKFLOW_TOOL_ALIAS_RE = /\b(?:memory_(?:recall|read|list|write|update)|session_(?:list|read))\b/g;

export type { DshContextAgent as DshMemoryAgent, DshContextOptions as DshMemoryOptions } from "../context/session-context.ts";

export function createDshMemoryContext(options: DshMemoryOptions) {
  const resolve = (agent: DshMemoryAgent, roleOverride?: string, workerOverride?: DshWorkerStartupTools) =>
    resolveDshSessionContext(options, agent, roleOverride, workerOverride);

  return {
    forTool(agent: DshMemoryAgent, name: string) {
      const { role, roleId, directory } = resolve(agent);
      if (!memoryToolEnabled(name, role?.config.tools)) throw new Error(`Memory tool ${name} is disabled for the active role`);
      if (!directory || !isAbsolute(directory)) throw new Error("Memory tools require a session with an absolute workspace directory");
      return { agent: roleId, directory, worktree: directory };
    },
    render(agent: DshMemoryAgent, roleOverride?: string, workerOverride?: DshWorkerStartupTools): string {
      try {
        const session = resolve(agent, roleOverride, workerOverride);
        const { role, roleId, directory, worker } = session;
        const registered = new Set(options.tools(agent));
        const names = options.names?.();
        const actual = (name: string) => names?.get(name) ?? name;
        const tools = DSH_MEMORY_WORKFLOW_TOOLS.filter(name => registered.has(actual(name)) && memoryToolEnabled(name, role?.config.tools) &&
          (worker === undefined || workerTaskToolAllowed(actual(name), worker.declaredTools, worker.inheritedTools)));
        const broker = options.primaryDiscovery?.(agent)?.name ?? (worker?.toolPresentation?.mode === "discover" ? "graph_worker_tools" : undefined);
        const overview = broker && showWorkflowOverview(options, agent, session, tools.filter(name => name.startsWith("memory_")).map(actual));
        const context = { roleId, config: role?.config.memory, tools, presentation: worker?.toolPresentation?.mode,
          overview: overview ? `Find memory tools with ${broker} when prior decisions matter. Verify saved information against current evidence.` : undefined,
          discoveryTool: worker ? undefined : broker };
        const render = (store?: MemoryStore) => {
          const sections = buildMemoryContextSections({ ...context, store });
          return joinMemoryContextSections({
            ...sections,
            workflow: sections.workflow.replace(WORKFLOW_TOOL_ALIAS_RE, actual),
          });
        };
        let store: MemoryStore | undefined;
        try {
          if (tools.length && directory && isAbsolute(directory) && context.config?.inject !== false && context.config?.max_inject !== 0 &&
            tools.some(name => name === "memory_read" || name === "memory_recall" || name === "memory_list")) {
            store = MemoryStore.open(directory);
          }
          return render(store);
        } catch (error) {
          log.warn("Memory context unavailable", { error: error instanceof Error ? error.message : String(error) });
          return render();
        } finally {
          store?.close();
        }
      } catch (error) {
        // Prompt context is fail-soft: a throwing host resolver must not break
        // system prompt assembly (same contract as session-focus/recall).
        log.debug("Memory prompt context unavailable", { error: formatError(error) });
        return "";
      }
    },
  };
}
