import { basename, dirname } from "node:path";
import { EnginePhase, NodeStatus } from "../../constants.ts";
import { STOPPING_CONTROL_COMMANDS } from "../../graph/ledger/types.ts";
import { queryGraphs, type GraphView } from "../../graph/query/graph-query.ts";
import { graphStoreRoot } from "../../graph/store/schema.ts";
import { roleboxDataDir } from "../paths.ts";
import type { EngineGraphSnapshot } from "./types.ts";

const displayStatus = {
  pending: NodeStatus.Pending,
  dispatched: NodeStatus.Running,
  settled: NodeStatus.Completed,
  cancelled: NodeStatus.Cancelled,
};

/**
 * The reason a STOPPING decision recorded for one attempt carries, or nothing.
 *
 * A node-scoped `failure`/`timeout` claims no run control fact — the run keeps
 * executing — so a node whose current attempt was stopped has no run `control`
 * to read and would otherwise look like a healthy running node. Only a
 * stopping command counts: a `retry` against the same attempt is a
 * supersession, not an error, and is not shown as one.
 */
function stoppingReason(run: GraphView["runs"][number] | undefined, attemptId: string | undefined): string | undefined {
  if (run === undefined || attemptId === undefined) return undefined;
  return run.decisions.find(decision => decision.attemptId === attemptId &&
    STOPPING_CONTROL_COMMANDS.includes(decision.command))?.reason;
}

export function projectEngineGraph(graph: GraphView): EngineGraphSnapshot {
  const nodeStatusCounts: Record<string, number> = {};
  const nodes = graph.nodes.map((node) => {
    const status = displayStatus[node.status];
    nodeStatusCounts[status] = (nodeStatusCounts[status] ?? 0) + 1;
    const attempts = graph.current?.attempts.filter((attempt) => attempt.nodeId === node.nodeId) ?? [];
    const current = attempts.find((attempt) => attempt.attemptId === node.attemptId);
    return {
      nodeId: node.nodeId, agent: node.agent, status,
      startedAt: node.dispatchedAt === undefined ? undefined : new Date(node.dispatchedAt).toISOString(),
      completedAt: node.settledAt === undefined ? undefined : new Date(node.settledAt).toISOString(),
      retryCount: Math.max(0, attempts.length - 1),
      dispatchTaskId: current?.execution?.execution?.taskId ?? current?.execution?.execution?.executionId,
      errorReason: graph.current?.control?.reason ?? graph.current?.stop?.reason ??
        stoppingReason(graph.current, node.attemptId),
    };
  });
  const totals = graph.current?.budget.totals;
  return {
    graphId: graph.graphId,
    phase: graph.phase === "ready" ? EnginePhase.Idle : graph.phase === "executing" ? EnginePhase.Executing : graph.phase === "stopped" ? "stopped" : EnginePhase.Complete,
    graph,
    nodeCount: nodes.length, nodeStatusCounts, nodes,
    budget: { sessionsSpawned: totals?.executions ?? 0, totalInputTokens: totals?.inputTokens ?? 0,
      totalOutputTokens: totals?.outputTokens ?? 0, totalCost: totals?.costUsd ?? 0 },
    frontier: graph.current?.unsettledEffects.filter((effect) => effect.kind === "dispatch").map((effect) => effect.attemptId) ?? [],
    loopGroups: (graph.current?.loops ?? []).map((loop) => ({ id: loop.id, traversalCount: loop.traversals, maxTraversals: loop.maxTraversals })),
    startedAt: new Date(graph.current?.startedAt ?? graph.recordedAt).toISOString(),
    updatedAt: new Date(graph.updatedAt).toISOString(), updatedAtMs: graph.updatedAt, hasCheckpoints: false,
  };
}

function workspaceOf(stateDirectory: string): string {
  return basename(stateDirectory) === "state" && basename(dirname(stateDirectory)) === ".rolebox"
    ? dirname(dirname(stateDirectory)) : stateDirectory;
}

export function readEngineGraphs(stateDirectory: string, sessionId?: string): EngineGraphSnapshot[] {
  const result = queryGraphs(graphStoreRoot(roleboxDataDir(), workspaceOf(stateDirectory)), sessionId);
  if (result.blocked !== undefined) throw new Error(`Graph monitor: ${result.blocked}`);
  if (result.refused.length) throw new Error(`Graph monitor: ${result.refused.map((item) => `${item.graphId}: ${item.reason}`).join("; ")}`);
  return result.graphs.map(projectEngineGraph);
}

export function readLiveEngineGraphs(stateDir?: string, sessionId?: string): EngineGraphSnapshot[] {
  return readEngineGraphs(stateDir ?? process.cwd(), sessionId);
}

function isStaleTerminalGraph(snapshot: EngineGraphSnapshot, now: number): boolean {
  if (snapshot.graph?.current?.unsettledEffects.length) return false;
  return snapshot.phase === EnginePhase.Complete && now - snapshot.updatedAtMs > 60_000;
}

export function mergeLiveEngineGraphs(disk: readonly EngineGraphSnapshot[], live: readonly EngineGraphSnapshot[], now = Date.now()): EngineGraphSnapshot[] {
  const current = new Map(live.map((graph) => [graph.graphId, graph]));
  return [...live, ...disk.filter((graph) => !current.has(graph.graphId) && !isStaleTerminalGraph(graph, now))];
}
