/**
 * Durable descriptors for Pi team peer sessions.
 *
 * A peer descriptor records the role and workspace whose team store owns the
 * session, plus the native Pi session identity. It lives under
 * `{workspace}/.rolebox/pi-team-sessions/{sessionId}.json` and is written
 * atomically (temp file + fsync + rename) with owner-private permissions.
 * Descriptor paths are confined to the workspace and the session id must be a
 * valid Pi session id.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { getSystem } from "../../../system/index.ts";
import { assertPathWithinRoot, isValidSessionId } from "./session-id.ts";

export interface PiTeamSessionDescriptor {
  readonly version: 1;
  readonly sessionId: string;
  readonly roleId: string;
  readonly directory: string;
  readonly createdAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function descriptorRoot(directory: string): string {
  return join(resolve(directory), ".rolebox", "pi-team-sessions");
}

/** Ensure the private descriptor root exists and is a real directory. */
export function ensurePiTeamSessionRoot(directory: string): string {
  const base = resolve(directory);
  const root = descriptorRoot(base);
  // Validate existing `.rolebox` / `pi-team-sessions` components before any
  // mkdir follows a possible symlink.
  assertPathWithinRoot(base, join(root, "probe"));
  mkdirSync(join(base, ".rolebox"), { recursive: true, mode: 0o700 });
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Unsafe Pi team session directory");
  }
  return root;
}

/** Confined descriptor path for a session id, or undefined for an invalid id. */
export function piTeamDescriptorPath(
  directory: string,
  sessionId: string,
): string | undefined {
  if (!isValidSessionId(sessionId)) return undefined;
  try {
    const base = resolve(directory);
    return assertPathWithinRoot(
      base,
      join(base, ".rolebox", "pi-team-sessions", `${sessionId}.json`),
    );
  } catch {
    return undefined;
  }
}

/** Read and validate one descriptor. Missing → undefined; malformed → throws. */
export function readPiTeamDescriptor(
  directory: string,
  sessionId: string,
): PiTeamSessionDescriptor | undefined {
  const path = piTeamDescriptorPath(directory, sessionId);
  if (!path) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Cannot read Pi team session descriptor", { cause: error });
  }
  const resolvedDirectory = resolve(directory);
  if (
    !isRecord(data) ||
    data.version !== 1 ||
    data.sessionId !== sessionId ||
    typeof data.roleId !== "string" ||
    data.roleId.length === 0 ||
    data.directory !== resolvedDirectory ||
    typeof data.createdAt !== "number" ||
    !Number.isSafeInteger(data.createdAt) ||
    data.createdAt < 0
  ) {
    throw new Error("Invalid Pi team session descriptor");
  }
  return data as unknown as PiTeamSessionDescriptor;
}

/** Atomically persist one peer descriptor. */
export function writePiTeamDescriptor(
  directory: string,
  descriptor: PiTeamSessionDescriptor,
): string {
  const path = piTeamDescriptorPath(directory, descriptor.sessionId);
  if (!path) throw new Error("Invalid Pi team session descriptor path");
  const root = ensurePiTeamSessionRoot(directory);
  const temp = `${path}.${randomUUID()}.tmp`;
  let file: number | undefined;
  try {
    file = openSync(temp, "wx", 0o600);
    writeFileSync(file, JSON.stringify(descriptor));
    fsyncSync(file);
    closeSync(file);
    file = undefined;
    renameSync(temp, path);
    if (getSystem().canSyncDirectoryEntries) {
      const fd = openSync(root, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  } finally {
    if (file !== undefined) closeSync(file);
    rmSync(temp, { force: true });
  }
  return path;
}

/** Remove one peer descriptor if present. */
export function removePiTeamDescriptor(path: string): void {
  rmSync(path, { force: true });
}
