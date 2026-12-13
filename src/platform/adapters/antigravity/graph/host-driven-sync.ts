/**
 * Host-driven worker synchronization: reconciles in-memory dispatch entries
 * with hook-written worker state and recovers durable confirmations/terminals
 * after an MCP restart.
 */

import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import type { HostExecutionObservation, OutcomeHost } from "../../../../graph/host/outcome-host.ts";
import type { AntigravityWorkerTerminal } from "../hooks/state.ts";
import type { GraphView } from "../../../../graph/query/graph-query.ts";
import { formatError } from "../../../../logger.ts";
import type { HostDrivenRegistry } from "./host-driven-registry.ts";
import type { AntigravityGraphHostOptions } from "./graph-host-types.ts";
import { isAttemptStopped, readGraphViewSafe } from "./graph-host-store.ts";
import {
  WORKER_STOPPED_WITH_ERROR_REASON,
  attemptKey,
  isRunActive,
} from "./graph-host-support.ts";

export interface HostDrivenSyncDeps {
  readonly options: AntigravityGraphHostOptions;
  readonly host: OutcomeHost;
  readonly registry: HostDrivenRegistry;
  readonly log: { warn(message: string): void };
  isClosed(): boolean;
  expire(request: OutcomeDispatchRequest, parentID?: string, reason?: string): Promise<void>;
}

async function settleWorkerTerminal(
  deps: HostDrivenSyncDeps,
  graphId: string,
  nodeId: string,
  attemptId: string,
  conversationId: string,
  terminal: AntigravityWorkerTerminal,
): Promise<void> {
  const observation: HostExecutionObservation =
    terminal.outcome === "failed"
      ? {
          kind: "failed",
          reason: terminal.reason ?? WORKER_STOPPED_WITH_ERROR_REASON,
        }
      : { kind: "completed" };
  deps.registry.setObservation(conversationId, observation);
  const recorded = deps.host.recordExecutionObservation(graphId, attemptId);
  if (recorded.kind === "failed") {
    await deps.host.failObservedExecution(graphId, nodeId, attemptId);
  } else if (recorded.kind === "completed") {
    await deps.host.complete(graphId, attemptId);
  }
}

/**
 * Synchronize hook-written worker confirmations, launch token state transitions,
 * retry supersession, post-restart durable confirmations/terminals, and `Stop`
 * terminal states into `OutcomeHost`. Never throws on per-entry errors.
 */
export async function syncHostDrivenWorkers(
  deps: HostDrivenSyncDeps,
  targetGraphId?: string,
): Promise<void> {
  if (deps.isClosed()) return;
  const stateStore = deps.options.sessions.stateStore;
  const registry = deps.registry;
  const now = Date.now();
  const viewCache = new Map<string, GraphView | null>();

  const getView = (graphId: string): GraphView | null => {
    if (viewCache.has(graphId)) return viewCache.get(graphId)!;
    const view = readGraphViewSafe(deps.options.storeRoot, graphId);
    viewCache.set(graphId, view);
    return view;
  };

  // 1. Reconcile every in-memory host-driven entry against ledger + hooks.
  for (const [key, entry] of registry.entriesSnapshot()) {
    if (deps.isClosed()) return;
    try {
      const { graphId, nodeId, attemptId } = entry.request;
      if (entry.state === "superseded") {
        registry.evict(key, entry, "superseded", { clearConfirmed: true });
        continue;
      }
      if (entry.state === "expired") {
        registry.evict(key, entry, "expired", { clearConfirmed: true });
        await deps.expire(entry.request, entry.parentID);
        continue;
      }
      const view = getView(graphId);
      const currentRun = view?.current;
      const currentNode = currentRun?.nodes.find((n) => n.nodeId === nodeId);
      const stopped = isAttemptStopped(deps.options.storeRoot, entry.request);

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
        registry.evict(key, entry, isSettled ? "settled" : "superseded", {
          clearConfirmed: true,
        });
        continue;
      }

      // Check confirmation from child lifecycle hooks (SessionStart / PreInvocation / PreToolUse).
      if (entry.state === "pending_launch" || entry.state === "dispatched") {
        const confirmed = stateStore.readConfirmedWorker(graphId, attemptId);
        if (confirmed) {
          if (deps.host.confirmExecution(entry.effect, { executionId: confirmed.conversationId })) {
            entry.state = "confirmed";
            entry.confirmedConversationId = confirmed.conversationId;
            registry.setObservation(confirmed.conversationId, { kind: "running" });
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
            registry.evict(key, entry, "expired", { clearConfirmed: true });
            await deps.expire(entry.request, entry.parentID, reason);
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
          await settleWorkerTerminal(deps, graphId, nodeId, attemptId, execId, terminal);
          registry.evict(key, entry, "settled", { clearConfirmed: true });
        }
      }
    } catch (err) {
      deps.log.warn(
        "Antigravity host-driven worker sync failed for " +
          `${entry.request.graphId}/${entry.request.attemptId}: ${formatError(err).message}`,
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
        if (deps.isClosed()) return;
        if (attempt.accepted) continue;
        const node = currentRun.nodes.find((n) => n.nodeId === attempt.nodeId);
        if (!node || node.attemptId !== attempt.attemptId || node.status === "settled") continue;
        if (registry.has(attemptKey(targetGraphId, attempt.attemptId))) continue;

        try {
          const confirmed = stateStore.readConfirmedWorker(targetGraphId, attempt.attemptId);
          if (!confirmed) continue;

          // Do not call `host.confirmExecution` from a restarted process that
          // does not hold the original creating claim; `OutcomeExecutionQuery`
          // (`query.lookup`) already supplies the host-confirmed execution ID.
          const terminal = stateStore.readWorkerTerminal(targetGraphId, attempt.attemptId);
          if (terminal) {
            stateStore.clearWorkerTerminal(targetGraphId, attempt.attemptId);
            await settleWorkerTerminal(
              deps,
              targetGraphId,
              attempt.nodeId,
              attempt.attemptId,
              confirmed.conversationId,
              terminal,
            );
            registry.deleteObservation(confirmed.conversationId);
            stateStore.clearConfirmedWorker(targetGraphId, attempt.attemptId);
          }
        } catch (err) {
          deps.log.warn(
            "Antigravity post-restart worker sync failed for " +
              `${targetGraphId}/${attempt.attemptId}: ${formatError(err).message}`,
          );
        }
      }
    }
  }
}
