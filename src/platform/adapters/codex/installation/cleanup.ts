/**
 * Codex uninstall cleanup.
 *
 * Removes artifacts created by `rolebox sync codex` for one role: its managed
 * native agent and manifest entry, role skill links pointing into the role,
 * and — when no installed roles remain — the plugin marketplace bundle and
 * `config.toml` registration. Other roles, built-in skills and unrelated user
 * files stay untouched, and repeated calls are no-ops.
 */

import { join } from "node:path";
import type { UninstallRoleContext } from "../../../registry.ts";
import { codexPlatformPaths } from "../../../paths.ts";
import { removeRoleSkillSymlinks } from "../../../../sync/skill-symlinks.ts";
import { removeCodexAgentForRole } from "./agents.ts";
import { removeCodexPluginBundle, unregisterCodexPlugin } from "./plugin-bundle.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function cleanupCodexRole(ctx: UninstallRoleContext): void {
  const paths = codexPlatformPaths();
  // Another source copy of the same role id keeps the native agent file
  // (keyed only by role id); only drop it once no copy of the role remains.
  if (!ctx.remainingRoleIds.includes(ctx.roleId)) {
    try {
      const result = removeCodexAgentForRole(ctx.roleId, { codexHome: paths.configDir });
      if (result.preserved !== null) {
        ctx.report(
          `Warning: Native Codex agent '${result.preserved}' has local changes; it was preserved.`,
          "warn",
        );
      }
    } catch (error) {
      ctx.report(
        `Warning: Failed to clean up the Codex native agent for '${ctx.roleId}': ${errorMessage(error)}`,
        "warn",
      );
    }
    // Workspace/project-scope native agents (`<workspace>/.codex/agents`) are
    // fingerprinted separately; clean this role's managed file in known
    // workspaces when no other copy of the role ID remains.
    for (const projectDir of ctx.workspaceDirs ?? []) {
      try {
        const result = removeCodexAgentForRole(ctx.roleId, {
          codexHome: paths.configDir,
          projectDir,
        });
        if (result.preserved !== null) {
          ctx.report(
            `Warning: Workspace Codex agent '${result.preserved}' in ${projectDir} has local changes; it was preserved.`,
            "warn",
          );
        }
      } catch (error) {
        ctx.report(
          `Warning: Failed to clean up the workspace Codex agent for '${ctx.roleId}' in ${projectDir}: ${errorMessage(error)}`,
          "warn",
        );
      }
    }
  }

  try {
    removeRoleSkillSymlinks(paths.skillsDir, ctx.rolePath, ctx.report);
  } catch (error) {
    ctx.report(
      `Warning: Failed to clean up Codex role skill links: ${errorMessage(error)}`,
      "warn",
    );
  }

  if (ctx.remainingRoleIds.length > 0) return;

  const configPath = join(paths.configDir, "config.toml");
  try {
    unregisterCodexPlugin(configPath);
  } catch (error) {
    ctx.report(
      `Warning: Failed to unregister the Codex plugin in ${configPath}: ${errorMessage(error)}`,
      "warn",
    );
  }
  try {
    removeCodexPluginBundle(paths.configDir);
  } catch (error) {
    ctx.report(
      `Warning: Failed to remove the Codex plugin bundle: ${errorMessage(error)}`,
      "warn",
    );
  }
}
