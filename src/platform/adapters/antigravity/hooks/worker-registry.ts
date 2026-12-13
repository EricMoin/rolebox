/**
 * Worker launch/confirmation/terminal persistence domain for the Antigravity
 * session state store.
 *
 * Single-use launch tokens are consumed by child lifecycle hooks to bind a
 * host-trusted conversationId; confirmed workers and terminal Stop records are
 * matched by `(graphId, attemptId)` and garbage-collected explicitly.
 */

import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  asPlainRecord,
  confirmedWorkerFilePath,
  isFiniteNumber,
  isNonEmptyString,
  parseWorkerGraphBinding,
  readJsonRecordFile,
  workerLaunchFilePath,
  workerTerminalFilePath,
  writeAtomic,
  type PlainRecord,
} from "./state-io.ts";
import { withStateFileLock, type StateLockOptions } from "./state-lock.ts";
import type {
  AntigravityConfirmedWorker,
  AntigravityWorkerGraphBinding,
  AntigravityWorkerTerminal,
  ConsumeWorkerLaunchResult,
  WorkerLaunchInspection,
} from "./state-types.ts";

interface PendingWorkerLaunchEntry {
  token: string;
  roleId: string;
  workspaceDir: string;
  workerGraph?: AntigravityWorkerGraphBinding;
  dispatchedAt?: number;
  expiresAt: number;
}

/** Whether a persisted launch record is well-formed enough to authorize a worker. */
function isPendingWorkerLaunchRecord(
  record: PlainRecord | null,
  token: string,
): record is PlainRecord & PendingWorkerLaunchEntry {
  if (
    !record ||
    record.token !== token ||
    !isNonEmptyString(record.roleId) ||
    !isNonEmptyString(record.workspaceDir) ||
    !isFiniteNumber(record.expiresAt)
  ) {
    return false;
  }
  if (record.dispatchedAt !== undefined && !isFiniteNumber(record.dispatchedAt)) {
    return false;
  }
  return record.workerGraph === undefined || parseWorkerGraphBinding(record.workerGraph) !== undefined;
}

export class WorkerRegistry {
  constructor(
    private readonly stateDir: string,
    private readonly lockOptions: StateLockOptions,
  ) {}

  /**
   * Register a one-shot host token before `CreateConversation` or host-driven
   * `invoke_subagent` launches a graph worker so lifecycle hooks can identify
   * and confirm the child conversation's host-trusted ID.
   */
  registerWorkerLaunch(
    roleId: string,
    workspaceDir: string,
    ttlMs = 60_000,
    now = Date.now(),
    workerGraph?: AntigravityWorkerGraphBinding,
  ): string {
    const token = randomUUID();
    const filePath = workerLaunchFilePath(this.stateDir, token);
    const entry: PendingWorkerLaunchEntry = {
      token,
      roleId,
      workspaceDir,
      ...(workerGraph ? { workerGraph } : {}),
      expiresAt: now + ttlMs,
    };
    writeAtomic(filePath, `${JSON.stringify(entry, null, 2)}\n`);
    return token;
  }

