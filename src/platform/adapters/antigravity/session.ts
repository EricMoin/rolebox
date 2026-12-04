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
  type AntigravityConversation,
} from "./conversation-client.ts";
import { AntigravitySessionStateStore } from "./hooks/state.ts";
import { formatWorkerLaunchMarker } from "./hooks/handler.ts";
import { readAntigravityTranscript } from "./transcript.ts";
import { mapAntigravityModelTier } from "./installation/agents.ts";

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
}

interface ManagedWorker {
  conversationId: string;
  role: string;
  parentID?: string;
  sawRunning: boolean;
  initialUpdateTime?: string;
  idlePollsBeforeRunning: number;
  consecutiveErrors: number;
  outcome?: "completed" | "failed";
  failureReason?: string;
  waiters: Set<() => void>;
  timer?: ReturnType<typeof setInterval>;
}

function parseIsoMs(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}

function toSessionInfo(conv: AntigravityConversation, fallbackDirectory: string): SessionInfo {
  const created = parseIsoMs(conv.metadata?.createTime);
  const updated = parseIsoMs(conv.state?.updateTime) || created;
  const title =
    conv.annotations?.title?.trim() ||
    conv.state?.summary?.trim() ||
    conv.id;

  return {
    id: conv.id,
    ...(conv.metadata?.projectId ? { projectID: conv.metadata.projectId } : {}),
    directory: fallbackDirectory,
    ...(conv.metadata?.parentConversationId
      ? { parentID: conv.metadata.parentConversationId }
      : {}),
    title,
    version: "antigravity",
    time: { created, updated },
  };
}

export class AntigravitySessionAdapter implements ISessionClient {
  readonly client: AntigravityConversationClient;
  readonly stateStore: AntigravitySessionStateStore;
  private readonly directory: string;
  private readonly roles: readonly ResolvedRole[];
  private readonly appDataDirs?: readonly string[];
  private readonly pollIntervalMs: number;
  private readonly maxConsecutivePollErrors: number;
  private readonly managed = new Map<string, ManagedWorker>();
  private closed = false;

