/**
 * Session-id validation and path-confinement helpers for Pi session files,
 * sidecars, and system-prompt companions.
 *
 * Session IDs are model-controllable through the session_* tools and are
 * joined into filesystem paths. Only a conservative filename-safe alphabet is
 * accepted; every resolved path is also asserted to stay inside its owning
 * session / sidecar root, including through existing symlinked directories.
 *
 * @module
 */

import { lstatSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;
/**
 * Leaves room for the longest suffix the adapter appends
 * (`.systemprompt.txt` is 17 bytes) under the common 255-byte NAME_MAX.
 */
const MAX_SESSION_ID_LENGTH = 200;
const WINDOWS_RESERVED_BASE = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${index + 1}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${index + 1}`),
]);

/** Raised when a session id is rejected before touching the filesystem. */
export class InvalidSessionIdError extends RangeError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`Invalid Pi session id: ${JSON.stringify(sessionId)}`);
    this.name = "InvalidSessionIdError";
    this.sessionId = sessionId;
  }
}

/** True only for a non-empty, filename-safe session id without traversal. */
export function isValidSessionId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  if (id.length === 0 || id.length > MAX_SESSION_ID_LENGTH) return false;
  if (!SAFE_SESSION_ID.test(id)) return false;
  if (id === "." || id === ".." || id.includes("..")) return false;
  if (id.endsWith(".")) return false;
  const base = id.split(".", 1)[0]?.toUpperCase() ?? "";
  if (WINDOWS_RESERVED_BASE.has(base)) return false;
  return true;
}

/** Validate a session id, throwing {@link InvalidSessionIdError} when unsafe. */
export function assertSafeSessionId(id: unknown): string {
  if (!isValidSessionId(id)) {
    throw new InvalidSessionIdError(typeof id === "string" ? id : String(id));
  }
  return id;
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Resolve symlinks in the deepest existing prefix of an absolute path while
 * preserving the remaining not-yet-created suffix lexically. Throws a
 * RangeError when an existing component is an unresolvable (dangling) symlink.
 */
function resolveThroughExistingPrefix(resolvedPath: string): string {
  let current = resolvedPath;
  const suffix: string[] = [];
  while (true) {
    try {
      lstatSync(current);
      break;
    } catch (error) {
      const code = errnoCode(error);
      if (code !== "ENOENT") {
        throw new RangeError(
          `Cannot verify path confinement for ${JSON.stringify(resolvedPath)}`,
        );
      }
      const parent = dirname(current);
      if (parent === current) return resolvedPath;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
  let realPrefix: string;
  try {
    realPrefix = realpathSync(current);
  } catch {
    throw new RangeError(
      `Path ${JSON.stringify(resolvedPath)} traverses an unresolvable symbolic link`,
    );
  }
  return suffix.length === 0 ? realPrefix : join(realPrefix, ...suffix);
}

function isWithinArea(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Resolve `candidate` and require it to sit strictly below `root`.
 *
 * The lexical check is followed by filesystem checks: the root must not be a
 * symlink, existing intermediate directories below the root must not be
 * symlinks, and the realpath of the candidate's parent must stay inside the
 * root's realpath. Leaf symlink policy stays with the caller (reads/append
 * reject symlinked files; atomic writes replace them without following).
 * Returns the lexically resolved candidate path.
 */
export function assertPathWithinRoot(root: string, candidate: string): string {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new RangeError(
      `Path ${JSON.stringify(resolvedCandidate)} escapes root ${JSON.stringify(resolvedRoot)}`,
    );
  }

  let rootStat: ReturnType<typeof lstatSync> | undefined;
  try {
    rootStat = lstatSync(resolvedRoot);
  } catch (error) {
    if (errnoCode(error) !== "ENOENT") {
      throw new RangeError(
        `Cannot verify path root ${JSON.stringify(resolvedRoot)}`,
      );
    }
  }
  if (rootStat?.isSymbolicLink()) {
    throw new RangeError(
      `Path root ${JSON.stringify(resolvedRoot)} must not be a symbolic link`,
    );
  }

  // Refuse symlinked directories along the confined path (below the root and
  // above the candidate leaf). The final leaf stays the caller's concern so
  // atomic writers can replace a symlink without following it.
  const segments = relative(resolvedRoot, resolvedCandidate).split(sep).filter(Boolean);
  let cursor = resolvedRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = join(cursor, segments[i]!);
    let info;
    try {
      info = lstatSync(cursor);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") break;
      throw new RangeError(
        `Cannot verify path component ${JSON.stringify(cursor)}`,
      );
    }
    if (info.isSymbolicLink()) {
      throw new RangeError(
        `Path ${JSON.stringify(resolvedCandidate)} traverses a symbolic link`,
      );
    }
  }

  const realRoot = resolveThroughExistingPrefix(resolvedRoot);
  const realParent = resolveThroughExistingPrefix(dirname(resolvedCandidate));
  if (!isWithinArea(realRoot, realParent)) {
    throw new RangeError(
      `Path ${JSON.stringify(resolvedCandidate)} resolves outside root ${JSON.stringify(resolvedRoot)}`,
    );
  }
  return resolvedCandidate;
}
