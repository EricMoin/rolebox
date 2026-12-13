import { JoinStrategy } from "../../constants.ts";
import type {
  CompiledEdge,
  CompiledNode,
  CompiledPlan,
  JoinTopology,
} from "../compiler/plan.ts";
import { readQuorum, resolveJoinStrategy } from "../domain/join.ts";
import type {
  OutcomeArrival,
  OutcomeNodeState,
  OutcomeNodeStatus,
} from "./state-model.ts";
import { malformedState } from "./state-errors.ts";

/**
 * The per-plan topology index computed once and cached per topology object.
 *
 * `feederSourcesOf`, `entryNodesOf`, `materializeArrivals` and the arm
 * resolution all run inside acceptance write transactions; rebuilding the
 * same loop-edge set / feeder lists / outgoing-edge map on every call makes
 * the hot path multiply node, edge and loop-group counts. A WeakMap keyed by
 * the (immutable) plan topology keeps the index bounded to the plans live in
 * the process while preserving every reader's exact ordering.
 */
interface PlanTopologyIndex {
  readonly loopEdges: ReadonlySet<string>;
  readonly feeders: ReadonlyMap<string, readonly string[]>;
  readonly outgoing: ReadonlyMap<string, readonly CompiledEdge[]>;
  readonly entries: readonly CompiledNode[];
  readonly nodeIds: ReadonlySet<string>;
}

const TOPOLOGY_INDEX = new WeakMap<JoinTopology, PlanTopologyIndex>();
const EMPTY_FEEDERS: readonly string[] = Object.freeze([]);
const EMPTY_EDGES: readonly CompiledEdge[] = Object.freeze([]);

function edgeKey(from: string, to: string, outcome: string): string {
  return from + "\u0000" + to + "\u0000" + outcome;
}

function topologyIndexOf(plan: JoinTopology): PlanTopologyIndex {
  const cached = TOPOLOGY_INDEX.get(plan);
  if (cached !== undefined) return cached;
  // One plan may carry several loop groups that contain the same edge; the
  // edge is a continuation edge once and the key set deduplicates it.
  const loopEdges = new Set<string>();
  for (const group of plan.loopGroups) {
    const members = new Set(group.nodes);
    for (const edge of plan.edges) {
      if (
        edge.outcome === group.continuationOutcome &&
        members.has(edge.from) &&
        members.has(edge.to)
      ) {
        loopEdges.add(edgeKey(edge.from, edge.to, edge.outcome));
      }
    }
  }
  const feederLists = new Map<string, string[]>();
  const seenFeeders = new Map<string, Set<string>>();
  const outgoingLists = new Map<string, CompiledEdge[]>();
  const targeted = new Set<string>();
  for (const edge of plan.edges) {
    const outgoing = outgoingLists.get(edge.from);
    if (outgoing === undefined) outgoingLists.set(edge.from, [edge]);
    else outgoing.push(edge);
    if (loopEdges.has(edgeKey(edge.from, edge.to, edge.outcome))) continue;
    targeted.add(edge.to);
    let seen = seenFeeders.get(edge.to);
    if (seen === undefined) {
      seen = new Set<string>();
      seenFeeders.set(edge.to, seen);
    }
    if (seen.has(edge.from)) continue;
    seen.add(edge.from);
    const list = feederLists.get(edge.to);
    if (list === undefined) feederLists.set(edge.to, [edge.from]);
    else list.push(edge.from);
  }
  const feeders = new Map<string, readonly string[]>();
  for (const [target, list] of feederLists) feeders.set(target, Object.freeze(list));
  const outgoing = new Map<string, readonly CompiledEdge[]>();
  for (const [source, list] of outgoingLists) outgoing.set(source, Object.freeze(list));
  const entries = Object.freeze(plan.nodes.filter((node) => !targeted.has(node.id)));
  const nodeIds = new Set(plan.nodes.map((node) => node.id));
  const index: PlanTopologyIndex = Object.freeze({
    loopEdges,
    feeders,
    outgoing,
    entries,
    nodeIds,
  });
  TOPOLOGY_INDEX.set(plan, index);
  return index;
}

/**
 * Declared over {@link JoinTopology}, not the whole plan: this reader and
 * {@link feederSourcesOf} read only the topology, so a rule that reaches for a
 * fourth plan field must widen the parameter instead of reading `undefined`.
 */
export function entryNodesOf(plan: JoinTopology): readonly CompiledNode[] {
  return topologyIndexOf(plan).entries;
}

