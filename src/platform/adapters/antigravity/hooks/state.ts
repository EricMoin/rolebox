/**
 * Per-conversation state store shared between the Antigravity MCP server and
 * Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PreToolUse`,
 * `PostToolUse`, `Stop`).
 *
 * Stored under `<roleboxDataDir>/antigravity/sessions/<sha256(conversationId)>.json`
 * with owner-only permissions (`0o600`) and atomic temp-file renames so
 * concurrent hook and MCP calls never observe torn JSON.
 *
 * This module is the compatible public facade. Persistence is split across
 * focused modules: state I/O and path helpers (`state-io.ts`), the
 * cross-process lock (`state-lock.ts`), session/workspace state
 * (`session-state-repository.ts`), pending MCP tool-call attribution
 * (`pending-tool-calls.ts`), and worker launch/confirmation/terminal records
 * (`worker-registry.ts`).
 */

import { join } from "node:path";
import { roleboxDataDir } from "../../../paths.ts";
import { PendingToolCallQueue } from "./pending-tool-calls.ts";
import { SessionStateRepository } from "./session-state-repository.ts";
import { normalizeStateLockOptions } from "./state-lock.ts";
import type {
  AntigravityConfirmedWorker,
  AntigravitySessionState,
  AntigravitySessionStoreOptions,
  AntigravityWorkerGraphBinding,
  AntigravityWorkerTerminal,
  ConsumePendingToolCallOptions,
  ConsumeWorkerLaunchResult,
  WorkerLaunchInspection,
} from "./state-types.ts";
import { WorkerRegistry } from "./worker-registry.ts";

export { AntigravityStateLockError } from "./state-lock.ts";
export type {
  AntigravityConfirmedWorker,
  AntigravitySessionState,
  AntigravitySessionStoreOptions,
  AntigravityWorkerGraphBinding,
  AntigravityWorkerTerminal,
  ConsumePendingToolCallOptions,
  ConsumeWorkerLaunchResult,
  WorkerLaunchInspection,
} from "./state-types.ts";

function defaultStateDir(): string {
  return join(roleboxDataDir(), "antigravity", "sessions");
}

export class AntigravitySessionStateStore {
  private readonly sessions: SessionStateRepository;
  private readonly pendingCalls: PendingToolCallQueue;
  private readonly workers: WorkerRegistry;

  constructor(options: AntigravitySessionStoreOptions = {}) {
    const stateDir = options.stateDir ?? defaultStateDir();
    const lockOptions = normalizeStateLockOptions(options);
    this.sessions = new SessionStateRepository(stateDir, lockOptions);
    this.pendingCalls = new PendingToolCallQueue(stateDir, lockOptions);
    this.workers = new WorkerRegistry(stateDir, lockOptions);
  }

  read(conversationId: string): AntigravitySessionState | null {
    return this.sessions.read(conversationId);
  }

  write(state: AntigravitySessionState): void {
    this.sessions.write(state);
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
    return this.sessions.update(conversationId, patch);
  }

  delete(conversationId: string): boolean {
    return this.sessions.delete(conversationId);
  }

  /** Record the most recent interactive (non-worker) conversation observed by hooks in a workspace. */
  recordWorkspaceConversation(workspaceDir: string, conversationId: string): void {
    this.sessions.recordWorkspaceConversation(workspaceDir, conversationId);
  }

  /** Read the most recent interactive conversation recorded for a workspace, if any. */
  latestWorkspaceConversation(workspaceDir: string): string | null {
    return this.sessions.latestWorkspaceConversation(workspaceDir);
  }

  /**
   * Read the most recent interactive conversation recorded across workspaces.
   * Used when the global Antigravity plugin MCP server runs with `process.cwd()`
   * set to the plugin directory rather than the active workspace.
   */
  latestInteractiveConversation(): string | null {
    return this.sessions.latestInteractiveConversation();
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
    this.pendingCalls.recordPendingToolCall(workspaceDir, toolName, conversationId, ttlMs, now);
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
    return this.pendingCalls.consumePendingToolCall(workspaceDir, toolName, now, options);
  }

