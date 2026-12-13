/**
 * Antigravity role tool-policy evaluator.
 *
 * Shared by the Antigravity native-agent generator (`agents.ts`), the MCP
 * server runtime, and the `PreToolUse` lifecycle hook. Evaluates a role's
 * `permission.deny` patterns and `tools` rules (exact native name, then alias
 * exact match with deny-over-allow, then longest trailing-star wildcard with
 * deny-over-allow) across both rolebox MCP tools (stripping optional
 * Antigravity plugin prefixes) and native Antigravity tools across App, CLI,
 * and IDE surfaces.
 */

import type { ResolvedRole, ResolvedSubAgent } from "../../../types.ts";
import { findGraphWorkerRole } from "../../../prompt/graph-worker.ts";

/** Canonical Antigravity native tools written to `agents/*.md` frontmatter. */
export const ANTIGRAVITY_NATIVE_TOOLS = [
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "manage_task",
  "search_web",
] as const;

export type AntigravityNativeTool = (typeof ANTIGRAVITY_NATIVE_TOOLS)[number];

const READ_ALIASES = [
  "read_file",
  "read",
  "view_file",
  "glob",
  "grep",
  "grep_search",
  "find_by_name",
  "list_dir",
] as const;

const EDIT_ALIASES = [
  "edit_file",
  "edit",
  "multiedit",
  "patch",
  "replace_file_content",
  "multi_replace_file_content",
] as const;

const WRITE_ALIASES = ["write_file", "write", "write_to_file"] as const;

const COMMAND_ALIASES = [
  "run_command",
  "bash",
  "shell",
  "shell_tool",
  "exec_command",
  "terminal",
] as const;

const MANAGE_TASK_ALIASES = [
  "manage_task",
  "bash",
  "shell",
  "shell_tool",
  "exec_command",
  "terminal",
] as const;

const SEARCH_WEB_ALIASES = ["search_web", "web_search", "web_fetch", "webfetch"] as const;

/** Rolebox tool-config / permission aliases mapped to each canonical native tool. */
export const ANTIGRAVITY_NATIVE_TOOL_ALIASES: Record<AntigravityNativeTool, readonly string[]> = {
  read_file: READ_ALIASES,
  edit_file: EDIT_ALIASES,
  write_file: WRITE_ALIASES,
  run_command: COMMAND_ALIASES,
  manage_task: MANAGE_TASK_ALIASES,
  search_web: SEARCH_WEB_ALIASES,
};

/**
 * Reverse alias map from Antigravity native tool names (including IDE/CLI tool
 * names observed in `PreToolUse` hooks) to rolebox canonical alias groups.
 */
const NATIVE_TO_ROLEBOX_ALIASES: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["read_file", READ_ALIASES],
  ["view_file", READ_ALIASES],
  ["grep_search", READ_ALIASES],
  ["find_by_name", READ_ALIASES],
  ["list_dir", READ_ALIASES],
  ["edit_file", EDIT_ALIASES],
  ["replace_file_content", EDIT_ALIASES],
  ["multi_replace_file_content", EDIT_ALIASES],
  ["write_file", WRITE_ALIASES],
  ["write_to_file", WRITE_ALIASES],
  ["run_command", COMMAND_ALIASES],
  ["manage_task", MANAGE_TASK_ALIASES],
  ["search_web", SEARCH_WEB_ALIASES],
]);

const ANTIGRAVITY_EXTRA_NATIVE_TOOLS: ReadonlySet<string> = new Set([
  "call_mcp_tool",
  "schedule",
  "list_resources",
  "read_resource",
  "invoke_subagent",
  "define_subagent",
  "send_message",
  "manage_subagents",
  "ask_question",
  "generate_image",
  "update_focus",
  "update_steps",
  "search_marketplace",
  "run_workflow",
  "swarm",
  "list_plugin_accounts",
]);

export const ALL_ANTIGRAVITY_NATIVE_ALIASES: ReadonlySet<string> = new Set(
  Object.values(ANTIGRAVITY_NATIVE_TOOL_ALIASES).flat(),
);

const MCP_PREFIXES = ["mcp_rolebox_rolebox_", "mcp_rolebox_", "rolebox__", "rolebox:"] as const;

/**
 * Tools that remain callable even under restrictive role policies so a session
 * can always inspect or switch roles and submit declared graph outcomes.
 */
