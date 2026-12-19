import { buildMemoryContext } from "../memory/context.ts";
import { MemoryStore } from "../memory/store.ts";
import { buildComputerContext } from "../computer/context.ts";
import { buildBrowseContext } from "../browse/context.ts";
import { COMPUTER_TOOL_NAMES, roleGrantsComputerTool } from "../loader/computer-grants.ts";
import { BROWSE_TOOL_NAMES, roleGrantsBrowseTool } from "../loader/browse-grants.ts";
import { MEMORY_TOOL_NAMES } from "../memory/tool-policy.ts";
import { buildGraphWorkerToolGrantBlock } from "./graph-worker.ts";
import { isWorkerTaskTool, type GraphToolName, type WorkerToolPresentation } from "../graph/domain/worker-tools.ts";
import type { MemoryConfig } from "../memory/types.ts";
import type { Logger, ILogObj } from "../logger.ts";

export interface ProcessSystemPromptAgentConfig {
  readonly systemPrompt: string;
  readonly graphWorkerSystemPrompt?: string;
  readonly memory?: MemoryConfig;
  readonly toolPolicy?: Record<string, boolean>;
}

export interface ProcessSystemPromptWorkerTools {
  readonly baseline: readonly string[];
  readonly grants?: readonly string[];
  readonly inheritedTools?: readonly string[];
  readonly presentation?: WorkerToolPresentation;
  readonly proxies: readonly { readonly name: string }[];
  readonly delegationTools?: readonly GraphToolName[];
}

export interface ProcessSystemPromptInput {
  readonly agentConfig: ProcessSystemPromptAgentConfig;
  readonly agentId?: string;
  readonly systemPrompt?: string;
  /** Whether this spawn runs inside a graph-worker launch scope. */
  readonly graphWorkerActive: boolean;
  /** The dispatch request's agent, used as the role-id fallback. */
  readonly graphDispatchAgent?: string;
  /** Resolved per-worker tool face; absent for ordinary child sessions. */
  readonly workerTools?: ProcessSystemPromptWorkerTools;
  readonly workerToolAllowed?: (name: string) => boolean;
  /** True for a spawned durable-team member child process. */
  readonly teamMember?: boolean;
  readonly log: Logger<ILogObj>;
}

const TEAM_MEMBER_INSTRUCTIONS =
  "You are a durable team member session. Use team_send_event to publish every answer, task claim, completion or handoff to the team; your final assistant text is private. Use team_status to inspect team events and tasks and team_list_roles to list top-level roles. Team creation, membership changes and team resume are owned by the creator's top-level session and are not available in this session.";

function defaultWorkerToolAllowed(name: string, tools: ProcessSystemPromptWorkerTools): boolean {
  if (name === "graph_submit_outcome") return true;
  if (name === "bash" && tools.baseline.includes(name)) return true;
  return isWorkerTaskTool(name) && (tools.inheritedTools === undefined || tools.inheritedTools.includes(name));
}

/**
 * Assemble the effective system prompt for one spawned Pi child.
 *
 * Ordinary child sessions use the explicit per-prompt prompt or the agent
 * config prompt. A graph worker additionally gets the tool-grant block and the
 * computer/browse/memory context blocks restricted to the tools its node grant,
 * role policy and proxy face all admit — the same three-way restriction each
 * family has always applied.
 */
export function buildProcessSystemPrompt(input: ProcessSystemPromptInput): string {
  const { agentConfig, agentId, systemPrompt, graphWorkerActive,
    graphDispatchAgent, workerTools, log } = input;
  const rolePrompt = graphWorkerActive
    ? agentConfig.graphWorkerSystemPrompt ?? systemPrompt ?? agentConfig.systemPrompt
    : systemPrompt ?? agentConfig.systemPrompt;
  let effectivePrompt = workerTools
    ? rolePrompt + "\n\n" + buildGraphWorkerToolGrantBlock(
      workerTools.grants,
      workerTools.presentation,
      workerTools.baseline,
      workerTools.delegationTools ?? [],
    )
    : rolePrompt;
  if (workerTools) {
    const allowed = (name: string) => input.workerToolAllowed
      ? input.workerToolAllowed(name)
      : defaultWorkerToolAllowed(name, workerTools);
    const computerTools = COMPUTER_TOOL_NAMES.filter(name => allowed(name) &&
      roleGrantsComputerTool(agentConfig.toolPolicy, name) &&
      workerTools.proxies.some(tool => tool.name === name));
    const computerBlock = buildComputerContext({ tools: computerTools, presentation: workerTools.presentation?.mode });
    if (computerBlock) effectivePrompt += "\n\n" + computerBlock;
    // The same three restrictions for the browse family: the worker's node
    // grant admits the name, the role's tools: map grants it, and this
    // worker's proxy face actually carries it.
    const browseTools = BROWSE_TOOL_NAMES.filter(name => allowed(name) &&
      roleGrantsBrowseTool(agentConfig.toolPolicy, name) &&
      workerTools.proxies.some(tool => tool.name === name));
    const browseBlock = buildBrowseContext({ tools: browseTools, presentation: workerTools.presentation?.mode });
    if (browseBlock) effectivePrompt += "\n\n" + browseBlock;
    const memoryTools = MEMORY_TOOL_NAMES.filter((name) => allowed(name) &&
      workerTools.proxies.some((tool) => tool.name === name));
    const options = {
      roleId: agentId ?? graphDispatchAgent ?? "",
      config: agentConfig.memory,
      tools: memoryTools,
      presentation: workerTools.presentation?.mode,
    };
    const wantsSummaries = options.config?.inject !== false && (options.config?.max_inject ?? 10) > 0 &&
      memoryTools.some((name) => name === "memory_recall" || name === "memory_read" || name === "memory_list");
    let block: string;
    if (wantsSummaries) {
      let store: MemoryStore | undefined;
      try {
        store = MemoryStore.open(process.cwd());
        block = buildMemoryContext({ ...options, store });
      } catch (error) {
        log.debug("Worker memory summaries unavailable", { error: String(error) });
        block = buildMemoryContext(options);
      } finally {
        store?.close();
      }
    } else {
      block = buildMemoryContext(options);
    }
    if (block) effectivePrompt += "\n\n" + block;
  }
  if (input.teamMember) {
    effectivePrompt += "\n\n" + TEAM_MEMBER_INSTRUCTIONS;
  }
  return effectivePrompt;
}
