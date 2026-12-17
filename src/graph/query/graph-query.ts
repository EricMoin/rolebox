import { buildBudgetReport, nodeBudgetLimitsOf } from "../domain/budget.ts";
import { readOutcomeGraphState } from "../outcome/graph-state.ts";
import { decodeStoredDefinition, describeStoreVerdict } from "../persistence/declared-record.ts";
import type { GraphStore } from "../store/graph-store.ts";
import { loadGraphStoreSync } from "../store/load.ts";
import type { CompiledNode, CompiledPlan } from "../compiler/plan.ts";
import type {
  AcceptedEventRecord,
  AcceptedResultRecord,
  BudgetReservationRecord,
  StoredRunIdentity,
} from "../ledger/types.ts";
import type { OutcomeArrival } from "../outcome/arrival.ts";
import type { DownstreamInputRefusal, ResolvedInput } from "../outcome/inputs.ts";
import type { OutcomeNodeState, OutcomeNodeStatus } from "../outcome/state-model.ts";
import type { ExecutionBindingRecord } from "../store/records.ts";
import { errorText } from "../../utils/error-text.ts";

/**
 * Compare attempt ids by their numeric `#N` ordinal.
 *
 * The ordinal is the LAST `#`-delimited decimal suffix, because a node id may
 * itself contain `#` (`a#b` mints `a#b#1`). The suffix is compared as an exact
 * normalized digit string (leading zeros ignored) rather than a JS `Number`, so
 * ordinals beyond `Number.MAX_SAFE_INTEGER` keep their exact order. Equal
 * ordinals (including `#01` and `#1`) fall back to text order; ids without an
 * ordinal sort after ordinary attempts by their text, so a malformed row can
 * never turn the ordering into a NaN or overflowing comparator.
 */
