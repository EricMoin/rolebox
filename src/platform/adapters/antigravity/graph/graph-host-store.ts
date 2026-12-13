/**
 * Read-only graph-store queries used by the Antigravity graph host.
 */

import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import { decodeStoredDefinition } from "../../../../graph/persistence/declared-record.ts";
import { readGraphView, type GraphView } from "../../../../graph/query/graph-query.ts";
import { GraphStore } from "../../../../graph/store/graph-store.ts";
import { isRunActive } from "./graph-host-support.ts";

/** Open the graph view, degrading per-graph read failures to `null`. */
export function readGraphViewSafe(storeRoot: string, graphId: string): GraphView | null {
  const store = GraphStore.openFile(storeRoot);
  try {
    return readGraphView(store, graphId);
  } catch {
    return null;
  } finally {
    store.close();
  }
}

export function activeCurrentAttemptIds(storeRoot: string, graphId: string): Set<string> {
  const ids = new Set<string>();
  const store = GraphStore.openFile(storeRoot);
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

export function isAttemptStopped(storeRoot: string, request: OutcomeDispatchRequest): boolean {
  const store = GraphStore.openFile(storeRoot);
  try {
    return store.readStoppingDecision(request.graphId, request.attemptId) !== undefined;
  } finally {
    store.close();
  }
}

export function readAttemptTimeoutMs(
  storeRoot: string,
  request: OutcomeDispatchRequest,
): number | undefined {
  const store = GraphStore.openFile(storeRoot);
  try {
    const row = store.readDefinition(request.graphId);
    const reading = row && decodeStoredDefinition(row);
    if (
      !reading ||
      reading.kind !== "ok" ||
      reading.declared.plan.planRevision !== request.planRevision
    ) {
      throw new Error("The Antigravity worker's compiled budget could not be read");
    }
    return reading.declared.plan.nodes.find((node) => node.id === request.nodeId)?.budget?.timeout_ms;
  } finally {
    store.close();
  }
}
