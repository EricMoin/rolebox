/**
 * Antigravity `ISessionClient` adapter.
 *
 * Bridges rolebox's session tools and declared-graph engine onto Antigravity's
 * local `ConversationService` Connect API, local `transcript.jsonl` files, and
 * the shared hook/MCP session state store.
 */

import type { ISessionClient, SessionActivity } from "../../ports/session-client.ts";
import type { FileDiff, Message, SessionInfo, SessionStatus, Todo } from "../../types.ts";
import type { ResolvedRole } from "../../../types.ts";
import { findGraphWorkerRole } from "../../../prompt/graph-worker.ts";
import {
  AntigravityConversationClient,
  AntigravityHttpError,
  type AntigravityConversation,
  type ListConversationsRequest,
} from "./conversation-client.ts";
import { AntigravitySessionStateStore } from "./hooks/state.ts";
import type { AntigravityWorkerGraphBinding } from "./hooks/state.ts";
import { formatWorkerLaunchMarker } from "./hooks/handler.ts";
import { readAntigravityTranscript } from "./transcript.ts";
import { mapAntigravityModelTier } from "./installation/agents.ts";
import { createSubLogger, type ILogObj, type Logger } from "../../../logger.ts";

const DEFAULT_MANAGED_RETENTION_MS = 5 * 60_000;
const MAX_LOCAL_CHILD_SESSIONS = 512;
const MAX_CONVERSATION_PAGES = 200;
const IDLE_POLLS_BEFORE_RUNNING = 5;
const DEFAULT_WORKER_LAUNCH_TTL_MS = 30 * 60_000;

export interface AntigravitySessionOptions {
  directory: string;
  roles: readonly ResolvedRole[];
  env?: Readonly<Record<string, string | undefined>>;
  client?: AntigravityConversationClient;
  stateStore?: AntigravitySessionStateStore;
  appDataDirs?: readonly string[];
  /** Poll interval in ms while waiting for a managed worker conversation to finish. */
  pollIntervalMs?: number;
  /** Maximum consecutive GetConversation poll failures before failing the worker (default 10). */
  maxConsecutivePollErrors?: number;
  /** How long a settled managed worker stays queryable before eviction (default 5 min). */
  managedRetentionMs?: number;
  /** Optional injected logger. */
  logger?: Logger<ILogObj>;
}

interface ManagedWorker {
  conversationId: string;
  role: string;
  parentID?: string;
  sawRunning: boolean;
  initialUpdateTime?: string;
  idlePollsBeforeRunning: number;
  consecutiveErrors: number;
  unknownStatePolls: number;
  outcome?: "completed" | "failed";
  failureReason?: string;
  waiters: Set<() => void>;
  timer?: ReturnType<typeof setTimeout>;
  retentionTimer?: ReturnType<typeof setTimeout>;
  settledAt?: number;
}

