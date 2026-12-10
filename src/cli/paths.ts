import { join } from "node:path";
import { escapeForDisplay } from "./display-safety.ts";
import { roleboxConfigDir, roleboxDataDir } from "../platform/paths.ts";
import type { PlatformPaths } from "../platform/paths.ts";
import { PLATFORM_REGISTRY } from "../platform/registry.ts";
import { currentPlatform, setPlatformForTest as setSystemPlatformForTest } from "../platform/system/index.ts";

/**
 * Strictly resolve a CLI sync target's platform paths from the registry.
 * Throws the CLI-flavored "Unknown sync target" error (listing supported ids)
 * for an unknown target — registry-backed, with no per-platform branches.
 */
function resolveSyncTargetPaths(target: string): PlatformPaths {
  const platform = PLATFORM_REGISTRY.find((p) => p.id === target);
  if (!platform) {
    throw new Error(
      `Unknown sync target: "${escapeForDisplay(target)}". Supported targets: ${PLATFORM_REGISTRY.map((p) => p.id).join(", ")}`,
    );
  }
  return platform.paths();
}

// ── Platform seam ─────────────────────────────────────────────────
//
// A minimal, non-invasive test seam: production callers always resolve the
// real `process.platform`, but tests can override it (via setPlatformForTest)
// to exercise the win32 / darwin branches of getDataDir / getConfigDir on any
// host OS without restructuring the module or spawning a real platform.
//
// The override itself lives in the system module (src/platform/system/), which
// owns OS detection for the whole project; these two functions delegate to it so
// the seams cannot diverge.

/** Resolve the current platform. Defaults to `process.platform`. */
export function getPlatform(): string {
  return currentPlatform();
}

/** Test-only seam. Pass `undefined` to restore the real platform. */
export function setPlatformForTest(platform: string | undefined): void {
  setSystemPlatformForTest(platform);
}

// ── Rolebox Paths ─────────────────────────────────────────────────

/**
 * Returns the rolebox data directory.
 * Precedence: ROLEBOX_DATA_DIR env override, then XDG_DATA_HOME/rolebox (all platforms),
 * then %LOCALAPPDATA%/rolebox on Windows, then ~/.local/share/rolebox on Unix.
 */
export function getDataDir(): string {
  return roleboxDataDir();
}

/**
 * Returns the rolebox config directory.
 * Precedence: ROLEBOX_CONFIG_DIR env override, then XDG_CONFIG_HOME/rolebox (all platforms),
 * then %APPDATA%/rolebox on Windows, then ~/.config/rolebox on Unix.
 */
export function getConfigDir(): string {
  return roleboxConfigDir();
}

/**
 * Returns the roles storage directory: {dataDir}/roles
 */
export function getRolesDir(): string {
  return join(getDataDir(), "roles");
}

/**
 * Returns the sync target directory for a given tool.
 * Delegates to the PlatformPaths registry for directory resolution:
 * - `"opencode"` → `{~/.config/opencode}/rolebox`
 * - `"pi"` → `{$PI_CODING_AGENT_DIR or ~/.pi/agent}/rolebox`
 * - `"dsh"` → `{$DSH_HOME or ~/.dsh}/rolebox`
 * - `"codex"` → `{$CODEX_HOME or ~/.codex}/rolebox`
 *
 * Each path matches where the corresponding runtime entry point resolves
 * its `roleboxDir` (see `resolveRoleboxDirectories` in platform/factory.ts).
 */
export function getSyncTarget(target: string): string {
  return join(resolveSyncTargetPaths(target).configDir, "rolebox");
}

/**
 * Returns the config (home) directory for a given sync target — the directory
 * whose presence indicates the tool is installed on this machine.
 * - `opencode` → `~/.config/opencode`
 * - `pi` → `$PI_CODING_AGENT_DIR` or `~/.pi/agent`
 * - `dsh` → `$DSH_HOME` or `~/.dsh`
 * - `codex` → `$CODEX_HOME` or `~/.codex`
 */
export function getTargetConfigDir(target: string): string {
  return resolveSyncTargetPaths(target).configDir;
}

/**
 * Returns the skills directory for a given sync target — where rolebox skill
 * symlinks are deployed for that tool's skill discovery.
 * - `opencode` → `{~/.config/opencode}/skills`
 * - `pi` → `{~/.pi/agent}/skills`
 * - `dsh` → `{~/.dsh}/skills`
 * - `codex` → `{$CODEX_HOME or ~/.codex}/skills`
 */
export function getTargetSkillsDir(target: string): string {
  return resolveSyncTargetPaths(target).skillsDir;
}

/**
 * Returns the path for a specific role installation.
 * Format: {rolesDir}/{registry}/{roleId}@{version}
 *
 * `registry` and `roleId` are validated before being used as path components so
 * that a crafted value can never escape `{rolesDir}` or reach `rmSync` (the
 * arbitrary-delete vector). Invalid inputs are rejected with an actionable
 * error rather than silently mangled.
 */
export function getRolePath(registry: string, roleId: string, version: string): string {
  assertSafePathSegment(registry, "registry");
  assertSafePathSegment(roleId, "roleId");
  assertSafePathSegment(version, "version");
  return join(getRolesDir(), registry, `${roleId}@${version}`);
}

const WIN_INVALID_CHARS = /[:*?"<>|]/;

const WIN_RESERVED_NAMES = new Set<string>([
  "CON", "PRN", "AUX", "NUL",
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

/**
 * Validate that a single path segment (registry name, roleId, or version) is safe
 * to use verbatim as a directory/file component. Throws an actionable error
 * (naming the offending segment and its value) instead of silently mangling it.
 */
export function assertSafePathSegment(value: string, label: string): void {
  if (value.includes("/") || value.includes("\\")) {
    throw new Error(
      `${label} '${escapeForDisplay(value)}' contains a path separator; refusing to use it in a filesystem path`,
    );
  }
  if (value.includes("..")) {
    throw new Error(
      `${label} '${escapeForDisplay(value)}' contains '..' (path traversal); refusing to use it in a filesystem path`,
    );
  }
  if (value.startsWith(".")) {
    throw new Error(
      `${label} '${escapeForDisplay(value)}' starts with a dot; refusing to use it in a filesystem path`,
    );
  }
  if (WIN_INVALID_CHARS.test(value)) {
    throw new Error(
      `${label} '${escapeForDisplay(value)}' contains a Windows-invalid character (one of : * ? " < > |); refusing to use it in a filesystem path`,
    );
  }
  if (WIN_RESERVED_NAMES.has(value.toUpperCase())) {
    throw new Error(
      `${label} '${escapeForDisplay(value)}' is a Windows reserved device name; refusing to use it in a filesystem path`,
    );
  }
  if (value.trim() === "") {
    throw new Error(`${label} is empty; refusing to use it in a filesystem path`);
  }
  // Control characters (including NUL and the escape that starts an ANSI/OSC
  // sequence) come from remote manifest text: they must not reach a directory
  // name or a terminal line.
  const control = value.match(/[\u0000-\u001f\u007f]/);
  if (control) {
    const code = control[0]!.codePointAt(0)!.toString(16).padStart(2, "0");
    throw new Error(
      `${label} contains a control character (U+${code.toUpperCase()}); refusing to use it in a filesystem path`,
    );
  }
}
