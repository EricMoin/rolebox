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
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { roleboxDataDir } from "../../../paths.ts";
import { createSubLogger } from "../../../../logger.ts";

const log = createSubLogger("antigravity-state");

export interface AntigravityWorkerGraphBinding {
  graphId: string;
  nodeId: string;
  attemptId: string;
  effectId: string;
}

export interface AntigravityConfirmedWorker {
  graphId: string;
  nodeId: string;
  attemptId: string;
  effectId: string;
  conversationId: string;
  workspaceDir: string;
  confirmedAt: number;
}

export interface AntigravityWorkerTerminal {
  graphId: string;
  nodeId: string;
  attemptId: string;
  conversationId: string;
  outcome: "completed" | "failed";
  reason?: string;
  stoppedAt: number;
}

export type WorkerLaunchInspection =
  | { readonly kind: "pending"; readonly expiresAt: number }
  | { readonly kind: "dispatched"; readonly dispatchedAt: number; readonly expiresAt: number }
  | { readonly kind: "expired"; readonly wasDispatched: boolean }
  | { readonly kind: "absent" };

export type ConsumeWorkerLaunchResult =
  | {
      readonly kind: "matched";
      readonly roleId: string;
      readonly workspaceDir: string;
      readonly workerGraph?: AntigravityWorkerGraphBinding;
    }
  | {
      readonly kind: "expired";
      readonly roleId: string;
      readonly workspaceDir: string;
      readonly workerGraph?: AntigravityWorkerGraphBinding;
    }
  | { readonly kind: "absent" };

export interface ConsumePendingToolCallOptions {
  /**
   * When true, refuse attribution (return `null`) if active matching entries
   * span more than one distinct conversationId.
   */
  failClosedOnAmbiguous?: boolean;
}

export interface AntigravitySessionState {
  conversationId: string;
  /** Currently active rolebox role ID for this conversation, or null when cleared. */
  activeRoleId: string | null;
  /** Last role ID whose system prompt was injected via a lifecycle hook. */
  injectedRoleId: string | null;
  /** True when this conversation was launched as a rolebox graph worker. */
  isWorker?: boolean;
  /** Graph attempt bound to this worker conversation, when launched for a graph node. */
  workerGraph?: AntigravityWorkerGraphBinding;
  /** True once a final Stop terminal record has been written for this worker conversation. */
  workerStopped?: boolean;
  /**
   * Non-empty when a worker launch marker was present but expired/invalid;
   * PreToolUse fails closed with this reason so the conversation cannot bypass
   * role boundaries or fall back to workspace `defaultRole`.
   */
  launchRejectedReason?: string;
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
  workerGraph?: AntigravityWorkerGraphBinding;
  dispatchedAt?: number;
  expiresAt: number;
}

