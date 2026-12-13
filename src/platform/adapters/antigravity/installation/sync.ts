/**
 * Antigravity post-sync installation step.
 *
 * `rolebox sync antigravity` deploys role symlinks and then invokes this
 * descriptor-owned hook to write the self-contained Antigravity plugin bundle
 * under `{configDir}/plugins/rolebox` (`plugin.json`, `mcp_config.json`,
 * `hooks.json`, `rules/AGENTS.md`, `skills` symlink) and sync native public
 * custom-agent `.md` files plus role skill symlinks.
 */

import { join } from "node:path";
import {
  antigravitySkillsLinkWarning,
  resolveAntigravityPackageRoot,
  writeAntigravityPluginBundle,
} from "./plugin-bundle.ts";
import { ensureSkillsLink, readPackageVersion } from "../../shared/installation-files.ts";
import { syncAntigravityAgents } from "./agents.ts";
import { antigravityPlatformPaths } from "../../../paths.ts";
import { initializeRoleboxRuntime, resolveRoleboxDirectories } from "../../../factory.ts";
import { syncSkillSymlinks } from "../../../../sync/skill-symlinks.ts";

/** Warning shown when the built Antigravity MCP server or hook runner does not exist yet. */
export function antigravityEntryWarnings(bundle: {
  serverEntry: string;
  serverEntryExists: boolean;
  hookEntry: string;
  hookEntryExists: boolean;
}): string[] {
  const warnings: string[] = [];
  if (!bundle.serverEntryExists) {
    warnings.push(
      `Warning: the Antigravity MCP server entry ${bundle.serverEntry} does not exist. ` +
        "Build or reinstall rolebox before using Antigravity (for a source checkout, `npm run build`).",
    );
  }
  if (!bundle.hookEntryExists) {
    warnings.push(
      `Warning: the Antigravity hook runner ${bundle.hookEntry} does not exist. ` +
        "Build or reinstall rolebox before using Antigravity (for a source checkout, `npm run build`).",
    );
  }
  return warnings;
}

export interface SyncAntigravityTargetOptions {
  /** Sync target directory (`{configDir}/rolebox`) the roles were deployed into. */
  syncTarget: string;
  /** Emit one user-facing line; the CLI owns console output. */
  report: (line: string, level?: "info" | "warn") => void;
}

/**
 * Install/refresh rolebox's Antigravity integration: write the plugin bundle
 * under `{configDir}/plugins/rolebox`, sync skill symlinks, and sync native
 * public agent Markdown files. Idempotent and safe to re-run.
 */
export async function syncAntigravityTarget(
  options: SyncAntigravityTargetOptions,
): Promise<void> {
  const packageRoot = resolveAntigravityPackageRoot(import.meta.url);
  const paths = antigravityPlatformPaths();
  const bundle = writeAntigravityPluginBundle({
    configDir: paths.configDir,
    packageRoot,
    version: readPackageVersion(packageRoot),
  });

  for (const warning of antigravityEntryWarnings(bundle)) {
    options.report(warning, "warn");
  }
  // The bundle paths are a stable return shape; re-check the skills link here
  // so a preserved real directory/file is surfaced as a warning during sync.
  const skillsStatus = ensureSkillsLink(bundle.skillsLinkPath, join(paths.configDir, "skills"));
  const skillsWarning = antigravitySkillsLinkWarning(bundle.skillsLinkPath, skillsStatus);
  if (skillsWarning !== undefined) options.report(skillsWarning, "warn");

  options.report(`Antigravity plugin: wrote bundle at ${bundle.pluginDir}`);

  const directories = resolveRoleboxDirectories({ platformId: "antigravity" });
  const { resolvedRoles } = await initializeRoleboxRuntime({
    directories: { ...directories, roleboxDir: options.syncTarget },
    roleFunctionsMap: new Map(),
  });

  syncSkillSymlinks(resolvedRoles, directories.globalSkillsDir);
  const agents = syncAntigravityAgents(resolvedRoles, { configDir: directories.configDir });
  for (const warning of agents.warnings) options.report(`Warning: ${warning}`, "warn");

  const publicCount = agents.agents.filter((agent) => agent.parentId === undefined).length;
  const privateCount = agents.agents.filter((agent) => agent.parentId !== undefined).length;
  options.report(
    `Antigravity agents: ${publicCount} public roles, ${privateCount} private children; Antigravity loads plugin updates automatically on the next turn`,
  );
}
