/** Pure graph transitions. Persistence decoding and join materialization have separate owners. */


import type {
  CompiledPlan
} from "../compiler/plan.ts";
import { isCyclicComponent, stronglyConnectedComponents } from "../cycle-detection.ts";
import type { AcceptedDecision } from "./acceptance.ts";
import {
  attemptCredentialBinding,
  attemptCredentialDigest, mintAttemptCredential,
  type AttemptCredentialSource
} from "./attempt-credential.ts";
import {
  compareProgress,
  type OutcomeLoopProgress,
  type ProgressProjection,
  type ProgressReport
} from "./progress.ts";
import {
  type HostInvocationIdentity
} from "./host-identity.ts";
import {
  assembleDownstreamInput, type AcceptedResultReading,
  type DownstreamInput, type ResolvedInput
} from "./inputs.ts";

import { type OutcomeNodeState, type OutcomeGraphPhase, type OutcomeProgressStalledStop, type OutcomeUnreachablePendingNodeStop, type OutcomeStop, type OutcomeGraphState, CURRENT_OUTCOME_STATE_BODY } from "./state-model.ts";
import { describeOutcomeStop } from "./state-codec.ts";
import { isEpochMilliseconds } from "./epoch.ts";
import { materializeArrivals, resolveArmSet, sameMembers, unsatisfiablePendingNodes } from "./join-state.ts";
export * from "./state-model.ts";
export * from "./state-codec.ts";
export * from "./state-errors.ts";
export { entryNodesOf, feederSourcesOf, unsatisfiablePendingNodes } from "./join-state.ts";

const ADVANCEABLE_STATE_BODY_VERSIONS: readonly number[] = Object.freeze([CURRENT_OUTCOME_STATE_BODY]);

export type OutcomeAdvanceRefusalCode =

  | "unknown-node"

  | "node-not-dispatched"

  | "attempt-mismatch"

  | "no-route"

  | "reentry-outside-loop"

  | "graph-stopped"

  | "progress-unbound"

  | "state-ledger-disagreement"

  | "unsupported-state-version"

  | "invalid-timestamp";

export class OutcomeAdvanceRefusedError extends Error {
  readonly code: OutcomeAdvanceRefusalCode;

  constructor(code: OutcomeAdvanceRefusalCode, message: string) {
    super(message);
    this.name = "OutcomeAdvanceRefusedError";
    this.code = code;
  }
}

export interface OutcomeDispatchIntent {
  readonly nodeId: string;
  readonly attemptId: string;
  readonly agent: string;
  readonly prompt: string;

  readonly credential: string;

  readonly inputs: readonly ResolvedInput[];
}

export interface OutcomeAdvance {
  readonly state: OutcomeGraphState;
  readonly dispatches: readonly OutcomeDispatchIntent[];

  readonly progress: readonly ProgressReport[];
}

export interface OutcomeAdvanceInput {
  readonly plan: CompiledPlan;
  readonly state: OutcomeGraphState;

  readonly decision: AcceptedDecision;

  readonly now: number;

  readonly mintCredential: AttemptCredentialSource;

  readonly readAcceptedResult?: (attemptId: string) => AcceptedResultReading;

  readonly progress?: readonly ProgressProjection[];

  readonly dispatchIdentity?: HostInvocationIdentity;
}

function sharedLoopGroup(
  plan: CompiledPlan,
  from: string,
  to: string,
): CompiledPlan["loopGroups"][number] | undefined {
  for (const group of plan.loopGroups) {
    if (group.nodes.includes(from) && group.nodes.includes(to)) return group;
  }
  return undefined;
}

/**
 * The loop groups ONE accepted outcome traverses.
 *
 * A group is traversed when:
 * - the outcome is the group's declared `continuationOutcome` and the source
 *   node is a member (the declared round trigger), OR
 * - the outcome routes along an in-group edge that lies on a directed cycle of
 *   the group's non-continuation subgraph AND re-enters an already-settled
 *   member (or the settling node itself). The compiler now refuses declarations
 *   with such a cycle, but a plan persisted by an older build (or a hand-built
 *   legacy plan) can still carry one; counting that member→member re-entry
 *   against the group's traversals — and measuring it for progress — is what
 *   keeps the hard cap honest instead of letting a second back-edge repeat for
 *   free.
 *
 * `nodes` is the state BEFORE this advance's accepted outcome is reflected,
 * except that the settling node (`nodeId`) is treated as settled for a
 * self-loop edge. Progress measurement outside the transaction and traversal
 * accounting inside it BOTH call this function with that same pre-advance
 * node status view, so a group's progress policy governs exactly the rounds
 * its cap counts.
 */
