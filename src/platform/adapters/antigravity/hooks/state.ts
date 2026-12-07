/**
 * Per-conversation state store shared between the Antigravity MCP server and
 * Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`,
 * `PostToolUse`, `Stop`).
 *
 * Stored under `<roleboxDataDir>/antigravity/sessions/<sha256(conversationId)>.json`
 * with owner-only permissions (`0o600`) and atomic temp-file renames so
 * concurrent hook and MCP calls never observe torn JSON.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { getDataDir } from "../../../../cli/paths.ts";

export interface AntigravitySessionState {
  conversationId: string;
  /** Currently active rolebox role ID for this conversation, or null when cleared. */
  activeRoleId: string | null;
  /** Last role ID whose system prompt was injected via a lifecycle hook. */
  injectedRoleId: string | null;
  /** True when this conversation was launched as a rolebox graph worker. */
  isWorker?: boolean;
  /** Workspace directory observed for this conversation. */
  workspaceDir?: string;
  /** Transcript JSONL path reported by Antigravity hooks. */
  transcriptPath?: string;
  /** Artifact directory path reported by Antigravity hooks. */
  artifactDirectoryPath?: string;
  /** Optional continuation prompt queued for the Stop hook (cleared once consumed). */
  pendingContinuation?: string;
  /** Epoch milliseconds of the last update. */
  updatedAt: number;
}

export interface AntigravitySessionStoreOptions {
  /** Override root directory for state files (defaults to `<dataDir>/antigravity/sessions`). */
  stateDir?: string;
}

interface PendingToolCallEntry {
  toolName: string;
  conversationId: string;
  workspaceDir?: string;
  expiresAt: number;
}

interface PendingWorkerLaunchEntry {
  token: string;
  roleId: string;
  workspaceDir: string;
  expiresAt: number;
}

function defaultStateDir(): string {
  return join(getDataDir(), "antigravity", "sessions");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeWorkspaceKey(workspaceDir: string): string {
  try {
    return realpathSync(workspaceDir);
  } catch {
    return resolve(workspaceDir);
  }
}

function sessionFilePath(stateDir: string, conversationId: string): string {
  return join(stateDir, `${sha256Hex(conversationId)}.json`);
}

function workspaceFilePath(stateDir: string, workspaceDir: string): string {
  return join(stateDir, `workspace-${sha256Hex(normalizeWorkspaceKey(workspaceDir))}.json`);
}

function latestInteractiveFilePath(stateDir: string): string {
  return join(stateDir, "workspace-latest.json");
}

function pendingCallsFilePath(stateDir: string): string {
  return join(stateDir, "pending-calls.json");
}

function workerLaunchFilePath(stateDir: string, token: string): string {
  return join(stateDir, `worker-launch-${sha256Hex(token)}.json`);
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: "utf-8", flag: "wx", mode: 0o600 });
    renameSync(temp, filePath);
  } finally {
    try {
      unlinkSync(temp);
    } catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
        throw error;
      }
    }
  }
}

export class AntigravitySessionStateStore {
  private readonly stateDir: string;

  constructor(options: AntigravitySessionStoreOptions = {}) {
    this.stateDir = options.stateDir ?? defaultStateDir();
  }

