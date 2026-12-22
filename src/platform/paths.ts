import os from "node:os";
import { basename, dirname, join } from "node:path";
import { currentPlatform } from "../utils/platform-detect.ts";
import { antigravityPlatformPaths } from "../utils/platform-paths.ts";

export type { PlatformPaths } from "../utils/platform-paths.ts";
export {
  antigravityPlatformPaths,
  codexPlatformPaths,
  defaultPlatformPaths,
  dshPlatformPaths,
  piPlatformPaths,
} from "../utils/platform-paths.ts";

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