function defaultStateDir(): string {
  return join(roleboxDataDir(), "antigravity", "sessions");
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

function workerAttemptHash(graphId: string, attemptId: string): string {
  return sha256Hex(`${graphId}\0${attemptId}`);
}

function confirmedWorkerFilePath(stateDir: string, graphId: string, attemptId: string): string {
  return join(stateDir, `worker-confirmed-${workerAttemptHash(graphId, attemptId)}.json`);
}

function workerTerminalFilePath(stateDir: string, graphId: string, attemptId: string): string {
  return join(stateDir, `worker-terminal-${workerAttemptHash(graphId, attemptId)}.json`);
}

function parseWorkerGraphBinding(value: unknown): AntigravityWorkerGraphBinding | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  if (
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

// ── Cross-process lock ────────────────────────────────────────────────────

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 250;
const LOCK_RETRY_SLEEP_MS = 5;

function sleepSync(ms: number): void {
  // A tiny synchronous backoff; lock critical sections are synchronous, so
  // waiting only ever happens on another PROCESS and blocks no in-process lock.
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

/**
 * Run a synchronous read-modify-write critical section under a cross-process
 * lock file (`<target>.lock`, created with `wx`). Bounded wait; a stale lock
 * older than {@link LOCK_STALE_MS} is taken over. If the lock cannot be
 * acquired before the budget expires the section still runs unlocked as a
 * best-effort fallback, mirroring ActiveRoleStore's durability policy.
 */
function withStateFileLock<T>(targetPath: string, fn: () => T): T {
  const lockPath = `${targetPath}.lock`;
  let locked = false;
  try {
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        const fd = openSync(lockPath, "wx", 0o600);
        closeSync(fd);
        locked = true;
        break;
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? (error as NodeJS.ErrnoException).code
          : undefined;
        if (code !== "EEXIST") {
          log.debug("Antigravity state lock unavailable; proceeding unlocked", { code });
          break;
        }
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          continue; // Vanished between create and stat — retry immediately.
        }
        if (Date.now() >= deadline) {
          log.warn("Antigravity state lock wait timed out; writing unlocked", { lockPath });
          break;
        }
        sleepSync(LOCK_RETRY_SLEEP_MS);
      }
    }
    return fn();
  } finally {
    if (locked) {
      try {
        unlinkSync(lockPath);
      } catch (error) {
        log.debug("Antigravity state lock release failed", {
          lockPath,
          error: error instanceof Error ? error.message : String(error),
        });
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
        updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : 0,
      };
    } catch {
      return null;
    }
  }

  write(state: AntigravitySessionState): void {
    if (!state.conversationId) return;
    const filePath = sessionFilePath(this.stateDir, state.conversationId);
    withStateFileLock(filePath, () => this.writeUnlocked(state));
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
    return withStateFileLock(filePath, () => {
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
    withStateFileLock(filePath, () => {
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
    return withStateFileLock(filePath, () => {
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
    withStateFileLock(filePath, () => {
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
    return withStateFileLock(filePath, () => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
        const record = parsed as Record<string, unknown>;
        if (
          record.token !== token ||
          typeof record.roleId !== "string" ||
          typeof record.workspaceDir !== "string" ||
          typeof record.expiresAt !== "number" ||
          record.expiresAt < now
        ) {
          return false;
        }
        if (typeof record.dispatchedAt === "number") return true;
        writeAtomic(filePath, `${JSON.stringify({ ...record, dispatchedAt: now }, null, 2)}\n`);
        return true;
      } catch {
        return false;
      }
    });
  }

  /** Inspect the current lifecycle state of a worker launch token (pruning expired files). */
  inspectWorkerLaunch(token: string, now = Date.now()): WorkerLaunchInspection {
    if (!token) return { kind: "absent" };
    const filePath = workerLaunchFilePath(this.stateDir, token);
    if (!existsSync(filePath)) return { kind: "absent" };
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { kind: "absent" };
      }
      const record = parsed as Record<string, unknown>;
      if (record.token !== token || typeof record.expiresAt !== "number") {
        return { kind: "absent" };
      }
      const wasDispatched = typeof record.dispatchedAt === "number";
      if (record.expiresAt < now) {
        try {
          unlinkSync(filePath);
        } catch {
          // Best-effort GC.
        }
        return { kind: "expired", wasDispatched };
      }
      if (wasDispatched) {
        return {
          kind: "dispatched",
          dispatchedAt: record.dispatchedAt as number,
          expiresAt: record.expiresAt,
        };
      }
      return { kind: "pending", expiresAt: record.expiresAt };
    } catch {
      return { kind: "absent" };
    }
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
    return withStateFileLock(filePath, () => {
      try {
        const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
        try {
          unlinkSync(filePath);
        } catch {
          // Best-effort single-use cleanup.
        }
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return { kind: "absent" } as const;
        }
        const record = parsed as Record<string, unknown>;
        if (
          record.token !== token ||
          typeof record.roleId !== "string" ||
          typeof record.workspaceDir !== "string" ||
          typeof record.expiresAt !== "number"
        ) {
          return { kind: "absent" } as const;
        }
        const workerGraph = parseWorkerGraphBinding(record.workerGraph);
        if (record.expiresAt < now) {
          return {
            kind: "expired",
            roleId: record.roleId,
            workspaceDir: record.workspaceDir,
            ...(workerGraph ? { workerGraph } : {}),
          } as const;
        }
        return {
          kind: "matched",
          roleId: record.roleId,
          workspaceDir: record.workspaceDir,
          ...(workerGraph ? { workerGraph } : {}),
        } as const;
      } catch {
        return { kind: "absent" } as const;
      }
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
    if (!record.graphId || !record.attemptId || !record.conversationId) return;
    const filePath = confirmedWorkerFilePath(this.stateDir, record.graphId, record.attemptId);
    writeAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`);
  }

  /** Read the host-trusted worker conversation ID confirmed for `(graphId, attemptId)`. */
  readConfirmedWorker(graphId: string, attemptId: string): AntigravityConfirmedWorker | null {
    if (!graphId || !attemptId) return null;
    const filePath = confirmedWorkerFilePath(this.stateDir, graphId, attemptId);
    if (!existsSync(filePath)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      if (
        rec.graphId !== graphId ||
        rec.attemptId !== attemptId ||
        typeof rec.nodeId !== "string" ||
        typeof rec.effectId !== "string" ||
        typeof rec.conversationId !== "string" ||
        typeof rec.workspaceDir !== "string" ||
        typeof rec.confirmedAt !== "number"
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
    } catch {
      return null;
    }
  }

  /** Record that a bound worker conversation reached its `Stop` lifecycle hook. */
  recordWorkerTerminal(record: AntigravityWorkerTerminal): void {
    if (!record.graphId || !record.attemptId || !record.conversationId) return;
    const filePath = workerTerminalFilePath(this.stateDir, record.graphId, record.attemptId);
    writeAtomic(filePath, `${JSON.stringify(record, null, 2)}\n`);
  }

  /** Read any recorded terminal `Stop` event for `(graphId, attemptId)`. */
  readWorkerTerminal(graphId: string, attemptId: string): AntigravityWorkerTerminal | null {
    if (!graphId || !attemptId) return null;
    const filePath = workerTerminalFilePath(this.stateDir, graphId, attemptId);
    if (!existsSync(filePath)) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const rec = parsed as Record<string, unknown>;
      if (
        rec.graphId !== graphId ||
        rec.attemptId !== attemptId ||
        typeof rec.nodeId !== "string" ||
        typeof rec.conversationId !== "string" ||
        (rec.outcome !== "completed" && rec.outcome !== "failed") ||
        typeof rec.stoppedAt !== "number"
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
    } catch {
      return null;
    }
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
      try {
        const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          unlinkSync(filePath);
          removed++;
          continue;
        }
        const rec = parsed as Record<string, unknown>;
        const shouldRemove =
          (name.startsWith("worker-launch-") &&
            (typeof rec.expiresAt !== "number" || rec.expiresAt < now)) ||
          (name.startsWith("worker-confirmed-") &&
            (typeof rec.confirmedAt !== "number" || now - rec.confirmedAt > maxAgeMs)) ||
          (name.startsWith("worker-terminal-") &&
            (typeof rec.stoppedAt !== "number" || now - rec.stoppedAt > maxAgeMs));
        if (shouldRemove) {
          unlinkSync(filePath);
          removed++;
        }
      } catch {
        // Best-effort GC; leave unreadable files touched concurrently alone.
      }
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
