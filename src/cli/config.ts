import { dump, load } from "js-yaml";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getConfigDir } from "./paths.ts";
import { roleboxConfigPath } from "../platform/paths.ts";
import { ensureWritableDir } from "./fs-utils.ts";
import { parseConfigFromYaml, parseLockFileFromYaml } from "./schemas.ts";
import { BUILTIN_REGISTRY } from "./sources.ts";
import type { RoleboxConfig, LockFile, LockEntry } from "./types.ts";

const DEFAULT_CONFIG: RoleboxConfig = {
  registries: [{ ...BUILTIN_REGISTRY }],
};

export const getConfigPath = roleboxConfigPath;


export function getLockPath(): string {
  return join(getConfigDir(), "rolebox.lock");
}

/** Ensure config directory exists (and is writable) */
export function ensureConfigDir(): void {
  ensureWritableDir(getConfigDir());
}

/**
 * Load config from ~/.config/rolebox/config.yaml.
 * If file doesn't exist, creates and returns default config
 * with the oh-my-role registry.
 */
export function loadConfig(): RoleboxConfig {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) {
    saveConfig(DEFAULT_CONFIG);
    return {
      registries: DEFAULT_CONFIG.registries.map((r) => ({ ...r })),
    };
  }
  const yaml = readFileSync(configPath, "utf-8");
  return parseConfigFromYaml(yaml);
}

/**
 * Save config to ~/.config/rolebox/config.yaml.
 *
 * `config.yaml` is shared with other subsystems: it also holds the global
 * feature gates and the `copilot.draft` fallback. A registry write therefore
 * preserves every top-level key already in the file and overwrites only the
 * known `registries` field, which stays authoritative.
 */
export function saveConfig(config: RoleboxConfig): void {
  ensureConfigDir();
  const base = readConfigForPreservation();
  const yaml = dump({ ...base, registries: config.registries });
  writeFileSync(getConfigPath(), yaml, "utf-8");
}

/**
 * Read the existing config file as a preservation base.
 *
 * The read must never break a save: a missing, unreadable, unparseable or
 * non-object file yields `{}`, so the caller falls back to writing today's
 * registries-only document.
 */
function readConfigForPreservation(): Record<string, unknown> {
  try {
    const configPath = getConfigPath();
    if (!existsSync(configPath)) return {};
    const parsed: unknown = load(readFileSync(configPath, "utf-8"));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Check whether a raw value is a plain object (not null, not array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Load lock file from ~/.config/rolebox/rolebox.lock.
 * If file doesn't exist, returns empty LockFile { version: 1, roles: [] }.
 */
export function loadLock(): LockFile {
  const lockPath = getLockPath();
  if (!existsSync(lockPath)) {
    return { version: 1, roles: [] };
  }
  const yaml = readFileSync(lockPath, "utf-8");
  return parseLockFileFromYaml(yaml);
}

/**
 * Save lock file to ~/.config/rolebox/rolebox.lock.
 */
export function saveLock(lock: LockFile): void {
  ensureConfigDir();
  const yaml = dump(lock);
  writeFileSync(getLockPath(), yaml, "utf-8");
}

/**
 * Add or update a role entry in the lock file.
 * If the role+registry combo already exists, update version/installedAt/integrity.
 * Returns the updated LockFile.
 */
export function addToLock(entry: LockEntry): LockFile {
  const lock = loadLock();
  const index = lock.roles.findIndex(
    (r) => r.role === entry.role && r.registry === entry.registry,
  );
  if (index !== -1) {
    lock.roles[index] = entry;
  } else {
    lock.roles.push(entry);
  }
  saveLock(lock);
  return lock;
}

/**
 * Remove a role entry from the lock file by role ID and registry name.
 * Returns the updated LockFile.
 */
export function removeFromLock(roleId: string, registry: string): LockFile {
  const lock = loadLock();
  lock.roles = lock.roles.filter(
    (r) => !(r.role === roleId && r.registry === registry),
  );
  saveLock(lock);
  return lock;
}

/**
 * Find a role entry in the lock file by role ID. Without a registry the first
 * match wins (a role may be installed from several sources); with one, both the
 * role and its source must match.
 */
export function findInLock(roleId: string, registry?: string): LockEntry | undefined {
  const lock = loadLock();
  return lock.roles.find(
    (r) => r.role === roleId && (registry === undefined || r.registry === registry),
  );
}

/** Every lock entry for a role ID, in lock order (one per source). */
export function findAllInLock(roleId: string): LockEntry[] {
  const lock = loadLock();
  return lock.roles.filter((r) => r.role === roleId);
}
