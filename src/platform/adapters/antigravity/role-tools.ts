/**
 * In-session role management tools for Antigravity (`role_list`,
 * `role_current`, `role_switch`).
 *
 * Switching a role updates the shared per-conversation state store so the
 * `PreInvocation` hook injects the new role's prompt into the conversation
 * trajectory and both the `PreToolUse` hook and MCP server enforce the new
 * role's tool permissions immediately.
 */

import { z } from "zod";
import type { ResolvedRole } from "../../../types.ts";
import type { CanonicalToolDef } from "../../types.ts";
import type { AntigravitySessionAdapter } from "./session.ts";

export function createAntigravityRoleTools(
  roles: readonly ResolvedRole[],
  sessions: AntigravitySessionAdapter,
): Record<string, CanonicalToolDef> {
  const role_list: CanonicalToolDef = {
    description:
      "List installed rolebox public roles available in this Antigravity workspace and show which role is currently active in this conversation.",
    args: {},
    async execute(_args, context) {
      const active = sessions.agentOf(context.sessionID);
      if (roles.length === 0) {
        return "No rolebox roles are currently installed or configured in this workspace.";
      }
      const lines = roles.map((role) => {
        const marker = role.id === active ? " [ACTIVE]" : "";
        const model = role.config.model ? ` (model: ${role.config.model})` : "";
        const subagents =
          role.subagents.length > 0
            ? ` — private graph children: ${role.subagents.map((s) => s.id).join(", ")}`
            : "";
        return `- ${role.id}${marker}: ${role.config.description || role.config.name || role.id}${model}${subagents}`;
      });
      return [
        active ? `Active role: ${active}` : "Active role: (none)",
        "",
        "Available roles:",
        ...lines,
      ].join("\n");
    },
  };

  const role_current: CanonicalToolDef = {
    description: "Report the currently active rolebox role for this Antigravity conversation.",
    args: {},
    async execute(_args, context) {
      const active = sessions.agentOf(context.sessionID);
      if (!active) {
        return "No rolebox role is currently active in this conversation. Call `role_list` to see installed roles or `role_switch` to activate one.";
      }
      const role = roles.find((r) => r.id === active);
      if (!role) {
        return `Active role ID is "${active}", which is not present in the current resolved role tree.`;
      }
      return [
        `Active role: ${role.id} (${role.config.name || role.id})`,
        `Description: ${role.config.description}`,
        ...(role.config.model ? [`Model: ${role.config.model}`] : []),
        ...(role.skills.length > 0
          ? [`Skills: ${role.skills.map((s) => s.name).join(", ")}`]
          : []),
        ...(role.subagents.length > 0
          ? [`Private children: ${role.subagents.map((s) => s.id).join(", ")}`]
          : []),
      ].join("\n");
    },
  };

  const role_switch: CanonicalToolDef = {
    description:
      "Activate a public rolebox role for this Antigravity conversation, or pass clear=true (or an empty role string) to deactivate the active role. Takes effect immediately for tool policies and injects the role prompt on the next model invocation.",
    args: {
      role: z
        .string()
        .optional()
        .describe("Public role ID to activate (omit or pass empty string with clear=true to deactivate)."),
      clear: z
        .boolean()
        .optional()
        .describe("Set true to clear the active role and return to the default Antigravity agent."),
    },
    async execute(args, context) {
      const requested = typeof args.role === "string" ? args.role.trim() : "";
      if (args.clear === true || requested.length === 0) {
        sessions.setActiveRole(context.sessionID, null);
        return "Cleared the active rolebox role for this conversation.";
      }

      const target = roles.find((r) => r.id === requested);
      if (!target) {
        const available = roles.map((r) => r.id).join(", ") || "(none)";
        return {
          output: `Role "${requested}" is not an installed public role. Available public roles: ${available}`,
          metadata: { error: true },
        };
      }

      sessions.setActiveRole(context.sessionID, target.id);
      return [
        `Switched active role to "${target.id}" (${target.config.name || target.id}).`,
        "The PreInvocation hook will inject the role prompt on the next turn and PreToolUse/MCP tool policies are active now.",
        "",
        target.prompt,
      ].join("\n");
    },
  };

  return { role_list, role_current, role_switch };
}
