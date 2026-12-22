/**
 * Platform registry — the single source of truth for every host platform
 * (harness) rolebox can target.
 *
 * Each harness contributes ONE {@link PlatformDescriptor} here. Everything that
 * used to be a hardcoded `switch (platformId)` — path resolution, sync-target
 * layout, CLI status/info reporting, integration/registration detection — now
 * iterates this registry. Adding a new harness is a single-entry change: append
 * a descriptor and the CLI, path helpers, and factory pick it up automatically,
 * with no edits to the consuming call sites.
 *
 * Design intent (why a registry, not a switch):
 *   - CLI commands (`rolebox status`, `rolebox info`) must report ALL targets,
 *     not just opencode. They iterate `PLATFORM_REGISTRY` instead of naming
 *     platforms one by one.
 *   - Platform-specific knowledge (how to detect that rolebox is registered
 *     with the host) lives WITH the platform descriptor, not smeared across
 *     the CLI. opencode knows about its `plugin` array; a future harness
 *     declares its own detection in its own descriptor.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  defaultPlatformPaths,
  piPlatformPaths,
  dshPlatformPaths,
  codexPlatformPaths,
  antigravityPlatformPaths,
  type PlatformPaths,
} from "./paths.ts";

// Path resolution is defined alongside the pure path builders in utils and
// re-exported here for existing callers.
export { resolvePlatformPaths } from "../utils/platform-paths.ts";
import { PLUGIN_ID, SyncTarget, SYNC_TARGET_VALUES } from "../constants.ts";
import { getOpencodeConfigPaths, loadOpencodeConfig } from "./opencode-config.ts";
import {
  opencodeCapabilities,
  piCapabilities,
  dshCapabilities,
  codexCapabilities,
  antigravityCapabilities,
  minimalCapabilities,
  type PlatformCapabilities,
} from "./capabilities.ts";
import { createSubLogger } from "../logger.ts";
import { syncCodexTarget } from "./adapters/codex/installation/sync.ts";
import { cleanupCodexRole } from "./adapters/codex/installation/cleanup.ts";
import { syncAntigravityTarget } from "./adapters/antigravity/installation/sync.ts";
import { cleanupAntigravityRole } from "./adapters/antigravity/installation/cleanup.ts";
import { detectPiIntegration } from "./adapters/pi/installation/settings.ts";
import { syncPiTarget } from "./adapters/pi/installation/sync.ts";
import { cleanupPiRole } from "./adapters/pi/installation/cleanup.ts";
import { removeRoleSkillSymlinks } from "../sync/skill-symlinks.ts";
import { parseJsonc } from "../utils/jsonc.ts";
import { MCP_ENTRY_LOADERS } from "./mcp-targets.ts";

// ── Types ────────────────────────────────────────────────────────────────────

/**
 * Host-integration status for a platform — i.e. whether rolebox is registered
 * with the host tool through that tool's own mechanism (opencode plugin array,
 * a future pi extension manifest, a dsh cordis profile bundle, ...).
 */
export interface PlatformIntegration {
  /** Name of the registration mechanism, e.g. "Plugin", "Extension", "Bundle". */
  mechanism: string;
  /** Whether rolebox is currently registered with the host tool. */
  registered: boolean;
  /** Human-readable state, e.g. "registered" / "not found in opencode config". */
  detail: string;
  /** Actionable hint shown when not registered (home dir collapsed to `~`). */
  hint?: string;
}

/**
 * A single host platform (harness) rolebox can deploy to.
 *
 * `id` MUST match the corresponding {@link SyncTarget} value so path helpers
 * and CLI sync commands resolve consistently.
 */
