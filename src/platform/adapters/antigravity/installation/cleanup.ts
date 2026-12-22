/**
 * Antigravity uninstall cleanup.
 *
 * Removes one role's generated native agent and manifest entry, role skill
 * links pointing into the role, and — when no installed roles remain — the
 * plugin bundle under `{configDir}/plugins/rolebox`. Locally edited generated
 * agents are preserved and keep the bundle in place; other roles, built-in
 * skills, unrelated files and `config.json` are never touched.
 */

import type { UninstallRoleContext } from "../../../registry.ts";
import { antigravityPlatformPaths } from "../../../paths.ts";
import { removeRoleSkillSymlinks } from "../../../../sync/skill-symlinks.ts";
import { removeAntigravityAgentForRole } from "./agents.ts";
import { removeAntigravityPluginBundle } from "./plugin-bundle.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function cleanupAntigravityRole(ctx: UninstallRoleContext): void {
  const paths = antigravityPlatformPaths();
  let bundleHasPreservedContent = false;
  // Another source copy of the same role id keeps the native agent file
  // (keyed only by role id); only drop it once no copy of the role remains.
  if (!ctx.remainingRoleIds.includes(ctx.roleId)) {
    try {
      const result = removeAntigravityAgentForRole(ctx.roleId, { configDir: paths.configDir });
      if (result.preserved !== null) {
        bundleHasPreservedContent = true;
        ctx.report(
          `Warning: Native Antigravity agent '${result.preserved}' has local changes; it was preserved.`,
          "warn",
        );
      }
      // A remaining manifest entry means a preserved or otherwise still-recorded
      // agent file lives inside the plugin bundle; do not delete it with the bundle.
      if (result.remainingFiles > 0) bundleHasPreservedContent = true;
    } catch (error) {
      bundleHasPreservedContent = true;
      ctx.report(
        `Warning: Failed to clean up the Antigravity native agent for '${ctx.roleId}': ${errorMessage(error)}`,
        "warn",
      );
    }
  } else {
    bundleHasPreservedContent = true;
  }

  // Workspace/project-scope native agents (`<workspace>/.agents/agents`) are
  // fingerprinted separately; clean this role's managed file in every known
  // workspace when no other copy of the role ID remains.
  if (!ctx.remainingRoleIds.includes(ctx.roleId)) {
    for (const projectDir of ctx.workspaceDirs ?? []) {
      try {
        const result = removeAntigravityAgentForRole(ctx.roleId, {
          configDir: paths.configDir,
          projectDir,
        });
        if (result.preserved !== null) {
          ctx.report(
            `Warning: Workspace Antigravity agent '${result.preserved}' in ${projectDir} has local changes; it was preserved.`,
            "warn",
          );
        }
      } catch (error) {
        ctx.report(
          `Warning: Failed to clean up the workspace Antigravity agent for '${ctx.roleId}' in ${projectDir}: ${errorMessage(error)}`,
          "warn",
        );
      }
    }
  }

  try {
    removeRoleSkillSymlinks(paths.skillsDir, ctx.rolePath, ctx.report);
  } catch (error) {
    ctx.report(
      `Warning: Failed to clean up Antigravity role skill links: ${errorMessage(error)}`,
      "warn",
    );
  }

  if (ctx.remainingRoleIds.length > 0) return;
  if (bundleHasPreservedContent) return;
  try {
    removeAntigravityPluginBundle(paths.configDir);
  } catch (error) {
    ctx.report(
      `Warning: Failed to remove the Antigravity plugin bundle: ${errorMessage(error)}`,
      "warn",
    );
  }
}