/**
 * The nodes a consumer's JOIN waits for: the sources of its in-edges, MINUS the
 * loop continuation edges of the declared loop groups they belong to.
 *
 * A continuation edge is a ROUTING edge, not a feeder. It says "another round
 * was asked for", and the member it points at is reached by that round — it is
 * not an upstream result the target consumes, and it can never precede the
 * target. Counting it would let a join node that also carries its own group's
 * back-edge demand an arrival from the node it must run BEFORE, which is
 * unsatisfiable by construction: the node would never be dispatched and the
 * declared loop could never be traversed. This is the SAME edge class
 * {@link entryNodesOf} already excludes when it decides which nodes are
 * dispatched at start, so both readers of "upstream" agree.
 *
 * Everything else is unchanged: a repeated (from, outcome) pair counts once, a
 * non-membership edge counts, and `join: "all"` still waits for every feeder
 * this function returns.
 */
export function feederSourcesOf(plan: JoinTopology, targetId: string): readonly string[] {
  return topologyIndexOf(plan).feeders.get(targetId) ?? EMPTY_FEEDERS;
}

export function materializeArrivals(
  plan: CompiledPlan,
  nodes: readonly OutcomeNodeState[],
  suppressed?: ReadonlySet<string>,
): ReadonlyMap<string, readonly OutcomeArrival[]> {
  const index = topologyIndexOf(plan);
  const entries = new Map<string, OutcomeNodeState>();
  for (const entry of nodes) entries.set(entry.nodeId, entry);
  const arrivals = new Map<string, OutcomeArrival[]>();
  for (const node of plan.nodes) arrivals.set(node.id, []);
  const seenSources = new Map<string, Set<string>>();
  for (const source of plan.nodes) {
    if (suppressed?.has(source.id)) continue;
    const entry = entries.get(source.id);
    if (entry === undefined || entry.status !== "settled") continue;
    const outcomeId = entry.outcomeId;
    const attemptId = entry.attemptId;
    if (outcomeId === undefined || attemptId === undefined) continue;
    const arrival: OutcomeArrival = Object.freeze({
      from: source.id,
      outcome: outcomeId,
      attemptId,
    });
    for (const edge of index.outgoing.get(source.id) ?? EMPTY_EDGES) {
      if (edge.outcome !== outcomeId) continue;
      const list = arrivals.get(edge.to);
      if (list === undefined) continue;
      let seen = seenSources.get(edge.to);
      if (seen === undefined) {
        seen = new Set<string>();
        seenSources.set(edge.to, seen);
      }
      // A feeder holds at most one arrival per target, however many matching
      // edges route its outcome to the target.
      if (seen.has(source.id)) continue;
      seen.add(source.id);
      list.push(arrival);
    }
  }
  const frozen = new Map<string, readonly OutcomeArrival[]>();
  for (const [nodeId, list] of arrivals) frozen.set(nodeId, Object.freeze(list));
  return frozen;
}

/**
 * Whether one join is satisfied by a set of sources that have already arrived,
 * read against the feeder count of the declared strategy.
 *
 * The one reading of every strategy, shared by the arm decision
 * ({@link resolveArmSet}) and by the declare-time feasibility check: `all`
 * wants every feeder, `any` wants one, `quorum:N` wants N, and a node with no
 * feeder is never waited for. A reader asking "will this join EVER be
 * satisfied" passes the sources that can still arrive, which is the same
 * question the arm decision asks about the arrivals it has.
 */
export function joinSatisfiedBy(
  target: CompiledNode,
  arrived: ReadonlySet<string>,
  feeders: readonly string[],
): boolean {
  if (feeders.length === 0) return true;
  let count = 0;
  for (const feeder of feeders) {
    if (arrived.has(feeder)) count += 1;
  }
  const strategy = resolveJoinStrategy(target.join);
  if (typeof strategy === "object") {
    const quorum = readQuorum(strategy);
    return quorum !== undefined && count >= quorum;
  }
  if (strategy === JoinStrategy.Any) return count >= 1;
  return count === feeders.length;
}

export function joinSatisfiedFor(
  plan: CompiledPlan,
  target: CompiledNode,
  arrivals: readonly OutcomeArrival[],
): boolean {
  return joinSatisfiedBy(
    target,
    new Set(arrivals.map((arrival) => arrival.from)),
    feederSourcesOf(plan, target.id),
  );
}