export interface PlatformDescriptor {
  /** Sync-target id — matches a `SyncTarget` value (e.g. "opencode", "pi", "dsh"). */
  id: SyncTarget;
  /** Human-readable label for CLI output (e.g. "OpenCode", "pi", "dsh"). */
  label: string;
  /** Resolve this platform's directory layout. */
  paths: () => PlatformPaths;
  /**
   * The capability set this host actually supports. Declared HERE, with the
   * descriptor, so a harness is described in exactly one place and no host can
   * inherit another host's capabilities by omission.
   */
  capabilities: () => PlatformCapabilities;
  /**
   * Detect whether rolebox is registered with the host tool.
   *
   * Returns `null` when the platform exposes NO detectable registration
   * mechanism (rolebox cannot honestly report a state), so the CLI can omit
   * the line rather than fabricate a "registered/not registered" verdict.
   */
  detectIntegration: () => PlatformIntegration | null;
  /**
   * Host-owned post-sync/install step, run by `rolebox sync <target>` AFTER the
   * generic role-symlink sync.
   *
   * A host whose integration needs more than role symlinks implements it here
   * (Codex: local plugin-marketplace bundle, `config.toml` registration and
   * native agent files), so the neutral CLI calls the descriptor instead of
   * naming the platform. Omitted = the generic sync is the whole step.
   */
  postSync?: (ctx: {
    syncTarget: string;
    /** Emit one user-facing line; the CLI owns console output. */
    report: (line: string, level?: "info" | "warn") => void;
  }) => Promise<void>;
  /**
   * Host-owned uninstall cleanup step, run by `rolebox uninstall` while the
   * role directory still exists.
   *
   * A host that created derived artifacts during `postSync` (native agents,
   * plugin bundles/registration, settings entries, role skill links)
   * implements their idempotent cleanup here, removing only this role's
   * artifacts and shared host integration once no other roles remain. Omitted
   * = the generic role-symlink/directory cleanup is the whole step.
   */
  postUninstall?: (ctx: UninstallRoleContext) => Promise<void> | void;
  /**
   * Load this platform's stdio MCP server entry, when the host has one.
   * `rolebox mcp` derives the supported harness list by filtering descriptors
   * on this hook, so an MCP-capable host is added on the descriptor alone.
   */
  mcpEntry?: () => Promise<{ main: () => Promise<void> }>;
}

/** Context passed to a platform descriptor's {@link PlatformDescriptor.postUninstall}. */
export interface UninstallRoleContext {
  /** Role ID of the lock entry being removed. */
  roleId: string;
  /** Absolute installed role directory about to be removed. */
  rolePath: string;
  /**
   * Role IDs still installed after this uninstall (empty when this was the
   * last installed role). Shared host registration is removed only when empty.
   */
  remainingRoleIds: readonly string[];
  /**
   * Workspace roots whose project-scope host artifacts belong to this role
   * (for example a local role authored in `<workspace>/rolebox/<role>` or a
   * role present in the current workspace's `rolebox/` tree).
   */
  workspaceDirs?: readonly string[];
  /** Emit one user-facing line; the CLI owns sanitization and output streams. */
  report: (line: string, level?: "info" | "warn") => void;
}

function cleanupPlatformSkillLinks(paths: PlatformPaths, ctx: UninstallRoleContext): void {
  removeRoleSkillSymlinks(paths.skillsDir, ctx.rolePath, ctx.report);
}

// ── Shared helpers ─────────────────────────────────────────────────────────

/** Collapse the home-directory prefix to `~` for display (no CLI dep). */
function tildify(p: string): string {
  const home = homedir();
  return p.startsWith(home) ? "~" + p.slice(home.length) : p;
}

/**
 * Whether rolebox appears in the opencode config's `plugin` array.
 *
 * Reads the MERGED `opencode.json` + `opencode.jsonc` documents (see
 * src/platform/opencode-config.ts), so a rolebox entry in either file counts
 * and the measured "a `plugin` array in `opencode.jsonc` REPLACES the one in
 * `opencode.json`" rule falls out of the merge. A missing or malformed
 * document contributes nothing rather than suppressing the other.
 */
function isOpencodePluginRegistered(configDir?: string): boolean {
  const config = loadOpencodeConfig(configDir);
  if (config === null) return false;

  const plugin = config.plugin;
  if (!Array.isArray(plugin)) return false;

  const entries: readonly unknown[] = plugin;
  return entries.some(
    (entry) => entry === PLUGIN_ID || (typeof entry === "string" && entry.startsWith(`${PLUGIN_ID}@`)),
  );
}

/**
 * Strip an unquoted `#` comment from a TOML line, so a commented-out table is
 * never mistaken for a live registration.
 */
function stripTomlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quote !== null) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if (char === "#") return line.slice(0, i);
  }
  return line;
}

/**
 * Split a TOML key or dotted key path into its segments, tolerating
 * whitespace around the dots and quoted keys (`plugins."rolebox@x"`).
 * Returns null when the text is not a well-formed key.
 */
