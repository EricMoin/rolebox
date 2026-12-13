import { compareText } from "../domain/reading.ts";
import type { ContractContentSnapshot, ContractIdentityIndex, ContractRef } from "../contracts/contract-definition.ts";
import { stronglyConnectedComponents } from "../cycle-detection.ts";
import { entryNodesOf, feederSourcesOf, joinSatisfiedBy } from "../outcome/join-state.ts";
import type { AcceptanceRequirementV3 } from "./declaration-v3.ts";
import type {
  CompiledEdge,
  CompiledNode,
  CompiledPlan,
  JoinTopology,
} from "./plan.ts";
import type { CompletionPolicyBody, CompletionPolicyIdentityIndex, CompletionPolicySnapshot } from "../policy/completion-policy.ts";
import type { CompileCode, CompileIssue, CompileResult } from "./compile-types.ts";

/** Prebuilt forward/reverse adjacency for one edge list. */
export interface EdgeAdjacency {
  /** Sources of every edge entering a node, in edge declaration order. */
  readonly incoming: ReadonlyMap<string, readonly string[]>;
  /** Targets of every edge leaving a node, in edge declaration order. */
  readonly outgoing: ReadonlyMap<string, readonly string[]>;
}

/**
 * Build the forward and reverse adjacency maps ONCE for a graph topology.
 *
 * `upstreamOf` used to rebuild the reverse map on every call, and the join
 * feasibility check scanned the whole edge list per candidate per round. One
 * adjacency map serves all readers without changing any answer.
 */
export function edgeAdjacencyOf(edges: readonly CompiledEdge[]): EdgeAdjacency {
  const incomingLists = new Map<string, string[]>();
  const outgoingLists = new Map<string, string[]>();
  for (const edge of edges) {
    const incoming = incomingLists.get(edge.to);
    if (incoming === undefined) incomingLists.set(edge.to, [edge.from]);
    else incoming.push(edge.from);
    const outgoing = outgoingLists.get(edge.from);
    if (outgoing === undefined) outgoingLists.set(edge.from, [edge.to]);
    else outgoing.push(edge.to);
  }
  const incoming = new Map<string, readonly string[]>();
  for (const [id, list] of incomingLists) incoming.set(id, list);
  const outgoing = new Map<string, readonly string[]>();
  for (const [id, list] of outgoingLists) outgoing.set(id, list);
  return { incoming, outgoing };
}

/** Every ancestor reachable to `start` over a prebuilt reverse adjacency. */
export function upstreamIn(
  adjacency: EdgeAdjacency,
  start: string,
): ReadonlySet<string> {
  const seen = new Set<string>();
  const stack = [...(adjacency.incoming.get(start) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const parent of adjacency.incoming.get(current) ?? []) {
      if (!seen.has(parent)) stack.push(parent);
    }
  }
  return seen;
}

/** Every node a declared edge path can reach `start` FROM (its ancestors). */
export function upstreamOf(
  edges: readonly CompiledEdge[],
  start: string,
): ReadonlySet<string> {
  return upstreamIn(edgeAdjacencyOf(edges), start);
}

const EMPTY_IDS: readonly string[] = [];

/**
 * The topology facts the join-feasibility scan reads, computed once per call:
 * node lookup, prebuilt incoming/outgoing adjacency (deduplicated), entry nodes
 * and the cached feeder list of every declared node.
 */
interface JoinScanIndex {
  readonly nodesById: ReadonlyMap<string, CompiledNode>;
  readonly entries: readonly CompiledNode[];
  readonly incoming: ReadonlyMap<string, ReadonlySet<string>>;
  readonly outgoing: ReadonlyMap<string, readonly string[]>;
  readonly feeders: ReadonlyMap<string, readonly string[]>;
  /** SCC id of every edge endpoint: two nodes share one iff each reaches the other. */
  readonly componentOf: ReadonlyMap<string, number>;
}

