/**
 * Antigravity declared-graph execution host (`graph_*` tools).
 *
 * Wires rolebox's shared `GraphApplication` (v2 outcome engine) and `GraphWait`
 * onto Antigravity in two modes:
 *   1. **ConversationService mode** (when `ANTIGRAVITY_LS_ADDRESS` and
 *      `ANTIGRAVITY_CSRF_TOKEN` are present): workers launch directly via
 *      `ConversationService/CreateConversation` and completion is watched over
 *      `GetConversation`.
 *   2. **Host-driven subagent mode** (default in Antigravity plugins, where
 *      dynamic LS credentials are not injected into stdio MCP servers):
 *      `graph_declare`, `graph_status`, `graph_control`, and `graph_wait`
 *      surface ready attempts as `pending_subagent_dispatches` carrying exact
 *      `define_subagent` (for private nested child roles) and `invoke_subagent`
 *      arguments. Antigravity's `SessionStart`/`PreInvocation`/`PreToolUse`
 *      hooks consume each one-shot launch token to bind the worker's
 *      host-trusted `conversationId`, `PostToolUse` tracks `invoke_subagent`
 *      launch, and `Stop` records worker termination for natural/failed runs.
 */

import type { ResolvedRole, ResolvedSubAgent } from "../../../../types.ts";
import type { CanonicalToolDef } from "../../../types.ts";
import { GraphApplication } from "../../../../graph/application/graph-application.ts";
import { GraphWait } from "../../../../graph/application/graph-wait.ts";
import { createGraphWaitTool } from "../../../../graph/tools/wait.ts";
import { readGraphView, type GraphView } from "../../../../graph/query/graph-query.ts";
import { graphSnapshot } from "../../../../graph/query/render.ts";
import {
  buildAttemptDeliveryPrompt,
  type DeliveredInputView,
  type HostDispatchDelivery,
} from "../../../../graph/host/index.ts";
import type {
  HostExecutionObservation,
  OutcomeHost,
} from "../../../../graph/host/outcome-host.ts";
import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
  OutcomeExecutionQuery,
} from "../../../../graph/outcome/dispatch-effects.ts";
import {
  buildGraphWorkerToolGrantBlock,
  findGraphWorkerRole,
} from "../../../../prompt/graph-worker.ts";
import { GraphStore } from "../../../../graph/store/graph-store.ts";
import { decodeStoredDefinition } from "../../../../graph/persistence/declared-record.ts";
import { applyGraphControl } from "../../../../graph/control/application.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { AntigravitySessionAdapter } from "../session.ts";
import {
  antigravityAgentName,
  mapAntigravityModelTier,
} from "../installation/agents.ts";
import { antigravityConfigToolAllowed } from "../tool-policy.ts";
import { formatWorkerLaunchMarker } from "../hooks/handler.ts";

export type AntigravitySubagentModel = "inherit" | "flash_lite" | "flash" | "pro";

export interface AntigravityDefineSubagentSpec {
  readonly Name: string;
  readonly Description: string;
  readonly SystemPrompt: string;
  readonly EnableMCPTools: true;
  readonly EnableWriteTools: boolean;
  readonly EnableSubagentTools: boolean;
}

export interface AntigravityInvokeSubagentSpec {
  readonly TypeName: string;
  readonly Role: string;
  readonly Model: AntigravitySubagentModel;
  readonly Prompt: string;
}

export interface AntigravitySubagentDispatch {
  readonly graph_id: string;
  readonly node_id: string;
  readonly attempt_id: string;
  readonly agent: string;
  readonly role_name: string;
  readonly model: AntigravitySubagentModel;
  readonly launch_token: string;
  /**
   * Present for private nested roles that are not exported as global
   * `rolebox--<role>` agents. Call `define_subagent` once in this conversation
   * with these arguments before calling `invoke_subagent`.
   */
  readonly define_subagent?: AntigravityDefineSubagentSpec;
  /** Exact arguments to pass to Antigravity's native `invoke_subagent` tool. */
  readonly invoke_subagent: AntigravityInvokeSubagentSpec;
}

export interface AntigravityUnrecoverableDispatch {
  readonly graph_id: string;
  readonly node_id: string;
  readonly attempt_id: string;
  readonly reason: string;
}

export interface AntigravityGraphHostOptions {
  directory: string;
  storeRoot: string;
  roles: readonly ResolvedRole[];
  sessions: AntigravitySessionAdapter;
  env?: Readonly<Record<string, string | undefined>>;
  /** Poll interval in ms while syncing host-driven hook state during `graph_wait` (default 250). */
  pollIntervalMs?: number;
  /** Launch token TTL in ms for host-driven subagents (default 30 minutes). */
  launchTtlMs?: number;
}

type HostDrivenEntryState =
  | "pending_launch"
  | "dispatched"
  | "confirmed"
  | "settled"
  | "expired"
  | "superseded";

