import { compareText } from "../domain/reading.ts";
import type { ContractContentSnapshot, ContractIdentityIndex, ContractRef } from "../contracts/contract-definition.ts";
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

/**
 * The nodes a plan dispatches before `targetId`: its ENTRY nodes, then the
 * transitive closure of the runtime's own arm rule — a node runs once a
 * predecessor OTHER than `targetId` has settled AND its join is satisfied by
 * the nodes that ran before it.
 *
 * `targetId` is excluded from the result, and as a predecessor, because it must
 * run after every feeder it waits for: it can never be the reason one of them
 * ran first. That is the whole question this answers — nothing reachable only
 * THROUGH the node under test is dispatchable before it.
 */
export function dispatchableBefore(
  plan: JoinTopology,
  entries: readonly CompiledNode[],
  targetId: string,
): Set<string> {
  const runnable = new Set<string>();
  const queue: string[] = [];
  for (const entry of entries) {
    if (entry.id === targetId || runnable.has(entry.id)) continue;
    runnable.add(entry.id);
    queue.push(entry.id);
  }
  for (let round = 0; round <= plan.nodes.length; round += 1) {
    let grew = false;
    for (const candidate of plan.nodes) {
      if (candidate.id === targetId || runnable.has(candidate.id)) continue;
      const reachedBy = plan.edges.some(
        (edge) => edge.to === candidate.id && edge.from !== targetId && runnable.has(edge.from),
      );
      if (!reachedBy) continue;
      if (
        !joinSatisfiedBy(
          candidate,
          runnable,
          feederSourcesOf(plan, candidate.id),
        )
      ) {
        continue;
      }
      runnable.add(candidate.id);
      grew = true;
    }
    if (!grew) break;
  }
  return runnable;
}

export function unsatisfiableJoinsOf(body: JoinTopology): CompileIssue[] {
  const entries = entryNodesOf(body);
  const entryIds = new Set(entries.map((node) => node.id));
  const issues: CompileIssue[] = [];
  for (const node of body.nodes) {
    if (entryIds.has(node.id)) continue;
    const feeders = feederSourcesOf(body, node.id);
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
    const runnable = dispatchableBefore(body, entries, node.id);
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

/** Every node a declared edge path can reach `start` FROM (its ancestors). */
export function upstreamOf(
  edges: readonly CompiledEdge[],
  start: string,
): ReadonlySet<string> {
  const reverse = new Map<string, string[]>();
  for (const edge of edges) {
    const list = reverse.get(edge.to);
    if (list === undefined) reverse.set(edge.to, [edge.from]);
    else list.push(edge.from);
  }
  const seen = new Set<string>();
  const stack = [...(reverse.get(start) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    for (const parent of reverse.get(current) ?? []) {
      if (!seen.has(parent)) stack.push(parent);
    }
  }
  return seen;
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

/** Whether a value is a non-empty string. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Whether a value is a finite number the canonical digest can represent. */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** Whether a value is a positive safe integer (the capability-legality rule). */
export function isPositiveSafeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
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
