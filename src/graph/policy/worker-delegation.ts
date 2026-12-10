import type { ResolvedRole, ResolvedSubAgent } from "../../types.ts";
import { WORKER_DELEGATION_GRAPH_TOOLS, type GraphToolName } from "../domain/worker-tools.ts";

export type WorkerDelegationRole = ResolvedRole | ResolvedSubAgent;

export function findGraphWorkerRole(
  roles: readonly WorkerDelegationRole[],
  id: string,
): WorkerDelegationRole | undefined {
  for (const role of roles) {
    if (role.id === id) return role;
    const child = findGraphWorkerRole(role.subagents, id);
    if (child !== undefined) return child;
  }
  return undefined;
}

/**
 * Whether a role may delegate strictly downward to its direct private subagents
 * when executing as a dispatched graph worker.
 */
export function canRoleDelegateAsWorker(role: WorkerDelegationRole | undefined): boolean {
  return role !== undefined && role.subagents.length > 0 && role.config.tools?.graph_declare !== false;
}

/**
 * Resolve graph delegation tools for a worker role.
 *
 * Only roles that own direct private subagents and have not disabled
 * `graph_declare` receive delegation tools. Leaf roles receive none.
 * When `publishedToolNames` is supplied, delegation requires `graph_declare`
 * and `graph_wait` to be registered on the host and restricts the granted set
 * to registered tools.
 */
export function workerDelegationToolsForRole(
  roles: readonly WorkerDelegationRole[],
  agentId: string | undefined,
  publishedToolNames?: ReadonlyMap<string, string>,
): readonly GraphToolName[] {
  if (!agentId) return Object.freeze([]);
  const role = findGraphWorkerRole(roles, agentId);
  if (!canRoleDelegateAsWorker(role)) return Object.freeze([]);
  if (publishedToolNames === undefined) return WORKER_DELEGATION_GRAPH_TOOLS;
  if (!publishedToolNames.has("graph_declare") || !publishedToolNames.has("graph_wait")) {
    return Object.freeze([]);
  }
  return Object.freeze(WORKER_DELEGATION_GRAPH_TOOLS.filter(name => publishedToolNames.has(name)));
}
