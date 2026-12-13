/**
 * Short-lived pending MCP tool-call attribution queue for the Antigravity
 * hook/MCP bridge (`pending-calls.json`).
 */

import { existsSync, unlinkSync } from "node:fs";
import {
  asPlainRecord,
  isFiniteNumber,
  isNonEmptyString,
  normalizeWorkspaceKey,
  pendingCallsFilePath,
  readJsonRecordFile,
  writeAtomic,
} from "./state-io.ts";
import { withStateFileLock, type StateLockOptions } from "./state-lock.ts";
import type { ConsumePendingToolCallOptions } from "./state-types.ts";

interface PendingToolCallEntry {
  toolName: string;
  conversationId: string;
  workspaceDir?: string;
  expiresAt: number;
}

export class PendingToolCallQueue {
  constructor(
    private readonly stateDir: string,
    private readonly lockOptions: StateLockOptions,
  ) {}

  /**
   * Record a short-lived host-trusted pending MCP tool call from `PreToolUse`
   * so a shared stdio MCP server without per-call `_meta.conversationId` can
   * attribute the immediately following `tools/call` to the exact conversation.
   */
  recordPendingToolCall(
    workspaceDir: string,
    toolName: string,
    conversationId: string,
    ttlMs = 30_000,
    now = Date.now(),
  ): void {
    if (!workspaceDir || !toolName || !conversationId) return;
    if (!isFiniteNumber(ttlMs)) return;
    const filePath = pendingCallsFilePath(this.stateDir);
    withStateFileLock(filePath, this.lockOptions, () => {
      const active = this.readPendingCalls(filePath, now);
      active.push({
        toolName,
        conversationId,
        workspaceDir: normalizeWorkspaceKey(workspaceDir),
        expiresAt: now + ttlMs,
      });
      // Keep a bounded queue so stale/abandoned calls never grow unbounded.
      const trimmed = active.slice(-64);
      writeAtomic(filePath, `${JSON.stringify({ calls: trimmed }, null, 2)}\n`);
    });
  }

  /**
   * Consume the oldest non-expired pending tool-call attribution matching
   * `toolName`, preferring entries for `workspaceDir` and falling back to any
   * workspace when the global plugin MCP server runs from the plugin directory.
   *
   * When `options.failClosedOnAmbiguous` is `true`, returns `null` whenever
   * concurrent pending entries for `toolName` belong to multiple distinct
   * conversations rather than guessing which caller issued the MCP call.
   */
  consumePendingToolCall(
    workspaceDir: string,
    toolName: string,
    now = Date.now(),
    options: ConsumePendingToolCallOptions = {},
  ): string | null {
    if (!workspaceDir || !toolName) return null;
    const filePath = pendingCallsFilePath(this.stateDir);
    return withStateFileLock(filePath, this.lockOptions, () => {
      if (!existsSync(filePath)) return null;
      const active = this.readPendingCalls(filePath, now);
      const normalizedWorkspace = normalizeWorkspaceKey(workspaceDir);

      const exactIndices: number[] = [];
      const anyIndices: number[] = [];
      for (let i = 0; i < active.length; i++) {
        const entry = active[i]!;
        if (entry.toolName !== toolName) continue;
        anyIndices.push(i);
        if (entry.workspaceDir === normalizedWorkspace) {
          exactIndices.push(i);
        }
      }

      const candidates = exactIndices.length > 0 ? exactIndices : anyIndices;
      if (candidates.length === 0) {
        if (active.length === 0) {
          try {
            unlinkSync(filePath);
          } catch {
            // Best-effort cleanup.
          }
        }
        return null;
      }

      if (options.failClosedOnAmbiguous) {
        const distinctConversations = new Set(candidates.map((idx) => active[idx]!.conversationId));
        if (distinctConversations.size > 1) {
          return null;
        }
      }

      const matchIndex = candidates[0]!;
      const [matched] = active.splice(matchIndex, 1);
      if (active.length === 0) {
        try {
          unlinkSync(filePath);
        } catch {
          // Best-effort cleanup.
        }
      } else {
        writeAtomic(filePath, `${JSON.stringify({ calls: active }, null, 2)}\n`);
      }
      return matched?.conversationId ?? null;
    });
  }

  /**
   * Remove one unconsumed pending tool-call attribution entry for
   * `(conversationId, toolName)` (e.g. from `PostToolUse` if a call failed or
   * aborted before reaching the MCP server).
   */
  clearPendingToolCall(conversationId: string, toolName: string, now = Date.now()): void {
    if (!conversationId || !toolName) return;
    const filePath = pendingCallsFilePath(this.stateDir);
    withStateFileLock(filePath, this.lockOptions, () => {
      if (!existsSync(filePath)) return;
      const active = this.readPendingCalls(filePath, now);
      const idx = active.findIndex(
        (entry) => entry.conversationId === conversationId && entry.toolName === toolName,
      );
      if (idx === -1) return;
      active.splice(idx, 1);
      if (active.length === 0) {
        try {
          unlinkSync(filePath);
        } catch {
          // Best-effort cleanup.
        }
      } else {
        writeAtomic(filePath, `${JSON.stringify({ calls: active }, null, 2)}\n`);
      }
    });
  }

  private readPendingCalls(filePath: string, now: number): PendingToolCallEntry[] {
    if (!existsSync(filePath)) return [];
    const parsed = readJsonRecordFile(filePath);
    const calls = parsed?.calls;
    if (!Array.isArray(calls)) return [];
    const active: PendingToolCallEntry[] = [];
    for (const item of calls) {
      const rec = asPlainRecord(item);
      if (
        !rec ||
        !isNonEmptyString(rec.toolName) ||
        !isNonEmptyString(rec.conversationId) ||
        !isFiniteNumber(rec.expiresAt) ||
        rec.expiresAt < now
      ) {
        continue;
      }
      active.push({
        toolName: rec.toolName,
        conversationId: rec.conversationId,
        ...(isNonEmptyString(rec.workspaceDir) ? { workspaceDir: rec.workspaceDir } : {}),
        expiresAt: rec.expiresAt,
      });
    }
    return active;
  }
}
