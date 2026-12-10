/**
 * Canonical snapshot health semantics shared by the CLI monitor and the TUI.
 *
 * Inputs are the persisted snapshot plus an optional session scope. Failure
 * and activity states are derived from the SAME scoped rows by both surfaces,
 * so the two cannot disagree about timeout/error rows or about which session's
 * work counts.
 */

import type { MonitorSnapshot } from "./types.ts";

export type SnapshotHealth = "ERROR" | "ACTIVE" | "IDLE";

export interface SnapshotHealthScope {
  /** Sessions this view covers; omitted means the whole snapshot (CLI). */
  readonly sessionScope?: ReadonlySet<string>;
  readonly currentSessionId?: string;
}

function inScope(sessionId: string | undefined, scope: SnapshotHealthScope): boolean {
  if (scope.sessionScope === undefined) return true;
  if (sessionId === undefined || sessionId === "") return false;
  return scope.sessionScope.has(sessionId) || sessionId === scope.currentSessionId;
}

/** Evaluate the health of the rows in scope. */
export function computeSnapshotHealth(
  snapshot: MonitorSnapshot,
  scope: SnapshotHealthScope = {},
): SnapshotHealth {
  const tasks = snapshot.tasks.filter(task => inScope(task.sessionId, scope));
  const activeFunctions = snapshot.activeFunctions.filter(fn =>
    scope.sessionScope === undefined || scope.sessionScope.has(fn.sessionId));
  const loops = snapshot.loops.filter(loop => inScope(loop.originSessionId, scope));
  const graphs = snapshot.graphSessions.filter(graph =>
    scope.sessionScope === undefined || scope.sessionScope.has(graph.sessionId));

  if (
    tasks.some(task =>
      task.status === "error" ||
      task.status === "timeout" ||
      (task.consecutiveFetchFailures ?? 0) > 0) ||
    loops.some(loop => loop.errorReason !== undefined || loop.phase === "error")
  ) {
    return "ERROR";
  }

  if (
    tasks.some(task =>
      task.status === "running" ||
      task.status === "pending" ||
      task.status === "awaiting_approval") ||
    loops.length > 0 ||
    activeFunctions.length > 0 ||
    graphs.some(graph => graph.status === "active")
  ) {
    return "ACTIVE";
  }
  return "IDLE";
}