function splitTomlKey(text: string): string[] | null {
  const parts: string[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index++;
    if (index === text.length) break;

    let key: string;
    if (text[index] === '"' || text[index] === "'") {
      const quote = text[index];
      const keyStart = ++index;
      while (index < text.length && text[index] !== quote) {
        if (text[index] === "\\" && quote === '"') index++;
        index++;
      }
      if (index === text.length) return null;
      key = text.slice(keyStart, index);
      index++;
    } else {
      const keyStart = index;
      while (index < text.length && text[index] !== "." && !/\s/.test(text[index])) index++;
      key = text.slice(keyStart, index);
      if (key === "") return null;
    }

    parts.push(key);
    while (index < text.length && /\s/.test(text[index])) index++;
    if (index === text.length) break;
    if (text[index] !== ".") return null;
    index++;
  }
  return parts.length > 0 ? parts : null;
}

/** Parse a `[table]` / `[[array-of-tables]]` line into its key path. */
function parseTomlTableHeader(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;
  const arrayTable = trimmed.startsWith("[[");
  const open = arrayTable ? "[[" : "[";
  const close = arrayTable ? "]]" : "]";
  if (!trimmed.endsWith(close)) return null;
  return splitTomlKey(trimmed.slice(open.length, trimmed.length - close.length));
}

/** Whether a parsed table path names a rolebox registration table. */
function isRoleboxTable(table: string[]): boolean {
  if (table.length < 2) return false;
  const [root, name] = table;
  if (root === "mcp_servers" && name === PLUGIN_ID) return true;
  if (root === "marketplaces" && name === PLUGIN_ID) return true;
  return root === "plugins" && name.startsWith(`${PLUGIN_ID}@`);
}

/**
 * Whether a Codex `config.toml` carries a rolebox registration: an MCP server
 * table (or an inline `rolebox = { ... }` entry in `[mcp_servers]`), a local
 * marketplace table, or the plugin enablement table
 * (`[plugins."rolebox@<marketplace>"]`).
 *
 * A line-oriented scan, not a TOML parser: it skips blank and comment lines,
 * tracks the current table header (tolerating whitespace around dots and
 * quoted keys), and never throws. A table header quoted inside a multi-line
 * string is still counted — full TOML parsing is deliberately out of scope for
 * a status check.
 */
function isCodexRegistered(configText: string): boolean {
  let table: string[] | null = null;

  for (const rawLine of configText.split("\n")) {
    const line = stripTomlComment(rawLine).trim();
    if (line === "") continue;

    if (line.startsWith("[")) {
      table = parseTomlTableHeader(line);
      if (table !== null && isRoleboxTable(table)) return true;
      continue;
    }

    // Inline MCP server entry: `rolebox = { command = "node", ... }`.
    if (table !== null && table.length === 1 && table[0] === "mcp_servers") {
      const equals = line.indexOf("=");
      if (equals > 0) {
        const key = splitTomlKey(line.slice(0, equals));
        if (key !== null && key.length === 1 && key[0] === PLUGIN_ID) return true;
      }
    }
  }
  return false;
}

// ── Descriptors ────────────────────────────────────────────────────────────

const opencodeDescriptor: PlatformDescriptor = {
  id: "opencode",
  label: "OpenCode",
  paths: defaultPlatformPaths,
  capabilities: opencodeCapabilities,
  postUninstall: (ctx) => cleanupPlatformSkillLinks(defaultPlatformPaths(), ctx),
  detectIntegration() {
    const configDir = defaultPlatformPaths().configDir;
    const registered = isOpencodePluginRegistered(configDir);
    const [jsonPath, jsoncPath] = getOpencodeConfigPaths(configDir);
    return {
      mechanism: "Plugin",
      registered,
      detail: registered ? "registered" : "not found in opencode config",
      hint: registered
        ? undefined
        : `Add "${PLUGIN_ID}" to the "plugin" array in ${tildify(jsoncPath)} or ${tildify(jsonPath)}`,
    };
  },
};

const piDescriptor: PlatformDescriptor = {
  id: "pi",
  label: "pi",
  paths: piPlatformPaths,
  capabilities: piCapabilities,
  // `rolebox sync pi` registers the extension entry in `<configDir>/settings.json`;
  // detection also recognizes a `packages` entry naming rolebox (npm, git or a
  // local package/repo path). Missing/malformed settings report unregistered
  // without throwing.
  postSync: syncPiTarget,
  postUninstall: cleanupPiRole,
  detectIntegration() {
    const configDir = piPlatformPaths().configDir;
    const status = detectPiIntegration(configDir);
    return {
      mechanism: "Extension",
      registered: status.registered,
      detail: status.registered
        ? "registered"
        : status.invalid
          ? "invalid pi settings"
          : "not found in pi settings",
      hint: status.registered
        ? undefined
        : status.invalid
          ? `Fix the JSON in ${tildify(status.settingsPath)} and run \`rolebox sync pi\` to register the rolebox extension`
          : `Run \`rolebox sync pi\` to register the rolebox extension in ${tildify(status.settingsPath)}`,
    };
  },
};

