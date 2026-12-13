/**
 * Tolerant parsing, versioned serialization, and atomic replacement for the
 * ActiveRoleStore JSON sidecar.
 *
 * @module
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { uniqueTmpPath } from "../../../../function/fs-util.ts";
import {
  ACTIVE_ROLE_STORE_MIN_VERSION,
  ACTIVE_ROLE_STORE_VERSION,
  type ActiveRoleEntry,
  type ActiveRoleInfoLogger,
} from "./active-role-types.ts";

/** On-disk envelope. `version` is intentionally widened for migration reads. */
interface FileShape {
  version: number;
  sessions: ActiveRoleEntry[];
}

/**
 * Parse a persisted envelope tolerantly — the one reader used by both load
 * and the merge in each write.
 *
 * Answers `null` when nothing usable can be read: malformed JSON, no
 * `sessions` array, or a version outside `[MIN, CURRENT]`. Rows without a
 * string `sessionId` are skipped; a missing/non-string `roleId` becomes `null`
 * and a missing/invalid `updatedAt` becomes `0`, which is what lets a version-0
 * file migrate forward instead of being rejected.
 */
function parseActiveRoleFile(
  raw: string,
  logger: ActiveRoleInfoLogger,
): Map<string, ActiveRoleEntry> | null {
  let parsed: FileShape;
  try {
    parsed = JSON.parse(raw) as FileShape;
  } catch {
    return null;
  }
  if (!Array.isArray(parsed?.sessions)) return null;
  const version = parsed.version;
  if (
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < ACTIVE_ROLE_STORE_MIN_VERSION ||
    version > ACTIVE_ROLE_STORE_VERSION
  ) {
    return null;
  }

  const out = new Map<string, ActiveRoleEntry>();
  for (const entry of parsed.sessions) {
    if (typeof entry?.sessionId !== "string") continue;
    const roleId = typeof entry.roleId === "string" ? entry.roleId : null;
    const updatedAt =
      typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
        ? entry.updatedAt
        : 0;
    out.set(entry.sessionId, { sessionId: entry.sessionId, roleId, updatedAt });
  }
  if (version < ACTIVE_ROLE_STORE_VERSION) {
    logger.info("Migrated active-role store", {
      fromVersion: version,
      toVersion: ACTIVE_ROLE_STORE_VERSION,
      sessions: out.size,
    });
  }
  return out;
}

/** Read and parse the state file, answering `null` when it cannot be used. */
export function readActiveRoleFile(
  path: string,
  logger: ActiveRoleInfoLogger,
): Map<string, ActiveRoleEntry> | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return null;
  }
  return parseActiveRoleFile(raw, logger);
}

/** Serialize the in-memory map into the versioned envelope. */
export function serializeActiveRoleFile(
  sessions: Map<string, ActiveRoleEntry>,
): string {
  const entries = [...sessions.values()].map((e) => ({
    sessionId: e.sessionId,
    roleId: e.roleId,
    updatedAt: e.updatedAt,
  }));
  return JSON.stringify(
    { version: ACTIVE_ROLE_STORE_VERSION, sessions: entries } satisfies FileShape,
    null,
    2,
  );
}

/**
 * Rename `temporary` over `target`, replacing it in one step.
 *
 * POSIX rename replaces an existing file atomically. Windows refuses a rename
 * onto an existing file, so only for `EEXIST`/`EPERM` does the old target get
 * unlinked first — a fallback that keeps Windows working without giving POSIX
 * the no-file window.
 */
function renameOver(temporary: string, target: string): void {
  try {
    renameSync(temporary, target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST" && code !== "EPERM") throw err;
    try {
      unlinkSync(target);
    } catch {
      // Already gone: the rename below is then the plain POSIX case.
    }
    renameSync(temporary, target);
  }
}

/**
 * Atomically replace `target` with `content`: write a unique sibling temp file,
 * then rename it over the target. Nothing is unlinked before the rename, so a
 * concurrent reader always sees a complete file.
 *
 * Deliberately synchronous, and used by BOTH save paths: the locked critical
 * section then contains no `await`, so a sibling `saveSync` in this same process
 * cannot block the event loop under a holder that is waiting to be resumed — it
 * would spin out its budget and then write unlocked from a stale view.
 */
export function replaceActiveRoleFileSync(target: string, content: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const temporary = uniqueTmpPath(target);
  try {
    writeFileSync(temporary, content, "utf-8");
    renameOver(temporary, target);
  } catch (err) {
    // Best-effort cleanup so a failed write never leaves an orphan `.tmp`
    try { unlinkSync(temporary); } catch {}
    throw err;
  }
}
