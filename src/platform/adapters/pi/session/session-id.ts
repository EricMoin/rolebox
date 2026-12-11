/**
 * Session-id validation and path-confinement helpers for Pi session files,
 * sidecars, and system-prompt companions.
 *
 * Session IDs are model-controllable through the session_* tools and are
 * joined into filesystem paths. Only a conservative filename-safe alphabet is
 * accepted; every resolved path is also asserted to stay inside its owning
 * session / sidecar root.
 *
 * @module
 */

import { isAbsolute, relative, resolve, sep } from "node:path";

const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/;
const MAX_SESSION_ID_LENGTH = 255;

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
  return true;
}

/** Validate a session id, throwing {@link InvalidSessionIdError} when unsafe. */
export function assertSafeSessionId(id: unknown): string {
  if (!isValidSessionId(id)) {
    throw new InvalidSessionIdError(typeof id === "string" ? id : String(id));
  }
  return id;
}

/**
 * Resolve `candidate` and require it to sit strictly below `root`.
 * Returns the resolved candidate path.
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
  return resolvedCandidate;
}