export function compareAttemptIds(a: string, b: string): number {
  const ordinal = (value: string): string | undefined => {
    const match = /#([0-9]+)$/.exec(value);
    return match === null ? undefined : match[1].replace(/^0+(?=\d)/, "");
  };
  const left = ordinal(a);
  const right = ordinal(b);
  if (left !== undefined && right !== undefined && left !== right) {
    if (left.length !== right.length) return left.length < right.length ? -1 : 1;
    return left < right ? -1 : 1;
  }
  if (left === undefined && right !== undefined) return 1;
  if (left !== undefined && right === undefined) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Prompt-free, read-only compiled topology of one graph. The benchmark
 * observation collector projects graph shape from this instead of re-deriving
 * node/edge/loop semantics from tool transcripts.
 */
export interface GraphTopologyView {
  readonly edges: readonly { readonly from: string; readonly to: string; readonly outcome: string }[];
  readonly loopGroups: readonly {
    readonly id: string;
    readonly nodes: readonly string[];
    readonly maxTraversals: number;
    readonly continuationOutcome: string;
    readonly exitOutcome: string;
  }[];
  readonly terminalOutcomes: readonly { readonly nodeId: string; readonly outcome: string }[];
}

/** The read-only projection of one plan node (and its current run state when any). */
export interface GraphNodeView {
  readonly nodeId: string;
  readonly agent: string;
  readonly prompt: string;
  readonly status: OutcomeNodeStatus;
  readonly attemptId: string | undefined;
  readonly outcomeId: string | undefined;
  readonly dispatchedAt: number | undefined;
  readonly settledAt: number | undefined;
  readonly inputs: readonly ResolvedInput[] | undefined;
  readonly inputRefusals: readonly DownstreamInputRefusal[] | undefined;
  readonly arrivals: readonly OutcomeArrival[] | undefined;
}

interface GraphAttemptView {
  readonly nodeId: string;
  readonly attemptId: string;
  readonly effectId: string;
  readonly armedAt: number;
  readonly execution: ExecutionBindingRecord | undefined;
  readonly accepted: AcceptedEventRecord | undefined;
  readonly result: AcceptedResultRecord | undefined;
  readonly budget: BudgetReservationRecord;
}

function projectNode(
  node: CompiledNode,
  current: OutcomeNodeState | undefined,
): GraphNodeView {
  return {
    nodeId: node.id,
    agent: node.agent,
    prompt: node.prompt,
    status: current?.status ?? "pending",
    attemptId: current?.attemptId,
    outcomeId: current?.outcomeId,
    dispatchedAt: current?.dispatchedAt,
    settledAt: current?.settledAt,
    inputs: current?.inputs,
    inputRefusals: current?.inputRefusals,
    arrivals: current?.arrivals,
  };
}

function buildAttemptView(
  store: GraphStore,
  graphId: string,
  events: ReadonlyMap<string, AcceptedEventRecord>,
  reservation: BudgetReservationRecord,
): GraphAttemptView {
  return {
    nodeId: reservation.nodeId,
    attemptId: reservation.attemptId,
    effectId: reservation.effectId,
    armedAt: reservation.reservedAt,
    execution: store.readExecution({
      graphId,
      attemptId: reservation.attemptId,
      effectId: reservation.effectId,
    }),
    accepted: events.get(reservation.attemptId),
    result: store.readAcceptedResult(graphId, reservation.attemptId),
    budget: reservation,
  };
}

function buildRunView(
  store: GraphStore,
  graphId: string,
  plan: CompiledPlan,
  events: ReadonlyMap<string, AcceptedEventRecord>,
  run: StoredRunIdentity,
) {
  const record = store.readGraphStateOf(graphId, run.runId);
  const state = record === undefined ? undefined : readOutcomeGraphState(record, plan);
  const control = store.readRunControlOf(graphId, run.runId);
  const attempts = store.budget
    .reservationsOf(graphId, run.runId)
    .slice()
    .sort((a, b) => a.reservedAt - b.reservedAt || compareAttemptIds(a.attemptId, b.attemptId))
    .map((reservation) => buildAttemptView(store, graphId, events, reservation));
  return {
    ...run,
    phase: control === undefined ? state?.phase ?? "ready" : "stopped",
    updatedAt: Math.max(record?.updatedAt ?? run.startedAt, control?.decidedAt ?? 0),
    // Expose the decoded state's own phase beside the projection: `phase`
    // folds a run control fact to "stopped", while the notification drain
    // needs the body's phase without re-reading the row. The whole body is
    // deliberately not exposed because run views are serialized by
    // graph_status/graph_audit.
    ...(state === undefined ? {} : { recordedPhase: state.phase }),
    control,
    stop: state?.stop,
    attempts,
    nodes: plan.nodes.map((node) =>
      projectNode(node, state?.nodes.find((item) => item.nodeId === node.id)),
    ),
    loops: plan.loopGroups.map((loop) => ({
      ...loop,
      traversals: state?.loopTraversals[loop.id] ?? 0,
      progress: state?.loopProgress?.[loop.id],
    })),
    approvals: store.approvalRequestsOf(graphId, run.runId),
    decisions: store.controlDecisions(graphId, run.runId),
    unsettledEffects: store.pendingEffects(graphId, run.runId).map(({ payload: _payload, ...effect }) => effect),
    budget: buildBudgetReport({
      graphId,
      runId: run.runId,
      planRevision: plan.planRevision,
      runLimits: plan.budget,
      nodes: plan.nodes.map((node) => {
        const budget = nodeBudgetLimitsOf(node.budget);
        if (budget.kind !== "ok") throw new Error(`Invalid budget for ${node.id}`);
        return { nodeId: node.id, limits: budget.limits };
      }),
      usage: store.budget.budgetUsageOf(graphId, run.runId),
    }),
  };
}

/** Read inside the caller's snapshot so definition, attempts and results agree. */
export function readGraphView(store: GraphStore, graphId: string) {
  const row = store.readDefinition(graphId);
  if (row === undefined) throw new Error(`Unknown graph ${JSON.stringify(graphId)}`);
  const decoded = decodeStoredDefinition(row);
  if (decoded.kind === "refused") {
    throw new Error(decoded.issues.map((issue) => `${issue.code}: ${issue.message}`).join("; "));
  }
  const { plan, declaration, recordedAt } = decoded.declared;
  const events = new Map(store.acceptedEvents(graphId).map((event) => [event.attemptId, event]));
  const runs = store.runsOf(graphId).map((run) => buildRunView(store, graphId, plan, events, run));
  const currentId = store.readRun(graphId)?.runId;
  const current = runs.find((run) => run.runId === currentId);
  const topology: GraphTopologyView = {
    edges: plan.edges.map((edge) => ({ from: edge.from, to: edge.to, outcome: edge.outcome })),
    // Progress policy text stays out of the projection: only shape fields are
    // exposed, so the benchmark collector never publishes loop policy words.
    loopGroups: plan.loopGroups.map((loop) => ({
      id: loop.id,
      nodes: [...loop.nodes],
      maxTraversals: loop.maxTraversals,
      continuationOutcome: loop.continuationOutcome,
      exitOutcome: loop.exitOutcome,
    })),
    terminalOutcomes: plan.terminalOutcomes.map((terminal) => ({
      nodeId: terminal.nodeId,
      outcome: terminal.outcome,
    })),
  };
  const origin = store.readInvocationOrigin(graphId);
  return {
    graphId,
    planRevision: plan.planRevision,
    declaration,
    recordedAt,
    ...(origin !== undefined ? { origin } : {}),
    topology,
    phase: current?.phase ?? "ready",
    updatedAt: current?.updatedAt ?? recordedAt,
    nodes: current?.nodes ?? plan.nodes.map((node) => projectNode(node, undefined)),
    current,
    runs,
  };
}

export type GraphView = ReturnType<typeof readGraphView>;
export interface GraphQueryResult {
  readonly graphs: readonly GraphView[];
  readonly refused: readonly { graphId: string; reason: string }[];
  readonly blocked?: string;
}

/** Read-only inventory. Never initializes a missing store or repairs an unreadable one. */
export function queryGraphs(storeDirectory: string, sessionId?: string): GraphQueryResult {
  const loaded = loadGraphStoreSync(storeDirectory);
  if (loaded.kind === "absent") return { graphs: [], refused: [] };
  if (loaded.kind !== "valid") return { graphs: [], refused: [], blocked: sessionId ? "Graph store unavailable for this session" : describeStoreVerdict(loaded) };
  const store = loaded.value;
  try {
    return store.readOnlySnapshot(() => {
      const graphs: GraphView[] = [];
      const refused: { graphId: string; reason: string }[] = [];
      for (const graphId of store.definitionGraphIds()) {
        if (sessionId && store.readInvocationOrigin(graphId)?.sessionId !== sessionId) continue;
        try { graphs.push(readGraphView(store, graphId)); }
        catch (error) { refused.push({ graphId, reason: errorText(error) }); }
      }
      graphs.sort((a, b) => b.updatedAt - a.updatedAt);
      return { graphs, refused };
    });
  } catch (error) {
    return { graphs: [], refused: [], blocked: sessionId ? "Graph inventory unavailable for this session" : errorText(error) };
  } finally {
    store.close();
  }
}
