import { dump } from "js-yaml";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getConfigDir } from "./paths.ts";
import { roleboxConfigPath } from "../platform/paths.ts";
import { ensureWritableDir } from "./fs-utils.ts";
import { parseConfigFromYaml, parseLockFileFromYaml, parseYamlDocument } from "./schemas.ts";
import { BUILTIN_REGISTRY } from "./sources.ts";
import { isLocalLockEntry } from "./lock-entries.ts";
import type {
  RoleboxConfig,
  LockFile,
  LockEntry,
  LocalLockEntry,
  RegistryLockEntry,
} from "./types.ts";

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
 *
 * Reading is side-effect free: when the file does not exist the default
 * in-memory config (with the oh-my-role registry) is returned without creating
 * the directory or file, so read-only commands work in a read-only home.
 */
export function loadConfig(): RoleboxConfig {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) {
    return {
      registries: DEFAULT_CONFIG.registries.map((r) => ({ ...r })),
    };
  }
  const yaml = readFileSync(configPath, "utf-8");
  return parseConfigFromYaml(yaml);
}


// ── Atomic file replacement and cross-process lock updates ─────────

const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_MS = 5;

function errnoCode(err: unknown): string | undefined {
  return err !== null && typeof err === "object" && "code" in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Write one synced temp file, preserving the target mode when one exists. */
function writeTempSynced(tmpPath: string, content: string, mode: number | undefined): void {
  const fd = openSync(tmpPath, "wx", mode ?? 0o666);
  try {
    writeFileSync(fd, content, "utf-8");
    if (mode !== undefined) {
      try {
        fchmodSync(fd, mode);
      } catch {
        // Mode preservation is best-effort across filesystems/platforms.
      }
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Fsync the parent directory so a successful rename survives power loss (best-effort). */
function fsyncDirectoryBestEffort(dir: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Windows and some filesystems cannot open/fsync directories.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure after best-effort fsync.
      }
    }
  }
}

/**
 * Replace `filePath` atomically: sibling temp + fsync + rename.
 *
 * The previous file's bytes are staged as `${filePath}.bak` and its permission
 * mode is preserved on both files. A crash before the final rename leaves the
 * live file untouched; temp files are unique so concurrent writers never share
 * a staging path (writers should still serialize read-modify-write through
 * {@link withFileLockSync}).
 */
function atomicWriteTextFileSync(filePath: string, content: string): void {
  const dir = dirname(filePath);
  let mode: number | undefined;
  let previous: string | undefined;
  try {
    const st = statSync(filePath);
    mode = st.mode & 0o7777;
    previous = readFileSync(filePath, "utf-8");
  } catch (err) {
    if (errnoCode(err) !== "ENOENT") {
      // Unreadable/missing metadata: fall back to a fresh write rather than
      // breaking a save that used to succeed through writeFileSync.
    }
  }

  const suffix = `${process.pid}-${randomUUID()}`;
  const tempPath = join(dir, `.${basename(filePath)}.tmp-${suffix}`);
  const backupTempPath = join(dir, `.${basename(filePath)}.bak.tmp-${suffix}`);
  let backupTempExists = false;
  let tempExists = false;
  try {
    if (previous !== undefined) {
      writeTempSynced(backupTempPath, previous, mode);
      backupTempExists = true;
    }
    writeTempSynced(tempPath, content, mode);
    tempExists = true;
    if (backupTempExists) {
      renameSync(backupTempPath, `${filePath}.bak`);
      backupTempExists = false;
    }
    renameSync(tempPath, filePath);
    tempExists = false;
    fsyncDirectoryBestEffort(dir);
  } finally {
    if (backupTempExists) {
      try { unlinkSync(backupTempPath); } catch { /* ignore cleanup errors */ }
    }
    if (tempExists) {
      try { unlinkSync(tempPath); } catch { /* ignore cleanup errors */ }
    }
  }
}

/** One attempt to take the `${targetPath}.lock` advisory lock via O_EXCL. */
function tryAcquireFileLock(lockPath: string): boolean {
  try {
    writeFileSync(lockPath, `${process.pid}\n`, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if (errnoCode(err) === "EEXIST") return false;
    throw err;
  }
}

/** Break a vanished/dead/stale holder's lock file; returns true to retry now. */
function breakStaleFileLock(lockPath: string): boolean {
  let age: number;
  try {
    age = Date.now() - statSync(lockPath).mtimeMs;
  } catch {
    return true; // Vanished between EEXIST and stat — retry immediately.
  }
  let stale = age > LOCK_STALE_MS;
  if (!stale) {
    try {
      const pid = Number(readFileSync(lockPath, "utf-8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
        } catch (err) {
          if (errnoCode(err) === "ESRCH") stale = true;
        }
      }
    } catch {
      return true;
    }
  }
  if (!stale) return false;
  try {
    unlinkSync(lockPath);
  } catch {
    // Another process broke it first; the next create attempt decides.
  }
  return true;
}

/**
 * Serialize a synchronous read-modify-write across processes with an O_EXCL
 * advisory lock. Bounded wait; a dead-PID/stale lock is broken. On timeout the
 * update fails loudly instead of silently dropping entries.
 *
 * Concurrency boundary: this covers lock/config file mutations that go through
 * these helpers. Callers that read a document with loadConfig/loadLock and
 * then write it back separately can still lose a concurrent change made in
 * between; use addToLock/removeFromLock (which hold the lock across both).
 */
function withFileLockSync<T>(targetPath: string, label: string, fn: () => T): T {
  const lockPath = `${targetPath}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    if (tryAcquireFileLock(lockPath)) break;
    if (breakStaleFileLock(lockPath)) continue;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the ${label} lock at ${lockPath}`);
    }
    sleepSync(LOCK_RETRY_MS);
  }
  try {
    return fn();
  } finally {
    try { unlinkSync(lockPath); } catch { /* lock already removed */ }
  }
}

