import { STOPPING_CONTROL_COMMANDS } from "../ledger/types.ts";
import type { OutcomeNodeStatus } from "../outcome/state-model.ts";
import type { GraphNodeView, GraphQueryResult, GraphView } from "./graph-query.ts";
import { writeFileWithinRoot } from "../../utils/workspace-path.ts";

export interface GraphStatusArgs {
  graph_id?: string;
  run_id?: string;
  node_id?: string;
  loop_id?: string;
  scope?: "session" | "persisted" | "all";
  format?: "summary" | "tree" | "json";
  query?: string;
  status?: OutcomeNodeStatus;
  agent?: string;
  from_date?: string;
  to_date?: string;
  group_by?: "hour" | "day" | "agent";
  limit?: number;
  depth?: number;
  include_output?: boolean;
  include_prompt?: boolean;
  include_history?: boolean;
  include_budget?: boolean;
  include_loops?: boolean;
  include_progress?: boolean;
  include_artifacts?: boolean;
  include_evidence?: boolean;
  max_chars?: number;
  offset?: number;
  tail?: boolean;
  export_path?: string;
}

export function filterNodes(nodes: readonly GraphNodeView[], args: GraphStatusArgs): GraphNodeView[] {
  const from = args.from_date === undefined ? undefined : Date.parse(args.from_date);
  const to = args.to_date === undefined ? undefined : Date.parse(args.to_date);
  if ((from !== undefined && !Number.isFinite(from)) || (to !== undefined && !Number.isFinite(to))) {
    throw new Error("Invalid date window");
  }
  return nodes.filter((node) =>
    (args.node_id === undefined || node.nodeId === args.node_id) &&
    (args.query === undefined || `${node.nodeId} ${node.agent} ${node.prompt}`.toLowerCase().includes(args.query.toLowerCase())) &&
    (args.status === undefined || node.status === args.status) &&
    (args.agent === undefined || node.agent === args.agent) &&
    (from === undefined || (node.dispatchedAt !== undefined && node.dispatchedAt >= from)) &&
    (to === undefined || (node.settledAt !== undefined && node.settledAt <= to)),
  );
}

/**
 * Validate the target and limit boundary of a status query up front.
 *
 * A present target id is never treated as absent: an empty string names no
 * node/loop/run/graph and is refused by name rather than silently widening to
 * the whole inventory. `limit` is a non-negative integer, where `0` explicitly
 * selects no nodes; negative, fractional, NaN or infinite limits are refused
 * instead of being silently rounded away.
 */
function validateStatusArgs(args: GraphStatusArgs): void {
  const targets = ["graph_id", "run_id", "node_id", "loop_id"] as const;
  for (const key of targets) {
    const value = args[key];
    if (value !== undefined && value.length === 0) {
      throw new Error(`Invalid ${key}: must be a non-empty string when provided`);
    }
  }
  if (
    args.limit !== undefined &&
    (typeof args.limit !== "number" ||
      !Number.isSafeInteger(args.limit) ||
      args.limit < 0)
  ) {
    throw new Error("Invalid limit: must be a non-negative integer");
  }
}

function presentNode(node: GraphNodeView, includePrompt: boolean | undefined): Omit<GraphNodeView, "prompt"> & { prompt?: string } {
  const { prompt, ...summary } = node;
  return includePrompt ? { ...summary, prompt } : summary;
}