  /**
   * Record that the declaring conversation's `invoke_subagent` call carrying
   * `token` has completed (without consuming the single-use child token).
   */
  markWorkerLaunchDispatched(token: string, now = Date.now()): boolean {
    if (!token) return false;
    const filePath = workerLaunchFilePath(this.stateDir, token);
    if (!existsSync(filePath)) return false;
    return withStateFileLock(filePath, this.lockOptions, () => {
      const record = readJsonRecordFile(filePath);
      if (!isPendingWorkerLaunchRecord(record, token) || record.expiresAt < now) {
        return false;
      }
      if (record.dispatchedAt !== undefined) return true;
      try {
        writeAtomic(filePath, `${JSON.stringify({ ...record, dispatchedAt: now }, null, 2)}\n`);
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Inspect the current lifecycle state of a worker launch token (read-only; GC is explicit). */
  inspectWorkerLaunch(token: string, now = Date.now()): WorkerLaunchInspection {
    if (!token) return { kind: "absent" };
    const filePath = workerLaunchFilePath(this.stateDir, token);
    if (!existsSync(filePath)) return { kind: "absent" };
    const record = readJsonRecordFile(filePath);
    if (!isPendingWorkerLaunchRecord(record, token)) {
      return { kind: "absent" };
    }
    const dispatchedAt = record.dispatchedAt;
    if (record.expiresAt < now) {
      return { kind: "expired", wasDispatched: dispatchedAt !== undefined };
    }
    if (dispatchedAt !== undefined) {
      return { kind: "dispatched", dispatchedAt, expiresAt: record.expiresAt };
    }
    return { kind: "pending", expiresAt: record.expiresAt };
  }

  /** Whether `invoke_subagent` has already been observed for a pending launch token. */
  isWorkerLaunchDispatched(token: string, now = Date.now()): boolean {
    const state = this.inspectWorkerLaunch(token, now);
    return state.kind === "dispatched" || (state.kind === "expired" && state.wasDispatched);
  }

  /**
   * Validate and consume a pending worker-launch token from a child lifecycle hook,
   * distinguishing matched, expired, and absent tokens so hooks can fail closed.
   */
  consumeWorkerLaunchResult(token: string, now = Date.now()): ConsumeWorkerLaunchResult {
    if (!token) return { kind: "absent" };
    const filePath = workerLaunchFilePath(this.stateDir, token);
    if (!existsSync(filePath)) return { kind: "absent" };
    return withStateFileLock<ConsumeWorkerLaunchResult>(filePath, this.lockOptions, () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(filePath, "utf-8"));
      } catch {
        return { kind: "absent" };
      }
      try {
        unlinkSync(filePath);
      } catch {
        // Best-effort single-use cleanup.
      }
      const record = asPlainRecord(parsed);
      if (!isPendingWorkerLaunchRecord(record, token)) {
        return { kind: "absent" };
      }
      const workerGraph = parseWorkerGraphBinding(record.workerGraph);
      if (record.expiresAt < now) {
        return {
          kind: "expired",
          roleId: record.roleId,
          workspaceDir: record.workspaceDir,
          ...(workerGraph ? { workerGraph } : {}),
        };
      }
      return {
        kind: "matched",
        roleId: record.roleId,
        workspaceDir: record.workspaceDir,
        ...(workerGraph ? { workerGraph } : {}),
      };
    });
  }

  /** Validate and consume a pending worker-launch token from a child lifecycle hook. */
  consumeWorkerLaunch(
    token: string,
    now = Date.now(),
  ): { roleId: string; workspaceDir: string; workerGraph?: AntigravityWorkerGraphBinding } | null {
    const result = this.consumeWorkerLaunchResult(token, now);
    if (result.kind !== "matched") return null;
    return {
      roleId: result.roleId,
      workspaceDir: result.workspaceDir,
      ...(result.workerGraph ? { workerGraph: result.workerGraph } : {}),
    };
  }

  /** Record a host-trusted worker conversation ID confirmed by a child lifecycle hook. */
  recordConfirmedWorker(record: AntigravityConfirmedWorker): void {
    if (
      !isNonEmptyString(record.graphId) ||
      !isNonEmptyString(record.attemptId) ||
      !isNonEmptyString(record.nodeId) ||
      !isNonEmptyString(record.effectId) ||
      !isNonEmptyString(record.conversationId) ||
      !isNonEmptyString(record.workspaceDir) ||
      !isFiniteNumber(record.confirmedAt)
    ) {
      return;
    }
    const filePath = confirmedWorkerFilePath(this.stateDir, record.graphId, record.attemptId);
    writeAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`);
  }

  /** Read the host-trusted worker conversation ID confirmed for `(graphId, attemptId)`. */
  readConfirmedWorker(graphId: string, attemptId: string): AntigravityConfirmedWorker | null {
    if (!graphId || !attemptId) return null;
    const filePath = confirmedWorkerFilePath(this.stateDir, graphId, attemptId);
    if (!existsSync(filePath)) return null;
    const rec = readJsonRecordFile(filePath);
    if (
      !rec ||
      rec.graphId !== graphId ||
      rec.attemptId !== attemptId ||
      !isNonEmptyString(rec.nodeId) ||
      !isNonEmptyString(rec.effectId) ||
      !isNonEmptyString(rec.conversationId) ||
      !isNonEmptyString(rec.workspaceDir) ||
      !isFiniteNumber(rec.confirmedAt)
    ) {
      return null;
    }
    return {
      graphId: rec.graphId,
      nodeId: rec.nodeId,
      attemptId: rec.attemptId,
      effectId: rec.effectId,
      conversationId: rec.conversationId,
      workspaceDir: rec.workspaceDir,
      confirmedAt: rec.confirmedAt,
    };
  }

  /** Record that a bound worker conversation reached its `Stop` lifecycle hook. */
  recordWorkerTerminal(record: AntigravityWorkerTerminal): void {
    if (
      !isNonEmptyString(record.graphId) ||
      !isNonEmptyString(record.attemptId) ||
      !isNonEmptyString(record.nodeId) ||
      !isNonEmptyString(record.conversationId) ||
      !isFiniteNumber(record.stoppedAt)
    ) {
      return;
    }
    const filePath = workerTerminalFilePath(this.stateDir, record.graphId, record.attemptId);
    writeAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`);
  }

