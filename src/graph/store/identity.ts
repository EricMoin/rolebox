import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { getSystem } from "../../platform/system/index.ts";
import { errorCodeOf } from "../../utils/atomic-publish.ts";
import { errorText } from "../../utils/error-text.ts";
import { GraphStoreFormatError } from "./errors.ts";
import { GRAPH_STORE_FORMAT_VERSION, GRAPH_STORE_TABLES } from "./schema.ts";

export const GRAPH_STORE_IDENTITY_FILE = "graph-store.identity";

/**
 * Serialize a store's first open across processes.
 *
 * WHY THIS EXISTS. A brand-new root has two files to publish (the identity
 * marker and the initialized database). A marker claimed with `wx` makes the
 * loser of a simultaneous first open fail even though the winner is completing
 * a valid store; letting the loser retry the whole open would still race the
 * zero-byte database SQLite creates before its schema transaction commits.
 * Holding one cross-process lock for the entire open — marker, database,
 * schema transaction and format verification — lets the second opener wait for
 * the first to finish and then verify the store it created, exactly the
 * concurrent-first-open contract `schema.ts` states.
 *
 * An interrupted initialization still fails closed: the lock is released, but
 * the orphan marker with no database remains and the next open refuses it as
 * before. A lock left by a dead process is taken over; one held by a live
 * process is waited for up to {@link STORE_OPEN_LOCK_WAIT_MS}, then the open is
 * refused rather than racing an in-flight initialization.
 */
const STORE_OPEN_LOCK_FILE = "graph-store.open.lock";
const STORE_OPEN_LOCK_POLL_MS = 5;
const STORE_OPEN_LOCK_WAIT_MS = 20_000;
const STORE_OPEN_LOCK_STALE_MS = 30_000;

function openLockPath(root: string): string {
  return join(root, STORE_OPEN_LOCK_FILE);
}

function openLockTimeout(filePath: string): GraphStoreFormatError {
  return identityRefusal(
    filePath,
    "another process is still opening this store's identity and schema; wait for it to finish and retry",
  );
}

/**
 * Take the cross-process open lock once, or report it busy.
 *
 * `writeFileSync` with `wx` publishes the owner document atomically enough for
 * diagnostics: the file's existence is the mutex, and its body lets later
 * openers take over a lock whose process has died. Lock contents are never
 * trusted for state; they only decide stale recovery.
 */
function tryAcquireStoreOpenLock(
  root: string,
  filePath: string,
): (() => void) | undefined {
  const lockPath = openLockPath(root);
  try {
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (errorCodeOf(error) !== "EEXIST") {
      throw identityRefusal(
        filePath,
        "the store open lock could not be created (" + errorText(error) + ")",
      );
    }
    if (openLockIsAbandoned(lockPath)) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Another opener cleared it first; the caller retries on its own poll.
      }
    }
    return undefined;
  }
  return () => {
    try {
      unlinkSync(lockPath);
    } catch {
      // Release is best effort: a missing lock is already released.
    }
  };
}

/** Whether a lock file's owner is provably gone or the file is long stale. */
function openLockIsAbandoned(lockPath: string): boolean {
  let staleByAge: boolean;
  try {
    staleByAge = Date.now() - statSync(lockPath).mtimeMs > STORE_OPEN_LOCK_STALE_MS;
  } catch {
    // The lock vanished between the failed create and this stat.
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(lockPath, "utf8"));
    if (typeof parsed === "object" && parsed !== null && "pid" in parsed) {
      const pid = (parsed as { readonly pid?: unknown }).pid;
      if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0) {
        if (pid === process.pid) return staleByAge;
        try {
          process.kill(pid, 0);
          return staleByAge;
        } catch (error) {
          return errorCodeOf(error) === "ESRCH" || staleByAge;
        }
      }
    }
  } catch {
    // An unreadable lock falls through to the age rule below.
  }
  return staleByAge;
}

