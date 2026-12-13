/**
 * Session-state and workspace-pointer persistence domain for the Antigravity
 * session state store.
 *
 * Owns `<stateDir>/<sha256(conversationId)>.json` plus the
 * `workspace-*.json` / `workspace-latest.json` interactive pointers.
 */

import { existsSync, unlinkSync } from "node:fs";
import {
  isFiniteNumber,
  isNonEmptyString,
  normalizeWorkspaceKey,
  parseWorkerGraphBinding,
  readJsonRecordFile,
  sessionFilePath,
  workspaceFilePath,
  latestInteractiveFilePath,
  writeAtomic,
} from "./state-io.ts";
import { withStateFileLock, type StateLockOptions } from "./state-lock.ts";
import type { AntigravitySessionState } from "./state-types.ts";

export class SessionStateRepository {
  constructor(
    private readonly stateDir: string,
    private readonly lockOptions: StateLockOptions,
  ) {}

  read(conversationId: string): AntigravitySessionState | null {
    if (!conversationId) return null;
    const filePath = sessionFilePath(this.stateDir, conversationId);
    if (!existsSync(filePath)) return null;
    const record = readJsonRecordFile(filePath);
    if (!record || !isNonEmptyString(record.conversationId)) return null;
    const workerGraph = parseWorkerGraphBinding(record.workerGraph);
    return {
      conversationId: record.conversationId,
      activeRoleId: typeof record.activeRoleId === "string" ? record.activeRoleId : null,
      injectedRoleId: typeof record.injectedRoleId === "string" ? record.injectedRoleId : null,
      ...(typeof record.isWorker === "boolean" ? { isWorker: record.isWorker } : {}),
      ...(workerGraph ? { workerGraph } : {}),
      ...(typeof record.workerStopped === "boolean" ? { workerStopped: record.workerStopped } : {}),
      ...(typeof record.launchRejectedReason === "string" && record.launchRejectedReason.length > 0
        ? { launchRejectedReason: record.launchRejectedReason }
        : {}),
      ...(typeof record.workspaceDir === "string" ? { workspaceDir: record.workspaceDir } : {}),
      ...(typeof record.transcriptPath === "string" ? { transcriptPath: record.transcriptPath } : {}),
      ...(typeof record.artifactDirectoryPath === "string"
        ? { artifactDirectoryPath: record.artifactDirectoryPath }
        : {}),
      ...(typeof record.pendingContinuation === "string"
        ? { pendingContinuation: record.pendingContinuation }
        : {}),
      updatedAt: isFiniteNumber(record.updatedAt) ? record.updatedAt : 0,
    };
  }

  write(state: AntigravitySessionState): void {
    if (!state.conversationId) return;
    const filePath = sessionFilePath(this.stateDir, state.conversationId);
    withStateFileLock(filePath, this.lockOptions, () => this.writeUnlocked(state));
  }

  private writeUnlocked(state: AntigravitySessionState): void {
    if (!state.conversationId) return;
    const filePath = sessionFilePath(this.stateDir, state.conversationId);
    writeAtomic(filePath, `${JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2)}\n`);
  }

  /**
   * Merge `patch` into the conversation's current state under the file lock.
   * The read happens inside the locked section so two hook/MCP processes
   * updating disjoint fields cannot overwrite each other with a stale read.
   */
  update(
    conversationId: string,
    patch: Partial<Omit<AntigravitySessionState, "conversationId">>,
  ): AntigravitySessionState {
    const filePath = sessionFilePath(this.stateDir, conversationId);
    return withStateFileLock(filePath, this.lockOptions, () => {
      const existing = this.read(conversationId) ?? {
        conversationId,
        activeRoleId: null,
        injectedRoleId: null,
        updatedAt: Date.now(),
      };
      const next: AntigravitySessionState = {
        ...existing,
        ...patch,
        conversationId,
        updatedAt: Date.now(),
      };
      this.writeUnlocked(next);
      return next;
    });
  }

  delete(conversationId: string): boolean {
    if (!conversationId) return false;
    const filePath = sessionFilePath(this.stateDir, conversationId);
    if (!existsSync(filePath)) return false;
    try {
      unlinkSync(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /** Record the most recent interactive (non-worker) conversation observed by hooks in a workspace. */
  recordWorkspaceConversation(workspaceDir: string, conversationId: string): void {
    if (!workspaceDir || !conversationId) return;
    const payload = `${JSON.stringify(
      {
        workspaceDir: normalizeWorkspaceKey(workspaceDir),
        conversationId,
        updatedAt: Date.now(),
      },
      null,
      2,
    )}\n`;
    writeAtomic(workspaceFilePath(this.stateDir, workspaceDir), payload);
    writeAtomic(latestInteractiveFilePath(this.stateDir), payload);
  }

  /** Read the most recent interactive conversation recorded for a workspace, if any. */
  latestWorkspaceConversation(workspaceDir: string): string | null {
    if (!workspaceDir) return null;
    return this.readConversationPointer(workspaceFilePath(this.stateDir, workspaceDir));
  }

  /**
   * Read the most recent interactive conversation recorded across workspaces.
   * Used when the global Antigravity plugin MCP server runs with `process.cwd()`
   * set to the plugin directory rather than the active workspace.
   */
  latestInteractiveConversation(): string | null {
    return this.readConversationPointer(latestInteractiveFilePath(this.stateDir));
  }

  private readConversationPointer(filePath: string): string | null {
    if (!existsSync(filePath)) return null;
    const id = readJsonRecordFile(filePath)?.conversationId;
    return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
  }
}
