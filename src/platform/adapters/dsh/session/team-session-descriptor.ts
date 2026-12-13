/**
 * Async-free durable descriptor persistence for DSH team peers.
 *
 * A peer descriptor lives at
 * `{workspace}/.rolebox/team-sessions/{sessionId}.json` and is written
 * atomically (temp file + fsync + rename + directory fsync when supported).
 * The validation rules and error strings are part of the adapter's observable
 * contract; extracted verbatim from the team-session adapter.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getSystem } from "../../../system/index.ts";
import { isRecord } from "./session-log.ts";
import type { TeamSessionDescriptor } from "./team-session-types.ts";

/** Descriptor path for a team peer id, or undefined for an invalid id. */
export function teamDescriptorPath(directory: string, id: string): string | undefined {
  if (!/^rolebox-team-[a-f0-9-]{36}$/.test(id)) return undefined;
  return join(directory, ".rolebox", "team-sessions", `${id}.json`);
}

/** Read and validate one team peer descriptor. Missing → undefined; malformed → throws. */
export function readTeamDescriptor(
  directory: string,
  id: string,
): TeamSessionDescriptor | undefined {
  const path = teamDescriptorPath(directory, id);
  if (!path) return undefined;
  let data: unknown;
  try { data = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error("Cannot read DSH team session descriptor", { cause: error });
  }
  if (!isRecord(data) || data.version !== 1 || data.sessionId !== id || data.directory !== directory
    || typeof data.roleId !== "string" || !data.roleId || !Number.isSafeInteger(data.createdAt) || (data.createdAt as number) < 0
    || (data.agentOptions !== undefined && !isRecord(data.agentOptions))
    || (data.agentPreset !== undefined && (typeof data.agentPreset !== "string" || !data.agentPreset))) {
    throw new Error("Invalid DSH team session descriptor");
  }
  return data as unknown as TeamSessionDescriptor;
}

/** Atomically persist one team peer descriptor. */
export function writeTeamDescriptor(
  directory: string,
  descriptor: TeamSessionDescriptor,
): void {
  const path = teamDescriptorPath(directory, descriptor.sessionId)!;
  const targetDirectory = join(directory, ".rolebox", "team-sessions");
  mkdirSync(targetDirectory, { recursive: true });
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
      const directoryFd = openSync(targetDirectory, "r");
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    }
  } finally {
    if (file !== undefined) closeSync(file);
    rmSync(temp, { force: true });
  }
}

/** Remove one team peer descriptor if present. */
export function removeTeamDescriptor(path: string): void {
  rmSync(path, { force: true });
}
