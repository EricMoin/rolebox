/** Shared per-role grant decision for the browse and computer tool families. */

import type { ResolvedRole, ResolvedSubAgent } from "../types.ts";
import { roleToolGranted, roleToolGrantHint } from "../utils/tool-grant.ts";

export type ToolGrantDecision =
  | { readonly granted: true }
  | { readonly granted: false; readonly reason: string };

function findRole(
  roles: readonly (ResolvedRole | ResolvedSubAgent)[],
  id: string,
): ResolvedRole | ResolvedSubAgent | undefined {
  for (const role of roles) {
    if (role.id === id) return role;
    const child = findRole(role.subagents, id);
    if (child) return child;
  }
  return undefined;
}

/** A base agent is allowed; a named role must resolve to its current config. */
export function decideFamilyToolGrant(input: {
  familyLabel: "Browse" | "Computer";
  toolName: string;
  roleId: string | null | undefined;
  roles: readonly ResolvedRole[];
}): ToolGrantDecision {
  const { familyLabel, toolName, roleId, roles } = input;
  if (roleId === null || roleId === undefined || roleId.length === 0) return { granted: true };
  const role = findRole(roles, roleId);
  if (role === undefined) {
    return {
      granted: false,
      reason: `${familyLabel} use denied for role "${roleId}": the role is not in the resolved role set, so its policy for "${toolName}" cannot be checked.`,
    };
  }
  if (!roleToolGranted(role.config.tools, toolName)) {
    return {
      granted: false,
      reason: `${familyLabel} use denied for role "${roleId}": its role.yaml tools: map disables "${toolName}" — ${roleToolGrantHint(toolName)}.`,
    };
  }
  return { granted: true };
}
