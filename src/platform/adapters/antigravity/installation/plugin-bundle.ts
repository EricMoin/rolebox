/**
 * Antigravity plugin-bundle writer.
 *
 * Antigravity discovers global plugins automatically under
 * `{configDir}/plugins/<name>/` (default `~/.gemini/config/plugins/rolebox/`).
 * Each plugin is a self-contained bundle carrying:
 *   - `plugin.json`      — Antigravity plugin manifest
 *   - `mcp_config.json`  — stdio MCP server pointing at `dist/entries/antigravity.js`
 *   - `hooks.json`       — lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`)
 *   - `rules/AGENTS.md`  — always-on plugin rule describing rolebox workflows
 *   - `skills`           — directory symlink exposing `{configDir}/skills`
 *   - `agents/`          — native custom-agent Markdown files (written by `agents.ts`)
 *
 * Antigravity enables discovered plugins by default unless the user disables
 * them in `config.json`. Rolebox NEVER edits `{configDir}/config.json`, keeping
 * user preferences and permission grants untouched.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDirSymlink } from "../../../../utils/symlink.ts";
import { PLUGIN_ID } from "../../../../constants.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export interface AntigravityPluginBundleOptions {
  /** Antigravity config directory (`$ANTIGRAVITY_CONFIG_DIR` or `~/.gemini/config`). */
  configDir: string;
  /** rolebox package root — the directory containing package.json. */
  packageRoot: string;
  /** rolebox package version, written into the plugin manifest. */
  version: string;
  /** Absolute path to the MCP server entry. Defaults to `{packageRoot}/dist/entries/antigravity.js`. */
  serverEntry?: string;
  /** Absolute path to the lifecycle hook runner. Defaults to `{packageRoot}/dist/platform/adapters/antigravity/hooks/hook-runner.js`. */
  hookEntry?: string;
  /** Runtime that launches the MCP server and hook scripts. Defaults to `node`. */
  runtimeCommand?: string;
  /** Override platform shell quoting for tests (`process.platform` by default). */
  platform?: NodeJS.Platform;
}

