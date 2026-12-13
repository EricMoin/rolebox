/**
 * Filesystem, JSON-guard, and path helpers for Antigravity hook/MCP state.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AntigravityWorkerGraphBinding } from "./state-types.ts";

export type PlainRecord = Record<string, unknown>;

/** True only for a finite JSON number (rejects Infinity/NaN from malformed data). */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** True only for a non-empty string identifier. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function asPlainRecord(value: unknown): PlainRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as PlainRecord;
}

export function parseJsonRecord(raw: string): PlainRecord | null {
  try {
    return asPlainRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function readJsonRecordFile(filePath: string): PlainRecord | null {
  try {
    return parseJsonRecord(readFileSync(filePath, "utf-8"));
  } catch {
    return null;
  }
}

export function errnoCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? (error as NodeJS.ErrnoException).code
    : undefined;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function normalizeWorkspaceKey(workspaceDir: string): string {
  try {
    return realpathSync(workspaceDir);
  } catch {
    return resolve(workspaceDir);
  }
}

export function sessionFilePath(stateDir: string, conversationId: string): string {
  return join(stateDir, `${sha256Hex(conversationId)}.json`);
}

export function workspaceFilePath(stateDir: string, workspaceDir: string): string {
  return join(stateDir, `workspace-${sha256Hex(normalizeWorkspaceKey(workspaceDir))}.json`);
}

export function latestInteractiveFilePath(stateDir: string): string {
  return join(stateDir, "workspace-latest.json");
}

export function pendingCallsFilePath(stateDir: string): string {
  return join(stateDir, "pending-calls.json");
}

export function workerLaunchFilePath(stateDir: string, token: string): string {
  return join(stateDir, `worker-launch-${sha256Hex(token)}.json`);
}

function workerAttemptHash(graphId: string, attemptId: string): string {
  return sha256Hex(`${graphId}\0${attemptId}`);
}

export function confirmedWorkerFilePath(
  stateDir: string,
  graphId: string,
  attemptId: string,
): string {
  return join(stateDir, `worker-confirmed-${workerAttemptHash(graphId, attemptId)}.json`);
}

export function workerTerminalFilePath(
  stateDir: string,
  graphId: string,
  attemptId: string,
): string {
  return join(stateDir, `worker-terminal-${workerAttemptHash(graphId, attemptId)}.json`);
}

export function parseWorkerGraphBinding(value: unknown): AntigravityWorkerGraphBinding | undefined {
  const rec = asPlainRecord(value);
  if (
    !rec ||
    typeof rec.graphId !== "string" ||
    typeof rec.nodeId !== "string" ||
    typeof rec.attemptId !== "string" ||
    typeof rec.effectId !== "string" ||
    !rec.graphId ||
    !rec.nodeId ||
    !rec.attemptId ||
    !rec.effectId
  ) {
    return undefined;
  }
  return {
    graphId: rec.graphId,
    nodeId: rec.nodeId,
    attemptId: rec.attemptId,
    effectId: rec.effectId,
  };
}

export function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  let failed = false;
  try {
    writeFileSync(temp, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    renameSync(temp, filePath);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      // Preserve the original write/rename failure; cleanup is best-effort on that path.
      if (!failed && errnoCode(error) !== "ENOENT") {
        throw error;
      }
    }
  }
}
