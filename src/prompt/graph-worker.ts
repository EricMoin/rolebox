import type { ResolvedRole, ResolvedSubAgent } from "../types.ts";
import { workerPresentationTools, type WorkerToolPresentation } from "../graph/domain/worker-tools.ts";
import type { GraphToolName } from "../graph/host/tool-binding.ts";
import {
  canRoleDelegateAsWorker,
  findGraphWorkerRole,
  workerDelegationToolsForRole,
} from "../graph/policy/worker-delegation.ts";
import { buildAgentPrompt, buildFunctionBlock, type AgentPromptOptions } from "./builder.ts";
import { WORKER_TOOL_DISCOVERY_GUIDANCE } from "./worker-tool-discovery.ts";

export { findGraphWorkerRole, workerDelegationToolsForRole };

type WorkerRole = ResolvedRole | ResolvedSubAgent;

function publishedGraphToolName(
  tool: string,
  publishedToolNames?: ReadonlyMap<string, string>,
): string {
  return publishedToolNames?.get(tool) ?? tool;
}

/** Workers cannot activate functions through the parent's conversation machinery. */
export function buildGraphWorkerFunctionBlock(role: WorkerRole): string {
  const active = new Set(role.auto_activate ?? role.config.auto_activate ?? []);
  return buildFunctionBlock(role.functions.filter(fn => active.has(fn.name)));
}

export function buildGraphWorkerToolGrantBlock(
  _declaredTools: readonly string[] | undefined,
  presentation?: WorkerToolPresentation,
  baseline: readonly string[] = ["graph_submit_outcome"],
  delegationTools: readonly GraphToolName[] = [],
  publishedToolNames?: ReadonlyMap<string, string>,
): string {
  const nameOf = (tool: string) => publishedGraphToolName(tool, publishedToolNames);
  const submitName = nameOf("graph_submit_outcome");
  const declareName = nameOf("graph_declare");
  const waitName = nameOf("graph_wait");
  const statusName = nameOf("graph_status");
  const controlName = nameOf("graph_control");
  const visibleBaseline = publishedToolNames
    ? baseline.filter(tool => publishedToolNames.has(tool)).map(nameOf)
    : [...baseline];
  const visibleDelegation = publishedToolNames
    ? delegationTools.filter(tool => publishedToolNames.has(tool)).map(nameOf)
    : [...delegationTools];
  const entries = [...visibleBaseline, ...visibleDelegation, ...workerPresentationTools(presentation)].join(", ");
  const guidance = presentation?.mode === "discover"
    ? ` ${WORKER_TOOL_DISCOVERY_GUIDANCE} Use graph_worker_tools to list/search authorized host tools when you need a name. Discovery cannot grant additional permissions.`
    : presentation?.mode === "code"
      ? ` Call them directly when exposed. Use graph_worker_tools to list/search authorized host tools and inspect their schemas, then graph_worker_code to call them from JavaScript. Discovery cannot grant additional permissions. Submit the outcome separately using ${submitName}.`
      : " Call them directly when exposed.";
  const delegationGuidance = visibleDelegation.length > 0
    ? " You may declare a sub-graph targeting only your own direct child sub-agents listed under ## Available sub-agents (never top-level roles or other roles' sub-agents). " +
      `Call ${waitName} in the same turn after ${declareName} so this worker stays active until the sub-graph reaches complete, stopped, or attention (on timeout, call ${waitName} again with the returned graph_id and run_id); do not end your turn while a sub-graph is running. ` +
      `${statusName} and ${controlName} apply only to graphs declared by your own session; you cannot inspect or control the parent graph.`
    : " Graph control tools and recursive agent dispatch remain unavailable.";
  return "Use the task tools authorized for this worker." + guidance + " Worker entry points are " + entries +
    "." + delegationGuidance;
}

function buildWorkerSubagentInstructions(publishedToolNames?: ReadonlyMap<string, string>): string {
  const nameOf = (tool: string) => publishedGraphToolName(tool, publishedToolNames);
  const declareName = nameOf("graph_declare");
  const waitName = nameOf("graph_wait");
  const statusName = nameOf("graph_status");
  const controlName = nameOf("graph_control");
  const submitName = nameOf("graph_submit_outcome");
  return (
    "You can delegate sub-tasks strictly downward to these direct private sub-agents through the graph outcome protocol.\n" +
    `Declare a version-3 sub-graph with ${declareName} naming each node's agent (only IDs from this list — never top-level roles or other roles' sub-agents), prompt, outcomes and edges.\n` +
    `Immediately after ${declareName}, call ${waitName}(graph_id=...) in the SAME turn so this worker stays active until the sub-graph reaches complete, stopped, or attention (on timeout, call ${waitName} again with the returned graph_id and run_id). Do not end your turn while waiting for a sub-graph.\n` +
    `Use ${statusName}(graph_id=..., include_output=true) and ${controlName} only for sub-graphs declared by your own session; parent graphs remain inaccessible.\n` +
    `Once your sub-graph completes, synthesize the verified results and settle your own assigned attempt with ${submitName}.`
  );
}

export function buildGraphWorkerRolePrompt(
  role: WorkerRole,
  options: Pick<AgentPromptOptions, "resourceTool" | "references"> & {
    skills?: WorkerRole["skills"];
    canDelegate?: boolean;
    publishedToolNames?: ReadonlyMap<string, string>;
  } = {},
): string {
  const hostSupportsDelegation =
    options.publishedToolNames === undefined ||
    (options.publishedToolNames.has("graph_declare") && options.publishedToolNames.has("graph_wait"));
  const canDelegate =
    options.canDelegate === true &&
    canRoleDelegateAsWorker(role) &&
    hostSupportsDelegation;
  const subagents = canDelegate
    ? role.subagents.map(({ id, config }) => ({ id, name: config.name, description: config.description }))
    : [];
  return [
    buildAgentPrompt(role.config, options.skills ?? role.skills, {
      references: options.references ?? role.references,
      resourceTool: options.resourceTool,
      canDelegate,
      ...(subagents.length > 0
        ? { subagents, subagentInstruction: buildWorkerSubagentInstructions(options.publishedToolNames) }
        : {}),
    }),
    buildGraphWorkerFunctionBlock(role),
  ].filter(Boolean).join("\n\n");
}