export interface AntigravityPluginBundlePaths {
  /** Plugin directory: `{configDir}/plugins/rolebox`. */
  pluginDir: string;
  /** `{pluginDir}/plugin.json`. */
  manifestPath: string;
  /** `{pluginDir}/mcp_config.json`. */
  mcpConfigPath: string;
  /** `{pluginDir}/hooks.json`. */
  hooksConfigPath: string;
  /** `{pluginDir}/rules/AGENTS.md`. */
  rulesPath: string;
  /** `{pluginDir}/skills` — directory symlink exposing `{configDir}/skills`. */
  skillsLinkPath: string;
  /** `{pluginDir}/agents` — native custom-agent Markdown directory. */
  agentsDir: string;
  /** Absolute path to the MCP server entry recorded in `mcp_config.json`. */
  serverEntry: string;
  /** Whether `serverEntry` exists on disk. */
  serverEntryExists: boolean;
  /** Absolute path to the hook runner recorded in `hooks.json`. */
  hookEntry: string;
  /** Whether `hookEntry` exists on disk. */
  hookEntryExists: boolean;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Quote a single command argument for POSIX `sh -c` or Windows `cmd /c`. */
export function quoteHookArg(value: string, platform: NodeJS.Platform = process.platform): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  if (platform === "win32") {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Build the command string executed by Antigravity hooks (`sh -c` / `cmd /c`). */
export function formatHookCommand(
  runtimeCommand: string,
  hookEntry: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return `${quoteHookArg(runtimeCommand, platform)} ${quoteHookArg(hookEntry, platform)}`;
}

/** Normalize a Windows junction target read back by `readlinkSync`. */
function normalizeLinkTarget(raw: string): string {
  return raw.replace(/^\\\\\?\\/, "").replace(/^UNC\\/i, "\\\\");
}

function linkPointsAt(linkPath: string, targetDir: string): boolean {
  try {
    return resolve(normalizeLinkTarget(readlinkSync(linkPath))) === resolve(targetDir);
  } catch {
    return false;
  }
}

/**
 * Expose `{configDir}/skills` to the plugin as `{pluginDir}/skills`.
 * Only a symlink is ever created or replaced; a real directory/file is left untouched.
 */
function ensureSkillsLink(linkPath: string, targetDir: string): void {
  let linkStat: Stats | null = null;
  try {
    linkStat = lstatSync(linkPath);
  } catch {
    linkStat = null;
  }

  if (linkStat === null) {
    createDirSymlink(targetDir, linkPath);
    return;
  }
  if (!linkStat.isSymbolicLink()) return;
  if (linkPointsAt(linkPath, targetDir)) return;
  unlinkSync(linkPath);
  createDirSymlink(targetDir, linkPath);
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

/**
 * Walk up from a module URL to the directory containing package.json.
 */
export function resolveAntigravityPackageRoot(moduleUrl: string): string {
  let dir = dirname(fileURLToPath(moduleUrl));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`Could not resolve the rolebox package root from ${moduleUrl}`);
}

// ── Bundle Builders ──────────────────────────────────────────────────────────

/**
 * Antigravity `plugin.json` manifest — uses strictly the documented top-level
 * fields (`name`, `displayName`, `version`, `description`, `author`,
 * `homepage`, `repository`); unknown top-level fields are discarded by the host.
 */
export function buildAntigravityPluginManifest(version: string): Record<string, unknown> {
  return {
    name: PLUGIN_ID,
    displayName: "Rolebox",
    version,
    description:
      "Define custom AI agent roles with per-role prompts, models, skills, memory, permissions, and multi-agent graph orchestration.",
    author: { name: PLUGIN_ID },
    homepage: "https://github.com/EricMoin/rolebox",
    repository: "https://github.com/EricMoin/rolebox",
  };
}

/**
 * Antigravity `mcp_config.json` — stdio transport pointing at the built
 * Antigravity entry point. Antigravity stdio MCP servers inherit OS environment
 * variables from the launching process automatically.
 */
export function buildAntigravityMcpConfig(
  serverEntry: string,
  runtimeCommand: string,
): Record<string, unknown> {
  return {
    mcpServers: {
      [PLUGIN_ID]: {
        command: runtimeCommand,
        args: [serverEntry],
      },
    },
  };
}

/**
 * Antigravity `hooks.json` — registers rolebox lifecycle hooks at the plugin
 * root (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop`).
 */
export function buildAntigravityHooksConfig(
  hookEntry: string,
  runtimeCommand: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  const command = formatHookCommand(runtimeCommand, hookEntry, platform);
  return {
    [PLUGIN_ID]: {
      SessionStart: [
        {
          type: "command",
          command,
          timeout: 15,
        },
      ],
      PreInvocation: [
        {
          type: "command",
          command,
          timeout: 15,
        },
      ],
      PreToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command,
              timeout: 10,
            },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command,
              timeout: 10,
            },
          ],
        },
      ],
      Stop: [
        {
          type: "command",
          command,
          timeout: 10,
        },
      ],
    },
  };
}

/**
 * Always-on plugin rule (`rules/AGENTS.md`) — plain Markdown with no
 * frontmatter, kept concise and well below Antigravity's 24 KB per-file cap.
 */
