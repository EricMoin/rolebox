import type { ResolvedRole, ResolvedSubAgent } from "../types.ts";

type Agent = ResolvedRole | ResolvedSubAgent;

export function findRoleAgent(roles: readonly Agent[], agentId: string): Agent | undefined {
  for (const role of roles) {
    if (role.id === agentId) return role;
    const child = findRoleAgent(role.subagents, agentId);
    if (child) return child;
  }
  return undefined;
}

/**
 * Role assets include internal workflow details, so known actors see only their
 * own tree. An explicit actor that no longer resolves (renamed/stale agent id)
 * sees nothing. Only truly unattributed callers — no agent id at all — retain
 * the public top-level inventory, without private children.
 */
export function visibleRolesForAgent(roles: ResolvedRole[], agentId: string | undefined): ResolvedRole[] {
  if (agentId === undefined || agentId === "") {
    return roles.map(role => ({ ...role, subagents: [] }));
  }
  const ownRole = roles.find(role => findRoleAgent([role], agentId));
  return ownRole ? [ownRole] : [];
}