const dshDescriptor: PlatformDescriptor = {
  id: "dsh",
  label: "dsh",
  paths: dshPlatformPaths,
  capabilities: dshCapabilities,
  postUninstall: (ctx) => cleanupPlatformSkillLinks(dshPlatformPaths(), ctx),
  // dsh registration is a cordis profile bundle reconciled by `dsh plugin`;
  // not inspectable from a single file rolebox owns. No detection yet.
  detectIntegration: () => null,
};

const codexDescriptor: PlatformDescriptor = {
  id: "codex",
  label: "Codex",
  paths: codexPlatformPaths,
  capabilities: codexCapabilities,
  // Codex is extended through a local plugin marketplace, not role symlinks
  // alone: this hook writes the bundle and registers it in `config.toml`.
  postSync: syncCodexTarget,
  postUninstall: cleanupCodexRole,
  // Codex registration is detected in `<codexHome>/config.toml`: the local
  // marketplace table and the plugin enablement table that `rolebox sync codex`
  // writes, or an `[mcp_servers.rolebox]` table registering the same server
  // without the plugin bundle. A missing or unreadable config reports
  // unregistered — detection never throws.
  detectIntegration() {
    const configPath = join(codexPlatformPaths().configDir, "config.toml");
    let registered = false;
    try {
      if (existsSync(configPath)) {
        registered = isCodexRegistered(readFileSync(configPath, "utf-8"));
      }
    } catch {
      registered = false;
    }
    return {
      mechanism: "Plugin + MCP",
      registered,
      detail: registered ? "registered" : "not found in codex config",
      hint: registered
        ? undefined
        : `Run \`rolebox sync codex\` to register the rolebox plugin in ${tildify(configPath)}`,
    };
  },
};

/**
 * Inspect Antigravity's config directory for rolebox registration:
 *   1. A valid plugin manifest at `<configDir>/plugins/rolebox/plugin.json`,
 *      checking `<configDir>/config.json` to see if the user disabled it.
 *   2. Otherwise a standalone `rolebox` server in `<configDir>/mcp_config.json`.
 * Never writes or throws.
 */
function detectAntigravityRegistration(configDir: string): {
  registered: boolean;
  disabledByUser: boolean;
  mechanism: string;
} {
  const pluginManifest = join(configDir, "plugins", PLUGIN_ID, "plugin.json");
  if (existsSync(pluginManifest)) {
    try {
      const manifest = parseJsonc(readFileSync(pluginManifest, "utf-8"));
      if (manifest !== null && typeof manifest === "object" && !Array.isArray(manifest)) {
        const record = manifest as Record<string, unknown>;
        let disabled = record.disabled === true;
        const userConfigPath = join(configDir, "config.json");
        if (existsSync(userConfigPath)) {
          try {
            const cfg = parseJsonc(readFileSync(userConfigPath, "utf-8")) as Record<string, unknown> | null;
            const plugins = cfg && typeof cfg === "object" && !Array.isArray(cfg)
              ? (cfg.plugins as Record<string, unknown> | undefined)
              : undefined;
            const entry = plugins && typeof plugins === "object" && !Array.isArray(plugins)
              ? (plugins[PLUGIN_ID] as Record<string, unknown> | undefined)
              : undefined;
            if (entry && typeof entry === "object" && typeof entry.enabled === "boolean") {
              disabled = !entry.enabled;
            }
          } catch {
            // Unreadable user config.json does not hide a valid plugin manifest.
          }
        }
        return {
          registered: !disabled,
          disabledByUser: disabled,
          mechanism: "Plugin + MCP + Hooks",
        };
      }
    } catch {
      // Fall through to standalone mcp_config.json check.
    }
  }

  const mcpConfigPath = join(configDir, "mcp_config.json");
  if (existsSync(mcpConfigPath)) {
    try {
      const cfg = parseJsonc(readFileSync(mcpConfigPath, "utf-8")) as Record<string, unknown> | null;
      const servers = cfg && typeof cfg === "object" && !Array.isArray(cfg)
        ? (cfg.mcpServers as Record<string, unknown> | undefined)
        : undefined;
      if (servers && typeof servers === "object" && !Array.isArray(servers) && PLUGIN_ID in servers) {
        const entry = servers[PLUGIN_ID] as Record<string, unknown> | undefined;
        const disabled = entry !== null && typeof entry === "object" && entry.disabled === true;
        return {
          registered: !disabled,
          disabledByUser: disabled,
          mechanism: "MCP",
        };
      }
    } catch {
      // Malformed mcp_config.json counts as unregistered.
    }
  }

  return { registered: false, disabledByUser: false, mechanism: "Plugin + MCP + Hooks" };
}