interface HostDrivenAttemptEntry {
  readonly request: OutcomeDispatchRequest;
  readonly effect: OutcomeDispatchEffectKey;
  readonly parentID?: string;
  readonly launchToken: string;
  readonly expiresAt: number;
  readonly dispatch: AntigravitySubagentDispatch;
  state: HostDrivenEntryState;
  confirmedConversationId?: string;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_HOST_DRIVEN_LAUNCH_TTL_MS = 30 * 60_000;
const HOST_DRIVEN_NEXT_ACTION =
  "Launch each entry in pending_subagent_dispatches using Antigravity's native define_subagent " +
  "(when define_subagent is present and not yet defined in this conversation) and invoke_subagent " +
  "tools. Workers settle outcomes via graph_submit_outcome. After workers report back, call " +
  "graph_wait or graph_status to pick up downstream dispatches or final results.";

function isRunActive(phase: string | undefined): boolean {
  return phase === "executing" || phase === "ready";
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function attemptKey(graphId: string, attemptId: string): string {
  return `${graphId}\0${attemptId}`;
}

function formatSubagentRoleTitle(role: ResolvedRole | ResolvedSubAgent, nodeId: string): string {
  const base = (role.config.name || role.id || nodeId).trim().replace(/\s+/g, " ");
  const words = base.split(" ").filter(Boolean);
  if (words.length >= 2 && words.length <= 5) return base;
  if (words.length > 5) return words.slice(0, 5).join(" ");
  return `${base || nodeId} Worker`;
}

function buildPrivateWorkerSystemPrompt(role: ResolvedSubAgent): string {
  const sections = [
    role.prompt,
    "## Rolebox Graph Worker",
    `Your canonical rolebox agent ID is ${JSON.stringify(role.id)}.`,
    "Follow the attempt instructions in your prompt and call `graph_submit_outcome` to settle your declared outcome.",
  ];
  if (role.skills.length > 0) {
    sections.push(
      "Role skills available via `load_role_skill`:",
      ...role.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    );
  }
  return sections.filter(Boolean).join("\n\n");
}

function roleAllowsWriteTools(role: ResolvedRole | ResolvedSubAgent): boolean {
  return (
    antigravityConfigToolAllowed(role.config, "edit_file") ||
    antigravityConfigToolAllowed(role.config, "write_file") ||
    antigravityConfigToolAllowed(role.config, "run_command")
  );
}

function resolveGraphIdArg(input: Record<string, unknown>): string | undefined {
  if (typeof input.graph_id === "string" && input.graph_id.trim().length > 0) {
    return input.graph_id.trim();
  }
  const decl = input.declaration;
  if (typeof decl === "string") {
    try {
      const parsed = asRecord(JSON.parse(decl));
      const id = parsed?.id ?? parsed?.name;
      return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
    } catch {
      return undefined;
    }
  }
  const record = asRecord(decl);
  const id = record?.id ?? record?.name;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined;
}

export class AntigravityGraphHost {
  readonly application: GraphApplication;
  readonly host: OutcomeHost;
  private closed = false;
  private readonly waits: GraphWait;
  private readonly pollIntervalMs: number;
  private readonly launchTtlMs: number;
  private readonly deadlines = new Set<ReturnType<typeof setTimeout>>();
  private readonly hostDrivenEntries = new Map<string, HostDrivenAttemptEntry>();
  private readonly hostDrivenObservations = new Map<string, HostExecutionObservation>();
  private readonly dispatchListeners = new Map<string, Set<() => void>>();
  private readonly log = createSubLogger("antigravity-graph");

  constructor(private readonly options: AntigravityGraphHostOptions) {
    this.pollIntervalMs = options.pollIntervalMs ?? 250;
    this.launchTtlMs = options.launchTtlMs ?? DEFAULT_HOST_DRIVEN_LAUNCH_TTL_MS;

    // Best-effort GC of stale launch/confirmation/terminal files left by prior processes.
    options.sessions.stateStore.pruneStaleWorkerFiles();

    const query: OutcomeExecutionQuery = {
      lookup(probe) {
        const confirmed = options.sessions.stateStore.readConfirmedWorker(
          probe.effect.graphId,
          probe.effect.attemptId,
        );
        if (confirmed) {
          return {
            kind: "created",
            execution: { executionId: confirmed.conversationId },
          };
        }
        return {
          kind: "unknown",
          reason: "Antigravity subagent worker has not been confirmed by a child lifecycle hook yet",
        };
      },
    };

    const deliver: HostDispatchDelivery = (request, effect, invocation, inputView) => {
      if (this.closed) throw new Error("Antigravity graph host closed");
      if (request.toolPresentation && request.toolPresentation.mode !== "native") {
        throw new Error("Antigravity graph workers currently support native tool presentation only");
      }
      if (!request.agent || !findGraphWorkerRole(options.roles, request.agent)) {
        throw new Error("The graph worker role is not installed");
      }

      if (!this.useConversationService) {
        this.enqueueHostDrivenDispatch(request, effect, invocation?.sessionId, inputView);
        return;
      }

      const timeout = this.timeoutOf(request);
      let expired = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeout !== undefined && timeout > 0) {
        timer = this.armDeadline(timeout, () => {
          expired = true;
          void this.expire(request, invocation?.sessionId).catch(() =>
            this.log.warn("Antigravity graph timeout could not be recorded"),
          );
        });
      }

      void this.start(request, effect, invocation?.sessionId, inputView, () => expired).finally(() => {
        if (timer) {
          clearTimeout(timer);
          this.deadlines.delete(timer);
        }
      });
    };

    this.application = GraphApplication.open({
      workspaceDir: options.directory,
      storeRoot: options.storeRoot,
      env: options.env ?? process.env,
      deliver,
      query,
      declareInvocationIdentity: false,
      workerSessionOf: (execution) => execution.executionId,
      workerTaskToolsOf: () => [
        "load_role_skill",
        "load_reference",
        "reference_search",
        "asset_search",
        "asset_inspect",
        "asset_validate",
      ],
      observeExecution: (execution) => this.observe(execution.executionId),
      watchCompletion: (entry, onEnded) => {
        if (this.hostDrivenObservations.has(entry.executionId)) {
          return "unsupported";
        }
        if (this.observe(entry.executionId).kind === "unknown") return "unsupported";
        void options.sessions
          .wait(entry.executionId)
          .then(() => {
            if (!this.closed) onEnded();
          })
          .catch(() => {});
        return "watching";
      },
      cancelExecution: {
        cancel: async () => ({
          kind: "unsupported",
          reason: this.useConversationService
            ? "Antigravity ConversationService does not expose a conversation abort RPC"
            : "Antigravity host-driven subagents are cancelled via native manage_subagents",
        }),
      },
    });

    this.host = this.application.host;
    this.waits = new GraphWait(options.storeRoot);
  }

  /** Whether ConversationService LS credentials are configured in the environment. */
  get useConversationService(): boolean {
    return this.options.sessions.client.configured;
  }

  createTools(): Record<string, CanonicalToolDef> {
    const agentOf = (id?: string) => this.options.sessions.agentOf(id);
    const baseWaitTool = createGraphWaitTool(this.waits);
    const tools: Record<string, CanonicalToolDef> = {
      ...this.application.createTools(agentOf),
      ...this.host.bindTools({ graph_wait: baseWaitTool }, agentOf),
    };

    return Object.fromEntries(
      Object.entries(tools).map(([name, tool]) => [
        name,
        {
          ...tool,
          execute: async (input, context) => {
            if (name === "graph_declare") {
              this.validateTargets(input.declaration, context.agent);
            }

            const targetGraphId = resolveGraphIdArg(input);

            // Sync hook-confirmed worker executions, launch TTL expiry, retry
            // supersession, and Stop events before running any graph operation.
            if (!this.useConversationService) {
              await this.syncHostDrivenWorkers(targetGraphId);
            }

            if (name === "graph_wait" && !this.useConversationService) {
              const waitArgs = input as {
                graph_id?: string;
                run_id?: string;
                timeout_ms?: number;
                include_output?: boolean;
              };
              if (
                typeof waitArgs.graph_id === "string" &&
                this.isDeclaringSession(waitArgs.graph_id, context.sessionID)
              ) {
                return this.executeHostDrivenWait(
                  {
                    graph_id: waitArgs.graph_id,
                    run_id: waitArgs.run_id,
                    timeout_ms: waitArgs.timeout_ms,
                    include_output: waitArgs.include_output,
                  },
                  context,
                );
              }
            }

            const result = await tool.execute(input, context);

            if (!this.useConversationService) {
              if (name === "graph_submit_outcome") {
                this.evictSettledSubmittedAttempt(input, result);
              }
              const resolvedGraphId = this.extractGraphId(name, input, result) ?? targetGraphId;
              await this.syncHostDrivenWorkers(resolvedGraphId);
              if (
                resolvedGraphId &&
                (name === "graph_declare" || name === "graph_status" || name === "graph_control")
              ) {
                return this.augmentWithHostDispatches(name, resolvedGraphId, context.sessionID, result);
              }
            }

            return result;
          },
        } satisfies CanonicalToolDef,
      ]),
    );
  }

  /**
   * Synchronize hook-written worker confirmations, launch token state transitions,
   * retry supersession, post-restart durable confirmations/terminals, and `Stop`
   * terminal states into `OutcomeHost`. Never throws on per-entry errors.
   */
  async syncHostDrivenWorkers(targetGraphId?: string): Promise<void> {
    if (this.closed) return;
    const stateStore = this.options.sessions.stateStore;
    const now = Date.now();
    const viewCache = new Map<string, GraphView | null>();

    const getView = (graphId: string): GraphView | null => {
      if (viewCache.has(graphId)) return viewCache.get(graphId)!;
      const store = GraphStore.openFile(this.options.storeRoot);
      try {
        const view = readGraphView(store, graphId);
        viewCache.set(graphId, view);
        return view;
      } catch {
        viewCache.set(graphId, null);
        return null;
      } finally {
        store.close();
      }
    };

    // 1. Reconcile every in-memory host-driven entry against ledger + hooks.
    for (const [key, entry] of [...this.hostDrivenEntries.entries()]) {
      if (this.closed) return;
      try {
        const { graphId, nodeId, attemptId } = entry.request;
        const view = getView(graphId);
        const currentRun = view?.current;
        const currentNode = currentRun?.nodes.find((n) => n.nodeId === nodeId);
        const stopped = this.stopped(entry.request);

        // Evict entries that were superseded by retry/loop or already settled/stopped.
        if (
          stopped ||
          !currentRun ||
          !isRunActive(currentRun.phase) ||
          !currentNode ||
          currentNode.attemptId !== attemptId ||
          currentNode.status === "settled" ||
          currentNode.settledAt !== undefined
        ) {
          const isSettled = currentNode?.status === "settled" || currentNode?.settledAt !== undefined;
          this.evictHostDrivenEntry(key, entry, isSettled ? "settled" : "superseded", {
            clearConfirmed: true,
          });
          continue;
        }

        // Check confirmation from child lifecycle hooks (SessionStart / PreInvocation / PreToolUse).
        if (entry.state === "pending_launch" || entry.state === "dispatched") {
          const confirmed = stateStore.readConfirmedWorker(graphId, attemptId);
          if (confirmed) {
            if (this.host.confirmExecution(entry.effect, { executionId: confirmed.conversationId })) {
              entry.state = "confirmed";
              entry.confirmedConversationId = confirmed.conversationId;
              this.hostDrivenObservations.set(confirmed.conversationId, { kind: "running" });
            }
          } else {
            // Check launch token state monotonically (dispatched never reverts to pending_launch).
            const launchState = stateStore.inspectWorkerLaunch(entry.launchToken, now);
            if (launchState.kind === "dispatched") {
              entry.state = "dispatched";
            } else if (launchState.kind === "expired" || now > entry.expiresAt) {
              const wasDispatched =
                entry.state === "dispatched" ||
                (launchState.kind === "expired" && launchState.wasDispatched);
              const reason = wasDispatched
                ? `Antigravity subagent for attempt ${attemptId} did not confirm before launch token TTL expired.`
                : `Antigravity subagent launch token for attempt ${attemptId} expired before worker launch.`;
              this.evictHostDrivenEntry(key, entry, "expired", { clearConfirmed: true });
              await this.expire(entry.request, entry.parentID, reason);
              continue;
            }
          }
        }

        // Check final Stop terminal state for confirmed workers.
        if (entry.state === "confirmed" && entry.confirmedConversationId) {
          const terminal = stateStore.readWorkerTerminal(graphId, attemptId);
          if (terminal) {
            const execId = entry.confirmedConversationId;
            stateStore.clearWorkerTerminal(graphId, attemptId);
            this.hostDrivenObservations.set(
              execId,
              terminal.outcome === "failed"
                ? {
                    kind: "failed",
                    reason: terminal.reason ?? "Antigravity subagent worker stopped with an error",
                  }
                : { kind: "completed" },
            );
            const observation = this.host.recordExecutionObservation(graphId, attemptId);
            if (observation.kind === "failed") {
              await this.host.failObservedExecution(graphId, nodeId, attemptId);
            } else if (observation.kind === "completed") {
              await this.host.complete(graphId, attemptId);
            }
            this.evictHostDrivenEntry(key, entry, "settled", { clearConfirmed: true });
          }
        }
      } catch (err) {
        this.log.warn(
          `Antigravity host-driven worker sync failed for ${entry.request.graphId}/${entry.request.attemptId}: ${formatError(err).message}`,
        );
      }
    }

    // 2. Post-restart durable sync: recover confirmed workers & their Stop
    //    records even when `hostDrivenEntries` was cleared by an MCP restart.
    if (targetGraphId) {
      const view = getView(targetGraphId);
      const currentRun = view?.current;
      if (currentRun && isRunActive(currentRun.phase)) {
        for (const attempt of currentRun.attempts) {
          if (this.closed) return;
          if (attempt.accepted) continue;
          const node = currentRun.nodes.find((n) => n.nodeId === attempt.nodeId);
          if (!node || node.attemptId !== attempt.attemptId || node.status === "settled") continue;
          if (this.hostDrivenEntries.has(attemptKey(targetGraphId, attempt.attemptId))) continue;

          try {
            const confirmed = stateStore.readConfirmedWorker(targetGraphId, attempt.attemptId);
            if (!confirmed) continue;

            // Do not call `host.confirmExecution` from a restarted process that
            // does not hold the original creating claim; `OutcomeExecutionQuery`
            // (`query.lookup`) already supplies the host-confirmed execution ID.
            const terminal = stateStore.readWorkerTerminal(targetGraphId, attempt.attemptId);
            if (terminal) {
              stateStore.clearWorkerTerminal(targetGraphId, attempt.attemptId);
              this.hostDrivenObservations.set(
                confirmed.conversationId,
                terminal.outcome === "failed"
                  ? {
                      kind: "failed",
                      reason: terminal.reason ?? "Antigravity subagent worker stopped with an error",
                    }
                  : { kind: "completed" },
              );
              const observation = this.host.recordExecutionObservation(targetGraphId, attempt.attemptId);
              if (observation.kind === "failed") {
                await this.host.failObservedExecution(targetGraphId, attempt.nodeId, attempt.attemptId);
              } else if (observation.kind === "completed") {
                await this.host.complete(targetGraphId, attempt.attemptId);
              }
              this.hostDrivenObservations.delete(confirmed.conversationId);
              stateStore.clearConfirmedWorker(targetGraphId, attempt.attemptId);
            }
          } catch (err) {
            this.log.warn(
              `Antigravity post-restart worker sync failed for ${targetGraphId}/${attempt.attemptId}: ${formatError(err).message}`,
            );
          }
        }
      }
    }
  }

  /**
   * Return unlaunched host-driven subagent dispatches for `graphId`, scoped
   * strictly to the graph's declaring session and current active run/attempts
   * so worker credentials are never exposed to unrelated conversations and
   * superseded or expired attempts are never re-surfaced.
   */
  pendingDispatchesFor(
    graphId: string,
    sessionId: string,
    opts: { excludeDispatched?: boolean } = {},
  ): AntigravitySubagentDispatch[] {
    if (!graphId || !sessionId) return [];
    if (!this.isDeclaringSession(graphId, sessionId)) return [];

    const now = Date.now();
    const stateStore = this.options.sessions.stateStore;
    const activeAttemptIds = this.activeCurrentAttemptIds(graphId);
    const result: AntigravitySubagentDispatch[] = [];

    for (const [key, entry] of [...this.hostDrivenEntries.entries()]) {
      if (entry.request.graphId !== graphId) continue;
      if (entry.state !== "pending_launch" && entry.state !== "dispatched") continue;
      if (!activeAttemptIds.has(entry.request.attemptId) || this.stopped(entry.request)) {
        this.evictHostDrivenEntry(key, entry, "superseded", { clearConfirmed: false });
        continue;
      }

      const launchState = stateStore.inspectWorkerLaunch(entry.launchToken, now);
      if (launchState.kind === "dispatched") {
        entry.state = "dispatched";
      } else if (launchState.kind === "expired" || now > entry.expiresAt) {
        entry.state = "expired";
        continue;
      }

      if (opts.excludeDispatched && entry.state === "dispatched") {
        continue;
      }
      result.push(entry.dispatch);
    }
    return result;
  }

  /**
   * Detect active current-run attempts whose in-memory dispatch payload was
   * lost across an MCP server restart before any worker confirmed execution.
   */
  unrecoverableDispatchesFor(graphId: string): AntigravityUnrecoverableDispatch[] {
    if (this.useConversationService) return [];
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const view = readGraphView(store, graphId);
      const currentRun = view.current;
      if (!currentRun || !isRunActive(currentRun.phase)) return [];
      const lost: AntigravityUnrecoverableDispatch[] = [];
      for (const attempt of currentRun.attempts) {
        if (attempt.accepted) continue;
        const node = currentRun.nodes.find((n) => n.nodeId === attempt.nodeId);
        if (!node || node.attemptId !== attempt.attemptId || node.status === "settled") continue;
        if (store.readStoppingDecision(graphId, attempt.attemptId) !== undefined) continue;
        if (this.hostDrivenEntries.has(attemptKey(graphId, attempt.attemptId))) continue;
        if (attempt.execution?.state === "created") continue;
        if (this.options.sessions.stateStore.readConfirmedWorker(graphId, attempt.attemptId)) continue;
        lost.push({
          graph_id: graphId,
          node_id: attempt.nodeId,
          attempt_id: attempt.attemptId,
          reason:
            `Host-driven subagent dispatch for attempt '${attempt.attemptId}' (node '${attempt.nodeId}') ` +
            "was lost across an MCP server restart before any worker confirmed execution. " +
            "Use graph_control (retry) or declare a new graph to recover.",
        });
      }
      return lost;
    } catch {
      return [];
    } finally {
      store.close();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const deadline of this.deadlines) clearTimeout(deadline);
    this.deadlines.clear();
    for (const entry of this.hostDrivenEntries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    this.hostDrivenEntries.clear();
    this.hostDrivenObservations.clear();
    for (const listeners of this.dispatchListeners.values()) {
      for (const listener of listeners) listener();
    }
    this.dispatchListeners.clear();
    this.waits.close();
    this.application.close();
  }

  private evictHostDrivenEntry(
    key: string,
    entry: HostDrivenAttemptEntry,
    nextState: "settled" | "expired" | "superseded",
    opts: { clearConfirmed: boolean },
  ): void {
    entry.state = nextState;
    if (entry.timer) {
      clearTimeout(entry.timer);
      this.deadlines.delete(entry.timer);
      entry.timer = undefined;
    }
    const stateStore = this.options.sessions.stateStore;
    stateStore.clearWorkerLaunch(entry.launchToken);
    stateStore.clearWorkerTerminal(entry.request.graphId, entry.request.attemptId);
    if (opts.clearConfirmed) {
      stateStore.clearConfirmedWorker(entry.request.graphId, entry.request.attemptId);
    }
    if (entry.confirmedConversationId) {
      this.hostDrivenObservations.delete(entry.confirmedConversationId);
    }
    this.hostDrivenEntries.delete(key);
  }

  private activeCurrentAttemptIds(graphId: string): Set<string> {
    const ids = new Set<string>();
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const view = readGraphView(store, graphId);
      const currentRun = view.current;
      if (!currentRun || !isRunActive(currentRun.phase)) return ids;
      for (const node of currentRun.nodes) {
        if (node.attemptId && node.status !== "settled" && node.settledAt === undefined) {
          ids.add(node.attemptId);
        }
      }
      return ids;
    } catch {
      return ids;
    } finally {
      store.close();
    }
  }