export function resolveArmSet(
  plan: CompiledPlan,
  nodes: readonly OutcomeNodeState[],
  armable: readonly CompiledNode[],
  notInFlight?: ReadonlySet<string>,
): ReadonlySet<string> {
  const index = topologyIndexOf(plan);
  const entries = new Map<string, OutcomeNodeState>();
  for (const entry of nodes) entries.set(entry.nodeId, entry);
  // Only the armable targets are ever queried, so arrivals are accumulated as
  // per-target sender sets rather than re-materializing the whole graph each
  // round. The suppressed set shrinks as nodes are eliminated; a settled node
  // that leaves it contributes its old arrival on the NEXT round, preserving
  // the round-by-round fixed point the full materialization expressed.
  const arrived: Map<string, Set<string>> = new Map();
  for (const node of armable) {
    if (!arrived.has(node.id)) arrived.set(node.id, new Set<string>());
  }
  const suppressed = new Set<string>();
  for (const node of armable) {
    if (notInFlight?.has(node.id) === true) continue;
    suppressed.add(node.id);
  }
  const addSettledSource = (sourceId: string): void => {
    if (!index.nodeIds.has(sourceId)) return;
    const entry = entries.get(sourceId);
    if (entry === undefined || entry.status !== "settled") return;
    const outcomeId = entry.outcomeId;
    if (outcomeId === undefined || entry.attemptId === undefined) return;
    for (const edge of index.outgoing.get(sourceId) ?? EMPTY_EDGES) {
      if (edge.outcome !== outcomeId) continue;
      const targetArrivals = arrived.get(edge.to);
      if (targetArrivals === undefined) continue;
      targetArrivals.add(sourceId);
    }
  };
  for (const node of plan.nodes) {
    if (suppressed.has(node.id)) continue;
    addSettledSource(node.id);
  }
  const emptyArrivals: ReadonlySet<string> = new Set();
  const notArmed = new Set<string>();
  for (let round = 0; round <= armable.length; round += 1) {
    let grew = false;
    const newlyNotArmed: string[] = [];
    for (const node of armable) {
      if (notArmed.has(node.id)) continue;
      const entry = entries.get(node.id);
      const feeders = index.feeders.get(node.id) ?? EMPTY_FEEDERS;
      if (
        entry === undefined ||
        !joinSatisfiedBy(node, arrived.get(node.id) ?? emptyArrivals, feeders)
      ) {
        notArmed.add(node.id);
        newlyNotArmed.push(node.id);
        grew = true;
      }
    }
    if (!grew) break;
    for (const nodeId of newlyNotArmed) {
      addSettledSource(nodeId);
    }
  }
  const armed = new Set<string>();
  for (const node of armable) {
    if (!notArmed.has(node.id)) armed.add(node.id);
  }
  return armed;
}

/**
 * The node-progress projection {@link unsatisfiablePendingNodes} reads: each
 * entry's identity and status, plus its recorded arrivals when the caller has
 * them.
 *
 * Declared over this projection rather than the full {@link OutcomeNodeState}
 * union so a reader that reaches for a field outside it must widen the parameter
 * instead of reading `undefined` — the same discipline {@link entryNodesOf}
 * applies to the plan topology. Only `arrivals` joins identity and status
 * here, because a feeder that ALREADY ARRIVED cannot be classified as lost like
 * one that settled without routing to this node.
 */
export interface OutcomeNodeProgress {
  readonly nodeId: string;
  readonly status: OutcomeNodeStatus;
  /**
   * The node's recorded arrivals, when the caller has them (the full state
   * entry does). A feeder that ALREADY ARRIVED is not a feeder whose arrival
   * can never come: omitting arrivals is allowed for a status-only check, and
   * treats every settled feeder without a recorded arrival as lost.
   */
  readonly arrivals?: readonly OutcomeArrival[];
}

/**
 * The nodes a RUN can still reach: the ones already in flight, plus every node
 * some node still in play can still route to.
 *
 * A node is in play while it is DISPATCHED (it will settle) or while it could
 * still be dispatched (it is PENDING and a node in play can still route an edge
 * to it). A settled node is NOT in play: it routed the one outcome it settled
 * on, and only a declared loop can put it back in flight — which this reader
 * does not assume, so it reports a node whose arrivals can only come from
 * settled nodes as unreachable. That is the conservative direction: a run is
 * never told it has abandoned work it can still reach.
 */
