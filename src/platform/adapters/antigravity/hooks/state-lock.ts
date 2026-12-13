/**
 * Cross-process lock for Antigravity state files.
 *
 * Every locked read-modify-write uses `<target>.lock` created with `wx` and
 * stamped with a random owner token. Stale locks are reclaimed only after
 * proving inode identity, and timeouts fail closed with
 * {@link AntigravityStateLockError}.
 */

import {
  closeSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { createSubLogger } from "../../../../logger.ts";
import { errnoCode, errorMessage } from "./state-io.ts";
import type { AntigravitySessionStoreOptions } from "./state-types.ts";

const log = createSubLogger("antigravity-state");

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 1_000;
const LOCK_RETRY_SLEEP_MS = 5;

export interface StateLockOptions {
  timeoutMs: number;
  staleMs: number;
}

export class AntigravityStateLockError extends Error {
  readonly code = "antigravity-state-lock-unavailable";
  readonly lockPath: string;
  constructor(lockPath: string, reason: string) {
    super(`Antigravity state lock unavailable for ${lockPath}: ${reason}`);
    this.name = "AntigravityStateLockError";
    this.lockPath = lockPath;
  }
}

export function normalizeStateLockOptions(
  options: Pick<AntigravitySessionStoreOptions, "lockWaitMs" | "lockStaleMs">,
): StateLockOptions {
  const lockWaitMs = options.lockWaitMs ?? LOCK_TIMEOUT_MS;
  const lockStaleMs = options.lockStaleMs ?? LOCK_STALE_MS;
  return {
    timeoutMs: Number.isFinite(lockWaitMs) && lockWaitMs >= 0 ? lockWaitMs : LOCK_TIMEOUT_MS,
    staleMs: Number.isFinite(lockStaleMs) && lockStaleMs > 0 ? lockStaleMs : LOCK_STALE_MS,
  };
}

function sleepSync(ms: number): void {
  // A tiny synchronous backoff; lock critical sections are synchronous, so
  // waiting only ever happens on another PROCESS and blocks no in-process lock.
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

/**
 * Remove a lock only after proving the file still carries the acquiring
 * process's random owner token. A takeover or replacement lock is left alone.
 */
function releaseOwnedLock(lockPath: string, ownerToken: string): void {
  try {
    const current = readFileSync(lockPath, "utf8").trim();
    if (current !== ownerToken) {
      log.warn("Antigravity state lock ownership changed before release; leaving lock untouched", {
        lockPath,
      });
      return;
    }
    unlinkSync(lockPath);
  } catch (error) {
    const code = errnoCode(error);
    if (code !== "ENOENT") {
      log.debug("Antigravity state lock release failed", {
        lockPath,
        error: errorMessage(error),
      });
    }
  }
}

/**
 * Reclaim a stale lock without deleting a replacement lock: move the observed
 * stale file to a private tombstone with rename and verify the moved inode is
 * the one we observed stale. If another contender replaced it meanwhile,
 * restore the moved lock with an atomic hard link when the path is free.
 */
function reclaimStaleLock(lockPath: string, staleMs: number): boolean {
  let observed;
  try {
    observed = statSync(lockPath);
    if (Date.now() - observed.mtimeMs <= staleMs) return false;
  } catch {
    return false;
  }
  let confirmed;
  try {
    confirmed = statSync(lockPath);
  } catch {
    return false;
  }
  if (
    confirmed.ino !== observed.ino ||
    confirmed.dev !== observed.dev ||
    confirmed.mtimeMs !== observed.mtimeMs
  ) {
    return false;
  }

  const tombstone = `${lockPath}.stale.${randomUUID()}`;
  try {
    renameSync(lockPath, tombstone);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      log.debug("Antigravity stale lock reclaim skipped", {
        lockPath,
        error: errorMessage(error),
      });
    }
    return false;
  }

  let reclaimed = false;
  try {
    const moved = statSync(tombstone);
    if (moved.ino === observed.ino && moved.dev === observed.dev) {
      reclaimed = true;
      log.warn("Took over stale Antigravity state lock", { lockPath });
    } else {
      // We raced with a new owner. Restore their lock without clobbering any
      // newer lock that may already occupy the path.
      try {
        linkSync(tombstone, lockPath);
      } catch (error) {
        log.warn("Antigravity state lock takeover raced with a new owner", {
          lockPath,
          code: errnoCode(error),
        });
      }
    }
  } catch (error) {
    log.debug("Antigravity stale lock verification failed", {
      lockPath,
      error: errorMessage(error),
    });
  } finally {
    // The tombstone is private to this reclaim attempt; never leave it behind.
    try {
      unlinkSync(tombstone);
    } catch {
      // Best-effort cleanup of the reclaimed/restored lock inode.
    }
  }
  return reclaimed;
}

/**
 * Run a synchronous read-modify-write critical section under a cross-process
 * lock file (`<target>.lock`, created with `wx` and stamped with a random
 * owner token). A stale lock older than `staleMs` is safely reclaimed. If the
 * lock cannot be acquired before `timeoutMs`, fail with
 * {@link AntigravityStateLockError} rather than performing an unlocked write
 * that could lose a concurrent update.
 */
export function withStateFileLock<T>(
  targetPath: string,
  lockOptions: StateLockOptions,
  fn: () => T,
): T {
  const lockPath = `${targetPath}.lock`;
  const ownerToken = randomUUID();
  let locked = false;
  try {
    try {
      mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    } catch (error) {
      const code = errnoCode(error);
      throw new AntigravityStateLockError(
        lockPath,
        `state directory unavailable${code ? ` (${code})` : ""}`,
      );
    }
    const deadline = Date.now() + lockOptions.timeoutMs;
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lockPath, "wx", 0o600);
      } catch (error) {
        const code = errnoCode(error);
        if (code !== "EEXIST") {
          throw new AntigravityStateLockError(
            lockPath,
            `lock create failed${code ? ` (${code})` : ""}`,
          );
        }
        const reclaimed = reclaimStaleLock(lockPath, lockOptions.staleMs);
        if (reclaimed) continue;
        if (Date.now() >= deadline) {
          throw new AntigravityStateLockError(
            lockPath,
            `timed out after ${lockOptions.timeoutMs}ms waiting for an active lock`,
          );
        }
        sleepSync(LOCK_RETRY_SLEEP_MS);
        continue;
      }
      try {
        writeSync(fd, `${ownerToken}\n`);
        locked = true;
      } catch (error) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Best-effort cleanup of a lock whose token could not be written.
        }
        const code = errnoCode(error);
        throw new AntigravityStateLockError(
          lockPath,
          `could not write owner token${code ? ` (${code})` : ""}`,
        );
      } finally {
        closeSync(fd);
      }
      break;
    }
    return fn();
  } finally {
    if (locked) releaseOwnedLock(lockPath, ownerToken);
  }
}
