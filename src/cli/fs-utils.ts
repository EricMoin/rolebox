import { renameSync, rmSync, cpSync, mkdirSync, accessSync, constants, lstatSync, chmodSync, readdirSync, existsSync, realpathSync, readlinkSync } from "node:fs";
import { join, dirname, resolve, sep } from "node:path";
export { resolveProjectRoot } from "../utils/project-root.ts";
import { sanitizeErrorForDisplay, sanitizeTextForDisplay } from "./display-safety.ts";

/**
 * Make a tree removable by its owner. A tree that came out of an archive can
 * contain a directory at mode 0500 (or worse), which makes a plain recursive
 * `rmSync` fail with EACCES while it is walking the tree.
 */
function makeTreeRemovable(dir: string): void {
  try {
    // chmod first: a 0500 directory cannot be listed by its owner, so the
    // entries have to be made reachable before they can be walked. A failed
    // chmod does not stop the walk; listing is still attempted.
    chmodSync(dir, 0o700);
  } catch {
    // Continue: the directory may still be listable/removable.
  }
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    try {
      if (lstatSync(full).isDirectory()) makeTreeRemovable(full);
    } catch {
      // A vanished or unsupported entry cannot block the removal retry.
    }
  }
}

/**
 * Remove a directory on a best-effort basis, repairing restrictive modes first.
 *
 * A leftover temporary tree is a resource leak a hostile archive can trigger
 * (an extracted tree can be made read-only by construction), so a failed
 * removal is retried once after making the tree writable rather than abandoned.
 */
export function removeTreeBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // Retry after repairing modes.
  }
  makeTreeRemovable(dir);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort: never replace the caller's error with a cleanup error.
  }
}

function notWritableHint(dir: string): string {
  return sanitizeTextForDisplay(`directory ${dir} is not writable; set ROLEBOX_CONFIG_DIR / ROLEBOX_DATA_DIR or fix permissions`);
}

function notADirectoryHint(dir: string): string {
  return sanitizeTextForDisplay(`path ${dir} exists but is not a directory`);
}

function componentNotADirectoryHint(dir: string): string {
  return sanitizeTextForDisplay(`cannot create ${dir}: a path component is not a directory`);
}

// A Map, not an object literal: err.code is an arbitrary string carried by an
// arbitrary thrown value, so an inherited key like "constructor" must read as
// unclassified rather than resolve to an Object.prototype member.
const DIR_ERROR_HINTS = new Map<string, (dir: string) => string>([
  ["EACCES", notWritableHint],
  ["EPERM", notWritableHint],
  ["EROFS", notWritableHint],
  ["EEXIST", notADirectoryHint],
  ["ENOTDIR", componentNotADirectoryHint],
]);

/** Return the errno `code` carried by an unknown thrown value, if any. */
function fsErrorCode(err: unknown): string | undefined {
  if (err == null || typeof err !== "object" || !("code" in err)) return undefined;
  return typeof err.code === "string" ? err.code : undefined;
}

/**
 * The error to throw for an errno raised while creating or checking `dir`, or
 * undefined when the original error should propagate unchanged; the original
 * error is kept as `cause`.
 */
function dirError(dir: string, err: unknown): Error | undefined {
  const code = fsErrorCode(err);
  const hint = code === undefined ? undefined : DIR_ERROR_HINTS.get(code);
  return hint === undefined ? undefined : new Error(hint(dir), { cause: sanitizeErrorForDisplay(err) });
}

/**
 * Recursively create `dir` (if needed) and verify it is writable and
 * searchable. Fails with a clear, actionable message instead of surfacing an
 * opaque EACCES/EPERM/EROFS/EEXIST/ENOTDIR.
 */
export function ensureWritableDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (err) {
    throw dirError(dir, err) ?? err;
  }
  try {
    // Creating an entry needs write AND search permission on the directory, so
    // W_OK alone would accept e.g. mode 0o200 and fail later on the first write.
    accessSync(dir, constants.W_OK | constants.X_OK);
  } catch (err) {
    throw dirError(dir, err) ?? err;
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  return candidate === parent || candidate.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** Strip the `\\?\` prefix Windows junctions store in front of an absolute target. */
function stripWindowsPrefix(target: string): string {
  return target.startsWith("\\\\?\\") ? target.slice(4) : target;
}

/**
 * Whether the link at `linkPath` belongs to the role copy installed at
 * `targetPath` — its destination is that directory or lies inside it. A
 * dangling link is attributed through the target it stores. Every fs call is
 * guarded; an unreadable link is not attributed, never thrown on.
 */
export function linkPointsAtPath(linkPath: string, targetPath: string): boolean {
  let linkReal: string | undefined;
  let targetReal: string | undefined;
  try {
    linkReal = realpathSync(linkPath);
  } catch {
    linkReal = undefined;
  }
  try {
    targetReal = realpathSync(targetPath);
  } catch {
    targetReal = undefined;
  }

  if (linkReal !== undefined) {
    if (targetReal === undefined) return false;
    return isSameOrInside(linkReal, targetReal);
  }

  let stored: string;
  try {
    stored = readlinkSync(linkPath);
  } catch {
    return false;
  }
  return isSameOrInside(resolve(dirname(linkPath), stripWindowsPrefix(stored)), targetPath);
}

function assertDestinationAbsent(src: string, dest: string): void {
  // lstatSync does not follow the final path component, so a dangling symlink
  // still counts as an existing destination; existsSync follows it, reports the
  // destination as absent, and lets the rename or copy destroy the link.
  if (lstatSync(dest, { throwIfNoEntry: false }) !== undefined) {
    throw new Error(sanitizeTextForDisplay(`moveDir refuses to move ${src} onto ${dest}: the destination already exists`));
  }
}

/**
 * Move a directory.
 *
 * The destination must not exist: moveDir never merges into or overwrites an
 * existing destination, whatever device either path lives on, so destination
 * semantics do not depend on the filesystem layout.
 *
 * On Linux, `renameSync()` fails with EXDEV when src and dest are on different
 * filesystems (e.g. `/tmp` tmpfs vs `~/.local/share`). This helper attempts the
 * fast same-device rename first, then falls back to a recursive copy followed by
 * source deletion. That fallback is NOT atomic: on failure the source is left
 * intact and the partial destination this call created is removed, so moveDir
 * never leaves a half-copied tree behind. Relative symlink targets are
 * preserved verbatim.
 */
export function moveDir(src: string, dest: string): void {
  assertDestinationAbsent(src, dest);
  try {
    renameSync(src, dest);
  } catch (err: unknown) {
    if (fsErrorCode(err) !== "EXDEV") throw err;
    // Re-assert the guard immediately before copying: a destination that appeared
    // after the check above must not be silently merged into by cpSync.
    assertDestinationAbsent(src, dest);
    try {
      cpSync(src, dest, { recursive: true, verbatimSymlinks: true });
    } catch (copyErr) {
      // The destination did not exist before this call, so everything under it
      // was created by the failed copy: remove it rather than leave it partial.
      // A partly copied tree can carry the archive's restrictive modes, so the
      // removal repairs them instead of abandoning the tree.
      removeTreeBestEffort(dest);
      throw copyErr;
    }
    removeTreeBestEffort(src);
  }
}