function stillReachableNodes(
  plan: CompiledPlan,
  nodes: readonly OutcomeNodeProgress[],
): ReadonlySet<string> {
  const statusOf = new Map<string, OutcomeNodeState["status"]>();
  for (const entry of nodes) statusOf.set(entry.nodeId, entry.status);
  const reachable = new Set<string>();
  for (const node of plan.nodes) {
    if (statusOf.get(node.id) === "dispatched") reachable.add(node.id);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of plan.nodes) {
      if (reachable.has(node.id) || statusOf.get(node.id) === "settled") continue;
      const reachedBy = plan.edges.some(
        (edge) => edge.to === node.id && reachable.has(edge.from),
      );
      if (!reachedBy) continue;
      reachable.add(node.id);
      grew = true;
    }
  }
  return reachable;
}

/**
 * The PENDING nodes of this state whose join can NEVER be satisfied anymore,
 * and the feeder of each whose arrival can never come.
 *
 * A pending node is STRANDED when its join cannot be satisfied even by the
 * most optimistic future — every feeder that has not already arrived either
 * settled without routing to it or is itself unreachable, so waiting longer
 * cannot arm the node. The feasibility question is asked through the DECLARED
 * join strategy ({@link joinSatisfiedBy}), not "any feeder is missing":
 * feeders that already arrived count as arrived, and feeders still in play
 * (dispatched or reachable pending) count as potentially arriving, so a join
 * `any` or `quorum:N` that remaining feeders can still satisfy is not stranded.
 * `blocked` names only the feeders whose arrival can never come (already
 * arrived feeders are excluded), and a loop continuation edge is not counted
 * as a feeder because {@link feederSourcesOf} excludes it.
 *
 * This is the declaration-side question the runtime cannot answer for itself —
 * whether the work a run still holds is work it can still reach. A status-only
 * projection without `arrivals` treats a settled feeder as not arrived.
 */
export function unsatisfiablePendingNodes(
  plan: CompiledPlan,
  nodes: readonly OutcomeNodeProgress[],
): Readonly<Record<string, readonly string[]>> {
  const statusOf = new Map<string, OutcomeNodeState["status"]>();
  const arrivalsOf = new Map<string, readonly OutcomeArrival[]>();
  for (const entry of nodes) {
    statusOf.set(entry.nodeId, entry.status);
    if (entry.arrivals !== undefined) arrivalsOf.set(entry.nodeId, entry.arrivals);
  }
  const reachable = stillReachableNodes(plan, nodes);
  const blocked: [string, readonly string[]][] = [];
  for (const node of plan.nodes) {
    if (statusOf.get(node.id) !== "pending") continue;
    const feeders = feederSourcesOf(plan, node.id);
    if (feeders.length === 0) continue;
    const arrived = new Set<string>();
    for (const arrival of arrivalsOf.get(node.id) ?? []) {
      arrived.add(arrival.from);
    }
    const possible = new Set<string>();
    const lost: string[] = [];
    for (const feeder of feeders) {
      if (arrived.has(feeder)) {
        possible.add(feeder);
        continue;
      }
      if (reachable.has(feeder)) {
        possible.add(feeder);
        continue;
      }
      lost.push(feeder);
    }
    if (joinSatisfiedBy(node, possible, feeders)) continue;
    blocked.push([node.id, Object.freeze(lost)]);
  }
  return Object.freeze(Object.fromEntries(blocked));
}

export function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) {
    if (!b.has(id)) return false;
  }
  return true;
}

function sameArrivals(
  a: readonly OutcomeArrival[],
  b: readonly OutcomeArrival[],
): boolean {
  if (a.length !== b.length) return false;
  return a.every((arrival, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      arrival.from === other.from &&
      arrival.outcome === other.outcome &&
      arrival.attemptId === other.attemptId
    );
  });
}

function describeArrivals(arrivals: readonly OutcomeArrival[]): string {
  return (
    "[" +
    arrivals
      .map(
        (arrival) =>
          JSON.stringify(arrival.from + ":" + arrival.outcome + "@" + arrival.attemptId),
      )
      .join(", ") +
    "]"
  );
}

export function verifyArrivals(
  plan: CompiledPlan,
  nodes: readonly OutcomeNodeState[],
): void {
  const canonical = materializeArrivals(plan, nodes);
  nodes.forEach((entry, index) => {
    const expected = canonical.get(entry.nodeId) ?? [];
    const recorded = entry.arrivals;
    if (!sameArrivals(recorded, expected)) {
      throw malformedState(
        "nodes[" + index + "].arrivals is " + describeArrivals(recorded) +
        ", but the node entries and the plan's edges corroborate " +
        describeArrivals(expected) +
        " — the arrival list is refused rather than trusted or silently corrected",
      );
    }
  });
}

