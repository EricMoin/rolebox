import { linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createSubLogger } from "../../logger.ts";
import { uniqueTmpPath } from "../../function/fs-util.ts";
import { unrefTimer } from "../core/timer-utils.ts";

const log = createSubLogger("state-lock");

function lockPath(statePath: string): string {
  return statePath + ".lock";
}

function reclaimPath(lockFile: string): string {
  return lockFile + ".reclaim";
}

interface LockData {
  pid: number;
  startedAt: number;
  lastHeartbeat: number;
}

/** Default stale lock timeout: 5 minutes (300,000 ms). */
export const StaleLockTimeoutMs = 300_000;

/** How often a held lock refreshes lastHeartbeat (1/3 of the stale timeout). */
export const HeartbeatIntervalMs = Math.floor(StaleLockTimeoutMs / 3);

export interface LockResult {
  ok: boolean;
  heldByPid?: number;
  release: () => void;
}

function readLockData(path: string): LockData | null {
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const record = parsed as Record<string, unknown>;
      const pid = record.pid;
      const startedAt = record.startedAt;
      const lastHeartbeat = record.lastHeartbeat;
      if (
        typeof pid === "number" &&
        Number.isInteger(pid) &&
        pid > 0 &&
        typeof startedAt === "number" &&
        Number.isFinite(startedAt)
      ) {
        return {
          pid,
          startedAt,
          lastHeartbeat: typeof lastHeartbeat === "number" && Number.isFinite(lastHeartbeat)
            ? lastHeartbeat
            : startedAt,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Returns true when the pid is alive, false when definitively gone, and null
 * when liveness cannot be verified (EPERM / restricted process).
 */
function pidAlive(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = typeof err === "object" && err !== null
      ? (err as { code?: unknown }).code
      : undefined;
    if (code === "ESRCH") return false;
    return null;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === code;
}

/**
 * Publish a complete lock file atomically and exclusively.
 *
 * The payload is written to a unique temp file and then hard-linked into the
 * lock path: link() fails with EEXIST atomically, so concurrent acquirers can
 * never both win, and readers never observe a half-written lock file.
 */
function createExclusiveFile(path: string, body: string): boolean {
  const tmp = uniqueTmpPath(path);
  try {
    writeFileSync(tmp, body, { encoding: "utf-8", mode: 0o600, flag: "wx" });
    try {
      linkSync(tmp, path);
      return true;
    } catch (err) {
      if (isErrno(err, "EEXIST")) return false;
      // Some filesystems do not support hard links; fall back to O_EXCL create.
      try {
        writeFileSync(path, body, { encoding: "utf-8", mode: 0o600, flag: "wx" });
        return true;
      } catch (fallbackErr) {
        if (isErrno(fallbackErr, "EEXIST")) return false;
        throw fallbackErr;
      }
    }
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

function writeNewLock(path: string): LockData | null {
  const now = Date.now();
  const data: LockData = { pid: process.pid, startedAt: now, lastHeartbeat: now };
  return createExclusiveFile(path, JSON.stringify(data)) ? data : null;
}

function refreshHeartbeat(path: string, ownedPid: number, ownedStartedAt: number): void {
  const existing = readLockData(path);
  if (!existing || existing.pid !== ownedPid || existing.startedAt !== ownedStartedAt) return;
  const updated: LockData = {
    pid: existing.pid,
    startedAt: existing.startedAt,
    lastHeartbeat: Date.now(),
  };
  const tmp = uniqueTmpPath(path);
  try {
    writeFileSync(tmp, JSON.stringify(updated), { encoding: "utf-8", mode: 0o600, flag: "wx" });
    // rename-over publishes an atomically complete file with no ENOENT window.
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    log.debug("state lock heartbeat refresh failed", { err: String(err) });
  }
}

function releaseLock(path: string, ownedPid: number, ownedStartedAt: number): void {
  const existing = readLockData(path);
  if (!existing) return;
  if (existing.pid !== ownedPid || existing.startedAt !== ownedStartedAt) return;
  // Residual TOCTOU: the identity check and unlink are separate filesystem
  // operations. If our lock were reclaimed between them (e.g. after a long
  // EPERM heartbeat stall) and another process acquired it, this unlink could
  // remove that newer lock. Reclaim requires an explicit guard file, so this
  // window only exists after abnormal liveness failures.
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

function ownedResult(path: string, data: LockData): LockResult {
  const refresh = setInterval(() => {
    refreshHeartbeat(path, data.pid, data.startedAt);
  }, HeartbeatIntervalMs);
  unrefTimer(refresh);

  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      clearInterval(refresh);
      releaseLock(path, data.pid, data.startedAt);
    },
  };
}

function sameLock(a: LockData, b: LockData): boolean {
  return a.pid === b.pid && a.startedAt === b.startedAt;
}

type ReclaimOutcome = "reclaimed" | "busy" | "gone";

/**
 * Serialize stale/corrupt lock removal through a short-lived reclaim guard.
 *
 * Without this guard two processes can both read the same stale lock, both
 * unlink, and then race creates such that one deletes the other's fresh lock.
 * The guard is itself an exclusive lock file; it is ignored when its owner is
 * dead or its content is unreadable.
 */
function reclaimLock(
  lockFile: string,
  shouldReclaim: (current: LockData | null) => boolean,
): ReclaimOutcome {
  const guardFile = reclaimPath(lockFile);
  const guard = writeNewLock(guardFile);
  if (!guard) {
    const existingGuard = readLockData(guardFile);
    const stale = !existingGuard
      || pidAlive(existingGuard.pid) === false
      || (existingGuard.pid !== process.pid
        && pidAlive(existingGuard.pid) === null
        && Date.now() - existingGuard.lastHeartbeat > StaleLockTimeoutMs);
    if (stale) {
      // Best-effort removal of an abandoned reclaim guard; the next acquirer
      // retries if this races.
      try { unlinkSync(guardFile); } catch {}
    }
    return "busy";
  }

  try {
    const current = readLockData(lockFile);
    if (current === null) {
      // The lock vanished (released or already reclaimed) between checks, or
      // is corrupt and must be removed. A still-existing unreadable file is
      // handled by shouldReclaim(null) and unlinked below.
      let exists = true;
      try { readFileSync(lockFile); } catch { exists = false; }
      if (!exists) return "gone";
    }
    if (!shouldReclaim(current)) return "busy";
    try {
      unlinkSync(lockFile);
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw err;
    }
    return "reclaimed";
  } finally {
    releaseLock(guardFile, guard.pid, guard.startedAt);
  }
}

function denied(heldByPid?: number): LockResult {
  return { ok: false, ...(heldByPid === undefined ? {} : { heldByPid }), release: () => {} };
}

function acquireInternal(statePath: string): LockResult {
  const lp = lockPath(statePath);

  // A few attempts cover benign interleavings (lock vanished / a competing
  // reclaimer finished); more than one failed exclusive create means contention.
  for (let attempt = 0; attempt < 3; attempt++) {
    const created = writeNewLock(lp);
    if (created) return ownedResult(lp, created);

    let existing: LockData | null;
    try {
      existing = readLockData(lp);
    } catch {
      existing = null;
    }

    if (!existing) {
      // Lock file is unreadable or vanished between create/read.
      let fileExists = true;
      try { readFileSync(lp); } catch { fileExists = false; }
      if (!fileExists) continue;
      const outcome = reclaimLock(lp, (current) => current === null);
      if (outcome === "busy") return denied();
      if (outcome === "gone") continue;
      continue;
    }

    const alive = pidAlive(existing.pid);
    if (alive === true) {
      // Never steal a lock from a live process — heartbeats keep active
      // long-running hosts fresh, and age alone is not proof of abandonment.
      log.warn(`Lock contention: "${statePath}" held by live pid ${existing.pid}`);
      return denied(existing.pid);
    }

    if (alive === false) {
      log.warn(`Reclaiming lock held by dead pid ${existing.pid}: "${statePath}"`);
      const outcome = reclaimLock(lp, (current) =>
        current === null || (sameLock(current, existing!) && pidAlive(current.pid) === false));
      if (outcome === "busy") return denied(existing.pid);
      continue;
    }

    const lastSeen = existing.lastHeartbeat;
    if (Date.now() - lastSeen > StaleLockTimeoutMs) {
      log.warn(`Stale unverifiable lock reclaimed: "${statePath}" held by pid ${existing.pid} for >${StaleLockTimeoutMs}ms`);
      const outcome = reclaimLock(lp, (current) =>
        current === null || (sameLock(current, existing!) &&
          pidAlive(current.pid) === null &&
          Date.now() - current.lastHeartbeat > StaleLockTimeoutMs));
      if (outcome === "busy") return denied(existing.pid);
      continue;
    }

    log.warn(`Lock contention: "${statePath}" held by pid ${existing.pid} since ${new Date(existing.startedAt).toISOString()}`);
    return denied(existing.pid);
  }

  const remaining = readLockData(lp);
  log.warn(`Lock contention after reclaim attempt: "${statePath}"${remaining ? ` held by pid ${remaining.pid}` : ""}`);
  return denied(remaining?.pid);
}

export function acquireStateLock(statePath: string): LockResult {
  try {
    return acquireInternal(statePath);
  } catch (err) {
    log.warn("State lock acquisition failed", err);
    return denied();
  }
}