export function loopGroupsTraversedBy(
  plan: CompiledPlan,
  nodes: readonly OutcomeNodeState[],
  nodeId: string,
  outcomeId: string,
): readonly CompiledPlan["loopGroups"][number][] {
  const traversed = new Set<CompiledPlan["loopGroups"][number]>();
  for (const group of plan.loopGroups) {
    if (group.nodes.includes(nodeId) && group.continuationOutcome === outcomeId) {
      traversed.add(group);
    }
  }
  const successors = plan.edges.filter(
    (edge) => edge.from === nodeId && edge.outcome === outcomeId,
  );
  if (successors.length > 0) {
    const statusOf = new Map(nodes.map((node) => [node.nodeId, node.status]));
    for (const edge of successors) {
      const settled = edge.to === nodeId || statusOf.get(edge.to) === "settled";
      if (!settled) continue;
      for (const group of plan.loopGroups) {
        if (!group.nodes.includes(nodeId) || !group.nodes.includes(edge.to)) continue;
        if (group.continuationOutcome === outcomeId) continue;
        if (isNonContinuationCycleEdge(plan, group, edge)) traversed.add(group);
      }
    }
  }
  // Canonical plan order, independent of how a group qualified.
  return Object.freeze(plan.loopGroups.filter((group) => traversed.has(group)));
}

/**
 * Whether `edge` lies inside the group's non-continuation subgraph on a
 * directed cycle (its endpoints are in one cyclic residual SCC).
 */
function isNonContinuationCycleEdge(
  plan: CompiledPlan,
  group: CompiledPlan["loopGroups"][number],
  edge: CompiledPlan["edges"][number],
): boolean {
  if (edge.outcome === group.continuationOutcome) return false;
  const members = new Set(group.nodes);
  if (!members.has(edge.from) || !members.has(edge.to)) return false;
  const residualEdges = plan.edges.filter(
    (candidate) =>
      candidate.outcome !== group.continuationOutcome &&
      members.has(candidate.from) &&
      members.has(candidate.to),
  );
  const { components, selfLoop } = stronglyConnectedComponents(residualEdges);
  const componentOf = new Map<string, number>();
  for (const [componentId, component] of components) {
    for (const member of component) componentOf.set(member, componentId);
  }
  const fromComponent = componentOf.get(edge.from);
  if (fromComponent === undefined) return false;
  if (componentOf.get(edge.to) !== fromComponent) return false;
  const component = components.get(fromComponent) ?? [];
  return isCyclicComponent(component, selfLoop);
}