  constructor(options: AntigravitySessionOptions) {
    this.directory = options.directory;
    this.roles = options.roles;
    this.client = options.client ?? new AntigravityConversationClient({ env: options.env });
    this.stateStore = options.stateStore ?? new AntigravitySessionStateStore();
    this.appDataDirs = options.appDataDirs;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.maxConsecutivePollErrors = options.maxConsecutivePollErrors ?? 10;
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

  async list(directory?: string): Promise<SessionInfo[]> {
    if (!this.client.configured) return [];
    try {
      const response = await this.client.listConversations({
        pageSize: 50,
        ...(this.client.defaultProjectId ? { projectId: this.client.defaultProjectId } : {}),
      });
      const dir = directory ?? this.directory;
      return response.conversations.map((conv) => toSessionInfo(conv, dir));
    } catch {
      return [];
    }
  }

  async get(id: string, directory?: string): Promise<SessionInfo | null> {
    if (!this.client.configured) return null;
    try {
      const conv = await this.client.getConversation(id);
      if (!conv) return null;
      return toSessionInfo(conv, directory ?? this.directory);
    } catch {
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
    if (!this.client.configured) return [];
    try {
      const response = await this.client.listConversations({
        pageSize: 50,
        parentConversationId: id,
      });
      const dir = directory ?? this.directory;
      return response.conversations.map((conv) => toSessionInfo(conv, dir));
    } catch {
      return [];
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
    } catch {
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
    } catch {
      return "unknown";
    }
  }

  async create(options: {
    directory: string;
    agent?: string;
    agentPreset?: string;
    parentID?: string;
  }): Promise<SessionInfo | null> {
    if (!this.client.configured) return null;
    const role = options.agent ? findGraphWorkerRole(this.roles, options.agent) : undefined;
    const model = role ? mapAntigravityModelTier(role.id, role.config.model, []) : undefined;
    const conv = await this.client.createConversation({
      title: options.agent ? `rolebox: ${options.agent}` : "rolebox",
      tags: ["rolebox", ...(options.agent ? [`role:${options.agent}`] : [])],
      ...(model && model !== "inherit" ? { model } : {}),
    });
    if (options.agent) {
      this.stateStore.update(conv.id, {
        activeRoleId: options.agent,
        injectedRoleId: null,
        workspaceDir: options.directory,
      });
    }
    return toSessionInfo(conv, options.directory);
  }

  /**
   * Create a worker conversation and submit its initial prompt in one
   * `ConversationService/CreateConversation` call (Antigravity's documented
   * launch API). Begins polling `GetConversation` until the worker reaches
   * `RUN_STATE_IDLE`.
   */
  async createWorkerConversation(options: {
    directory: string;
    agent: string;
    parentID?: string;
    promptText: string;
    title?: string;
  }): Promise<SessionInfo> {
    const role = findGraphWorkerRole(this.roles, options.agent);
    const model = role ? mapAntigravityModelTier(role.id, role.config.model, []) : undefined;

    // Register a one-shot launch token before CreateConversation so SessionStart
    // recognizes this worker even if it fires before CreateConversation returns.
    const launchToken = this.stateStore.registerWorkerLaunch(options.agent, options.directory);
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

    this.stateStore.update(conv.id, {
      activeRoleId: options.agent,
      // Prompt is embedded in the initial delivery so SessionStart / PreInvocation do not duplicate it.
      injectedRoleId: options.agent,
      isWorker: true,
      workspaceDir: options.directory,
    });
    this.stateStore.clearWorkerLaunch(launchToken);

    const worker: ManagedWorker = {
      conversationId: conv.id,
      role: options.agent,
      parentID: options.parentID,
      sawRunning: conv.state?.runState === "RUN_STATE_RUNNING",
      initialUpdateTime: conv.state?.updateTime,
      idlePollsBeforeRunning: 0,
      consecutiveErrors: 0,
      waiters: new Set(),
    };
    this.managed.set(conv.id, worker);
    this.startPolling(worker);

    return toSessionInfo(conv, options.directory);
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
      if (worker.timer) clearInterval(worker.timer);
      for (const resolve of worker.waiters) resolve();
      worker.waiters.clear();
    }
  }

  private startPolling(worker: ManagedWorker): void {
    const poll = async () => {
      if (this.closed || worker.outcome !== undefined) {
        if (worker.timer) clearInterval(worker.timer);
        return;
      }
      try {
        const conv = await this.client.getConversation(worker.conversationId);
        worker.consecutiveErrors = 0;
        if (!conv) {
          this.settleWorker(worker, "failed", "Antigravity worker conversation no longer exists");
          return;
        }
        const runState = conv.state?.runState;
        if (runState === "RUN_STATE_RUNNING") {
          worker.sawRunning = true;
          worker.idlePollsBeforeRunning = 0;
        } else if (runState === "RUN_STATE_IDLE") {
          const updateChanged =
            conv.state?.updateTime !== undefined &&
            conv.state.updateTime !== worker.initialUpdateTime;
          if (worker.sawRunning || updateChanged || ++worker.idlePollsBeforeRunning >= 2) {
            this.settleWorker(worker, "completed");
          }
        } else if (runState === "RUN_STATE_CANCELLING") {
          this.settleWorker(worker, "failed", "Antigravity worker conversation was cancelled");
        }
      } catch (err) {
        worker.consecutiveErrors++;
        const message = err instanceof Error ? err.message : String(err);
        const isFatalHttp = /HTTP (401|403|404)\b/.test(message);
        if (isFatalHttp || worker.consecutiveErrors >= this.maxConsecutivePollErrors) {
          this.settleWorker(
            worker,
            "failed",
            `Antigravity worker status poll failed: ${message}`,
          );
        }
      }
    };

    worker.timer = setInterval(() => {
      void poll();
    }, this.pollIntervalMs);
    worker.timer.unref();
  }

  private settleWorker(
    worker: ManagedWorker,
    outcome: "completed" | "failed",
    failureReason?: string,
  ): void {
    if (worker.outcome !== undefined) return;
    worker.outcome = outcome;
    worker.failureReason = failureReason;
    if (worker.timer) {
      clearInterval(worker.timer);
      worker.timer = undefined;
    }
    for (const resolve of worker.waiters) resolve();
    worker.waiters.clear();
  }
}