function waitForOpenLockTurn(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run a synchronous store open under the cross-process open lock. */
export function withStoreOpenLockSync<T>(
  root: string,
  filePath: string,
  open: () => T,
): T {
  const deadline = Date.now() + STORE_OPEN_LOCK_WAIT_MS;
  for (;;) {
    const release = tryAcquireStoreOpenLock(root, filePath);
    if (release !== undefined) {
      try {
        return open();
      } finally {
        release();
      }
    }
    if (Date.now() >= deadline) throw openLockTimeout(filePath);
    waitForOpenLockTurn(STORE_OPEN_LOCK_POLL_MS);
  }
}

/**
 * The async twin waits with timers when the lock is busy, but runs `open()`
 * synchronously once acquired: no lock is ever held across an `await`, so a
 * concurrent synchronous open in the same process cannot deadlock on it.
 */
export async function withStoreOpenLockAsync<T>(
  root: string,
  filePath: string,
  open: () => T,
): Promise<T> {
  const deadline = Date.now() + STORE_OPEN_LOCK_WAIT_MS;
  for (;;) {
    const release = tryAcquireStoreOpenLock(root, filePath);
    if (release !== undefined) {
      try {
        return open();
      } finally {
        release();
      }
    }
    if (Date.now() >= deadline) throw openLockTimeout(filePath);
    await new Promise<void>((resolve) => setTimeout(resolve, STORE_OPEN_LOCK_POLL_MS));
  }
}

export function storeIdentityPath(filePath: string): string {
  return join(dirname(filePath), GRAPH_STORE_IDENTITY_FILE);
}

export function identityRefusal(filePath: string, reason: string): GraphStoreFormatError {
  return new GraphStoreFormatError("store-identity", filePath,
    `graph-store: ${reason}; restore the database and its matching identity binding before resuming`,
    undefined, GRAPH_STORE_FORMAT_VERSION);
}

/** The marker contains storage identity only; SQLite owns all execution state. */
export function initializeStoreIdentity(filePath: string): string {
  const storeId = randomUUID();
  const marker = storeIdentityPath(filePath);
  let fd: number;
  try {
    fd = openSync(marker, "wx", 0o600);
  } catch (error) {
    if (errorCodeOf(error) === "EEXIST") {
      throw identityRefusal(filePath, "initialization already claimed; the existing binding must not be replaced");
    }
    throw identityRefusal(
      filePath,
      "the identity marker could not be created (" + errorText(error) + ")",
    );
  }
  try {
    try {
      writeFileSync(fd, JSON.stringify({ version: 1, storeId }) + "\n");
      fsyncSync(fd);
    } catch (error) {
      throw identityRefusal(
        filePath,
        "the identity marker could not be written (" + errorText(error) +
        "); remove the incomplete binding before retrying",
      );
    }
  } finally { closeSync(fd); }
  // POSIX durability: the marker's own fd fsync above does not make its new
  // NAME durable, so the containing directory is fsynced too. Windows has no
  // equivalent through Node (a directory handle cannot be flushed that way), so
  // the step is skipped there and the entry relies on the filesystem journaling
  // its metadata — the surface's own canSyncDirectoryEntries fact decides.
  if (getSystem().canSyncDirectoryEntries) {
    try {
      const directory = openSync(dirname(marker), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    } catch (error) {
      throw identityRefusal(
        filePath,
        "the identity marker was written but its directory could not be synced (" +
        errorText(error) + ")",
      );
    }
  }
  return storeId;
}

export function readStoreIdentity(filePath: string): string {
  let text: string;
  try {
    text = readFileSync(storeIdentityPath(filePath), "utf8");
  } catch (error) {
    throw identityRefusal(
      filePath,
      "storage identity binding is missing or malformed (the identity file could not be read: " +
      errorText(error) + ")",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw identityRefusal(
      filePath,
      "storage identity binding is missing or malformed (the identity file is not valid JSON: " +
      errorText(error) + ")",
    );
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const version = record["version"];
    const storeId = record["storeId"];
    if (
      version === 1 &&
      typeof storeId === "string" &&
      /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(storeId) &&
      Object.keys(record).length === 2
    ) {
      return storeId;
    }
  }
  throw identityRefusal(
    filePath,
    "storage identity binding is missing or malformed (expected { version: 1, storeId } with a UUID store id)",
  );
}

export function verifyStoreIdentity(db: DatabaseDriver, filePath: string): void {
  if (filePath === ":memory:") return;
  const expected = readStoreIdentity(filePath);
  const row = db.query(`SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`).get();
  if (typeof row !== "object" || row === null || !("store_id" in row) || row.store_id !== expected) {
    throw identityRefusal(filePath, "database identity does not match the workspace binding");
  }
}