const antigravityDescriptor: PlatformDescriptor = {
  id: "antigravity",
  label: "Antigravity",
  paths: antigravityPlatformPaths,
  capabilities: antigravityCapabilities,
  postSync: syncAntigravityTarget,
  postUninstall: cleanupAntigravityRole,
  detectIntegration() {
    const configDir = antigravityPlatformPaths().configDir;
    const status = detectAntigravityRegistration(configDir);
    const pluginDir = join(configDir, "plugins", PLUGIN_ID);
    return {
      mechanism: status.mechanism,
      registered: status.registered,
      detail: status.registered
        ? "registered"
        : status.disabledByUser
          ? "disabled in antigravity config"
          : "not found in antigravity config",
      hint: status.registered
        ? undefined
        : status.disabledByUser
          ? "Enable the rolebox plugin in Antigravity Customizations"
          : `Run \`rolebox sync antigravity\` to install the rolebox plugin in ${tildify(pluginDir)}`,
    };
  },
};

// ── Registry ─────────────────────────────────────────────────────────────────

/** Every host platform's descriptor, exhaustive by SyncTarget. */
const PLATFORM_DESCRIPTORS: Record<SyncTarget, PlatformDescriptor> = {
  [SyncTarget.Opencode]: opencodeDescriptor,
  [SyncTarget.Pi]: piDescriptor,
  [SyncTarget.Dsh]: dshDescriptor,
  [SyncTarget.Codex]: codexDescriptor,
  [SyncTarget.Antigravity]: antigravityDescriptor,
};

/**
 * Every host platform rolebox can target. Order = CLI display order, derived
 * from the canonical target list so the registry cannot omit a target. The
 * MCP entrypoint loader is attached from {@link MCP_ENTRY_LOADERS} so the
 * descriptor and static help metadata share one source.
 */
export const PLATFORM_REGISTRY: readonly PlatformDescriptor[] =
  SYNC_TARGET_VALUES.map((id) => {
    const descriptor = PLATFORM_DESCRIPTORS[id];
    const mcpEntry = MCP_ENTRY_LOADERS[id];
    return mcpEntry === undefined ? descriptor : { ...descriptor, mcpEntry };
  });

/**
 * Look up a platform descriptor by id. Throws with the supported-id list when
 * the id is unknown — the strict contract used by CLI sync-target resolution.
 */
export function getPlatformDescriptor(id: string): PlatformDescriptor {
  const found = PLATFORM_REGISTRY.find((p) => p.id === id);
  if (!found) {
    throw new Error(
      `Unknown platform: "${id}". Supported: ${PLATFORM_REGISTRY.map((p) => p.id).join(", ")}`,
    );
  }
  return found;
}

let warnedUndeclaredPlatform = false;

/**
 * Resolve the capability set for a platform id.
 *
 * A known id answers with the set its own descriptor declares. An unknown or
 * omitted id answers with {@link minimalCapabilities} — fail-closed — and
 * warns once, because claiming support a host does not have turns a graceful
 * degradation into a runtime failure. Unlike path resolution there is
 * deliberately NO full-support fallback: opencode's set is reached by asking
 * for `"opencode"`, never by asking for nothing.
 */
export function resolvePlatformCapabilities(id?: string): PlatformCapabilities {
  if (id) {
    const found = PLATFORM_REGISTRY.find((p) => p.id === id);
    if (found) return found.capabilities();
  }
  if (!warnedUndeclaredPlatform) {
    warnedUndeclaredPlatform = true;
    // Created here, not at module scope: logger.ts imports cli/paths.ts, which
    // imports this file — a top-level createSubLogger() call would touch
    // logger state still in its temporal dead zone.
    createSubLogger("platform:registry").warn(
      "No platform capabilities declared — degrading to minimal; pass capabilities or a known platformId",
      { platformId: id ?? "(none)" },
    );
  }
  return minimalCapabilities(id ?? "unknown");
}