  read(conversationId: string): AntigravitySessionState | null {
    if (!conversationId) return null;
    const filePath = sessionFilePath(this.stateDir, conversationId);
    if (!existsSync(filePath)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      if (typeof record.conversationId !== "string") return null;
      return {
        conversationId: record.conversationId,
        activeRoleId: typeof record.activeRoleId === "string" ? record.activeRoleId : null,
        injectedRoleId: typeof record.injectedRoleId === "string" ? record.injectedRoleId : null,
        ...(typeof record.isWorker === "boolean" ? { isWorker: record.isWorker } : {}),
        ...(typeof record.workspaceDir === "string" ? { workspaceDir: record.workspaceDir } : {}),
        ...(typeof record.transcriptPath === "string" ? { transcriptPath: record.transcriptPath } : {}),
        ...(typeof record.artifactDirectoryPath === "string"
          ? { artifactDirectoryPath: record.artifactDirectoryPath }
          : {}),
        ...(typeof record.pendingContinuation === "string"
          ? { pendingContinuation: record.pendingContinuation }
          : {}),
        updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  write(state: AntigravitySessionState): void {
    if (!state.conversationId) return;
    const filePath = sessionFilePath(this.stateDir, state.conversationId);
    writeAtomic(filePath, `${JSON.stringify({ ...state, updatedAt: Date.now() }, null, 2)}\n`);
  }

  update(
    conversationId: string,
    patch: Partial<Omit<AntigravitySessionState, "conversationId">>,
  ): AntigravitySessionState {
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
    this.write(next);
    return next;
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
    const payload = `${JSON.stringify({ workspaceDir: normalizeWorkspaceKey(workspaceDir), conversationId, updatedAt: Date.now() }, null, 2)}\n`;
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
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const id = (parsed as Record<string, unknown>).conversationId;
      return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
    } catch {
      return null;
    }
  }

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
    const filePath = pendingCallsFilePath(this.stateDir);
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
  }

  /**
   * Consume the oldest non-expired pending tool-call attribution matching
   * `toolName`, preferring entries for `workspaceDir` and falling back to any
   * workspace when the global plugin MCP server runs from the plugin directory.
   */
  consumePendingToolCall(workspaceDir: string, toolName: string, now = Date.now()): string | null {
    if (!workspaceDir || !toolName) return null;
    const filePath = pendingCallsFilePath(this.stateDir);
    if (!existsSync(filePath)) return null;
    const active = this.readPendingCalls(filePath, now);
    const normalizedWorkspace = normalizeWorkspaceKey(workspaceDir);
    let matchIndex = active.findIndex(
      (entry) => entry.toolName === toolName && entry.workspaceDir === normalizedWorkspace,
    );
    if (matchIndex === -1) {
      matchIndex = active.findIndex((entry) => entry.toolName === toolName);
    }
    if (matchIndex === -1) {
      if (active.length === 0) {
        try {
          unlinkSync(filePath);
        } catch {
          // Best-effort cleanup.
        }
      }
      return null;
    }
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
  }

  /**
   * Register a one-shot host token before `CreateConversation` launches a graph
   * worker so `SessionStart` can identify the worker even if it fires before
   * `CreateConversation` returns the new conversation ID.
   */
  registerWorkerLaunch(roleId: string, workspaceDir: string, ttlMs = 60_000, now = Date.now()): string {
    const token = randomUUID();
    const filePath = workerLaunchFilePath(this.stateDir, token);
    const entry: PendingWorkerLaunchEntry = {
      token,
      roleId,
      workspaceDir,
      expiresAt: now + ttlMs,
    };
    writeAtomic(filePath, `${JSON.stringify(entry, null, 2)}\n`);
    return token;
  }

  /** Validate and consume a pending worker-launch token from `SessionStart`. */
  consumeWorkerLaunch(
    token: string,
    now = Date.now(),
  ): { roleId: string; workspaceDir: string } | null {
    if (!token) return null;
    const filePath = workerLaunchFilePath(this.stateDir, token);
    if (!existsSync(filePath)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      try {
        unlinkSync(filePath);
      } catch {
        // Best-effort single-use cleanup.
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const record = parsed as Record<string, unknown>;
      if (
        record.token !== token ||
        typeof record.roleId !== "string" ||
        typeof record.workspaceDir !== "string" ||
        typeof record.expiresAt !== "number" ||
        record.expiresAt < now
      ) {
        return null;
      }
      return { roleId: record.roleId, workspaceDir: record.workspaceDir };
    } catch {
      return null;
    }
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

  private readPendingCalls(filePath: string, now: number): PendingToolCallEntry[] {
    if (!existsSync(filePath)) return [];
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
      const calls = (parsed as Record<string, unknown>).calls;
      if (!Array.isArray(calls)) return [];
      return calls.filter((item): item is PendingToolCallEntry => {
        if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
        const rec = item as Record<string, unknown>;
        return (
          typeof rec.toolName === "string" &&
          typeof rec.conversationId === "string" &&
          typeof rec.expiresAt === "number" &&
          rec.expiresAt >= now
        );
      });
    } catch {
      return [];
    }
  }
}