function parseIsoMs(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clearWorkerTimers(worker: ManagedWorker): void {
  if (worker.timer) {
    clearTimeout(worker.timer);
    worker.timer = undefined;
  }
  if (worker.retentionTimer) {
    clearTimeout(worker.retentionTimer);
    worker.retentionTimer = undefined;
  }
}

function toSessionInfo(
  conv: AntigravityConversation,
  fallbackDirectory: string,
  localParentId?: string,
): SessionInfo {
  const created = parseIsoMs(conv.metadata?.createTime);
  const updated = parseIsoMs(conv.state?.updateTime) || created;
  const title =
    conv.annotations?.title?.trim() ||
    conv.state?.summary?.trim() ||
    conv.id;
  const parentID = conv.metadata?.parentConversationId ?? localParentId;

  return {
    id: conv.id,
    ...(conv.metadata?.projectId ? { projectID: conv.metadata.projectId } : {}),
    directory: fallbackDirectory,
    ...(parentID ? { parentID } : {}),
    title,
    version: "antigravity",
    time: { created, updated },
  };
}

function isFatalPollError(error: unknown): boolean {
  if (error instanceof AntigravityHttpError) {
    return error.status === 401 || error.status === 403 || error.status === 404;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as { status?: unknown; httpStatus?: unknown };
    const status = record.status ?? record.httpStatus;
    if (typeof status === "number") return status === 401 || status === 403 || status === 404;
  }
  return false;
}

export class AntigravitySessionAdapter implements ISessionClient {
  readonly client: AntigravityConversationClient;
  readonly stateStore: AntigravitySessionStateStore;
  private readonly directory: string;
  private readonly roles: readonly ResolvedRole[];
  private readonly appDataDirs?: readonly string[];
  private readonly pollIntervalMs: number;
  private readonly maxConsecutivePollErrors: number;
  private readonly managedRetentionMs: number;
  private readonly managed = new Map<string, ManagedWorker>();
  private readonly _log: Logger<ILogObj>;
  /**
   * Local child-session index. The ConversationService CreateConversation
   * payload has no parentConversationId field, so the host cannot group these
   * children itself; the adapter exposes the accepted parentID locally and
   * merges these entries into `children()` instead of silently dropping it.
   */
  private readonly localChildSessions = new Map<string, SessionInfo>();
  private readonly workerLaunchTokens = new Map<string, string>();
  private closed = false;

  constructor(options: AntigravitySessionOptions) {
    this.directory = options.directory;
    this.roles = options.roles;
    this.client = options.client ?? new AntigravityConversationClient({ env: options.env });
    this.stateStore = options.stateStore ?? new AntigravitySessionStateStore();
    this.appDataDirs = options.appDataDirs;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.maxConsecutivePollErrors = options.maxConsecutivePollErrors ?? 10;
    this.managedRetentionMs = options.managedRetentionMs ?? DEFAULT_MANAGED_RETENTION_MS;
    this._log = options.logger ?? createSubLogger("antigravity-session");
  }

  /** Remember a locally created child session (bounded oldest-eviction). */
  private rememberLocalChild(info: SessionInfo, parentID: string | undefined): void {
    if (!parentID) return;
    this.localChildSessions.delete(info.id);
    this.localChildSessions.set(info.id, { ...info, parentID });
    while (this.localChildSessions.size > MAX_LOCAL_CHILD_SESSIONS) {
      const oldest = this.localChildSessions.keys().next();
      if (oldest.done) break;
      this.localChildSessions.delete(oldest.value);
    }
  }

  private localChildrenOf(parentID: string): SessionInfo[] {
    return [...this.localChildSessions.values()].filter((info) => info.parentID === parentID);
  }

  /** Read every page of ListConversations with a replayed-cursor guard. */
  private async listAllConversations(
    request: Omit<ListConversationsRequest, "pageToken">,
  ): Promise<AntigravityConversation[]> {
    const collected: AntigravityConversation[] = [];
    const seenTokens = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_CONVERSATION_PAGES; page++) {
      const response = await this.client.listConversations({
        ...request,
        ...(pageToken === undefined ? {} : { pageToken }),
      });
      collected.push(...response.conversations);
      const next = response.nextPageToken;
      if (!next) return collected;
      if (seenTokens.has(next)) {
        this._log.warn("Antigravity conversation listing returned a repeated page token", {
          parentConversationId: request.parentConversationId,
          page: page + 1,
        });
        return collected;
      }
      seenTokens.add(next);
      pageToken = next;
    }
    this._log.warn("Antigravity conversation listing exceeded the page cap", {
      parentConversationId: request.parentConversationId,
      pages: MAX_CONVERSATION_PAGES,
    });
    return collected;
  }

  /** Resolve the currently active role ID for a conversation (from managed workers or shared hook state). */
  agentOf(sessionId?: string): string {
    if (!sessionId) return "";
    const managed = this.managed.get(sessionId);
    if (managed) return managed.role;
    return this.stateStore.read(sessionId)?.activeRoleId ?? "";
  }

  /** Set or clear the active role for a conversation in the shared hook/MCP state store. */
  setActiveRole(sessionId: string, roleId: string | null): void {
    const existing = this.stateStore.read(sessionId);
    this.stateStore.update(sessionId, {
      activeRoleId: roleId,
      // Reset injectedRoleId if switching to a different role so PreInvocation injects the new prompt.
      injectedRoleId: roleId === null ? null : existing?.injectedRoleId === roleId ? roleId : null,
      workspaceDir: existing?.workspaceDir ?? this.directory,
    });
  }

  private resolveAgentModel(agentId: string | undefined): string | undefined {
    if (!agentId) return undefined;
    const role = findGraphWorkerRole(this.roles, agentId);
    return role ? mapAntigravityModelTier(role.id, role.config.model, []) : undefined;
  }

  async list(directory?: string): Promise<SessionInfo[]> {
    if (!this.client.configured) return [];
    try {
      const conversations = await this.listAllConversations({
        pageSize: 50,
        ...(this.client.defaultProjectId ? { projectId: this.client.defaultProjectId } : {}),
      });
      const dir = directory ?? this.directory;
      return conversations.map((conv) => toSessionInfo(conv, dir));
    } catch (error) {
      this._log.debug("Antigravity session list failed", {
        error: errorMessage(error),
      });
      return [];
    }
  }

  async get(id: string, directory?: string): Promise<SessionInfo | null> {
    if (!this.client.configured) return null;
    try {
      const conv = await this.client.getConversation(id);
      if (!conv) return null;
      return toSessionInfo(conv, directory ?? this.directory);
    } catch (error) {
      this._log.debug("Antigravity session get failed", {
        id,
        error: errorMessage(error),
      });
      return null;
    }
  }

  async messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    const state = this.stateStore.read(id);
    return readAntigravityTranscript(id, {
      transcriptPath: state?.transcriptPath,
      appDataDirs: this.appDataDirs,
      limit: options?.limit,
    });
  }

  async children(id: string, directory?: string): Promise<SessionInfo[]> {
    const dir = directory ?? this.directory;
    const local = this.localChildrenOf(id);
    if (!this.client.configured) return local;
    try {
      const conversations = await this.listAllConversations({
        pageSize: 50,
        parentConversationId: id,
      });
      const seen = new Set(conversations.map((conv) => conv.id));
      return [
        ...conversations.map((conv) => toSessionInfo(conv, dir)),
        ...local.filter((info) => !seen.has(info.id)),
      ];
    } catch (error) {
      this._log.debug("Antigravity child session list failed", {
        parentId: id,
        error: errorMessage(error),
      });
      return local;
    }
  }

  async todo(_id: string): Promise<Todo[]> {
    return [];
  }

  async diff(_id: string): Promise<FileDiff[]> {
    return [];
  }

  async fork(_id: string): Promise<SessionInfo | null> {
    // Antigravity ConversationService does not expose a native fork RPC.
    return null;
  }

  async status(id: string): Promise<SessionStatus | null> {
    if (!this.client.configured) return null;
    try {
      const conv = await this.client.getConversation(id);
      const runState = conv?.state?.runState;
      if (runState === "RUN_STATE_RUNNING" || runState === "RUN_STATE_CANCELLING") {
        return { type: "busy" };
      }
      if (runState === "RUN_STATE_IDLE") {
        return { type: "idle" };
      }
      return null;
    } catch (error) {
      this._log.debug("Antigravity session status failed", {
        id,
        error: errorMessage(error),
      });
      return null;
    }
  }

  async observeActivity(id: string): Promise<SessionActivity> {
    if (!this.client.configured) return "unknown";
    try {
      const conv = await this.client.getConversation(id);
      const runState = conv?.state?.runState;
      if (runState === "RUN_STATE_RUNNING") return "running";
      if (runState === "RUN_STATE_IDLE") return "idle";
      if (runState === "RUN_STATE_CANCELLING") return "interrupted";
      return "unknown";
    } catch (error) {
      this._log.debug("Antigravity session activity probe failed", {
        id,
        error: errorMessage(error),
      });
      return "unknown";
    }
  }

  async create(options: {
    directory: string;
    agent?: string;
    agentPreset?: string;
    parentID?: string;
  }): Promise<SessionInfo | null> {
    if (!this.client.configured || this.closed) return null;
    // `agentPreset` has no Antigravity ConversationService counterpart; the
    // host preset cannot be mounted on a direct conversation create.
    const model = this.resolveAgentModel(options.agent);
    const conv = await this.client.createConversation({
      title: options.agent ? `rolebox: ${options.agent}` : "rolebox",
      tags: ["rolebox", ...(options.agent ? [`role:${options.agent}`] : [])],
      ...(model && model !== "inherit" ? { model } : {}),
    });
    if (this.closed) {
      await this.deleteConversationBestEffort(conv.id);
      return null;
    }
    try {
      if (options.agent) {
        this.stateStore.update(conv.id, {
          activeRoleId: options.agent,
          injectedRoleId: null,
          workspaceDir: options.directory,
        });
      }
      const info = toSessionInfo(conv, options.directory, options.parentID);
      this.rememberLocalChild(info, options.parentID);
      return info;
    } catch (error) {
      this.stateStore.delete(conv.id);
      await this.deleteConversationBestEffort(conv.id);
      throw error;
    }
  }

  /**
   * Create a worker conversation and submit its initial prompt in one
   * `ConversationService/CreateConversation` call (Antigravity's documented
   * launch API). Begins polling `GetConversation` until the worker reaches
   * `RUN_STATE_IDLE`.
   *
   * The one-shot launch token stays registered until the child `SessionStart`
   * hook consumes it or its TTL expires, so a hook that arrives after
   * `CreateConversation` resolves still authenticates the worker. When a graph
   * binding is supplied, the confirmed conversation id is also recorded
   * immediately so restart reconciliation can bind the attempt.
   */
  async createWorkerConversation(options: {
    directory: string;
    agent: string;
    parentID?: string;
    promptText: string;
    title?: string;
    workerGraph?: AntigravityWorkerGraphBinding;
    launchTtlMs?: number;
  }): Promise<SessionInfo> {
    if (this.closed) {
      throw new Error("Antigravity session adapter closed before creating worker conversation");
    }
    const model = this.resolveAgentModel(options.agent);

    // Register the launch token before CreateConversation so SessionStart
    // recognizes this worker even if it fires before CreateConversation returns.
    // It is intentionally NOT cleared on success: hooks are separate processes
    // and may fire after the HTTP response; the token is consumed by the
    // SessionStart hook or expires after TTL (create failure/cancel clears it).
    const launchToken = this.stateStore.registerWorkerLaunch(
      options.agent,
      options.directory,
      options.launchTtlMs ?? DEFAULT_WORKER_LAUNCH_TTL_MS,
      Date.now(),
      options.workerGraph,
    );
    const promptWithMarker = `${formatWorkerLaunchMarker(launchToken)}\n${options.promptText}`;

    let conv: AntigravityConversation;
    try {
      conv = await this.client.createConversation({
        title: options.title ?? `rolebox worker: ${options.agent}`,
        tags: ["rolebox", "rolebox-worker", `role:${options.agent}`],
        ...(model && model !== "inherit" ? { model } : {}),
        prompt: [{ text: promptWithMarker }],
      });
    } catch (error) {
      this.stateStore.clearWorkerLaunch(launchToken);
      throw error;
    }

    this.workerLaunchTokens.set(conv.id, launchToken);
    try {
      if (this.closed) {
        throw new Error("Antigravity session adapter closed while creating worker conversation");
      }
      this.stateStore.update(conv.id, {
        activeRoleId: options.agent,
        // Prompt is embedded in the initial delivery so SessionStart / PreInvocation do not duplicate it.
        injectedRoleId: options.agent,
        isWorker: true,
        workspaceDir: options.directory,
        ...(options.workerGraph ? { workerGraph: options.workerGraph } : {}),
      });
      if (options.workerGraph) {
        this.stateStore.recordConfirmedWorker({
          ...options.workerGraph,
          conversationId: conv.id,
          workspaceDir: options.directory,
          confirmedAt: Date.now(),
        });
      }

      const worker: ManagedWorker = {
        conversationId: conv.id,
        role: options.agent,
        parentID: options.parentID,
        sawRunning: conv.state?.runState === "RUN_STATE_RUNNING",
        initialUpdateTime: conv.state?.updateTime,
        idlePollsBeforeRunning: 0,
        consecutiveErrors: 0,
        unknownStatePolls: 0,
        waiters: new Set(),
      };
      this.managed.set(conv.id, worker);
      this.startPolling(worker);

      const info = toSessionInfo(conv, options.directory, options.parentID);
      this.rememberLocalChild(info, options.parentID);
      return info;
    } catch (error) {
      const reason = "Antigravity worker conversation creation failed and was discarded";
      this.stateStore.clearWorkerLaunch(launchToken);
      this.workerLaunchTokens.delete(conv.id);
      this.detachManagedWorker(conv.id, reason);
      this.localChildSessions.delete(conv.id);
      if (options.workerGraph) {
        this.stateStore.clearConfirmedWorker(options.workerGraph.graphId, options.workerGraph.attemptId);
        this.stateStore.clearWorkerTerminal(options.workerGraph.graphId, options.workerGraph.attemptId);
      }
      try {
        this.stateStore.update(conv.id, {
          activeRoleId: null,
          injectedRoleId: null,
          isWorker: true,
          launchRejectedReason: reason,
          workspaceDir: options.directory,
          ...(options.workerGraph ? { workerGraph: options.workerGraph } : {}),
        });
      } catch (stateError) {
        this._log.warn("Antigravity failed to mark failed worker creation rejected", {
          conversationId: conv.id,
          error: errorMessage(stateError),
        });
      }
      await this.deleteConversationBestEffort(conv.id);
      throw error;
    }
  }

  /**
   * Tear down a worker conversation that was created but could not be bound or
   * delivered. Stops local polling, clears launch/confirmation bookkeeping,
   * records a fail-closed rejected state (in case the remote conversation
   * survives deletion), and best-effort deletes the remote conversation.
   */
  async discardWorkerConversation(conversationId: string, reason: string): Promise<void> {
    const launchToken = this.workerLaunchTokens.get(conversationId);
    if (launchToken) {
      this.stateStore.clearWorkerLaunch(launchToken);
      this.workerLaunchTokens.delete(conversationId);
    }
    this.detachManagedWorker(conversationId, reason);
    this.localChildSessions.delete(conversationId);
    const state = this.stateStore.read(conversationId);
    const binding = state?.workerGraph;
    if (binding) {
      this.stateStore.clearConfirmedWorker(binding.graphId, binding.attemptId);
      this.stateStore.clearWorkerTerminal(binding.graphId, binding.attemptId);
    }
    let stateError: unknown;
    try {
      this.stateStore.update(conversationId, {
        activeRoleId: null,
        injectedRoleId: null,
        isWorker: true,
        launchRejectedReason: reason,
        workspaceDir: state?.workspaceDir ?? this.directory,
      });
    } catch (error) {
      stateError = error;
      this._log.warn("Antigravity failed to mark discarded worker conversation rejected", {
        conversationId,
        error: errorMessage(error),
      });
    }
    await this.deleteConversationBestEffort(conversationId);
    if (stateError !== undefined) throw stateError;
  }

  /** Clear an unused launch token once its worker is no longer waiting for a late hook. */
  clearWorkerLaunchForConversation(conversationId: string): void {
    const launchToken = this.workerLaunchTokens.get(conversationId);
    if (!launchToken) return;
    this.stateStore.clearWorkerLaunch(launchToken);
    this.workerLaunchTokens.delete(conversationId);
  }

  private detachManagedWorker(conversationId: string, failureReason: string): void {
    const worker = this.managed.get(conversationId);
    if (!worker) return;
    clearWorkerTimers(worker);
    if (worker.outcome === undefined) {
      worker.outcome = "failed";
      worker.failureReason = failureReason;
      worker.settledAt = Date.now();
    }
    for (const resolve of worker.waiters) resolve();
    worker.waiters.clear();
    this.managed.delete(conversationId);
  }

  private async deleteConversationBestEffort(conversationId: string): Promise<void> {
    if (!this.client.configured) return;
    try {
      await this.client.deleteConversation(conversationId);
    } catch (error) {
      this._log.debug("Antigravity conversation cleanup delete failed", {
        conversationId,
        error: errorMessage(error),
      });
    }
  }

  executionState(id: string): { kind: "running" | "completed" | "failed" | "unknown"; reason?: string } {
    const worker = this.managed.get(id);
    if (!worker) {
      return { kind: "unknown", reason: "This Antigravity adapter does not own the execution" };
    }
    if (worker.outcome === "completed") return { kind: "completed" };
    if (worker.outcome === "failed") {
      return { kind: "failed", reason: worker.failureReason ?? "Antigravity worker failed" };
    }
    return { kind: "running" };
  }

  async wait(id: string): Promise<void> {
    const worker = this.managed.get(id);
    if (!worker || worker.outcome !== undefined || this.closed) return;
    await new Promise<void>((resolve) => {
      worker.waiters.add(resolve);
    });
  }

  async prompt(): Promise<{ id: string } | null> {
    // ConversationService only accepts an initial prompt on CreateConversation.
    return null;
  }

  async promptSync(): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    return null;
  }

  async abort(_id: string): Promise<boolean> {
    // ConversationService does not expose an abort/cancel RPC.
    return false;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const worker of this.managed.values()) {
      clearWorkerTimers(worker);
      for (const resolve of worker.waiters) resolve();
      worker.waiters.clear();
    }
    this.managed.clear();
    for (const token of this.workerLaunchTokens.values()) {
      this.stateStore.clearWorkerLaunch(token);
    }
    this.workerLaunchTokens.clear();
    this.localChildSessions.clear();
  }

  private startPolling(worker: ManagedWorker): void {
    const scheduleNext = (): void => {
      if (this.closed || worker.outcome !== undefined) return;
      worker.timer = setTimeout(() => {
        void poll();
      }, this.pollIntervalMs);
      worker.timer.unref?.();
    };

    const poll = async (): Promise<void> => {
      if (this.closed || worker.outcome !== undefined) return;
      try {
        const conv = await this.client.getConversation(worker.conversationId);
        // Discard a response that landed after close/settlement.
        if (this.closed || worker.outcome !== undefined) return;
        worker.consecutiveErrors = 0;
        if (!conv) {
          this.settleWorker(worker, "failed", "Antigravity worker conversation no longer exists");
          return;
        }
        const runState = conv.state?.runState;
        if (runState === "RUN_STATE_RUNNING") {
          worker.sawRunning = true;
          worker.idlePollsBeforeRunning = 0;
          worker.unknownStatePolls = 0;
        } else if (runState === "RUN_STATE_IDLE") {
          worker.unknownStatePolls = 0;
          const updateChanged =
            conv.state?.updateTime !== undefined &&
            conv.state.updateTime !== worker.initialUpdateTime;
          // Without an observed RUNNING or update change, require a small
          // grace window so lagging IDLE responses cannot settle early.
          if (
            worker.sawRunning ||
            updateChanged ||
            ++worker.idlePollsBeforeRunning >= IDLE_POLLS_BEFORE_RUNNING
          ) {
            this.settleWorker(worker, "completed");
            return;
          }
        } else if (runState === "RUN_STATE_CANCELLING") {
          this.settleWorker(worker, "failed", "Antigravity worker conversation was cancelled");
          return;
        } else {
          worker.unknownStatePolls++;
          const threshold = Math.max(1, this.maxConsecutivePollErrors);
          if (worker.unknownStatePolls >= threshold) {
            const label =
              typeof runState === "string" && runState.trim().length > 0
                ? runState.trim()
                : "(missing)";
            this.settleWorker(
              worker,
              "failed",
              `Antigravity worker reported an unknown run state '${label}' for ` +
                `${worker.unknownStatePolls} consecutive polls`,
            );
            return;
          }
        }
      } catch (err) {
        if (this.closed || worker.outcome !== undefined) return;
        worker.consecutiveErrors++;
        const message = errorMessage(err);
        if (isFatalPollError(err) || worker.consecutiveErrors >= this.maxConsecutivePollErrors) {
          this.settleWorker(
            worker,
            "failed",
            `Antigravity worker status poll failed: ${message}`,
          );
          return;
        }
      }
      scheduleNext();
    };

    scheduleNext();
  }

  private settleWorker(
    worker: ManagedWorker,
    outcome: "completed" | "failed",
    failureReason?: string,
  ): void {
    if (worker.outcome !== undefined) return;
    worker.outcome = outcome;
    worker.failureReason = failureReason;
    worker.settledAt = Date.now();
    clearWorkerTimers(worker);
    for (const resolve of worker.waiters) resolve();
    worker.waiters.clear();
    if (!this.closed && this.managedRetentionMs >= 0) {
      worker.retentionTimer = setTimeout(() => {
        if (this.managed.get(worker.conversationId) === worker) {
          this.managed.delete(worker.conversationId);
          this.workerLaunchTokens.delete(worker.conversationId);
        }
      }, this.managedRetentionMs);
      worker.retentionTimer.unref?.();
    }
  }
}
