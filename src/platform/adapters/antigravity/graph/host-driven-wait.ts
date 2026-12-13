/**
 * Host-driven `graph_wait` protocol: immediate dispatch/lost envelopes, wake
 * listeners, periodic sync, and timeout wording.
 */

import type { GraphWaitArgs, GraphWaitResult } from "../../../../graph/application/graph-wait.ts";
import type {
  AntigravitySubagentDispatch,
  AntigravityUnrecoverableDispatch,
  HostDrivenWaitEnvelopePayload,
} from "./graph-host-types.ts";
import { formatError } from "../../../../logger.ts";
import { HOST_DRIVEN_DISPATCH_REQUIRED_REASON } from "./graph-host-support.ts";

export interface HostDrivenWaitArgs {
  readonly graph_id: string;
  readonly run_id?: string;
  readonly timeout_ms?: number;
  readonly include_output?: boolean;
}

export interface HostDrivenWaitDeps {
  readonly log: { warn(message: string): void };
  readonly pollIntervalMs: number;
  isClosed(): boolean;
  syncWorkers(graphId?: string): Promise<void>;
  pendingDispatchesFor(
    graphId: string,
    sessionId: string,
    opts?: { excludeDispatched?: boolean },
  ): AntigravitySubagentDispatch[];
  unrecoverableDispatchesFor(graphId: string): AntigravityUnrecoverableDispatch[];
  subscribeDispatches(graphId: string, listener: () => void): () => void;
  buildWaitEnvelope(
    args: { graph_id: string; run_id?: string; include_output?: boolean },
    sessionId: string,
    payload: HostDrivenWaitEnvelopePayload,
  ): string;
  wait(args: GraphWaitArgs, sessionId: string, signal: AbortSignal): Promise<GraphWaitResult>;
}

export async function executeHostDrivenWait(
  deps: HostDrivenWaitDeps,
  args: HostDrivenWaitArgs,
  context: { sessionID: string; abort: AbortSignal },
): Promise<string> {
  await deps.syncWorkers(args.graph_id);

  const dispatchRequiredEnvelope = (pending: AntigravitySubagentDispatch[]) =>
    deps.buildWaitEnvelope(args, context.sessionID, {
      status: "dispatch_required",
      reason: HOST_DRIVEN_DISPATCH_REQUIRED_REASON,
      pending_subagent_dispatches: pending,
    });
  const unrecoverableEnvelope = (lost: AntigravityUnrecoverableDispatch[]) =>
    deps.buildWaitEnvelope(args, context.sessionID, {
      status: "attention",
      reason: lost.map((item) => item.reason).join(" "),
      unrecoverable_dispatches: lost,
    });

  const initialPending = deps.pendingDispatchesFor(args.graph_id, context.sessionID, {
    excludeDispatched: true,
  });
  if (initialPending.length > 0) {
    return dispatchRequiredEnvelope(initialPending);
  }

  const initialLost = deps.unrecoverableDispatchesFor(args.graph_id);
  if (initialLost.length > 0) {
    return unrecoverableEnvelope(initialLost);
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

  const unsubscribe = deps.subscribeDispatches(args.graph_id, () => {
    try {
      const next = deps.pendingDispatchesFor(args.graph_id, context.sessionID, {
        excludeDispatched: true,
      });
      if (next.length > 0) {
        wokeForDispatch = true;
        waitAbort.abort();
      }
    } catch (err) {
      deps.log.warn(`Antigravity dispatch listener check failed: ${formatError(err).message}`);
    }
  });

  const syncTimer = setInterval(() => {
    if (deps.isClosed() || waitAbort.signal.aborted || syncing) return;
    syncing = true;
    void deps
      .syncWorkers(args.graph_id)
      .then(() => {
        if (deps.isClosed() || waitAbort.signal.aborted) return;
        const next = deps.pendingDispatchesFor(args.graph_id, context.sessionID, {
          excludeDispatched: true,
        });
        if (next.length > 0) {
          wokeForDispatch = true;
          waitAbort.abort();
          return;
        }
        const lost = deps.unrecoverableDispatchesFor(args.graph_id);
        if (lost.length > 0) {
          wokeForLost = true;
          waitAbort.abort();
        }
      })
      .catch((err: unknown) => {
        deps.log.warn(`Antigravity graph_wait sync tick failed: ${formatError(err).message}`);
      })
      .finally(() => {
        syncing = false;
      });
  }, deps.pollIntervalMs);
  syncTimer.unref();

  try {
    const waitResult = await deps.wait(args, context.sessionID, waitAbort.signal);
    if (wokeForDispatch) {
      await deps.syncWorkers(args.graph_id);
      const pending = deps.pendingDispatchesFor(args.graph_id, context.sessionID, {
        excludeDispatched: true,
      });
      if (pending.length > 0) {
        return dispatchRequiredEnvelope(pending);
      }
    }
    if (wokeForLost) {
      const lost = deps.unrecoverableDispatchesFor(args.graph_id);
      if (lost.length > 0) {
        return unrecoverableEnvelope(lost);
      }
    }
    if (waitResult.status === "timeout") {
      return JSON.stringify(
        {
          ...waitResult,
          reason:
            `${waitResult.reason} In Antigravity host-driven mode, worker completion relies on ` +
            "graph_submit_outcome or the worker Stop hook (and node timeout_ms records a ledger " +
            "timeout without cancelling the native subagent — use manage_subagents to inspect " +
            "or cancel stuck subagents).",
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