export function buildAntigravityPluginRules(): string {
  return [
    "# Rolebox for Antigravity",
    "",
    "Rolebox manages custom AI agent roles, skills, persistent memory, session inspection, and multi-agent outcome graphs in Antigravity.",
    "",
    "## Roles and switching",
    "",
    "- Public roles are registered as native Antigravity agents named `rolebox--<role-id>` and can be delegated with `invoke_subagent`.",
    "- Use `role_list` to inspect installed roles, `role_current` to check the active role for this conversation, and `role_switch` to activate or clear a role in-session.",
    "- When a project defines `.rolebox/config.json` with `defaultRole`, the `SessionStart` hook activates that role automatically.",
    "- Active role tool policies are enforced by the `PreToolUse` hook and the rolebox MCP runtime; role instructions never widen Antigravity's native sandbox or approval gates.",
    "",
    "## Skills, memory, and orchestration",
    "",
    "- Use `load_role_skill`, `load_reference`, `reference_search`, and `asset_*` to inspect role-scoped skills and references.",
    "- Use `memory_write`, `memory_recall`, `memory_list`, `memory_read`, and `memory_update` for persistent project and cross-project role memories.",
    "- Use `graph_declare`, `graph_wait`, `graph_status`, `graph_audit`, and `graph_control` for declared multi-agent graphs. Private nested role children (`<parent>--<child>`) are scoped graph targets for their owning role only. When a graph response includes `pending_subagent_dispatches`, launch each entry with Antigravity's native `define_subagent` (if present) and `invoke_subagent` tools so workers settle outcomes via `graph_submit_outcome`.",
    "",
  ].join("\n");
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Write the Antigravity plugin bundle (`plugin.json`, `mcp_config.json`,
 * `hooks.json`, `rules/AGENTS.md`, `skills` symlink) under
 * `{configDir}/plugins/rolebox`. Idempotent: repeated calls with identical
 * options produce byte-identical files and leave a valid `skills` symlink
 * untouched. Never modifies `{configDir}/config.json`.
 */
export function writeAntigravityPluginBundle(
  opts: AntigravityPluginBundleOptions,
): AntigravityPluginBundlePaths {
  const pluginDir = join(opts.configDir, "plugins", PLUGIN_ID);
  const serverEntry =
    opts.serverEntry ?? join(opts.packageRoot, "dist", "entries", "antigravity.js");
  const hookEntry =
    opts.hookEntry ??
    join(opts.packageRoot, "dist", "platform", "adapters", "antigravity", "hooks", "hook-runner.js");
  const runtimeCommand = opts.runtimeCommand ?? "node";
  const platform = opts.platform ?? process.platform;

  const paths: AntigravityPluginBundlePaths = {
    pluginDir,
    manifestPath: join(pluginDir, "plugin.json"),
    mcpConfigPath: join(pluginDir, "mcp_config.json"),
    hooksConfigPath: join(pluginDir, "hooks.json"),
    rulesPath: join(pluginDir, "rules", "AGENTS.md"),
    skillsLinkPath: join(pluginDir, "skills"),
    agentsDir: join(pluginDir, "agents"),
    serverEntry,
    serverEntryExists: existsSync(serverEntry),
    hookEntry,
    hookEntryExists: existsSync(hookEntry),
  };

  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(dirname(paths.rulesPath), { recursive: true });
  mkdirSync(join(opts.configDir, "skills"), { recursive: true });

  writeJson(paths.manifestPath, buildAntigravityPluginManifest(opts.version));
  writeJson(paths.mcpConfigPath, buildAntigravityMcpConfig(serverEntry, runtimeCommand));
  writeJson(paths.hooksConfigPath, buildAntigravityHooksConfig(hookEntry, runtimeCommand, platform));
  writeFileSync(paths.rulesPath, buildAntigravityPluginRules(), "utf-8");
  ensureSkillsLink(paths.skillsLinkPath, join(opts.configDir, "skills"));

  return paths;
}

/** Remove `{configDir}/plugins/rolebox`. Returns whether the directory existed. */
export function removeAntigravityPluginBundle(configDir: string): { removed: boolean } {
  const pluginDir = join(configDir, "plugins", PLUGIN_ID);
  const existed = existsSync(pluginDir);
  rmSync(pluginDir, { recursive: true, force: true });
  return { removed: existed };
}
