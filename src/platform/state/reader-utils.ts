import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createSubLogger } from "../../logger.ts";

const log = createSubLogger("monitor-reader");

// ── Shared utility functions ─────────────────────────────────────────

function isErrno(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

/** Render an unknown thrown value as a diagnostic message. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Try to read and parse a JSON file. Returns null when the file does not
 * exist or cannot be parsed. Never throws.
 */
export function tryReadJson(filePath: string): unknown | null {
  try {
    const raw = readFileSync(filePath, "utf-8");
    return JSON.parse(raw);
  } catch (err: unknown) {
    if (isErrno(err) && err.code === "ENOENT") return null;
    const message =
      err instanceof SyntaxError
        ? `Malformed JSON in ${filePath}: ${err.message}`
        : `Failed to read ${filePath}: ${errorMessage(err)}`;
    log.warn(message);
    return null;
  }
}

function listFilesWithExt(stateDir: string, prefix: string, extension: string): string[] {
  try {
    return readdirSync(stateDir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(extension))
      .sort()
      .map((f) => join(stateDir, f));
  } catch (err: unknown) {
    if (isErrno(err) && err.code === "ENOENT") return [];
    log.warn(`Failed to list ${stateDir}: ${errorMessage(err)}`);
    return [];
  }
}

/**
 * List all state files in `stateDir` that start with `prefix` and end with
 * `.json`, sorted by name for deterministic multi-file reads. Returns an
 * empty array when the directory does not exist.
 */
export function listStateFiles(stateDir: string, prefix: string): string[] {
  return listFilesWithExt(stateDir, prefix, ".json");
}

/**
 * List all NDJSON state files in `stateDir` that start with `prefix` and end
 * with `.ndjson`, sorted by name. Returns an empty array when the directory
 * does not exist.
 */
export function listNDJSONFiles(stateDir: string, prefix: string): string[] {
  return listFilesWithExt(stateDir, prefix, ".ndjson");
}
