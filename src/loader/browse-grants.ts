/**
 * Role policy for browse tools. Tools are allowed by default; an exact rule
 * takes precedence over the longest matching trailing-star prefix. The global
 * registration gate and graph node grants remain independent restrictions.
 *
 * Mirrors `computer-grants.ts`: a role's `role.yaml` `tools:` map is the only
 * per-role source, an absent map allows the family, and a named role that the
 * resolved set does not contain is denied rather than assumed unrestricted.
 */

import type { ResolvedRole } from "../types.ts";
import { roleToolGranted, roleToolGrantHint } from "../utils/tool-grant.ts";
import { decideFamilyToolGrant, type ToolGrantDecision } from "./tool-grants.ts";

/** Kept independent of the browser driver stack; tests check registry parity. */
export const BROWSE_TOOL_NAMES = [
  "browse_status",
  "browse_open",
  "browse_snapshot",
  "browse_read",
  "browse_click",
  "browse_drag",
  "browse_type",
  "browse_press",
  "browse_select",
  "browse_hover",
  "browse_scroll",
  "browse_wait",
  "browse_eval",
  "browse_screenshot",
  "browse_record",
  "browse_upload",
  "browse_downloads",
  "browse_dialog",
  "browse_tabs",
  "browse_history",
  "browse_console",
  "browse_network",
  "browse_cookies",
  "browse_close",
] as const;

export type BrowseToolName = (typeof BROWSE_TOOL_NAMES)[number];
export const BROWSE_TOOL_PREFIX = "browse_";
export const BROWSE_TOOL_WILDCARD = "browse_*";

/** Prefix matching also covers future members of the family. */
export function isBrowseToolName(name: string): boolean {
  return name.startsWith(BROWSE_TOOL_PREFIX);
}

export function isRegisteredBrowseToolName(name: string): name is BrowseToolName {
  return (BROWSE_TOOL_NAMES as readonly string[]).includes(name);
}

export function roleGrantsBrowseTool(
  tools: Record<string, boolean> | undefined,
  toolName: string,
): boolean {
  return roleToolGranted(tools, toolName);
}

export function browseToolGrantHint(toolName: string): string {
  return roleToolGrantHint(toolName);
}

export type BrowseGrantDecision = ToolGrantDecision;

export function decideBrowseToolGrant(input: {
  toolName: string;
  roleId: string | null | undefined;
  roles: readonly ResolvedRole[];
}): BrowseGrantDecision {
  return decideFamilyToolGrant({
    familyLabel: "Browse",
    toolName: input.toolName,
    roleId: input.roleId,
    roles: input.roles,
  });
}