function measureProgress(
  plan: CompiledPlan,
  groups: readonly CompiledPlan["loopGroups"][number][],
  recorded: Readonly<Record<string, OutcomeLoopProgress>>,
  decision: AcceptedDecision,
  projections: readonly ProgressProjection[] | undefined,
  now: number,
): {
  readonly entries: Readonly<Record<string, OutcomeLoopProgress>>;
  readonly reports: readonly ProgressReport[];
  readonly stop?: OutcomeProgressStalledStop;
} {
  const entries = new Map<string, OutcomeLoopProgress>(Object.entries(recorded));
  const reports: ProgressReport[] = [];
  let stop: OutcomeProgressStalledStop | undefined;
  for (const group of groups) {
    const policy = group.progress;
    if (policy === undefined) continue;
    const entry = Object.hasOwn(recorded, group.id) ? recorded[group.id] : undefined;
    const projection = projections?.find((candidate) => candidate.loopGroupId === group.id);
    if (entry === undefined) {
      throw new OutcomeAdvanceRefusedError(
        "progress-unbound",
        "outcome-advance: loop group " + JSON.stringify(group.id) +
        " declares a progress policy, but the persisted state carries no progress record " +
        "for it — the declared comparison is refused rather than skipped",
      );
    }
    if (projection === undefined) {
      throw new OutcomeAdvanceRefusedError(
        "progress-unbound",
        "outcome-advance: loop group " + JSON.stringify(group.id) +
        " declares a progress policy, but this submission was measured into no projection " +
        "for it — a declared comparison is never skipped",
      );
    }
    if (!projectionMatchesDecision(plan, decision, projection)) {
      throw new OutcomeAdvanceRefusedError(
        "progress-unbound",
        "outcome-advance: the progress projection of loop group " + JSON.stringify(group.id) +
        " is bound to " + describeProjectionBinding(projection) +
        ", not to this submission (attempt " +
        JSON.stringify(decision.identity.attemptId) + " of plan revision " +
        JSON.stringify(plan.planRevision) + ", proposal " +
        JSON.stringify(decision.proposalDigest) +
        ") — a projection measures exactly the proposal it was produced for, so it is " +
        "refused rather than compared",
      );
    }
    const comparison = compareProgress({ policy, entry, projection });
    entries.set(group.id, comparison.entry);
    reports.push(comparison.report);
    if (!comparison.report.stalled || stop !== undefined) continue;
    const baseline = comparison.entry.baseline;
    if (baseline === undefined) {
      throw new OutcomeAdvanceRefusedError(
        "progress-unbound",
        "outcome-advance: loop group " + JSON.stringify(group.id) +
        " reported a stall without a recorded baseline — this build produces no such " +
        "comparison, so the stop is refused rather than invented",
      );
    }
    stop = Object.freeze({
      reason: "progress-stalled" as const,
      loopGroupId: group.id,
      nodeId: decision.nodeId,
      outcomeId: decision.outcomeId,
      attemptId: decision.identity.attemptId,
      unchanged: comparison.entry.unchanged,
      maxUnchanged: policy.maxUnchanged,
      evaluator: comparison.entry.evaluator,
      evaluatorVersion: comparison.entry.version,
      subject: comparison.entry.subject,
      baseline,
      stoppedAt: now,
    });
  }
  return {
    entries: Object.freeze(Object.fromEntries(entries)),
    reports: Object.freeze(reports),
    ...(stop === undefined ? {} : { stop }),
  };
}

function projectionMatchesDecision(
  plan: CompiledPlan,
  decision: AcceptedDecision,
  projection: ProgressProjection,
): boolean {
  const binding = projection.binding;
  return (
    binding.graphId === plan.graphId &&
    binding.planRevision === plan.planRevision &&
    binding.attemptId === decision.identity.attemptId &&
    binding.submissionId === decision.identity.submissionId &&
    binding.proposalDigest === decision.proposalDigest
  );
}

function describeProjectionBinding(projection: ProgressProjection): string {
  const binding = projection.binding;
  return (
    "graph " + JSON.stringify(binding.graphId) +
    ", plan revision " + JSON.stringify(binding.planRevision) +
    ", attempt " + JSON.stringify(binding.attemptId) +
    ", proposal " + JSON.stringify(binding.proposalDigest)
  );
}

/**
 * Whether EVERY declared node has settled — the one shape in which a run may
 * call itself complete.
 */
function settledEverywhere(nodes: readonly OutcomeNodeState[]): boolean {
  return nodes.every((entry) => entry.status === "settled");
}