  /** Read any recorded terminal `Stop` event for `(graphId, attemptId)`. */
  readWorkerTerminal(graphId: string, attemptId: string): AntigravityWorkerTerminal | null {
    if (!graphId || !attemptId) return null;
    const filePath = workerTerminalFilePath(this.stateDir, graphId, attemptId);
    if (!existsSync(filePath)) return null;
    const rec = readJsonRecordFile(filePath);
    if (
      !rec ||
      rec.graphId !== graphId ||
      rec.attemptId !== attemptId ||
      !isNonEmptyString(rec.nodeId) ||
      !isNonEmptyString(rec.conversationId) ||
      (rec.outcome !== "completed" && rec.outcome !== "failed") ||
      !isFiniteNumber(rec.stoppedAt)
    ) {
      return null;
    }
    return {
      graphId: rec.graphId,
      nodeId: rec.nodeId,
      attemptId: rec.attemptId,
      conversationId: rec.conversationId,
      outcome: rec.outcome,
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
      stoppedAt: rec.stoppedAt,
    };
  }

  /** Remove a processed terminal `Stop` record for `(graphId, attemptId)`. */
  clearWorkerTerminal(graphId: string, attemptId: string): void {
    if (!graphId || !attemptId) return;
    try {
      unlinkSync(workerTerminalFilePath(this.stateDir, graphId, attemptId));
    } catch {
      // Already removed or absent.
    }
  }

  /** Remove a settled/superseded confirmed worker record for `(graphId, attemptId)`. */
  clearConfirmedWorker(graphId: string, attemptId: string): void {
    if (!graphId || !attemptId) return;
    try {
      unlinkSync(confirmedWorkerFilePath(this.stateDir, graphId, attemptId));
    } catch {
      // Already removed or absent.
    }
  }

  /**
   * Garbage-collect expired `worker-launch-*.json` files and aged
   * `worker-confirmed-*.json` / `worker-terminal-*.json` files.
   */
  pruneStaleWorkerFiles(now = Date.now(), maxAgeMs = 24 * 60 * 60_000): number {
    if (!existsSync(this.stateDir)) return 0;
    let removed = 0;
    let names: string[];
    try {
      names = readdirSync(this.stateDir);
    } catch {
      return 0;
    }
    const removeFile = (filePath: string): void => {
      try {
        unlinkSync(filePath);
        removed++;
      } catch {
        // Best-effort cleanup; a concurrent removal is already gone.
      }
    };
    for (const name of names) {
      if (
        !name.startsWith("worker-launch-") &&
        !name.startsWith("worker-confirmed-") &&
        !name.startsWith("worker-terminal-")
      ) {
        continue;
      }
      if (!name.endsWith(".json")) continue;
      const filePath = join(this.stateDir, name);
      let raw: string;
      try {
        raw = readFileSync(filePath, "utf-8");
      } catch {
        // Unreadable now (permissions or concurrent removal) — try again next GC.
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        // Writes are atomic renames, so a stable target with invalid JSON is
        // malformed persisted state rather than a torn in-flight write.
        removeFile(filePath);
        continue;
      }
      const rec = asPlainRecord(parsed);
      if (!rec) {
        removeFile(filePath);
        continue;
      }
      const freshTime = name.startsWith("worker-launch-")
        ? rec.expiresAt
        : name.startsWith("worker-confirmed-")
          ? rec.confirmedAt
          : rec.stoppedAt;
      if (!isFiniteNumber(freshTime)) {
        removeFile(filePath);
        continue;
      }
      const shouldRemove =
        name.startsWith("worker-launch-")
          ? freshTime < now
          : now - freshTime > maxAgeMs;
      if (shouldRemove) removeFile(filePath);
    }
    return removed;
  }

  /** Remove a pending worker-launch token if `SessionStart` did not consume it. */
  clearWorkerLaunch(token: string): void {
    if (!token) return;
    const filePath = workerLaunchFilePath(this.stateDir, token);
    try {
      unlinkSync(filePath);
    } catch {
      // Already consumed or absent.
    }
  }
}
