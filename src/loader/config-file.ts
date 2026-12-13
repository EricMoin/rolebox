/**
 * Shared parsing layer for rolebox config documents (`.rolebox/config.json`
 * and the global `config.yaml`).
 *
 * Callers keep their own precedence and failure policy. This module owns the
 * workspace-relative path schema, the absent/invalid/parsed document model,
 * the JSON/YAML decoding and config-object definition, plus an optional
 * per-caller `(path, mtimeMs, size)` cached reader for consumers that already
 * cache parsed documents (such as the computer delivery resolver).
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { load as parseYaml } from "js-yaml";

/** Workspace-relative path of the project config file. */
export const PROJECT_CONFIG_RELATIVE_PATH = join(".rolebox", "config.json");

/** Absolute project config path for one workspace root. */
export function projectConfigPath(workspaceDir: string): string {
  return join(workspaceDir, PROJECT_CONFIG_RELATIVE_PATH);
}

export type ConfigFormat = "json" | "yaml";

/** Which step rejected a present config file. */
export type ConfigDecodeStage = "read" | "decode";

/** A present config file that was either decoded or rejected. */
export type SpecifiedConfigDocument =
  | { readonly kind: "invalid"; readonly error?: unknown; readonly stage?: ConfigDecodeStage }
  | { readonly kind: "parsed"; readonly value: unknown };

export type ConfigDocument =
  | { readonly kind: "absent" }
  | SpecifiedConfigDocument;

/** A config document must be a plain object (not null or an array). */
export function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** String filesystem error code carried by a Node error (`""` when absent). */
export function configErrorCode(error: unknown): string {
  if (error === null || typeof error !== "object" || !("code" in error)) return "";
  return String((error as { code?: unknown }).code ?? "");
}

/** Match one filesystem error against a set of error codes. */
export function isConfigErrorCode(error: unknown, codes: readonly string[]): boolean {
  const code = configErrorCode(error);
  return code.length > 0 && codes.includes(code);
}

/** Missing file or missing directory component classification. */
export function isMissingConfigPathError(error: unknown): boolean {
  return isConfigErrorCode(error, ["ENOENT", "ENOTDIR"]);
}

/** Decode one already-read config source; decoder failures become invalid. */
export function parseConfigSource(source: string, format: ConfigFormat): SpecifiedConfigDocument {
  try {
    const value = format === "json" ? JSON.parse(source) : parseYaml(source);
    return { kind: "parsed", value };
  } catch (error) {
    return { kind: "invalid", stage: "decode", error };
  }
}

export interface ReadConfigFileOptions {
  /**
   * Filesystem error codes classified as an absent document. Defaults to
   * `ENOENT` and `ENOTDIR`; a caller with narrower missing-file handling can
   * pass its own list without changing the shared decoder.
   */
  readonly absentErrorCodes?: readonly string[];
}

/**
 * Read and decode one config file without caching. A missing file is absent;
 * unreadable or undecodable files are invalid with the original error and the
 * failing step.
 */
export function readConfigFile(
  path: string,
  format: ConfigFormat,
  options: ReadConfigFileOptions = {},
): ConfigDocument {
  let source: string;
  try {
    source = readFileSync(path, "utf-8");
  } catch (error) {
    const absent = options.absentErrorCodes === undefined
      ? isMissingConfigPathError(error)
      : isConfigErrorCode(error, options.absentErrorCodes);
    if (absent) return { kind: "absent" };
    return { kind: "invalid", stage: "read", error };
  }
  return parseConfigSource(source, format);
}

/** One cached decoded document keyed by path and validated by mtime/size. */
export interface CachedConfigDocumentEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly document: ConfigDocument;
}

/** Per-caller document cache (separate instances never invalidate each other). */
export interface ConfigDocumentCache {
  get(path: string): CachedConfigDocumentEntry | undefined;
  set(path: string, entry: CachedConfigDocumentEntry): void;
  delete(path: string): void;
  clear(): void;
}

export function createConfigDocumentCache(): ConfigDocumentCache {
  const entries = new Map<string, CachedConfigDocumentEntry>();
  return {
    get: (path) => entries.get(path),
    set: (path, entry) => { entries.set(path, entry); },
    delete: (path) => { entries.delete(path); },
    clear: () => { entries.clear(); },
  };
}

export type CachedConfigReadResult =
  | ConfigDocument
  | { readonly kind: "stat-error"; readonly error: unknown };

export interface ReadCachedConfigFileOptions {
  /**
   * Treat EPERM/EACCES stat failures as absent (host-owned default config
   * paths that may be absent or inaccessible). Missing paths are always
   * absent and evict stale cache entries.
   */
  readonly allowInaccessibleDefault?: boolean;
}

/**
 * Stat + read + decode one config file through an explicit `(path, mtimeMs,
 * size)` cache. Missing paths evict any stale entry and return absent; stat
 * failures other than the absent classifications return `stat-error` without
 * caching; unreadable or undecodable files are cached as invalid for that
 * mtime/size.
 */
export function readCachedConfigFile(
  path: string,
  format: ConfigFormat,
  cache: ConfigDocumentCache,
  options: ReadCachedConfigFileOptions = {},
): CachedConfigReadResult {
  let stat;
  try {
    stat = statSync(path);
  } catch (error) {
    const code = configErrorCode(error);
    const absent = code === "ENOENT" || code === "ENOTDIR"
      || (options.allowInaccessibleDefault === true && (code === "EPERM" || code === "EACCES"));
    if (absent) {
      cache.delete(path);
      return { kind: "absent" };
    }
    return { kind: "stat-error", error };
  }

  const cached = cache.get(path);
  if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.document;
  }

  let document: ConfigDocument;
  try {
    document = parseConfigSource(readFileSync(path, "utf-8"), format);
  } catch (error) {
    document = { kind: "invalid", stage: "read", error };
  }
  cache.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, document });
  return document;
}