export function advanceOutcomeGraph(input: OutcomeAdvanceInput): OutcomeAdvance {
  const { plan, state, decision, now } = input;
  if (!isEpochMilliseconds(now)) {
    throw new OutcomeAdvanceRefusedError(
      "invalid-timestamp",
      "outcome-advance: now is " + String(now) +
      ", not epoch milliseconds this state reader accepts (a non-negative safe integer) — " +
      "a writer must never persist a timestamp the strict reader would refuse",
    );
  }
  if (!ADVANCEABLE_STATE_BODY_VERSIONS.includes(state.bodyVersion)) {
    throw new OutcomeAdvanceRefusedError(
      "unsupported-state-version",
      "outcome-advance: the state was written in body version " + state.bodyVersion +
      ", which this build does not advance (it advances body versions " +
      ADVANCEABLE_STATE_BODY_VERSIONS.join(", ") +
      ") — the layouts it advances record the attempt credential as the DIGEST it " +
      "verifies against, while every version below them persists the credential itself " +
      "(never re-persisted, never compared against a presentation and never " +
      "re-delivered) or cannot carry the join arrivals and progress baselines this build " +
      "writes on every attempt, and a newer one is not read by this build — the state is " +
      "refused rather than advanced and rewritten in body version " +
      CURRENT_OUTCOME_STATE_BODY,
    );
  }
  const recordedProgress: Readonly<Record<string, OutcomeLoopProgress>> =
    state.loopProgress;
  if (state.stop !== undefined) {
    throw new OutcomeAdvanceRefusedError(
      "graph-stopped",
      "outcome-advance: graph " + JSON.stringify(plan.graphId) + " STOPPED (" +
      state.stop.reason + ": " + describeOutcomeStop(state.stop) +
      ") — a stopped run advances no further, so this " +
      "outcome was not applied and the stop is left exactly as it is",
    );
  }
  const position = plan.nodes.findIndex((node) => node.id === decision.nodeId);
  if (position < 0) {
    throw new OutcomeAdvanceRefusedError(
      "unknown-node",
      "outcome-advance: the accepted decision names node " + JSON.stringify(decision.nodeId) +
      ", which plan revision " + plan.planRevision + " does not declare — nothing was applied",
    );
  }
  const current = state.nodes[position];
  if (current === undefined || current.nodeId !== decision.nodeId) {
    throw new OutcomeAdvanceRefusedError(
      "unknown-node",
      "outcome-advance: the state carries no progress for node " + JSON.stringify(decision.nodeId) +
      " — nothing was applied",
    );
  }
  if (current.status === "pending") {
    throw new OutcomeAdvanceRefusedError(
      "node-not-dispatched",
      "outcome-advance: node " + JSON.stringify(decision.nodeId) +
      " was never dispatched, so its outcome cannot settle an attempt — nothing was applied",
    );
  }
  if (current.status === "settled") {
    throw new OutcomeAdvanceRefusedError(
      "node-not-dispatched",
      "outcome-advance: node " + JSON.stringify(decision.nodeId) +
      " is already settled by outcome " + JSON.stringify(current.outcomeId) +
      " — a settled node is never advanced twice",
    );
  }
  if (current.status === "cancelled") {
    // A cancelled node is terminal for its run and carries no accepted
    // outcome; a late acceptance can never be applied to it (the stop guard
    // above already refuses a stopped body — this is the defensive branch for
    // any path that bypasses it).
    throw new OutcomeAdvanceRefusedError(
      "node-not-dispatched",
      "outcome-advance: node " + JSON.stringify(decision.nodeId) +
      " was cancelled on attempt " + JSON.stringify(current.attemptId) +
      " — a cancelled node accepts no outcome and is never advanced",
    );
  }
  if (current.attemptId !== decision.identity.attemptId) {
    throw new OutcomeAdvanceRefusedError(
      "attempt-mismatch",
      "outcome-advance: node " + JSON.stringify(decision.nodeId) + " is on attempt " +
      JSON.stringify(current.attemptId) + ", but the accepted decision belongs to attempt " +
      JSON.stringify(decision.identity.attemptId) +
      " — a stale acceptance is refused rather than applied to a newer attempt",
    );
  }

  const nodes: OutcomeNodeState[] = state.nodes.map((entry) => ({ ...entry }));
  nodes[position] = Object.freeze({
    nodeId: current.nodeId,
    status: "settled" as const,
    attemptId: current.attemptId,
    attemptSeq: current.attemptSeq,
    ...(current.inputs === undefined ? {} : { inputs: current.inputs }),
    attemptCredentialDigest: current.attemptCredentialDigest,
    ...(current.dispatchIdentity === undefined
      ? {}
      : { dispatchIdentity: current.dispatchIdentity }),
    outcomeId: decision.outcomeId,
    dispatchedAt: current.dispatchedAt,
    settledAt: now,
    // A settled node keeps the arrival list its dispatch recorded; the
    // canonicalisation below re-derives it for every node before the write.
    arrivals: current.arrivals,
  });

  let loopTraversals = state.loopTraversals;
  let loopProgress: Readonly<Record<string, OutcomeLoopProgress>> = recordedProgress;
  let attemptSeq = state.attemptSeq;
  const dispatches: OutcomeDispatchIntent[] = [];

  const progressReports: ProgressReport[] = [];

  let stop: OutcomeStop | undefined;

  const terminal = plan.terminalOutcomes.some(
    (entry) => entry.nodeId === decision.nodeId && entry.outcome === decision.outcomeId,
  );
  if (!terminal) {
    const successors = plan.edges.filter(
      (edge) => edge.from === decision.nodeId && edge.outcome === decision.outcomeId,
    );
    if (successors.length === 0) {
      throw new OutcomeAdvanceRefusedError(
        "no-route",
        "outcome-advance: outcome " + JSON.stringify(decision.outcomeId) + " of node " +
        JSON.stringify(decision.nodeId) + " is not a declared terminal and binds no edge — " +
        "the plan is inconsistent and nothing was applied",
      );
    }
    const groups = loopGroupsTraversedBy(plan, state.nodes, decision.nodeId, decision.outcomeId);
    if (groups.length > 0) {
      const next = new Map<string, number>(Object.entries(loopTraversals));
      let bound: CompiledPlan["loopGroups"][number] | undefined;
      for (const group of groups) {
        const traversals = (next.get(group.id) ?? 0) + 1;
        if (traversals > group.maxTraversals) {
          bound = group;
          break;
        }
        next.set(group.id, traversals);
      }
      if (bound === undefined) {
        loopTraversals = Object.freeze(Object.fromEntries(next));
      } else {
        stop = Object.freeze({
          reason: "loop-exhausted" as const,
          loopGroupId: bound.id,
          nodeId: decision.nodeId,
          outcomeId: decision.outcomeId,
          attemptId: decision.identity.attemptId,
          traversals: Object.hasOwn(loopTraversals, bound.id)
            ? (loopTraversals[bound.id] ?? 0)
            : 0,
          maxTraversals: bound.maxTraversals,
          stoppedAt: now,
        });
      }
    }
    if (stop === undefined) {
      const measured = measureProgress(
        plan,
        groups,
        recordedProgress,
        decision,
        input.progress,
        now,
      );
      loopProgress = measured.entries;
      for (const report of measured.reports) progressReports.push(report);
      stop = measured.stop;
    }
    const routed = stop === undefined ? successors : [];
    const candidateIds = new Set(routed.map((edge) => edge.to));
    for (const targetId of candidateIds) {
      if (!plan.nodes.some((entry) => entry.id === targetId)) {
        throw new OutcomeAdvanceRefusedError(
          "no-route",
          "outcome-advance: edge " + JSON.stringify(decision.nodeId) + " -> " +
          JSON.stringify(targetId) + " names a node the plan does not declare",
        );
      }
    }
    const candidates = plan.nodes
      .map((entry, index) => ({ node: entry, index }))
      .filter((candidate) => candidateIds.has(candidate.node.id));
    for (const candidate of candidates) {
      const entry = nodes[candidate.index];
      if (entry === undefined || entry.status !== "settled") continue;
      const shared = sharedLoopGroup(plan, decision.nodeId, candidate.node.id);
      if (shared === undefined) {
        throw new OutcomeAdvanceRefusedError(
          "reentry-outside-loop",
          "outcome-advance: edge " + JSON.stringify(decision.nodeId) + " -> " +
          JSON.stringify(candidate.node.id) + " re-enters a settled node, but the two do not " +
          "share a declared loop group — re-entry outside a declared loop is refused",
        );
      }
    }
    // node -> settled attempt index, built ONCE for this arming pass: `nodes`
    // does not mutate until the fixed point below resolves every decision.
    const settledAttempts = new Map<string, string>();
    for (const entry of nodes) {
      if (entry.status === "settled" && entry.attemptId !== undefined) {
        settledAttempts.set(entry.nodeId, entry.attemptId);
      }
    }
    const settledAttemptOf = (nodeId: string): string | undefined =>
      settledAttempts.get(nodeId);
    const rawReadAccepted: (attemptId: string) => AcceptedResultReading =
      input.readAcceptedResult ??
      ((): AcceptedResultReading => ({
        kind: "unreadable",
        reason:
          "this advance was given no durable accepted-result read, so a declared input " +
          "cannot be resolved from what the producers accepted",
      }));
    // The fixed point asks the same attempt's accepted result repeatedly; one
    // read per attempt for this advance avoids re-entering the ledger port.
    const acceptedReadings = new Map<string, AcceptedResultReading>();
    const readAccepted = (attemptId: string): AcceptedResultReading => {
      const cached = acceptedReadings.get(attemptId);
      if (cached !== undefined) return cached;
      const reading = rawReadAccepted(attemptId);
      acceptedReadings.set(attemptId, reading);
      return reading;
    };
    // The canonical arrivals depend only on `nodes`; suppression per in-flight
    // set filters those settled senders, so the graph is materialized ONCE
    // instead of once per candidate and fixed-point round.
    const baseArrivals = materializeArrivals(plan, nodes);
    const armable = candidates.filter((candidate) => {
      const entry = nodes[candidate.index];
      return entry !== undefined && entry.status !== "dispatched" && entry.status !== "cancelled";
    });
    const armableNodes = armable.map((candidate) => candidate.node);
    let decisions: {
      candidate: (typeof candidates)[number];
      assembled: DownstreamInput;
    }[] = [];
    const blocked = new Set<string>();
    const assembleMemo = new Map<string, readonly {
      candidate: (typeof candidates)[number];
      assembled: DownstreamInput;
    }[]>();
    const armedMemo = new Map<string, ReadonlySet<string>>();
    const setKeyOf = (set: ReadonlySet<string>): string =>
      JSON.stringify([...set].sort());
    for (; ;) {
      const armSet = resolveArmSet(plan, nodes, armableNodes, blocked);
      const routedCandidates = candidates.filter((candidate) =>
        armSet.has(candidate.node.id),
      );
      const routedKey = JSON.stringify(
        routedCandidates.map((candidate) => candidate.node.id),
      );
      const assembleAgainst = (inFlight: ReadonlySet<string>) => {
        const cacheKey = routedKey + "\u0000" + setKeyOf(inFlight);
        const cached = assembleMemo.get(cacheKey);
        if (cached !== undefined) return cached;
        const assembled = Object.freeze(
          routedCandidates.map((candidate) => {
            const arrivals = (baseArrivals.get(candidate.node.id) ?? []).filter(
              (arrival) => !inFlight.has(arrival.from),
            );
            return {
              candidate,
              assembled: assembleDownstreamInput(
                candidate.node.inputs ?? [],
                (nodeId) =>
                  inFlight.has(nodeId) ? undefined : settledAttemptOf(nodeId),
                readAccepted,
                arrivals,
              ),
            };
          }),
        );
        assembleMemo.set(cacheKey, assembled);
        return assembled;
      };
      const armedAgainst = (inFlight: ReadonlySet<string>): ReadonlySet<string> => {
        const cacheKey = routedKey + "\u0000" + setKeyOf(inFlight);
        const cached = armedMemo.get(cacheKey);
        if (cached !== undefined) return cached;
        const armed = new Set(
          assembleAgainst(inFlight)
            .filter((entry) => entry.assembled.kind === "resolved")
            .map((entry) => entry.candidate.node.id),
        );
        armedMemo.set(cacheKey, armed);
        return armed;
      };
      let basis: ReadonlySet<string> = new Set(
        routedCandidates.map((candidate) => candidate.node.id),
      );
      for (let round = 0; round <= routedCandidates.length; round += 1) {
        const swung = armedAgainst(armedAgainst(basis));
        if (sameMembers(swung, basis)) break;
        basis = swung;
      }
      const next: typeof decisions = [];
      let grew = false;
      for (const { candidate, assembled } of assembleAgainst(basis)) {
        next.push({ candidate, assembled });
        if (assembled.kind === "blocked" && !blocked.has(candidate.node.id)) {
          blocked.add(candidate.node.id);
          grew = true;
        }
      }
      decisions = next;
      if (!grew) break;
    }
    for (const { candidate, assembled } of decisions) {
      if (assembled.kind === "blocked") {
        const blockedEntry = nodes[candidate.index];
        if (blockedEntry === undefined) continue;
        nodes[candidate.index] = Object.freeze({
          ...blockedEntry,
          inputRefusals: assembled.refusals,
        });
        continue;
      }
      attemptSeq += 1;
      const attemptId = candidate.node.id + "#" + attemptSeq;
      const targetNode = candidate.node;
      const credential = mintAttemptCredential(
        input.mintCredential,
        attemptCredentialBinding({
          graphId: plan.graphId,
          nodeId: targetNode.id,
          attemptId,
          planRevision: plan.planRevision,
        }),
      );
      nodes[candidate.index] = Object.freeze({
        nodeId: targetNode.id,
        status: "dispatched" as const,
        attemptId,
        attemptSeq,
        attemptCredentialDigest: attemptCredentialDigest(credential),
        ...(input.dispatchIdentity === undefined
          ? {}
          : { dispatchIdentity: input.dispatchIdentity }),
        dispatchedAt: now,
        arrivals: Object.freeze([]),
        inputs: assembled.entries,
      });
      dispatches.push(
        Object.freeze({
          nodeId: targetNode.id,
          attemptId,
          agent: targetNode.agent,
          prompt: targetNode.prompt,
          credential,
          inputs: assembled.entries,
        }),
      );
    }
  }
  const canonicalArrivals = materializeArrivals(plan, nodes);
  for (let index = 0; index < nodes.length; index += 1) {
    const entry = nodes[index];
    if (entry === undefined) continue;
    nodes[index] = Object.freeze({
      ...entry,
      arrivals: canonicalArrivals.get(entry.nodeId) ?? Object.freeze([]),
    });
  }

  // ── A RUN THAT STILL HOLDS A NODE IS NOT COMPLETE ───────────────────────
  //
  // `complete` is a claim about the WHOLE graph and the run may make it for one
  // shape only: EVERY declared node has settled. The old formula said it for
  // "nothing dispatched and something attempted", which is also the shape of a
  // run that has STOPPED BEING ABLE TO MOVE with work still pending — and that
  // is exactly how a pending node came to be announced as "All activated graph
  // work completed.". It also masked a declared terminal outcome that left
  // nodes unreached: reaching an exit is not the same fact as finishing every
  // node the plan declares, and `graph_status` must not report the second when
  // only the first happened.
  //
  // That shape is decided here and recorded as its own stop
  // (`unreachable-pending-node`, naming the stranded nodes and the feeder of
  // each that can never arrive) instead of being announced as completion. A run
  // whose pending nodes can still be reached by an advance keeps EXECUTING: it
  // is waiting for an attempt, and that is what `executing` means.
  const dispatched = nodes.some((entry) => entry.status === "dispatched");
  const attempted = nodes.some((entry) => entry.status !== "pending");
  const complete = settledEverywhere(nodes);
  if (stop === undefined && !dispatched && attempted && !complete) {
    const blockedNodes = unsatisfiablePendingNodes(plan, nodes);
    if (Object.keys(blockedNodes).length > 0) {
      stop = Object.freeze({
        reason: "unreachable-pending-node" as const,
        blockedNodes,
        stoppedAt: now,
      });
    }
  }
  const phase: OutcomeGraphPhase =
    stop !== undefined
      ? "stopped"
      : dispatched
        ? "executing"
        : complete
          ? "complete"
          : attempted
            ? "executing"
            : "ready";
  return Object.freeze({
    state: Object.freeze({
      bodyVersion: CURRENT_OUTCOME_STATE_BODY,
      graphId: state.graphId,
      planRevision: state.planRevision,
      phase,
      nodes: Object.freeze(nodes),
      loopTraversals,
      attemptSeq,
      ...(stop === undefined ? {} : { stop }),
      loopProgress,
    }),
    dispatches: Object.freeze(dispatches),
    progress: Object.freeze(progressReports),
  });
}
