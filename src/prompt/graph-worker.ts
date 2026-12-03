import type { ResolvedRole, ResolvedSubAgent } from "../types.ts";
import { workerPresentationTools, type WorkerToolPresentation } from "../graph/domain/worker-tools.ts";
import { buildAgentPrompt, buildFunctionBlock, type AgentPromptOptions } from "./builder.ts";
import { WORKER_TOOL_DISCOVERY_GUIDANCE } from "./worker-tool-discovery.ts";

type WorkerRole = ResolvedRole | ResolvedSubAgent;

export function findGraphWorkerRole(roles: readonly WorkerRole[], id: string): WorkerRole | undefined {
  for (const role of roles) {
    if (role.id === id) return role;
    const child = findGraphWorkerRole(role.subagents, id);
    if (child !== undefined) return child;
  }
  return undefined;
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
): string {
  const entries = [...baseline, ...workerPresentationTools(presentation)].join(", ");
  const guidance = presentation?.mode === "discover"
    ? ` ${WORKER_TOOL_DISCOVERY_GUIDANCE} Use graph_worker_tools to list/search authorized host tools when you need a name. Discovery cannot grant additional permissions.`
    : presentation?.mode === "code"
      ? " Call them directly when exposed. Use graph_worker_tools to list/search authorized host tools and inspect their schemas, then graph_worker_code to call them from JavaScript. Discovery cannot grant additional permissions. Submit the outcome separately using graph_submit_outcome."
      : " Call them directly when exposed.";
  return "Use the task tools authorized for this worker." + guidance + " Worker entry points are " + entries +
    ". Graph control tools and recursive agent dispatch remain unavailable.";
}

export function buildGraphWorkerRolePrompt(
  role: WorkerRole,
  options: Pick<AgentPromptOptions, "resourceTool" | "references"> & { skills?: WorkerRole["skills"] } = {},
): string {
  return [
    buildAgentPrompt(role.config, options.skills ?? role.skills, {
      references: options.references ?? role.references,
      resourceTool: options.resourceTool,
      canDelegate: false,
    }),
    buildGraphWorkerFunctionBlock(role),
  ].filter(Boolean).join("\n\n");
}
