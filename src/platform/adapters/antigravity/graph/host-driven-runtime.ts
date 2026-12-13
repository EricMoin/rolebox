/**
 * Host-driven subagent execution runtime for the Antigravity graph host.
 *
 * Owns pending subagent dispatch entries, graph_wait envelopes/wakeups,
 * hook-confirmation synchronization, expiry/control recording, and the
 * read-only pending/unrecoverable projections.
 */

import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type { HostExecutionObservation, OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import type { GraphWait, GraphWaitArgs } from "../../../../graph/application/graph-wait.ts";
import { readGraphView } from "../../../../graph/query/graph-query.ts";
import { graphSnapshot } from "../../../../graph/query/render.ts";
import { GraphStore } from "../../../../graph/store/graph-store.ts";
import type { ToolResult } from "../../../types.ts";
import { findGraphWorkerRole } from "../../../../prompt/graph-worker.ts";
import { applyGraphControl } from "../../../../graph/control/application.ts";
import { formatError } from "../../../../logger.ts";
import type { DeadlineScheduler } from "./deadline-scheduler.ts";
import type {
  AntigravityGraphHostOptions,
  AntigravitySubagentDispatch,
  AntigravityUnrecoverableDispatch,
  HostDrivenAttemptEntry,
  HostDrivenWaitEnvelopePayload,
} from "./graph-host-types.ts";
import { HostDrivenRegistry } from "./host-driven-registry.ts";
import {
  activeCurrentAttemptIds,
  isAttemptStopped,
  readAttemptTimeoutMs,
} from "./graph-host-store.ts";
import {
  syncHostDrivenWorkers,
  type HostDrivenSyncDeps,
} from "./host-driven-sync.ts";
import {
  asRecord,
  attemptKey,
  augmentToolResultWithHostDispatches,
  buildHostDrivenDispatch,
  isRunActive,
  toolResultText,
} from "./graph-host-support.ts";
import {
  executeHostDrivenWait,
  type HostDrivenWaitArgs,
  type HostDrivenWaitDeps,
} from "./host-driven-wait.ts";
import type { DeliveredInputView } from "../../../../graph/host/index.ts";

export interface HostDrivenRuntimeOptions {
  readonly options: AntigravityGraphHostOptions;
  readonly host: OutcomeHost;
  readonly scheduler: DeadlineScheduler;
  readonly waits: GraphWait;
  readonly log: { warn(message: string): void };
  readonly isClosed: () => boolean;
  readonly pollIntervalMs: number;
  readonly launchTtlMs: number;
}

export class HostDrivenRuntime {
  private readonly registry: HostDrivenRegistry;

  constructor(private readonly deps: HostDrivenRuntimeOptions) {
    this.registry = new HostDrivenRegistry(deps.options.sessions.stateStore);
  }

  getHostDrivenObservation(conversationId: string): HostExecutionObservation | undefined {
    return this.registry.observationFor(conversationId);
  }

  hasHostDrivenObservation(conversationId: string): boolean {
    return this.registry.hasObservation(conversationId);
  }

  close(): void {
    this.registry.dispose();
  }

  /**
   * Synchronize hook-written worker confirmations, launch token state transitions,
   * retry supersession, post-restart durable confirmations/terminals, and `Stop`
   * terminal states into `OutcomeHost`. Never throws on per-entry errors.
   */
  async syncWorkers(targetGraphId?: string): Promise<void> {
    const syncDeps: HostDrivenSyncDeps = {
      options: this.deps.options,
      host: this.deps.host,
      registry: this.registry,
      log: this.deps.log,
      isClosed: this.deps.isClosed,
      expire: (request, parentID, reason) => this.expire(request, parentID, reason),
    };
    return syncHostDrivenWorkers(syncDeps, targetGraphId);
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
    const stateStore = this.deps.options.sessions.stateStore;
    const activeAttemptIds = this.activeCurrentAttemptIds(graphId);
    const result: AntigravitySubagentDispatch[] = [];

    // Read-only projection: lifecycle eviction and timeout recording happen in
    // syncHostDrivenWorkers, never as a side effect of listing pending work.
    for (const entry of this.registry.values()) {
      if (entry.request.graphId !== graphId) continue;
      if (entry.state !== "pending_launch" && entry.state !== "dispatched") continue;
      if (!activeAttemptIds.has(entry.request.attemptId) || this.stopped(entry.request)) continue;

      const launchState = stateStore.inspectWorkerLaunch(entry.launchToken, now);
      if (launchState.kind === "expired" || now > entry.expiresAt) continue;
      const dispatched =
        entry.state === "dispatched" || launchState.kind === "dispatched";
      if (opts.excludeDispatched && dispatched) continue;
      result.push(entry.dispatch);
    }
    return result;
  }

  /**
   * Detect active current-run attempts whose in-memory dispatch payload was
   * lost across an MCP server restart before any worker confirmed execution.
   */
  unrecoverableDispatchesFor(graphId: string): AntigravityUnrecoverableDispatch[] {
    if (this.deps.options.sessions.client.configured) return [];
    const store = GraphStore.openFile(this.deps.options.storeRoot);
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
        if (this.registry.has(attemptKey(graphId, attempt.attemptId))) continue;
        if (attempt.execution?.state === "created") continue;
        if (
          this.deps.options.sessions.stateStore.readConfirmedWorker(graphId, attempt.attemptId)
        ) {
          continue;
        }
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

  evictSettledSubmittedAttempt(input: Record<string, unknown>, result: ToolResult): void {
    const raw = toolResultText(result);
    if (!raw) return;
    try {
      const parsed = asRecord(JSON.parse(raw));
      const graphId =
        (typeof parsed?.graph_id === "string" ? parsed.graph_id : undefined) ??
        (typeof input.graph_id === "string" ? input.graph_id : undefined);
      const attemptId = typeof parsed?.attempt_id === "string" ? parsed.attempt_id : undefined;
      if (!graphId || !attemptId || parsed?.decision !== "accepted") return;
      const key = attemptKey(graphId, attemptId);
      const entry = this.registry.get(key);
      if (entry) {
        this.registry.evict(key, entry, "settled", { clearConfirmed: true });
      } else {
        this.deps.options.sessions.stateStore.clearConfirmedWorker(graphId, attemptId);
        this.deps.options.sessions.stateStore.clearWorkerTerminal(graphId, attemptId);
      }
    } catch {
      // Ignore non-JSON results.
    }
  }

  isDeclaringSession(graphId: string, sessionId: string): boolean {
    const store = GraphStore.openFile(this.deps.options.storeRoot);
    try {
      const origin = store.readInvocationOrigin(graphId);
      if (origin?.sessionId) {
        return origin.sessionId === sessionId;
      }
    } finally {
      store.close();
    }
    for (const entry of this.registry.values()) {
      if (entry.request.graphId === graphId && entry.parentID) {
        return entry.parentID === sessionId;
      }
    }
    return false;
  }

  augmentWithHostDispatches(
    toolName: string,
    graphId: string,
    sessionId: string,
    result: ToolResult,
  ): ToolResult {
    const pending = this.pendingDispatchesFor(graphId, sessionId, { excludeDispatched: true });
    const lost =
      toolName === "graph_status" && this.isDeclaringSession(graphId, sessionId)
        ? this.unrecoverableDispatchesFor(graphId)
        : [];
    return augmentToolResultWithHostDispatches(toolName, result, pending, lost);
  }

  async executeWait(
    args: HostDrivenWaitArgs,
    context: { sessionID: string; abort: AbortSignal },
  ): Promise<string> {
    const waitDeps: HostDrivenWaitDeps = {
      log: this.deps.log,
      pollIntervalMs: this.deps.pollIntervalMs,
      isClosed: this.deps.isClosed,
      syncWorkers: (graphId) => this.syncWorkers(graphId),
      pendingDispatchesFor: (graphId, sessionId, opts) =>
        this.pendingDispatchesFor(graphId, sessionId, opts),
      unrecoverableDispatchesFor: (graphId) => this.unrecoverableDispatchesFor(graphId),
      subscribeDispatches: (graphId, listener) =>
        this.registry.subscribeDispatches(graphId, listener),
      buildWaitEnvelope: (waitArgs, sessionId, payload) =>
        this.buildHostDrivenWaitEnvelope(waitArgs, sessionId, payload),
      wait: (waitArgs: GraphWaitArgs, sessionId, signal) =>
        this.deps.waits.wait(waitArgs, sessionId, signal),
    };
    return executeHostDrivenWait(waitDeps, args, context);
  }

  async expire(
    request: OutcomeDispatchRequest,
    parentID?: string,
    reason = "The Antigravity worker exceeded its declared timeout_ms",
  ): Promise<void> {
    if (this.deps.isClosed()) return;
    const store = GraphStore.openFile(this.deps.options.storeRoot);
    try {
      const declaringSessionId =
        parentID ?? store.readInvocationOrigin(request.graphId)?.sessionId;
      if (!declaringSessionId) {
        this.deps.log.warn(
          `Antigravity timeout for ${request.graphId}/${request.attemptId} could not be recorded: ` +
            "no declaring session principal",
        );
        return;
      }
      const result = applyGraphControl(store, {
        graphId: request.graphId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        command: "timeout",
        reason,
        principal: {
          sessionId: declaringSessionId,
          agentId: this.deps.options.sessions.agentOf(declaringSessionId) || undefined,
        },
        at: Date.now(),
      });
      if (result.kind === "applied") {
        await this.deps.host.releaseControlTerminatedAttempts(request.graphId);
        await this.deps.host.deliverCancelIntents(request.graphId);
      } else {
        this.deps.log.warn(
          `Antigravity timeout for ${request.graphId}/${request.attemptId} was refused: ${result.refusals
            .map((refusal) => refusal.code)
            .join(", ")}`,
        );
      }
    } finally {
      store.close();
    }
  }

  enqueueDispatch(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    parentID: string | undefined,
    inputView: DeliveredInputView | undefined,
  ): void {
    const { options } = this.deps;
    const role = request.agent ? findGraphWorkerRole(options.roles, request.agent) : undefined;
    if (!role) throw new Error("The graph worker role is not installed");

    // Evict any earlier unconfirmed/superseded entries for the same (graphId, nodeId)
    // before registering the new attempt (e.g. after graph_control retry).
    for (const [existingKey, existing] of this.registry.entriesSnapshot()) {
      if (
        existing.request.graphId === request.graphId &&
        existing.request.nodeId === request.nodeId &&
        existing.request.attemptId !== request.attemptId
      ) {
        this.registry.evict(existingKey, existing, "superseded", { clearConfirmed: true });
      }
    }

    const effectiveWorkspaceDir =
      (parentID ? options.sessions.stateStore.read(parentID)?.workspaceDir : undefined) ??
      options.directory;

    const now = Date.now();
    const launchToken = options.sessions.stateStore.registerWorkerLaunch(
      role.id,
      effectiveWorkspaceDir,
      this.deps.launchTtlMs,
      now,
      {
        graphId: request.graphId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        effectId: effect.effectId,
      },
    );

    const entryKey = attemptKey(request.graphId, request.attemptId);
    let entry: HostDrivenAttemptEntry | undefined;
    try {
      const dispatch = buildHostDrivenDispatch(role, request, inputView, launchToken);

      entry = {
        request,
        effect,
        parentID,
        launchToken,
        expiresAt: now + this.deps.launchTtlMs,
        dispatch,
        state: "pending_launch",
      };
      const createdEntry = entry;

      const timeout = readAttemptTimeoutMs(options.storeRoot, request);
      if (timeout !== undefined && timeout > 0) {
        createdEntry.timer = this.deps.scheduler.arm(timeout, () => {
          this.registry.evict(entryKey, createdEntry, "expired", { clearConfirmed: false });
          void this.expire(request, parentID).catch((error) =>
            this.deps.log.warn(
              `Antigravity graph timeout could not be recorded: ${formatError(error).message}`,
            ),
          );
        });
      }

      this.registry.set(entryKey, createdEntry);
      this.registry.notifyDispatchListeners(request.graphId);
    } catch (error) {
      entry?.timer?.cancel();
      if (entry && this.registry.get(entryKey) === entry) {
        this.registry.delete(entryKey);
      }
      options.sessions.stateStore.clearWorkerLaunch(launchToken);
      throw error;
    }
  }

  private stopped(request: OutcomeDispatchRequest): boolean {
    return isAttemptStopped(this.deps.options.storeRoot, request);
  }

  private activeCurrentAttemptIds(graphId: string): Set<string> {
    return activeCurrentAttemptIds(this.deps.options.storeRoot, graphId);
  }

  private buildHostDrivenWaitEnvelope(
    args: { graph_id: string; run_id?: string; include_output?: boolean },
    sessionId: string,
    payload: HostDrivenWaitEnvelopePayload,
  ): string {
    const store = GraphStore.openFile(this.deps.options.storeRoot);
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
}
