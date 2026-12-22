/**
 * Pi uninstall cleanup.
 *
 * Removes role skill links pointing into the uninstalled role, and — when no
 * installed roles remain — the extension entry `rolebox sync pi` registered in
 * `<configDir>/settings.json`. Package registrations, other settings entries,
 * built-in skills and the settings file mode are preserved.
 */

import type { UninstallRoleContext } from "../../../registry.ts";
import { piPlatformPaths } from "../../../paths.ts";
import { resolvePackageRoot } from "../../shared/installation-files.ts";
import { removeRoleSkillSymlinks } from "../../../../sync/skill-symlinks.ts";
import { piExtensionEntryPath } from "./sync.ts";
import { unregisterPiExtension } from "./settings.ts";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function cleanupPiRole(ctx: UninstallRoleContext): void {
  const paths = piPlatformPaths();
  try {
    removeRoleSkillSymlinks(paths.skillsDir, ctx.rolePath, ctx.report);
  } catch (error) {
    ctx.report(
      `Warning: Failed to clean up Pi role skill links: ${errorMessage(error)}`,
      "warn",
    );
  }

  if (ctx.remainingRoleIds.length > 0) return;
  try {
    const packageRoot = resolvePackageRoot(import.meta.url);
    const result = unregisterPiExtension(paths.configDir, piExtensionEntryPath(packageRoot));
    if (result.invalid) {
      ctx.report(
        `Warning: Left Pi settings unchanged because ${result.settingsPath} is not valid JSON.`,
        "warn",
      );
    }
  } catch (error) {
    ctx.report(
      `Warning: Failed to unregister the Pi extension: ${errorMessage(error)}`,
      "warn",
    );
  }
}
