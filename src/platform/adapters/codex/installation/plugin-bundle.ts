/**
 * Codex plugin-bundle writer.
 *
 * Codex is extended through a local plugin marketplace: a marketplace root
 * (`{codexHome}/rolebox-marketplace`) carrying
 * `.agents/plugins/marketplace.json` plus one directory per plugin, and a
 * plugin directory (`{marketplaceRoot}/plugins/rolebox`) whose
 * `.codex-plugin/plugin.json` declares the skills directory and the MCP server
 * config (`.mcp.json`). This module owns that layout; the managed registration
 * block in the Codex `config.toml` lives in `plugin-config.ts` and is
 * re-exported here so `rolebox sync codex` stays idempotent and never rewrites
 * bytes outside its own block.
 */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { PLUGIN_ID } from "../../../../constants.ts";
import {
  ensureSkillsLink,
  resolvePackageRoot,
  writeJsonFile,
} from "../../shared/installation-files.ts";
import type { SkillsLinkStatus } from "../../shared/installation-files.ts";

export { normalizeLinkTarget } from "../../shared/installation-files.ts";
export {
  escapeTomlString,
  registerCodexPlugin,
  unregisterCodexPlugin,
} from "./plugin-config.ts";

// ── Types ────────────────────────────────────────────────────────────────────

export interface CodexPluginBundleOptions {
  /** Codex home directory (`$CODEX_HOME` or `~/.codex`). */
  codexHome: string;
  /** rolebox package root — the directory containing package.json. */
  packageRoot: string;
  /** rolebox package version, written into the plugin manifest. */
  version: string;
  /** Absolute path to the MCP server entry. Defaults to `{packageRoot}/dist/entries/codex.js`. */
  serverEntry?: string;
  /** Runtime that launches the server entry. Defaults to `node`. */
  runtimeCommand?: string;
}

export interface CodexPluginBundlePaths {
  /** Marketplace root: `{codexHome}/rolebox-marketplace`. */
  marketplaceDir: string;
  /** Plugin directory: `{marketplaceDir}/plugins/rolebox`. */
  pluginDir: string;
  /** `{pluginDir}/.codex-plugin/plugin.json`. */
  manifestPath: string;
  /** `{pluginDir}/.mcp.json`. */
  mcpConfigPath: string;
  /** `{marketplaceDir}/.agents/plugins/marketplace.json`. */
  marketplaceManifestPath: string;
  /** `{pluginDir}/skills` — the symlink exposing `{codexHome}/skills`. */
  skillsLinkPath: string;
  /** `{codexHome}/config.toml` — the managed registration block lives here. */
  configPath: string;
  /** Absolute path to the MCP server entry recorded in `.mcp.json`. */
  serverEntry: string;
  /**
   * Whether `serverEntry` exists on disk. A source checkout that was never
   * built is still a valid bundle — the CLI warns instead of failing.
   */
  serverEntryExists: boolean;
}

// ── Bundle contents ─────────────────────────────────────────────────────────

function buildPluginManifest(version: string): Record<string, unknown> {
  return {
    name: PLUGIN_ID,
    version,
    description:
      "Define custom AI agent roles with per-role prompts, models, skills and permissions.",
    author: { name: PLUGIN_ID },
    homepage: "https://github.com/EricMoin/rolebox",
    license: "MIT",
    keywords: ["agents", "roles", "skills", "mcp", "developer-tools"],
    skills: "./skills/",
    mcpServers: "./.mcp.json",
    interface: {
      displayName: PLUGIN_ID,
      shortDescription: "Role-based agents, skills and tools",
      longDescription:
        "Defines custom AI agent roles, each with its own prompts, models, skills and permissions, and exposes rolebox's role, skill and graph tools to Codex over MCP.",
      developerName: PLUGIN_ID,
      category: "Developer Tools",
      capabilities: ["Read", "Write"],
    },
  };
}