function joinScanIndexOf(body: JoinTopology): JoinScanIndex {
  const entries = entryNodesOf(body);
  const nodesById = new Map<string, CompiledNode>();
  const feeders = new Map<string, readonly string[]>();
  for (const node of body.nodes) {
    if (!nodesById.has(node.id)) nodesById.set(node.id, node);
    feeders.set(node.id, feederSourcesOf(body, node.id));
  }
  const incomingSets = new Map<string, Set<string>>();
  const outgoingSets = new Map<string, Set<string>>();
  for (const edge of body.edges) {
    let incoming = incomingSets.get(edge.to);
    if (incoming === undefined) {
      incoming = new Set<string>();
      incomingSets.set(edge.to, incoming);
    }
    incoming.add(edge.from);
    let outgoing = outgoingSets.get(edge.from);
    if (outgoing === undefined) {
      outgoing = new Set<string>();
      outgoingSets.set(edge.from, outgoing);
    }
    outgoing.add(edge.to);
  }
  const incoming = new Map<string, ReadonlySet<string>>();
  for (const [id, sources] of incomingSets) incoming.set(id, sources);
  const outgoing = new Map<string, readonly string[]>();
  for (const [id, targets] of outgoingSets) outgoing.set(id, [...targets]);
  const componentOf = new Map<string, number>();
  const scc = stronglyConnectedComponents(body.edges);
  for (const [componentId, members] of scc.components) {
    for (const member of members) componentOf.set(member, componentId);
  }
  return { nodesById, entries, incoming, outgoing, feeders, componentOf };
}

/**
 * The nodes a plan dispatches before `targetId`: its ENTRY nodes, then the
 * transitive closure of the runtime's own arm rule — a node runs once a
 * predecessor OTHER than `targetId` has settled AND its join is satisfied by
 * the nodes that ran before it.
 *
 * `targetId` is excluded from the result, and as a predecessor, because it must
 * run after every feeder it waits for: it can never be the reason one of them
 * ran first. That is the whole question this answers — nothing reachable only
 * THROUGH the node under test is dispatchable before it. `targetId` is
 * `undefined` for the base closure with no excluded node.
 *
 * Worklist propagation over the prebuilt adjacency computes the same monotone
 * fixed point as the old full-graph rescan: a candidate is rechecked whenever
 * one of its sources becomes runnable, never in repeated whole-node rounds.
 */
function dispatchableBefore(
  index: JoinScanIndex,
  targetId: string | undefined,
): Set<string> {
  const runnable = new Set<string>();
  const queue: string[] = [];
  let head = 0;
  const queued = new Set<string>();
  const enqueueTargets = (sourceId: string): void => {
    for (const target of index.outgoing.get(sourceId) ?? EMPTY_IDS) {
      if (target === targetId || runnable.has(target) || queued.has(target)) continue;
      queued.add(target);
      queue.push(target);
    }
  };
  for (const entry of index.entries) {
    if (entry.id === targetId || runnable.has(entry.id)) continue;
    runnable.add(entry.id);
    enqueueTargets(entry.id);
  }
  while (head < queue.length) {
    const candidateId = queue[head]!;
    head++;
    queued.delete(candidateId);
    if (candidateId === targetId || runnable.has(candidateId)) continue;
    const candidate = index.nodesById.get(candidateId);
    if (candidate === undefined) continue;
    const incoming = index.incoming.get(candidateId);
    if (incoming === undefined) continue;
    let reachedBy = false;
    for (const source of incoming) {
      if (source !== targetId && runnable.has(source)) {
        reachedBy = true;
        break;
      }
    }
    if (!reachedBy) continue;
    if (
      !joinSatisfiedBy(
        candidate,
        runnable,
        index.feeders.get(candidateId) ?? EMPTY_IDS,
      )
    ) {
      continue;
    }
    runnable.add(candidateId);
    enqueueTargets(candidateId);
  }
  return runnable;
}

