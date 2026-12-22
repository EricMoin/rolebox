/**
 * Platform directory layouts derived from environment and home paths.
 *
 * These builders are pure path resolution (no platform-layer imports) and live
 * in utils so `utils/paths.ts` can resolve agent directories without depending
 * upward on platform. `platform/paths.ts` and `platform/registry.ts` re-export
 * the same names for existing consumers.
 */

import os from "node:os";
import { join } from "node:path";
import { SyncTarget, SYNC_TARGET_VALUES } from "../constants.ts";

/** Trimmed non-blank environment value, or undefined. */
function envPath(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Platform-specific directory paths.
 *
 * Each platform (Opencode, Pi, etc.) provides its own set of paths
 * for agent files, config, skills, sessions, and extensions.
 */
export interface PlatformPaths {
  /** Platform identifier (e.g. `"opencode"`, `"pi"`). */
  platformId: string;
  /** Directory where agent definition files are stored. */
  agentsDir: string;
  /** Platform configuration directory. */
  configDir: string;
  /** Directory where skill files are stored. */
  skillsDir: string;
  /** Optional sessions directory. */
  sessionsDir?: string;
  /** Optional extensions directory. */
  extensionsDir?: string;
}

/**
 * Returns platform paths for the Opencode platform.
 *
 * - `configDir`: respects `XDG_CONFIG_HOME`, defaults to `~/.config/opencode`
 * - `agentsDir`: `~/.claude/agents`
 * - `skillsDir`: `{configDir}/skills`
 */
export function defaultPlatformPaths(): PlatformPaths {
  const xdg = envPath("XDG_CONFIG_HOME");
  const configDir = xdg
    ? join(xdg, "opencode")
    : join(os.homedir(), ".config", "opencode");
  return {
    platformId: "opencode",
    configDir,
    agentsDir: join(os.homedir(), ".claude", "agents"),
    skillsDir: join(configDir, "skills"),
  };
}

/**
 * Returns platform paths for the Pi platform.
 *
 * Per pi's documented environment variables, the config directory resolves
 * as `$PI_CODING_AGENT_DIR` when set (non-blank), otherwise `~/.pi/agent`;
 * a blank env value is treated as unset.
 *
 * - `configDir`: `$PI_CODING_AGENT_DIR` or `~/.pi/agent`
 * - `agentsDir`: `{configDir}/skills`
 * - `skillsDir`: `{configDir}/skills`
 * - `sessionsDir`: `{configDir}/sessions`
 * - `extensionsDir`: `{configDir}/extensions`
 */
export function piPlatformPaths(): PlatformPaths {
  const base = envPath("PI_CODING_AGENT_DIR") ?? join(os.homedir(), ".pi", "agent");
  return {
    platformId: "pi",
    configDir: base,
    agentsDir: join(base, "skills"),
    skillsDir: join(base, "skills"),
    sessionsDir: join(base, "sessions"),
    extensionsDir: join(base, "extensions"),
  };
}

/**
 * Returns platform paths for the dsh (DeepSeek Harness) platform.
 *
 * Per the dsh plugin contract (§5.1), the dsh home directory resolves as
 * `$DSH_HOME` when set (non-blank), otherwise `~/.dsh`; a blank env value is
 * treated as unset.
 *
 * - `configDir`: dsh home (`$DSH_HOME` or `~/.dsh`)
 * - `agentsDir`: `{configDir}/skills` (mirrors the pi pattern — dsh has no
 *   native agents directory, so rolebox agent files live under the home tree)
 * - `skillsDir`: `{configDir}/skills`
 * - `sessionsDir`: `{configDir}/sessions` (documented `dshHomePath('sessions')`)
 */
export function dshPlatformPaths(): PlatformPaths {
  const dshHome = envPath("DSH_HOME") ?? join(os.homedir(), ".dsh");
  return {
    platformId: "dsh",
    configDir: dshHome,
    agentsDir: join(dshHome, "skills"),
    skillsDir: join(dshHome, "skills"),
    sessionsDir: join(dshHome, "sessions"),
  };
}

/**
 * Returns platform paths for the Codex platform.
 *
 * Per Codex's documented environment variables, the Codex home directory
 * resolves as `$CODEX_HOME` when set (non-blank), otherwise `~/.codex`; a blank
 * env value is treated as unset.
 *
 * - `configDir`: Codex home (`$CODEX_HOME` or `~/.codex`)
 * - `agentsDir`: `{configDir}/agents` (native custom-agent TOML files)
 * - `skillsDir`: `{configDir}/skills`
 *
 * Codex has no rolebox-owned sessions directory, so `sessionsDir` is omitted.
 */
export function codexPlatformPaths(): PlatformPaths {
  const codexHome = envPath("CODEX_HOME") ?? join(os.homedir(), ".codex");
  return {
    platformId: "codex",
    configDir: codexHome,
    agentsDir: join(codexHome, "agents"),
    skillsDir: join(codexHome, "skills"),
  };
}

/**
 * Returns platform paths for the Antigravity platform.
 *
 * Antigravity discovers global customizations under `~/.gemini/config` (plugins,
 * skills, agents, rules, hooks and MCP servers). Setting a non-blank
 * `$ANTIGRAVITY_CONFIG_DIR` redirects that root; a blank value is treated as
 * unset.
 *
 * - `configDir`: `$ANTIGRAVITY_CONFIG_DIR` or `~/.gemini/config`
 * - `agentsDir`: `{configDir}/agents`
 * - `skillsDir`: `{configDir}/skills`
 * - `extensionsDir`: `{configDir}/plugins`
 *
 * Antigravity stores conversation transcripts under product-specific
 * `~/.gemini/antigravity*` directories rather than inside `configDir`, so
 * `sessionsDir` is omitted.
 */
export function antigravityPlatformPaths(): PlatformPaths {
  const configDir = envPath("ANTIGRAVITY_CONFIG_DIR") ?? join(os.homedir(), ".gemini", "config");
  return {
    platformId: "antigravity",
    configDir,
    agentsDir: join(configDir, "agents"),
    skillsDir: join(configDir, "skills"),
    extensionsDir: join(configDir, "plugins"),
  };
}

/**
 * Every sync target's path builder, keyed by target. The Record is exhaustive
 * by type, so adding a {@link SyncTarget} fails `npm run typecheck` until its
 * path layout exists here.
 */
const PLATFORM_PATH_BUILDERS: Record<SyncTarget, () => PlatformPaths> = {
  [SyncTarget.Opencode]: defaultPlatformPaths,
  [SyncTarget.Pi]: piPlatformPaths,
  [SyncTarget.Dsh]: dshPlatformPaths,
  [SyncTarget.Codex]: codexPlatformPaths,
  [SyncTarget.Antigravity]: antigravityPlatformPaths,
};

/** Known sync-target ids in canonical registry order. */
export function platformPathIds(): readonly string[] {
  return [...SYNC_TARGET_VALUES];
}

/**
 * Resolve platform paths strictly: an unknown id returns `undefined` instead
 * of falling back, so CLI sync-target resolution can reject it and name the
 * supported ids without importing the platform adapter registry.
 */
export function resolvePlatformPathsStrict(id: string): PlatformPaths | undefined {
  if (!Object.hasOwn(PLATFORM_PATH_BUILDERS, id)) return undefined;
  return PLATFORM_PATH_BUILDERS[id as SyncTarget]();
}

/**
 * Resolve platform paths leniently: an unknown or omitted id falls back to
 * opencode. This is the contract runtime entry points (factory, agent-file
 * helpers) rely on, where a missing platformId means "the default host".
 */
export function resolvePlatformPaths(id?: string): PlatformPaths {
  if (!id) return defaultPlatformPaths();
  if (!Object.hasOwn(PLATFORM_PATH_BUILDERS, id)) return defaultPlatformPaths();
  return PLATFORM_PATH_BUILDERS[id as SyncTarget]();
}