/** Render a lock document with the historical registry shape and local fields. */
function serializeLockFile(lock: LockFile): Record<string, unknown> {
  return {
    version: lock.version,
    roles: lock.roles.map((entry) =>
      isLocalLockEntry(entry)
        ? {
            role: entry.role,
            source: "local",
            sourcePath: entry.sourcePath,
            ...(entry.installedAt !== undefined ? { installedAt: entry.installedAt } : {}),
          }
        : {
            role: entry.role,
            registry: entry.registry,
            version: entry.version,
            installedAt: entry.installedAt,
            integrity: entry.integrity,
          },
    ),
  };
}

/** Atomically persist a lock document; caller must hold the lock advisory lock. */
function writeLockDocument(lock: LockFile): void {
  ensureConfigDir();
  const yaml = dump(serializeLockFile(lock));
  atomicWriteTextFileSync(getLockPath(), yaml);
}

/** Atomically persist a config document; caller must hold the config advisory lock. */
function writeConfigDocument(config: RoleboxConfig): void {
  const base = readConfigForPreservation();
  const yaml = dump({ ...base, registries: config.registries });
  atomicWriteTextFileSync(getConfigPath(), yaml);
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
  withFileLockSync(getConfigPath(), "config file", () => {
    writeConfigDocument(config);
  });
}

/**
 * Serialize a read-modify-write of `config.yaml` across processes using the
 * same advisory lock as `saveConfig` and the lock-file mutations. The mutator
 * receives a fresh config loaded while the lock is held; if it throws, nothing
 * is written. Unrelated top-level keys are preserved by the writer.
 */