export function unsatisfiableJoinsOf(body: JoinTopology): CompileIssue[] {
  const index = joinScanIndexOf(body);
  const entries = index.entries;
  const entryIds = new Set(entries.map((node) => node.id));
  const issues: CompileIssue[] = [];
  // One base closure answers every node whose feeders the node cannot reach:
  // removing a node from the starting set / predecessor rule only changes the
  // dispatchability of nodes it can reach, and a feeder is affected only when a
  // cycle puts the node and that feeder in the same SCC. Nodes absent from the
  // base closure cannot contribute as predecessors, so they reuse it too.
  let baseRunnable: Set<string> | undefined;
  for (const node of body.nodes) {
    if (entryIds.has(node.id)) continue;
    const feeders = index.feeders.get(node.id) ?? EMPTY_IDS;
    if (feeders.length === 0) continue;
    // The nodes this declaration can DISPATCH BEFORE the node under test — the
    // closure the runtime's own arm rule computes: the entry nodes run at start,
    // and a node runs next only once its predecessor has settled AND every
    // feeder of its join has settled. A feeder outside that closure can never
    // arrive before the join it feeds, so the join can never be satisfied and
    // the node can never be armed. This is the declaration-level form of the
    // runtime's own "nothing is dispatched and a pending node's feeder already
    // settled" condition, decided BEFORE the run instead of during it.
    // The node under test is EXCLUDED from the closure, but it is never removed
    // from the graph: it must run after every feeder its join waits for, so it
    // cannot be the reason a feeder runs first, and a feeder that only this node
    // would reach is not dispatchable first either.
    baseRunnable ??= dispatchableBefore(index, undefined);
    const nodeComponent = index.componentOf.get(node.id);
    const feederInCycle = feeders.some(
      (feeder) =>
        feeder === node.id ||
        (nodeComponent !== undefined && index.componentOf.get(feeder) === nodeComponent),
    );
    const runnable = baseRunnable.has(node.id) && feederInCycle
      ? dispatchableBefore(index, node.id)
      : baseRunnable;
    if (joinSatisfiedBy(node, runnable, feeders)) continue;
    for (const feeder of feeders) {
      if (runnable.has(feeder)) continue;
      issues.push(
        issue(
          "unsatisfiable-join",
          `node ${JSON.stringify(node.id)} waits for the accepted result of ` +
          `${JSON.stringify(feeder)}, but no declared edge reaches that node on a path from ` +
          `the entry node(s) [${entries.map((entry) => entry.id).join(", ")}] once ` +
          `${JSON.stringify(node.id)} itself is excluded — the feeder can only run AFTER ` +
          `this node, so its arrival can never come and the join can never be satisfied; ` +
          `a loop continuation edge (the group's back-edge) is not a feeder, and a ` +
          `consumer's join must be satisfied by nodes the graph can dispatch first`,
          nodePath(node.id) + ".inputs",
        ),
      );
    }
  }
  return issues;
}

/**
 * Build the plan's contract CONTENT index, keyed by digest in digest order.
 * Digest keys are SHA-256 hex produced by `contractDigest`, so a
 * prototype-shaped key cannot occur.
 */
export function snapshotIndex(
  snapshots: ReadonlyMap<string, ContractContentSnapshot>,
): Readonly<Record<string, ContractContentSnapshot>> {
  const index: Record<string, ContractContentSnapshot> = {};
  for (const digest of [...snapshots.keys()].sort(compareText)) {
    const snapshot = snapshots.get(digest);
    if (snapshot !== undefined) index[digest] = snapshot;
  }
  return index;
}

/**
 * Build the plan's contract IDENTITY index: `id` → `revision` → digest.
 *
 * Entries are inserted in canonical node order (nodes are compiled in id
 * order), so the index is deterministic for the same declaration; the order is
 * not load-bearing because `contractDigest` sorts object keys, so it never
 * moves the plan revision.
 *
 * Built through `Object.fromEntries` — a data property definition — so an id
 * such as `__proto__` lands in the record instead of on its prototype. The
 * nested shape makes one-identity-one-digest structural, and identity strings
 * are never concatenated into a composite key that could collide.
 */
