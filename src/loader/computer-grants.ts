/**
 * Role policy for computer tools. Tools are allowed by default; an exact rule
 * takes precedence over the longest matching trailing-star prefix. The global
 * registration gate and graph node grants remain independent restrictions.
 */

import type { ResolvedRole } from "../types.ts";
import { roleToolGranted, roleToolGrantHint } from "../utils/tool-grant.ts";
import { decideFamilyToolGrant, type ToolGrantDecision } from "./tool-grants.ts";

/** Kept independent of the computer driver stack; tests check registry parity. */
export const COMPUTER_TOOL_NAMES = [
  "computer_screenshot",
  "computer_windows",
  "computer_click",
  "computer_move",
  "computer_type",
  "computer_key",
  "computer_permissions",
  "computer_scroll",
  "computer_drag",
  "computer_focus",
  "computer_displays",
  "computer_status",
  "computer_record",
  "computer_virtual",
] as const;

export type ComputerToolName = (typeof COMPUTER_TOOL_NAMES)[number];
export const COMPUTER_TOOL_PREFIX = "computer_";
export const COMPUTER_TOOL_WILDCARD = "computer_*";

/** Prefix matching also covers future members of the family. */
export function isComputerToolName(name: string): boolean {
  return name.startsWith(COMPUTER_TOOL_PREFIX);
}

export function isRegisteredComputerToolName(name: string): name is ComputerToolName {
  return (COMPUTER_TOOL_NAMES as readonly string[]).includes(name);
}

export function roleGrantsComputerTool(
  tools: Record<string, boolean> | undefined,
  toolName: string,
): boolean {
  return roleToolGranted(tools, toolName);
}

export function computerToolGrantHint(toolName: string): string {
  return roleToolGrantHint(toolName);
}

export type ComputerGrantDecision = ToolGrantDecision;

export function decideComputerToolGrant(input: {
  toolName: string;
  roleId: string | null | undefined;
  roles: readonly ResolvedRole[];
}): ComputerGrantDecision {
  return decideFamilyToolGrant({
    familyLabel: "Computer",
    toolName: input.toolName,
    roleId: input.roleId,
    roles: input.roles,
  });
}
