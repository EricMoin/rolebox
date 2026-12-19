/**
 * Pi post-sync installation step.
 *
 * `rolebox sync pi` deploys role symlinks and the built-in guide into the Pi
 * config directory, then invokes this descriptor-owned hook to register the
 * rolebox Pi extension entry in `<PI config>/settings.json`. Registration is
 * idempotent, preserves every other setting, and refuses malformed JSON
 * without modifying the file.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageRoot } from "../../shared/installation-files.ts";
import { piPlatformPaths } from "../../../paths.ts";
import { registerPiExtension } from "./settings.ts";

/** Absolute path of the built Pi extension entry for a rolebox package root. */
export function piExtensionEntryPath(packageRoot: string): string {
  return join(packageRoot, "dist", "entries", "pi.js");
}

/** Warning shown when the built extension entry does not exist yet. */
export function piExtensionEntryWarning(
  entryPath: string,
  entryExists: boolean = existsSync(entryPath),
): string | undefined {
  if (entryExists) return undefined;
  return (
    `Warning: the Pi extension entry ${entryPath} does not exist. ` +
    "Build or reinstall rolebox before starting Pi (for a source checkout, `npm run build`)."
  );
}

/** Options for {@link syncPiTarget}. */
export interface SyncPiTargetOptions {
  /** Sync target directory (`{configDir}/rolebox`) the roles were deployed into. */
  syncTarget: string;
  /** Emit one user-facing line; the CLI owns console output. */
  report: (line: string, level?: "info" | "warn") => void;
}

/**
 * Register rolebox's Pi extension entry in `<PI config>/settings.json`.
 * Idempotent and safe to re-run.
 */
export async function syncPiTarget(options: SyncPiTargetOptions): Promise<void> {
  const packageRoot = resolvePackageRoot(import.meta.url);
  const configDir = piPlatformPaths().configDir;
  const entryPath = piExtensionEntryPath(packageRoot);
  let result;
  try {
    result = registerPiExtension(configDir, entryPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.report(
      `Pi extension: failed to register rolebox: ${message} ` +
        "Fix the cause and re-run `rolebox sync pi` — the sync is safe to repeat.",
      "warn",
    );
    throw error;
  }
  const entryWarning = piExtensionEntryWarning(entryPath);
  if (entryWarning !== undefined) options.report(entryWarning, "warn");
  if (result.alreadyRegistered) {
    const via = result.via === undefined ? "" : ` (via ${result.via})`;
    options.report(`Pi extension: already registered in ${result.settingsPath}${via}`);
  } else {
    options.report(`Pi extension: registered ${entryPath} in ${result.settingsPath}`);
  }
  options.report("Pi extension: restart Pi or run /reload to load rolebox");
}
