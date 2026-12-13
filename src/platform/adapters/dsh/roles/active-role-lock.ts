/**
 * Cross-process lock primitives for the ActiveRoleStore sidecar.
 *
 * The lock is the existence of `<statePath>.lock`, created atomically with
 * `wx`. It records an owner token so release/break can verify the exact file it
 * judged: a stale lock is quarantined with an atomic rename before deletion and
 * restored instead when a fresh lock raced into that rename.
 *
 * @module
 */

import {
  closeSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { formatError } from "../../../../logger.ts";
import type { ActiveRoleLogger } from "./active-role-types.ts";

/** A lock file older than this belongs to a writer that is not coming back. */
const LOCK_STALE_MS = 10_000;

/** On-disk lock payload; the token proves ownership on release. */
interface LockFileShape {
  token: string;
  pid: number;
}

/** A lock this process actually holds. */
export interface HeldLock {
  readonly path: string;
  readonly token: string;
}

/** One non-blocking lock attempt. */
export type LockAttempt =
  | { readonly kind: "held"; readonly lock: HeldLock }
  | { readonly kind: "busy" }
  | { readonly kind: "failed" };

/** Read the owner token from a lock file, or `null` when unreadable/legacy-empty. */
function readLockToken(lockPath: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf-8")) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const token = (parsed as { token?: unknown }).token;
      if (typeof token === "string") return token;
    }
  } catch {
    // Missing, unreadable, or a legacy empty/plain lock file.
  }
  return null;
}

/** A unique sibling path for atomically moving a lock aside. */
function lockQuarantinePath(lockPath: string, purpose: "stale" | "release"): string {
  return `${lockPath}.${purpose}-${process.pid}-${randomUUID()}`;
}

/**
 * Try once to take the cross-process lock.
 *
 * `wx` is the whole mutex: the open fails with `EEXIST` exactly when the lock
 * file exists. The winning create also records a unique owner token so a later
 * release can prove it still owns the file before deleting it. Answers
 * `"held"` on success, `"busy"` when another writer holds it, and `"failed"`
 * for anything else (permissions, a missing directory), which the caller treats
 * as "write unlocked, best effort".
 */
export function tryLockFile(lockPath: string, logger: ActiveRoleLogger): LockAttempt {
  const token = randomUUID();
  let fd: number;
  try {
    fd = openSync(lockPath, "wx", 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return { kind: "busy" };
    logger.warn("ActiveRoleStore could not create its lock", { error: formatError(err) });
    return { kind: "failed" };
  }
  try {
    writeFileSync(fd, JSON.stringify({ token, pid: process.pid } satisfies LockFileShape), "utf-8");
    closeSync(fd);
    return { kind: "held", lock: { path: lockPath, token } };
  } catch (err) {
    try { closeSync(fd); } catch { /* already closed */ }
    try { unlinkSync(lockPath); } catch { /* best-effort cleanup */ }
    logger.warn("ActiveRoleStore could not write its lock", { error: formatError(err) });
    return { kind: "failed" };
  }
}

/**
 * Take over a lock whose mtime is older than the stale threshold — the writer
 * that made it is not coming back to release it — and report whether the caller
 * should retry immediately. A lock that vanished between the failed create and
 * this stat is also a retry, not a wait.
 *
 * The stale file is moved aside with an atomic rename before deletion. Only one
 * prober can win that rename, and the moved file is re-checked (mtime and owner
 * token) before it is dropped: if another breaker replaced the stale lock
 * between our stat and our rename, the fresh lock is restored with a hard link
 * (which cannot clobber a newer lock) instead of deleted.
 */
export function breakStaleLockFile(lockPath: string): boolean {
  let observedToken: string | null;
  let age: number;
  try {
    age = Date.now() - statSync(lockPath).mtimeMs;
    if (age <= LOCK_STALE_MS) return false;
    observedToken = readLockToken(lockPath);
  } catch {
    return true;
  }
  const quarantine = lockQuarantinePath(lockPath, "stale");
  try {
    renameSync(lockPath, quarantine);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return true; // another breaker won; retry create
    return false;
  }
  try {
    let movedStale: boolean;
    try {
      movedStale = Date.now() - statSync(quarantine).mtimeMs > LOCK_STALE_MS;
    } catch {
      movedStale = true;
    }
    const movedToken = readLockToken(quarantine);
    if (movedStale && movedToken === observedToken) {
      return true; // we really removed the stale lock we observed
    }
    // We raced with a fresh lock: put it back without overwriting a newer
    // one; linkSync fails EEXIST instead of clobbering.
    try { linkSync(quarantine, lockPath); } catch { /* a newer lock owns the path */ }
    return true;
  } finally {
    try { unlinkSync(quarantine); } catch { /* already restored/gone */ }
  }
}

/**
 * Release a lock this process holds. The file is quarantined atomically and
 * its owner token checked before deletion, so a lock that went stale and was
 * taken over by another writer is restored instead of being removed by the old
 * holder.
 */
export function releaseLockFile(lock: HeldLock): void {
  const quarantine = lockQuarantinePath(lock.path, "release");
  try {
    renameSync(lock.path, quarantine);
  } catch {
    // Already gone (or replaced and moved) — nothing safe to delete.
    return;
  }
  try {
    if (readLockToken(quarantine) !== lock.token) {
      // Another writer's lock raced into the path after ours was broken;
      // restore it without clobbering anything newer.
      try { linkSync(quarantine, lock.path); } catch { /* newer lock owns path */ }
      return;
    }
  } finally {
    try { unlinkSync(quarantine); } catch { /* best-effort cleanup */ }
  }
}