export function updateConfig<T>(mutate: (config: RoleboxConfig) => T): T {
  ensureConfigDir();
  return withFileLockSync(getConfigPath(), "config file", () => {
    const config = loadConfig();
    const result = mutate(config);
    writeConfigDocument(config);
    return result;
  });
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
    const parsed: unknown = parseYamlDocument(readFileSync(configPath, "utf-8"));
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
 *
 * Atomic sibling-temp rename with mode preservation and a `.bak` of the
 * previous document; serialized with the lock advisory lock.
 */
export function saveLock(lock: LockFile): void {
  ensureConfigDir();
  withFileLockSync(getLockPath(), "lock file", () => {
    writeLockDocument(lock);
  });
}

/**
 * Add or update a role entry in the lock file.
 * If the role+registry combo already exists, update version/installedAt/integrity.
 * Returns the updated LockFile.
 */
export function addToLock(entry: LockEntry): LockFile {
  ensureConfigDir();
  return withFileLockSync(getLockPath(), "lock file", () => {
    const lock = loadLock();
    const index = lock.roles.findIndex((r) => {
      if (isLocalLockEntry(entry)) {
        return isLocalLockEntry(r) && r.role === entry.role;
      }
      return !isLocalLockEntry(r) && r.role === entry.role && r.registry === entry.registry;
    });
    if (index !== -1) {
      lock.roles[index] = entry;
    } else {
      lock.roles.push(entry);
    }
    writeLockDocument(lock);
    return lock;
  });
}

/**
 * Remove a registry role entry from the lock file by role ID and registry name.
 * Returns the updated LockFile.
 */
export function removeFromLock(roleId: string, registry: string): LockFile {
  ensureConfigDir();
  return withFileLockSync(getLockPath(), "lock file", () => {
    const lock = loadLock();
    lock.roles = lock.roles.filter(
      (r) => !(!isLocalLockEntry(r) && r.role === roleId && r.registry === registry),
    );
    writeLockDocument(lock);
    return lock;
  });
}

/**
 * Remove one specific lock entry (registry copy or local registration).
 * Local removal only forgets the registration; it never touches the authored
 * source directory.
 */
export function removeEntryFromLock(entry: LockEntry): LockFile {
  ensureConfigDir();
  return withFileLockSync(getLockPath(), "lock file", () => {
    const lock = loadLock();
    lock.roles = lock.roles.filter((r) => {
      if (isLocalLockEntry(entry)) {
        return !(isLocalLockEntry(r) && r.role === entry.role);
      }
      return !(
        !isLocalLockEntry(r) &&
        r.role === entry.role &&
        r.registry === entry.registry
      );
    });
    writeLockDocument(lock);
    return lock;
  });
}

/**
 * Find a role entry in the lock file by role ID. Without a registry the first
 * match wins (including local registrations); with one, only registry entries
 * from that named source match.
 */
export function findInLock(roleId: string): LockEntry | undefined;
export function findInLock(roleId: string, registry: string): RegistryLockEntry | undefined;
export function findInLock(roleId: string, registry?: string): LockEntry | undefined {
  const lock = loadLock();
  if (registry !== undefined) {
    return lock.roles.find(
      (r): r is RegistryLockEntry =>
        !isLocalLockEntry(r) && r.role === roleId && r.registry === registry,
    );
  }
  return lock.roles.find((r) => r.role === roleId);
}

/** Find the local lock entry for a role, when one is registered. */
export function findLocalInLock(roleId: string): LocalLockEntry | undefined {
  const lock = loadLock();
  return lock.roles.find(
    (r): r is LocalLockEntry => isLocalLockEntry(r) && r.role === roleId,
  );
}

/** Find a registry lock entry by role and source name. */
export function findRegistryInLock(
  roleId: string,
  registry: string,
): RegistryLockEntry | undefined {
  const lock = loadLock();
  return lock.roles.find(
    (r): r is RegistryLockEntry =>
      !isLocalLockEntry(r) && r.role === roleId && r.registry === registry,
  );
}

/** Every lock entry for a role ID, in lock order (one per source). */
export function findAllInLock(roleId: string): LockEntry[] {
  const lock = loadLock();
  return lock.roles.filter((r) => r.role === roleId);
}