export function graphSnapshot(graph: GraphView, args: GraphStatusArgs) {
  validateStatusArgs(args);
  const run = args.run_id === undefined ? graph.current : graph.runs.find((item) => item.runId === args.run_id);
  if (args.run_id !== undefined && run === undefined) throw new Error(`Unknown run ${args.run_id}`);
  const loop = args.loop_id === undefined ? undefined : graph.declaration.loop_groups?.find((item) => item.id === args.loop_id);
  if (args.loop_id !== undefined && loop === undefined) throw new Error(`Unknown loop ${args.loop_id}`);
  let nodes = filterNodes(run?.nodes ?? graph.nodes, args);
  if (loop !== undefined) nodes = nodes.filter((node) => loop.nodes.includes(node.nodeId));
  if (args.node_id !== undefined && !(run?.nodes ?? graph.nodes).some((node) => node.nodeId === args.node_id)) {
    throw new Error(`Unknown node ${args.node_id}`);
  }
  const limit = args.limit ?? nodes.length;
  nodes = nodes.slice(0, limit);
  const selected = new Set(nodes.map((node) => node.nodeId));
  const attempts = run?.attempts.filter((attempt) => selected.has(attempt.nodeId)).map((attempt) => ({
    ...attempt,
    result: args.include_output || args.include_history || args.include_artifacts || args.include_evidence
      ? attempt.result
      : attempt.result === undefined ? undefined : {
        attemptId: attempt.result.attemptId, acceptedAt: attempt.result.acceptedAt,
      },
  }));
  return {
    graph_id: graph.graphId, plan_revision: graph.planRevision,
    run_id: run?.runId, phase: run?.phase ?? graph.phase, updated_at: run?.updatedAt ?? graph.updatedAt,
    nodes: nodes.map((node) => {
      const { nodeId, ...summary } = presentNode(node, args.include_prompt);
      return { node_id: nodeId, ...summary };
    }),
    attempts, control: run?.control, stop: run?.stop,
    approvals: run?.approvals ?? [], decisions: run?.decisions ?? [],
    budget: run?.budget, loops: run?.loops ?? [], unsettled_effects: run?.unsettledEffects ?? [],
    runs: args.include_history ? graph.runs.map((history) => ({
      ...history, nodes: history.nodes.map((node) => presentNode(node, args.include_prompt)),
    })) : graph.runs.map(({ runId, runSeq, phase }) => ({ runId, runSeq, phase })),
  };
}

/**
 * The STOPPING decisions a run still carries on DISPATCHED attempts.
 *
 * A node-scoped `failure`/`timeout` claims no run control fact — the run keeps
 * executing and its siblings still settle — so the compact summary would
 * otherwise report `control: undefined` and nothing else while an attempt sits
 * stopped with its dependents unreleased. The stopping-command classification
 * is the ledger's own set, so this view cannot drift from the guard the
 * acceptance core applies.
 */
function stoppedAttemptDecisions(view: ReturnType<typeof graphSnapshot>) {
  return view.decisions.filter(decision => STOPPING_CONTROL_COMMANDS.includes(decision.command) &&
    view.nodes.some(node => node.status === "dispatched" && node.attemptId === decision.attemptId));
}

function tree(graph: GraphView, args: GraphStatusArgs, view: ReturnType<typeof graphSnapshot>): string {
  const selected = new Map(view.nodes.map((node) => [node.node_id, node]));
  const emitted = new Set<string>();
  const lines: string[] = [];
  const visit = (id: string, depth: number) => {
    const node = selected.get(id);
    if (node === undefined) return;
    if (args.depth === undefined || depth <= args.depth) lines.push(`${"  ".repeat(depth)}${id} [${node.status}]${emitted.has(id) ? " (see above)" : ""}`);
    if (emitted.has(id)) return;
    emitted.add(id);
    for (const edge of graph.declaration.edges.filter((item) => item.from === id)) visit(edge.to, depth + 1);
  };
  for (const node of selected.values()) {
    if (!graph.declaration.edges.some((edge) => edge.to === node.node_id && selected.has(edge.from))) visit(node.node_id, 0);
  }
  for (const id of selected.keys()) if (!emitted.has(id)) visit(id, 0);
  return lines.join("\n");
}

/**
 * Whether a graph is visible in the selected scope.
 *
 * The omitted scope and `"session"` both restrict the inventory to the
 * caller's session graphs (`sessionIds`). An explicit `"persisted"` or
 * `"all"` scope asks for the wider inventory and leaves filtering to the
 * other arguments.
 */
function isVisibleInScope(
  graph: GraphView,
  args: GraphStatusArgs,
  sessionIds: ReadonlySet<string>,
): boolean {
  return (args.scope !== undefined && args.scope !== "session") || sessionIds.has(graph.graphId);
}