  /**
   * Remove one unconsumed pending tool-call attribution entry for
   * `(conversationId, toolName)` (e.g. from `PostToolUse` if a call failed or
   * aborted before reaching the MCP server).
   */
  clearPendingToolCall(conversationId: string, toolName: string, now = Date.now()): void {
    this.pendingCalls.clearPendingToolCall(conversationId, toolName, now);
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
    return this.workers.registerWorkerLaunch(roleId, workspaceDir, ttlMs, now, workerGraph);
  }

  /**
   * Record that the declaring conversation's `invoke_subagent` call carrying
   * `token` has completed (without consuming the single-use child token).
   */
  markWorkerLaunchDispatched(token: string, now = Date.now()): boolean {
    return this.workers.markWorkerLaunchDispatched(token, now);
  }

  /** Inspect the current lifecycle state of a worker launch token (read-only; GC is explicit). */
  inspectWorkerLaunch(token: string, now = Date.now()): WorkerLaunchInspection {
    return this.workers.inspectWorkerLaunch(token, now);
  }

  /** Whether `invoke_subagent` has already been observed for a pending launch token. */
  isWorkerLaunchDispatched(token: string, now = Date.now()): boolean {
    return this.workers.isWorkerLaunchDispatched(token, now);
  }

  /**
   * Validate and consume a pending worker-launch token from a child lifecycle hook,
   * distinguishing matched, expired, and absent tokens so hooks can fail closed.
   */
  consumeWorkerLaunchResult(token: string, now = Date.now()): ConsumeWorkerLaunchResult {
    return this.workers.consumeWorkerLaunchResult(token, now);
  }

  /** Validate and consume a pending worker-launch token from a child lifecycle hook. */
  consumeWorkerLaunch(
    token: string,
    now = Date.now(),
  ): {
    roleId: string;
    workspaceDir: string;
    workerGraph?: AntigravityWorkerGraphBinding;
  } | null {
    return this.workers.consumeWorkerLaunch(token, now);
  }

  /** Record a host-trusted worker conversation ID confirmed by a child lifecycle hook. */
  recordConfirmedWorker(record: AntigravityConfirmedWorker): void {
    this.workers.recordConfirmedWorker(record);
  }

  /** Read the host-trusted worker conversation ID confirmed for `(graphId, attemptId)`. */
  readConfirmedWorker(graphId: string, attemptId: string): AntigravityConfirmedWorker | null {
    return this.workers.readConfirmedWorker(graphId, attemptId);
  }

  /** Record that a bound worker conversation reached its `Stop` lifecycle hook. */
  recordWorkerTerminal(record: AntigravityWorkerTerminal): void {
    this.workers.recordWorkerTerminal(record);
  }

  /** Read any recorded terminal `Stop` event for `(graphId, attemptId)`. */
  readWorkerTerminal(graphId: string, attemptId: string): AntigravityWorkerTerminal | null {
    return this.workers.readWorkerTerminal(graphId, attemptId);
  }

  /** Remove a processed terminal `Stop` record for `(graphId, attemptId)`. */
  clearWorkerTerminal(graphId: string, attemptId: string): void {
    this.workers.clearWorkerTerminal(graphId, attemptId);
  }

  /** Remove a settled/superseded confirmed worker record for `(graphId, attemptId)`. */
  clearConfirmedWorker(graphId: string, attemptId: string): void {
    this.workers.clearConfirmedWorker(graphId, attemptId);
  }

  /**
   * Garbage-collect expired `worker-launch-*.json` files and aged
   * `worker-confirmed-*.json` / `worker-terminal-*.json` files.
   */
  pruneStaleWorkerFiles(now = Date.now(), maxAgeMs = 24 * 60 * 60_000): number {
    return this.workers.pruneStaleWorkerFiles(now, maxAgeMs);
  }

  /** Remove a pending worker-launch token if `SessionStart` did not consume it. */
  clearWorkerLaunch(token: string): void {
    this.workers.clearWorkerLaunch(token);
  }
}