export const ANTIGRAVITY_POLICY_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "graph_submit_outcome",
  "role_list",
  "role_current",
  "role_switch",
]);

/** Strip optional Antigravity MCP server/plugin prefixes from a tool name. */
export function normalizeAntigravityToolName(name: string): string {
  for (const prefix of MCP_PREFIXES) {
    if (name.startsWith(prefix) && name.length > prefix.length) {
      return name.slice(prefix.length);
    }
  }
  return name;
}

/** Whether a `call_mcp_tool` `ServerName` identifies the rolebox MCP server. */
export function isRoleboxMcpServerName(serverName: string): boolean {
  return serverName === "rolebox" || serverName === "rolebox_rolebox";
}

/** Whether a raw `PreToolUse` tool name refers to a built-in Antigravity native tool. */
export function isAntigravityNativeToolName(name: string): boolean {
  return NATIVE_TO_ROLEBOX_ALIASES.has(name) || ANTIGRAVITY_EXTRA_NATIVE_TOOLS.has(name);
}

/** Whether a raw `PreToolUse` tool name carries a rolebox MCP prefix. */
export function hasAntigravityMcpPrefix(name: string): boolean {
  return MCP_PREFIXES.some((prefix) => name.startsWith(prefix) && name.length > prefix.length);
}

function matchesPattern(name: string, pattern: string): boolean {
  return pattern === name || (pattern.endsWith("*") && name.startsWith(pattern.slice(0, -1)));
}

/**
 * Evaluate `config.permission.deny` and `config.tools` for one tool name
 * (native or rolebox MCP). Used identically by `agents.ts`, `PreToolUse`, and
 * the MCP server runtime so static frontmatter and runtime enforcement agree.
 */
export function antigravityConfigToolAllowed(
  config: ResolvedRole["config"] | ResolvedSubAgent["config"],
  toolName: string,
): boolean {
  const normalized = normalizeAntigravityToolName(toolName);
  const mapped = NATIVE_TO_ROLEBOX_ALIASES.get(normalized);
  const candidates = Array.isArray(mapped) ? mapped : [normalized];
  const deny = config.permission?.deny ?? [];

  for (const candidate of candidates) {
    if (deny.some((pattern) => matchesPattern(candidate, pattern))) {
      return false;
    }
  }

  const tools = config.tools;
  if (!tools) return true;

  // 1. Exact rule on the normalized tool name itself takes highest precedence.
  if (Object.hasOwn(tools, normalized)) {
    return tools[normalized] === true;
  }

  // 2. Exact rule on any mapped alias (denial wins on conflict across aliases).
  let hasExplicitAllow = false;
  for (const candidate of candidates) {
    if (!Object.hasOwn(tools, candidate)) continue;
    if (tools[candidate] === false) return false;
    if (tools[candidate] === true) hasExplicitAllow = true;
  }
  if (hasExplicitAllow) return true;

  // 3. Longest matching trailing-star wildcard across candidates (denial wins ties).
  let bestLength = -1;
  let bestGrant: boolean | undefined;
  for (const [pattern, allowed] of Object.entries(tools)) {
    if (!pattern.endsWith("*")) continue;
    const prefix = pattern.slice(0, -1);
    if (!candidates.some((candidate) => candidate.startsWith(prefix))) continue;
    if (pattern.length > bestLength) {
      bestLength = pattern.length;
      bestGrant = allowed === true;
    } else if (pattern.length === bestLength && allowed === false) {
      bestGrant = false;
    }
  }

  return bestGrant ?? true;
}

/**
 * Determine whether `roleId` permits calling `toolName`.
 *
 * - Empty `roleId` (no active role) is always allowed.
 * - An unknown non-empty `roleId` fails closed (`false`).
 * - `permission.deny` wins over `tools` grants.
 * - For Antigravity native tools (`run_command`, `edit_file`, `view_file`, etc.),
 *   candidate aliases (`bash`, `edit`, `read`, etc.) are checked so a standard
 *   rolebox role works without Antigravity-specific YAML edits.
 */
export function antigravityRoleToolAllowed(
  roles: readonly ResolvedRole[],
  roleId: string,
  toolName: string,
): boolean {
  if (!roleId) return true;
  const role = findGraphWorkerRole(roles, roleId);
  if (!role) return false;
  return antigravityConfigToolAllowed(role.config, toolName);
}