export function renderGraphQuery(
  query: GraphQueryResult,
  args: GraphStatusArgs,
  sessionIds: ReadonlySet<string>,
  workspaceRoot?: string,
): string {
  validateStatusArgs(args);
  const hasNodeTarget = args.node_id !== undefined;
  const hasLoopTarget = args.loop_id !== undefined;
  const hasTarget = args.graph_id !== undefined || hasNodeTarget || hasLoopTarget;
  if (query.blocked !== undefined) throw new Error(`Graph store unreadable: ${query.blocked}`);
  if (args.graph_id !== undefined) {
    const refused = query.refused.find((item) => item.graphId === args.graph_id);
    if (refused !== undefined) throw new Error(`Graph ${refused.graphId} is unreadable: ${refused.reason}`);
  }
  let graphs = query.graphs.filter((graph) => isVisibleInScope(graph, args, sessionIds));
  if (args.graph_id !== undefined) graphs = graphs.filter((graph) => graph.graphId === args.graph_id);
  else if (hasNodeTarget || hasLoopTarget) {
    graphs = graphs.filter((graph) => hasNodeTarget
      ? graph.nodes.some((node) => node.nodeId === args.node_id)
      : graph.declaration.loop_groups?.some((loop) => loop.id === args.loop_id));
    if (graphs.length > 1) throw new Error("Ambiguous target; provide graph_id");
  }
  if (hasTarget && graphs.length === 0) {
    if (query.refused.length > 0) throw new Error(`Target unresolved: unreadable graphs ${query.refused.map((item) => item.graphId).join(", ")}`);
    throw new Error("Unknown graph in the selected scope");
  }
  // THE PAIR IS BUILT ONCE. The tree render needs BOTH the graph (its
  // declaration edges) and the snapshot of it, so carrying them together is
  // what keeps the two facts associated: an index shared between two passes
  // would silently break the day a filter is added between them.
  const entries = graphs.map((graph) => ({ graph, view: graphSnapshot(graph, args) }));
  let text: string;
  if (args.group_by) {
    const groups = new Map<string, number>();
    for (const { view } of entries) for (const node of view.nodes) {
      if (node.status !== "settled" || node.settledAt === undefined) continue;
      const key = args.group_by === "agent" ? node.agent : new Date(node.settledAt).toISOString().slice(0, args.group_by === "day" ? 10 : 13);
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    text = JSON.stringify({ groups: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ key, count })) }, null, 2);
  } else if (args.format === "json") {
    text = JSON.stringify(hasTarget ? entries[0]?.view : { graphs: entries.map(({ view }) => view), refused: query.refused }, null, 2);
  } else {
    text = entries.map(({ graph, view }) => {
      const rows = args.format === "tree" ? tree(graph, args, view) : view.nodes.map((node) => `  ${node.node_id} [${node.status}] ${node.agent}`).join("\n");
      // A run with no control fact names the attempts a node-scoped stop ended;
      // a run that carries one (and a run with no stopping decision at all)
      // renders exactly as it did before.
      const stopped = stoppedAttemptDecisions(view);
      return `Graph ${view.graph_id} [phase: ${view.phase}]\n${rows}\n` + JSON.stringify({
        control: view.control, stop: view.stop,
        ...(view.control === undefined && stopped.length > 0 ? { decisions: stopped } : {}),
        approvals: view.approvals.length ? view.approvals : undefined,
        unsettled_effects: view.unsettled_effects.length ? view.unsettled_effects : undefined,
        ...(args.include_budget ? { budget: view.budget } : {}),
        ...(args.include_loops || args.include_progress ? { loops: view.loops } : {}),
        ...(args.include_prompt ? { prompts: view.nodes.map(({ node_id, prompt }) => ({ node_id, prompt })) } : {}),
        ...(args.include_output || args.include_artifacts || args.include_evidence ? { attempts: view.attempts } : {}),
        ...(args.include_history ? { runs: view.runs, decisions: view.decisions } : {}),
      }, null, 2);
    }).join("\n\n");
    if (text.length === 0) text = "No readable graphs in this scope. Call graph_declare to declare one.";
    if (query.refused.length) text += `\nUnreadable graphs: ${query.refused.map((item) => `${item.graphId}: ${item.reason}`).join("; ")}`;
  }
  if (args.export_path !== undefined) {
    const written = writeFileWithinRoot(workspaceRoot ?? "", args.export_path, text);
    return `Exported graph query to ${written}`;
  }
  if (args.max_chars !== undefined && args.max_chars > 0 && args.format !== "json") {
    const start = args.tail ? Math.max(0, text.length - args.max_chars) : Math.max(0, args.offset ?? 0);
    return text.slice(start, start + args.max_chars);
  }
  return text;
}