function buildMcpConfig(serverEntry: string, runtimeCommand: string): Record<string, unknown> {
  return {
    mcpServers: {
      [PLUGIN_ID]: {
        command: runtimeCommand,
        args: [serverEntry],
        env_vars: [
          "CODEX_HOME", "ROLEBOX_CONFIG_DIR", "ROLEBOX_DATA_DIR", "ROLEBOX_CODEX_COMMAND", "ROLEBOX_SESSION_ID", "ROLEBOX_CODEX_PARENT_SOCKET",
          "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
          "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
        ],
        startup_timeout_sec: 60,
        tool_timeout_sec: 600,
      },
    },
  };
}

function buildMarketplaceManifest(): Record<string, unknown> {
  return {
    name: PLUGIN_ID,
    interface: { displayName: PLUGIN_ID },
    plugins: [
      {
        name: PLUGIN_ID,
        source: { source: "local", path: `./plugins/${PLUGIN_ID}` },
        policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
        category: "Developer Tools",
      },
    ],
  };
}

/**
 * Walk up from a module URL to the directory containing package.json — bounded
 * because a missing package.json must fail loudly rather than walk to `/`.
 */
export function resolveRoleboxPackageRoot(moduleUrl: string): string {
  return resolvePackageRoot(moduleUrl);
}


// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Write the Codex plugin bundle (manifest, MCP config, marketplace manifest,
 * skills symlink) under `{codexHome}`. Idempotent: every file is rewritten
 * with identical bytes for identical options, and an existing correct skills
 * link is left untouched.
 */
export function writeCodexPluginBundle(
  opts: CodexPluginBundleOptions,
): CodexPluginBundlePaths {
  const marketplaceDir = join(opts.codexHome, "rolebox-marketplace");
  const pluginDir = join(marketplaceDir, "plugins", PLUGIN_ID);
  const serverEntry =
    opts.serverEntry ?? join(opts.packageRoot, "dist", "entries", "codex.js");

  const paths: CodexPluginBundlePaths = {
    marketplaceDir,
    pluginDir,
    manifestPath: join(pluginDir, ".codex-plugin", "plugin.json"),
    mcpConfigPath: join(pluginDir, ".mcp.json"),
    marketplaceManifestPath: join(marketplaceDir, ".agents", "plugins", "marketplace.json"),
    skillsLinkPath: join(pluginDir, "skills"),
    configPath: join(opts.codexHome, "config.toml"),
    serverEntry,
    serverEntryExists: existsSync(serverEntry),
  };

  mkdirSync(dirname(paths.manifestPath), { recursive: true });
  mkdirSync(dirname(paths.mcpConfigPath), { recursive: true });
  mkdirSync(dirname(paths.marketplaceManifestPath), { recursive: true });
  mkdirSync(join(opts.codexHome, "skills"), { recursive: true });

  writeJsonFile(paths.manifestPath, buildPluginManifest(opts.version));
  writeJsonFile(paths.mcpConfigPath, buildMcpConfig(serverEntry, opts.runtimeCommand ?? "node"));
  writeJsonFile(paths.marketplaceManifestPath, buildMarketplaceManifest());
  ensureSkillsLink(paths.skillsLinkPath, join(opts.codexHome, "skills"));

  return paths;
}

/**
 * Explain a preserved non-symlink skills entry so sync can warn instead of
 * reporting a healthy bundle whose plugin `skills/` is not linked to rolebox's
 * shared skills directory.
 */
export function codexSkillsLinkWarning(linkPath: string, status: SkillsLinkStatus): string | undefined {
  if (status !== "preserved-non-symlink") return undefined;
  return `Warning: the Codex plugin skills link ${linkPath} could not be created because a non-symlink entry already exists there; ` +
    "rolebox left it untouched and Codex may not see rolebox skills. Remove or relocate it and re-run `rolebox sync codex`.";
}

/** Remove the marketplace directory. `removed` is true when it existed. */
export function removeCodexPluginBundle(codexHome: string): { removed: boolean } {
  const marketplaceDir = join(codexHome, "rolebox-marketplace");
  const existed = existsSync(marketplaceDir);
  rmSync(marketplaceDir, { recursive: true, force: true });
  return { removed: existed };
}
