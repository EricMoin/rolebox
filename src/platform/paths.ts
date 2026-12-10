import os from "node:os";
import { basename, dirname, join } from "node:path";
import { currentPlatform } from "./system/index.ts";

/** Trimmed non-blank environment value, or undefined. */
function envPath(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

/**
 * Rolebox data directory (platform-neutral; the CLI re-exports this).
 * Precedence: ROLEBOX_DATA_DIR, XDG_DATA_HOME/rolebox, then platform-specific
 * LOCALAPPDATA on Windows or ~/.local/share/rolebox on Unix/macOS.
 */
export function roleboxDataDir(): string {
  const override = envPath("ROLEBOX_DATA_DIR");
  if (override) return override;
  const xdgData = envPath("XDG_DATA_HOME");
  if (xdgData) return join(xdgData, "rolebox");
  if (currentPlatform() === "win32") {
    return join(envPath("LOCALAPPDATA") || join(os.homedir(), "AppData", "Local"), "rolebox");
  }
  return join(os.homedir(), ".local", "share", "rolebox");
}

/**
 * Rolebox configuration directory (platform-neutral; the CLI re-exports this).
 * Precedence: ROLEBOX_CONFIG_DIR, XDG_CONFIG_HOME/rolebox, then %APPDATA% on
 * Windows or ~/.config/rolebox on Unix/macOS.
 */
export function roleboxConfigDir(): string {
  const override = envPath("ROLEBOX_CONFIG_DIR");
  if (override) return override;
  const xdgConfig = envPath("XDG_CONFIG_HOME");
  if (xdgConfig) return join(xdgConfig, "rolebox");
  if (currentPlatform() === "win32") {
    return join(envPath("APPDATA") || join(os.homedir(), "AppData", "Roaming"), "rolebox");
  }
  return join(os.homedir(), ".config", "rolebox");
}

/** The shared CLI/runtime config file path. */
export function roleboxConfigPath(): string {
  return join(roleboxConfigDir(), "config.yaml");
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
 * Antigravity product app-data roots (`antigravity`, `antigravity-cli`,
 * `antigravity-ide`) under the Gemini root. Derived from the resolved config
 * home so a custom `$ANTIGRAVITY_CONFIG_DIR` redirects transcript discovery
 * too: when the config home is named `config` its parent is the Gemini root,
 * otherwise the config home itself is treated as the root.
 */
export function antigravityAppDataDirs(): string[] {
  const configHome = antigravityPlatformPaths().configDir;
  const root = basename(configHome) === "config" ? dirname(configHome) : configHome;
  return ["antigravity", "antigravity-cli", "antigravity-ide"].map((product) => join(root, product));
}
