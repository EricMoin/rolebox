import { isAbsolute } from "node:path";
import {
  buildGraphWorkerRolePrompt,
  buildGraphWorkerToolGrantBlock,
} from "../../../../prompt/graph-worker.ts";
import {
  findGraphWorkerRole,
  workerDelegationToolsForRole,
} from "../../../../graph/policy/worker-delegation.ts";
import type { ResolvedRole } from "../../../../types.ts";
import type { WorkerToolPresentation } from "../../../../graph/domain/worker-tools.ts";

export function prepareDshGraphWorkerRolePrompt(
  roles: readonly ResolvedRole[],
  agentId: string,
  publishedToolNames?: ReadonlyMap<string, string>,
): string {
  const agent = findGraphWorkerRole(roles, agentId);
  if (!agent) throw new Error(`Graph worker agent is not resolved: ${agentId}`);
  return buildGraphWorkerRolePrompt(agent, {
    resourceTool: "files",
    canDelegate: true,
    ...(publishedToolNames === undefined ? {} : { publishedToolNames }),
  });
}

export function prepareDshGraphWorkerExecutionPrompt(
  roles: readonly ResolvedRole[], agentId: string, workspace: string,
  declaredTools?: readonly string[], presentation?: WorkerToolPresentation,
  publishedToolNames?: ReadonlyMap<string, string>,
): string {
  if (typeof workspace !== "string" || workspace.trim().length === 0 || !isAbsolute(workspace)) {
    throw new Error(`The 'workspace' argument must be a non-blank absolute path: ${JSON.stringify(workspace)}`);
  }
  const agent = findGraphWorkerRole(roles, agentId);
  if (!agent) throw new Error(`Graph worker agent is not resolved: ${agentId}`);
  const delegationTools = workerDelegationToolsForRole(roles, agentId, publishedToolNames);
  return [
    buildGraphWorkerToolGrantBlock(declaredTools, presentation, ["graph_submit_outcome"], delegationTools, publishedToolNames),
    "DSH applies the assigned worker role's tool settings within this session's tool catalog. Choose direct calls from the tools listed for this step. If a required command is unavailable, " +
      "use the available tools for the rest of the task and report the unrun check in your outcome.",
    `Worker workspace: ${workspace}. The host's working-directory behavior, permissions and sandbox policy apply.`,
    "JSON fallback applies only when completion is explicit or unspecified. If your final turn completes normally without an accepted settlement, " +
      "the host may derive an outcome from exactly one fenced ```json block across that turn's assistant text. Put it at the end of your final message: " +
      "{\"outcome_id\": \"<declared outcome>\", \"data\": <payload>, \"evidence_refs\": [\"<path>\"]}. " +
      "Only outcome_id is required; omit unused optional fields and include no other keys or credential. " +
      "A prior rejected or refused submission does not disable this fallback. The host must authenticate the execution and apply the same outcome, " +
      "schema and acceptance checks; correct any reported issues first. Failed or aborted turns are ineligible. " +
      "Natural-completion nodes use the plan's pinned outcome instead.",
  ].filter(Boolean).join("\n\n");
}