export function identityIndex(
  identities: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ContractIdentityIndex {
  return Object.fromEntries(
    [...identities].map(
      ([id, revisions]): [string, Readonly<Record<string, string>>] => [
        id,
        Object.fromEntries(revisions),
      ],
    ),
  );
}

/**
 * Build the plan's completion-policy CONTENT index, keyed by digest in digest
 * order — the same discipline the contract content index follows, so two
 * authorizations that resolved through one body share one entry.
 */
export function completionPolicySnapshotIndex(
  policies: ReadonlyMap<string, CompletionPolicySnapshot>,
): Readonly<Record<string, CompletionPolicyBody>> {
  const index: Record<string, CompletionPolicyBody> = {};
  for (const digest of [...policies.keys()].sort(compareText)) {
    const snapshot = policies.get(digest);
    if (snapshot !== undefined) index[digest] = snapshot.body;
  }
  return index;
}

/**
 * Build the plan's completion-policy IDENTITY index: `id` → `revision` →
 * digest. Inserted in authorization order (nodes are compiled in id order), so
 * the index is deterministic; the order is not load-bearing because
 * `contractDigest` sorts object keys.
 */
export function completionPolicyIdentityIndex(
  policies: ReadonlyMap<string, CompletionPolicySnapshot>,
): CompletionPolicyIdentityIndex {
  const identities = new Map<string, Map<string, string>>();
  for (const snapshot of policies.values()) {
    const revisions = identities.get(snapshot.ref.id) ?? new Map<string, string>();
    revisions.set(snapshot.ref.revision, snapshot.ref.digest);
    identities.set(snapshot.ref.id, revisions);
  }
  return Object.fromEntries(
    [...identities].map(
      ([id, revisions]): [string, Readonly<Record<string, string>>] => [
        id,
        Object.fromEntries(revisions),
      ],
    ),
  );
}

/**
 * Assemble a successful result with a frozen issue list.
 *
 * The two success shapes are built HERE and nowhere else, so an executable plan
 * and a draft can never be confused for one another at the source: the draft
 * variant carries the plan body's OWN frozen reason lists (the same array
 * instances), and neither shape has the other's discriminant.
 */
export function succeeded(
  plan: CompiledPlan,
  warnings: readonly CompileIssue[],
): CompileResult {
  const frozenWarnings = Object.freeze([...warnings]);
  const executability = plan.executability;
  if (executability.kind === "draft") {
    return Object.freeze({
      ok: true as const,
      kind: "draft" as const,
      plan,
      unresolved: executability.unresolved,
      unauthorizedCompletions: executability.unauthorizedCompletions,
      warnings: frozenWarnings,
    });
  }
  return Object.freeze({
    ok: true as const,
    kind: "executable" as const,
    plan,
    warnings: frozenWarnings,
  });
}

/** Assemble a failed result with frozen issue lists. */
export function failed(
  errors: readonly CompileIssue[],
  warnings: readonly CompileIssue[],
): CompileResult {
  return Object.freeze({
    ok: false as const,
    errors: Object.freeze([...errors]),
    warnings: Object.freeze([...warnings]),
  });
}

/** Build one frozen issue. */
export function issue(code: CompileCode, message: string, path: string): CompileIssue {
  return Object.freeze({ code, message, path });
}

/** The diagnostic path of a node. */
export function nodePath(id: string): string {
  return `nodes.${id}`;
}

/** A contract ref as a diagnostic token: `"id"@"revision"`. */
export function describeRef(ref: ContractRef): string {
  return `${JSON.stringify(ref.id)}@${JSON.stringify(ref.revision)}`;
}

/** A validator requirement as a diagnostic token. */
export function describeValidator(requirement: AcceptanceRequirementV3): string {
  return requirement.version === undefined
    ? JSON.stringify(requirement.validator)
    : `${JSON.stringify(requirement.validator)} version ${requirement.version}`;
}