  private armDeadline(timeoutMs: number, onExpire: () => void): ReturnType<typeof setTimeout> {
    const deadline = Date.now() + timeoutMs;
    let timer!: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(() => {
        this.deadlines.delete(timer);
        if (this.closed) return;
        if (Date.now() < deadline) {
          arm();
          return;
        }
        onExpire();
      }, Math.min(Math.max(0, deadline - Date.now()), 2_147_483_647));
      timer.unref();
      this.deadlines.add(timer);
    };
    arm();
    return timer;
  }

  private enqueueHostDrivenDispatch(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    parentID: string | undefined,
    inputView: DeliveredInputView | undefined,
  ): void {
    const role = request.agent ? findGraphWorkerRole(this.options.roles, request.agent) : undefined;
    if (!role) throw new Error("The graph worker role is not installed");

    // Evict any earlier unconfirmed/superseded entries for the same (graphId, nodeId)
    // before registering the new attempt (e.g. after graph_control retry).
    for (const [existingKey, existing] of [...this.hostDrivenEntries.entries()]) {
      if (
        existing.request.graphId === request.graphId &&
        existing.request.nodeId === request.nodeId &&
        existing.request.attemptId !== request.attemptId
      ) {
        this.evictHostDrivenEntry(existingKey, existing, "superseded", { clearConfirmed: true });
      }
    }

    const effectiveWorkspaceDir =
      (parentID ? this.options.sessions.stateStore.read(parentID)?.workspaceDir : undefined) ??
      this.options.directory;

    const now = Date.now();
    const launchToken = this.options.sessions.stateStore.registerWorkerLaunch(
      role.id,
      effectiveWorkspaceDir,
      this.launchTtlMs,
      now,
      {
        graphId: request.graphId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        effectId: effect.effectId,
      },
    );

    const isPrivateChild = "parentId" in role;
    const nativeName = antigravityAgentName(role.id);
    const model = (mapAntigravityModelTier(role.id, role.config.model, []) ??
      "inherit") as AntigravitySubagentModel;

    const promptParts = [
      formatWorkerLaunchMarker(launchToken),
      buildAttemptDeliveryPrompt(request, inputView),
      buildGraphWorkerToolGrantBlock(request.declaredTools, request.toolPresentation),
      "Use native Antigravity tools for file and shell operations and call `graph_submit_outcome` to settle your explicit attempt outcome.",
    ].filter(Boolean);

    const defineSubagent: AntigravityDefineSubagentSpec | undefined = isPrivateChild
      ? {
          Name: nativeName,
          Description: role.config.description.trim() || `Rolebox graph worker ${role.id}`,
          SystemPrompt: buildPrivateWorkerSystemPrompt(role),
          EnableMCPTools: true,
          EnableWriteTools: roleAllowsWriteTools(role),
          EnableSubagentTools: false,
        }
      : undefined;

    const dispatch: AntigravitySubagentDispatch = {
      graph_id: request.graphId,
      node_id: request.nodeId,
      attempt_id: request.attemptId,
      agent: role.id,
      role_name: role.config.name || role.id,
      model,
      launch_token: launchToken,
      ...(defineSubagent ? { define_subagent: defineSubagent } : {}),
      invoke_subagent: {
        TypeName: nativeName,
        Role: formatSubagentRoleTitle(role, request.nodeId),
        Model: model,
        Prompt: promptParts.join("\n\n"),
      },
    };

    const entryKey = attemptKey(request.graphId, request.attemptId);
    const entry: HostDrivenAttemptEntry = {
      request,
      effect,
      parentID,
      launchToken,
      expiresAt: now + this.launchTtlMs,
      dispatch,
      state: "pending_launch",
    };

    const timeout = this.timeoutOf(request);
    if (timeout !== undefined && timeout > 0) {
      entry.timer = this.armDeadline(timeout, () => {
        this.evictHostDrivenEntry(entryKey, entry, "expired", { clearConfirmed: false });
        void this.expire(request, parentID).catch(() =>
          this.log.warn("Antigravity graph timeout could not be recorded"),
        );
      });
    }

    this.hostDrivenEntries.set(entryKey, entry);
    this.notifyDispatchListeners(request.graphId);
  }

  private notifyDispatchListeners(graphId: string): void {
    const listeners = this.dispatchListeners.get(graphId);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  private subscribeDispatches(graphId: string, listener: () => void): () => void {
    let listeners = this.dispatchListeners.get(graphId);
    if (!listeners) {
      listeners = new Set();
      this.dispatchListeners.set(graphId, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (listeners && listeners.size === 0) {
        this.dispatchListeners.delete(graphId);
      }
    };
  }

  private isDeclaringSession(graphId: string, sessionId: string): boolean {
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const origin = store.readInvocationOrigin(graphId);
      if (origin?.sessionId) {
        return origin.sessionId === sessionId;
      }
    } finally {
      store.close();
    }
    for (const entry of this.hostDrivenEntries.values()) {
      if (entry.request.graphId === graphId && entry.parentID) {
        return entry.parentID === sessionId;
      }
    }
    return false;
  }

  private buildHostDrivenWaitEnvelope(
    args: { graph_id: string; run_id?: string; include_output?: boolean },
    sessionId: string,
    payload: {
      status: "dispatch_required" | "attention";
      reason: string;
      pending_subagent_dispatches?: AntigravitySubagentDispatch[];
      unrecoverable_dispatches?: AntigravityUnrecoverableDispatch[];
    },
  ): string {
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      if (store.readInvocationOrigin(args.graph_id)?.sessionId !== sessionId) {
        throw new Error("Unknown graph in this session");
      }
      const graph = readGraphView(store, args.graph_id);
      const runId = args.run_id ?? graph.current?.runId;
      const run = graph.runs.find((item) => item.runId === runId);
      if (!run) throw new Error("Unknown graph run to wait for");
      return JSON.stringify(
        {
          graph_id: args.graph_id,
          run_id: run.runId,
          status: payload.status,
          reason: payload.reason,
          execution_mode: "antigravity_subagent",
          ...(payload.pending_subagent_dispatches
            ? { pending_subagent_dispatches: payload.pending_subagent_dispatches }
            : {}),
          ...(payload.unrecoverable_dispatches
            ? { unrecoverable_dispatches: payload.unrecoverable_dispatches }
            : {}),
          notices: [],
          graph: graphSnapshot(graph, {
            run_id: run.runId,
            include_output: args.include_output ?? true,
          }),
        },
        null,
        2,
      );
    } finally {
      store.close();
    }
  }

  private async executeHostDrivenWait(
    args: {
      graph_id: string;
      run_id?: string;
      timeout_ms?: number;
      include_output?: boolean;
    },
    context: { sessionID: string; abort: AbortSignal },
  ): Promise<string> {
    await this.syncHostDrivenWorkers(args.graph_id);

    const initialPending = this.pendingDispatchesFor(args.graph_id, context.sessionID, {
      excludeDispatched: true,
    });
    if (initialPending.length > 0) {
      return this.buildHostDrivenWaitEnvelope(args, context.sessionID, {
        status: "dispatch_required",
        reason:
          "Launch the ready Antigravity subagent worker(s) listed in pending_subagent_dispatches " +
          "via define_subagent (if present) and invoke_subagent, then wait for them to finish or call graph_wait again.",
        pending_subagent_dispatches: initialPending,
      });
    }

    const initialLost = this.unrecoverableDispatchesFor(args.graph_id);
    if (initialLost.length > 0) {
      return this.buildHostDrivenWaitEnvelope(args, context.sessionID, {
        status: "attention",
        reason: initialLost.map((item) => item.reason).join(" "),
        unrecoverable_dispatches: initialLost,
      });
    }

    const waitAbort = new AbortController();
    let wokeForDispatch = false;
    let wokeForLost = false;
    let syncing = false;
    const onParentAbort = () => waitAbort.abort(context.abort.reason);
    if (context.abort.aborted) {
      waitAbort.abort(context.abort.reason);
    } else {
      context.abort.addEventListener("abort", onParentAbort, { once: true });
    }

    const unsubscribe = this.subscribeDispatches(args.graph_id, () => {
      try {
        const next = this.pendingDispatchesFor(args.graph_id, context.sessionID, {
          excludeDispatched: true,
        });
        if (next.length > 0) {
          wokeForDispatch = true;
          waitAbort.abort();
        }
      } catch (err) {
        this.log.warn(`Antigravity dispatch listener check failed: ${formatError(err).message}`);
      }
    });

    const syncTimer = setInterval(() => {
      if (this.closed || waitAbort.signal.aborted || syncing) return;
      syncing = true;
      void this.syncHostDrivenWorkers(args.graph_id)
        .then(() => {
          if (this.closed || waitAbort.signal.aborted) return;
          const next = this.pendingDispatchesFor(args.graph_id, context.sessionID, {
            excludeDispatched: true,
          });
          if (next.length > 0) {
            wokeForDispatch = true;
            waitAbort.abort();
            return;
          }
          const lost = this.unrecoverableDispatchesFor(args.graph_id);
          if (lost.length > 0) {
            wokeForLost = true;
            waitAbort.abort();
          }
        })
        .catch((err: unknown) => {
          this.log.warn(`Antigravity graph_wait sync tick failed: ${formatError(err).message}`);
        })
        .finally(() => {
          syncing = false;
        });
    }, this.pollIntervalMs);
    syncTimer.unref();

    try {
      const waitResult = await this.waits.wait(args, context.sessionID, waitAbort.signal);
      if (wokeForDispatch) {
        await this.syncHostDrivenWorkers(args.graph_id);
        const pending = this.pendingDispatchesFor(args.graph_id, context.sessionID, {
          excludeDispatched: true,
        });
        if (pending.length > 0) {
          return this.buildHostDrivenWaitEnvelope(args, context.sessionID, {
            status: "dispatch_required",
            reason:
              "Launch the ready Antigravity subagent worker(s) listed in pending_subagent_dispatches " +
              "via define_subagent (if present) and invoke_subagent, then wait for them to finish or call graph_wait again.",
            pending_subagent_dispatches: pending,
          });
        }
      }
      if (wokeForLost) {
        const lost = this.unrecoverableDispatchesFor(args.graph_id);
        if (lost.length > 0) {
          return this.buildHostDrivenWaitEnvelope(args, context.sessionID, {
            status: "attention",
            reason: lost.map((item) => item.reason).join(" "),
            unrecoverable_dispatches: lost,
          });
        }
      }
      if (waitResult.status === "timeout") {
        return JSON.stringify(
          {
            ...waitResult,
            reason:
              `${waitResult.reason} In Antigravity host-driven mode, worker completion relies on ` +
              "graph_submit_outcome or the worker Stop hook (and node timeout_ms records a ledger " +
              "timeout without cancelling the native subagent — use manage_subagents to inspect or cancel stuck subagents).",
          },
          null,
          2,
        );
      }
      return JSON.stringify(waitResult, null, 2);
    } finally {
      clearInterval(syncTimer);
      unsubscribe();
      context.abort.removeEventListener("abort", onParentAbort);
    }
  }

  private evictSettledSubmittedAttempt(input: Record<string, unknown>, result: unknown): void {
    const raw =
      typeof result === "string"
        ? result
        : typeof result === "object" && result !== null && "output" in result && typeof result.output === "string"
          ? result.output
          : undefined;
    if (!raw) return;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const graphId =
        (typeof parsed?.graph_id === "string" ? parsed.graph_id : undefined) ??
        (typeof input.graph_id === "string" ? input.graph_id : undefined);
      const attemptId = typeof parsed?.attempt_id === "string" ? parsed.attempt_id : undefined;
      if (!graphId || !attemptId || parsed?.decision !== "accepted") return;
      const key = attemptKey(graphId, attemptId);
      const entry = this.hostDrivenEntries.get(key);
      if (entry) {
        this.evictHostDrivenEntry(key, entry, "settled", { clearConfirmed: true });
      } else {
        this.options.sessions.stateStore.clearConfirmedWorker(graphId, attemptId);
        this.options.sessions.stateStore.clearWorkerTerminal(graphId, attemptId);
      }
    } catch {
      // Ignore non-JSON results.
    }
  }

  private extractGraphId(
    toolName: string,
    input: Record<string, unknown>,
    result: unknown,
  ): string | undefined {
    const raw =
      typeof result === "string"
        ? result
        : typeof result === "object" && result !== null && "output" in result && typeof result.output === "string"
          ? result.output
          : undefined;
    if (raw) {
      try {
        const parsed = asRecord(JSON.parse(raw));
        if (typeof parsed?.graph_id === "string" && parsed.graph_id.trim().length > 0) {
          return parsed.graph_id.trim();
        }
      } catch {
        // Non-JSON text output (e.g. graph_status summary).
      }
    }
    if (toolName === "graph_declare" || toolName === "graph_status" || toolName === "graph_control") {
      return resolveGraphIdArg(input);
    }
    return undefined;
  }

  private augmentWithHostDispatches(
    toolName: string,
    graphId: string,
    sessionId: string,
    result: unknown,
  ): ReturnType<CanonicalToolDef["execute"]> extends Promise<infer R> ? R : never {
    const pending = this.pendingDispatchesFor(graphId, sessionId, { excludeDispatched: true });
    const lost =
      toolName === "graph_status" && this.isDeclaringSession(graphId, sessionId)
        ? this.unrecoverableDispatchesFor(graphId)
        : [];
    if (pending.length === 0 && lost.length === 0) {
      return result as ReturnType<CanonicalToolDef["execute"]> extends Promise<infer R> ? R : never;
    }

    const augmentText = (text: string): string => {
      try {
        const parsed = asRecord(JSON.parse(text));
        if (parsed) {
          return JSON.stringify(
            {
              ...parsed,
              execution_mode: "antigravity_subagent",
              ...(pending.length > 0
                ? { pending_subagent_dispatches: pending, next_action: HOST_DRIVEN_NEXT_ACTION }
                : {}),
              ...(lost.length > 0 ? { unrecoverable_dispatches: lost } : {}),
            },
            null,
            2,
          );
        }
      } catch {
        // Text format (e.g. graph_status summary/tree).
      }
      if (toolName === "graph_status") {
        const parts = [text];
        if (pending.length > 0) {
          parts.push(
            "",
            "## Pending Antigravity Subagent Dispatches",
            HOST_DRIVEN_NEXT_ACTION,
            "```json",
            JSON.stringify(pending, null, 2),
            "```",
          );
        }
        if (lost.length > 0) {
          parts.push(
            "",
            "## Unrecoverable Antigravity Subagent Dispatches",
            ...lost.map((item) => `- ${item.attempt_id}: ${item.reason}`),
          );
        }
        return parts.join("\n");
      }
      return text;
    };

    if (typeof result === "string") {
      return augmentText(result);
    }
    if (typeof result === "object" && result !== null && "output" in result && typeof result.output === "string") {
      return {
        ...(result as { output: string; metadata?: Record<string, unknown> }),
        output: augmentText(result.output),
      };
    }
    return result as ReturnType<CanonicalToolDef["execute"]> extends Promise<infer R> ? R : never;
  }

  private observe(id: string): HostExecutionObservation {
    const hostDriven = this.hostDrivenObservations.get(id);
    if (hostDriven) return hostDriven;
    const reading = this.options.sessions.executionState(id);
    return reading.kind === "failed" || reading.kind === "unknown"
      ? { kind: reading.kind, reason: reading.reason ?? "Antigravity execution state unavailable" }
      : { kind: reading.kind };
  }

  private validateTargets(declaration: unknown, actor: string): void {
    let value = declaration;
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        return;
      }
    }
    const nodes = asRecord(value)?.nodes;
    if (!Array.isArray(nodes)) return;

    const own = findGraphWorkerRole(this.options.roles, actor);
    const allowed = new Set([
      ...this.options.roles.map((role) => role.id),
      ...(own?.subagents.map((child) => child.id) ?? []),
    ]);

    for (const node of nodes) {
      const record = asRecord(node);
      if (typeof record?.agent === "string" && !allowed.has(record.agent)) {
        throw new Error(
          "Antigravity graph targets must be public roles or a direct private child of the acting role",
        );
      }
      const presentation = asRecord(record?.toolPresentation);
      if (presentation && presentation.mode !== "native") {
        throw new Error("Antigravity graph workers currently support native tool presentation only");
      }
      const budget = asRecord(record?.budget);
      if (budget && ["max_input_tokens", "max_output_tokens", "max_cost_usd"].some((k) => k in budget)) {
        throw new Error(
          "Antigravity graph workers do not yet report measured token/cost usage. Use execution-count and timeout budgets instead of token/cost ceilings.",
        );
      }
    }
  }

  private timeoutOf(request: OutcomeDispatchRequest): number | undefined {
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const row = store.readDefinition(request.graphId);
      const reading = row && decodeStoredDefinition(row);
      if (!reading || reading.kind !== "ok" || reading.declared.plan.planRevision !== request.planRevision) {
        throw new Error("The Antigravity worker's compiled budget could not be read");
      }
      return reading.declared.plan.nodes.find((node) => node.id === request.nodeId)?.budget?.timeout_ms;
    } finally {
      store.close();
    }
  }

  private async expire(
    request: OutcomeDispatchRequest,
    parentID?: string,
    reason = "The Antigravity worker exceeded its declared timeout_ms",
  ): Promise<void> {
    if (this.closed || !parentID) return;
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      const result = applyGraphControl(store, {
        graphId: request.graphId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        command: "timeout",
        reason,
        principal: { sessionId: parentID, agentId: this.options.sessions.agentOf(parentID) || undefined },
        at: Date.now(),
      });
      if (result.kind === "applied") {
        await this.host.releaseControlTerminatedAttempts(request.graphId);
        await this.host.deliverCancelIntents(request.graphId);
      }
    } finally {
      store.close();
    }
  }

  private stopped(request: OutcomeDispatchRequest): boolean {
    const store = GraphStore.openFile(this.options.storeRoot);
    try {
      return store.readStoppingDecision(request.graphId, request.attemptId) !== undefined;
    } finally {
      store.close();
    }
  }

  private async start(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    parentID?: string,
    inputView?: DeliveredInputView,
    expired: () => boolean = () => false,
  ): Promise<void> {
    try {
      const role = request.agent ? findGraphWorkerRole(this.options.roles, request.agent) : undefined;
      if (!role) throw new Error("The graph worker role is not installed");

      const promptParts = [
        role.prompt,
        buildAttemptDeliveryPrompt(request, inputView),
        buildGraphWorkerToolGrantBlock(request.declaredTools, request.toolPresentation),
        "Use native Antigravity tools for file and shell operations and call `graph_submit_outcome` to settle your explicit attempt outcome.",
      ].filter(Boolean);

      const session = await this.options.sessions.createWorkerConversation({
        directory: this.options.directory,
        agent: role.id,
        parentID,
        promptText: promptParts.join("\n\n"),
        title: `rolebox graph ${request.nodeId} (${role.id})`,
        workerGraph: {
          graphId: request.graphId,
          nodeId: request.nodeId,
          attemptId: request.attemptId,
          effectId: effect.effectId,
        },
        launchTtlMs: this.launchTtlMs,
      });

      if (this.closed) return;
      if (!this.host.confirmExecution(effect, { executionId: session.id })) {
        throw new Error("The Antigravity execution could not be bound to this attempt");
      }
      if (expired() || this.stopped(request)) {
        await this.host.deliverCancelIntents(request.graphId);
        return;
      }

      await this.options.sessions.wait(session.id);
      if (this.closed) return;

      const observation = this.host.recordExecutionObservation(request.graphId, request.attemptId);
      if (observation.kind === "failed") {
        await this.host.failObservedExecution(request.graphId, request.nodeId, request.attemptId);
      } else if (observation.kind === "completed") {
        await this.host.complete(request.graphId, request.attemptId);
      }
    } catch {
      if (!this.closed) {
        this.host.reportDeliveryFailure(
          effect,
          "Antigravity worker delivery failed; the execution claim is retained. Check ConversationService connectivity and retry explicitly.",
        );
      }
    }
  }
}
