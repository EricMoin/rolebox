import {
  compareText,
  describeValue,
  isIdentifierString,
  isPlainRecord,
  isPositiveSafeInteger,
} from "../domain/reading.ts";
import type { IssueLog } from "./compile-types.ts";
import type {
  GraphDeclarationV3,
  LoopGroupDeclarationV3,
  NodeDeclarationV3,
} from "./declaration-v3.ts";
import type { CompiledLoopGroup, CompiledProgressPolicy } from "./plan.ts";
import { readCompiledProgressPolicy } from "./plan.ts";
import { issue } from "./compile-support.ts";
import type { EdgeReading } from "./compile-edges.ts";

/**
 * Index the declared loop groups by id (reporting duplicate ids) and compile
 * them in id order.
 */
export function compileLoopGroups(
  declaration: GraphDeclarationV3,
  nodesById: ReadonlyMap<string, NodeDeclarationV3>,
  declaredOutcomes: ReadonlyMap<string, ReadonlySet<string>>,
  edges: readonly EdgeReading[],
  log: IssueLog,
): CompiledLoopGroup[] {
  const declared = declaration.loop_groups ?? [];
  const indicesById = new Map<string, number>();
  for (const group of declared) {
    indicesById.set(group.id, (indicesById.get(group.id) ?? 0) + 1);
  }
  for (const id of [...indicesById.keys()].sort(compareText)) {
    const count = indicesById.get(id) ?? 0;
    if (count > 1) {
      log.errors.push(
        issue(
          "duplicate-loop-group-id",
          `loop group id ${JSON.stringify(id)} is declared ${count} times — one loop group id has exactly one group`,
          `loop_groups.${id}`,
        ),
      );
    }
  }
  const byId = new Map<string, LoopGroupDeclarationV3>();
  for (const group of declared) {
    if (!byId.has(group.id)) byId.set(group.id, group);
  }
  return [...byId.values()]
    .sort((a, b) => compareText(a.id, b.id))
    .map((group) =>
      compileLoopGroup(group, nodesById, declaredOutcomes, edges, log),
    );
}

/** Compile one loop group: its cap, its members and its two declared routes. */
function compileLoopGroup(
  group: LoopGroupDeclarationV3,
  nodesById: ReadonlyMap<string, NodeDeclarationV3>,
  declaredOutcomes: ReadonlyMap<string, ReadonlySet<string>>,
  edges: readonly EdgeReading[],
  log: IssueLog,
): CompiledLoopGroup {
  const path = `loop_groups.${group.id}`;
  const hasLimits = isPositiveSafeInteger(group.max_traversals);
  if (!hasLimits) {
    log.errors.push(
      issue(
        "loop-group-missing-limits",
        `loop group ${JSON.stringify(group.id)} needs max_traversals as a positive safe integer, received ${describeValue(group.max_traversals)}`,
        path,
      ),
    );
  }

  const members: string[] = [];
  const memberSet = new Set<string>();
  for (let index = 0; index < group.nodes.length; index++) {
    const raw: unknown = group.nodes[index];
    if (!isIdentifierString(raw) || !nodesById.has(raw)) {
      log.errors.push(
        issue(
          "unknown-loop-member",
          `loop group ${JSON.stringify(group.id)} names ${describeValue(raw)} as a member, which is not a declared node id`,
          `${path}.nodes[${index}]`,
        ),
      );
      continue;
    }
    if (!memberSet.has(raw)) {
      memberSet.add(raw);
      members.push(raw);
    }
  }

  const continuation = readRouteOutcome(
    group.continuation_outcome,
    `${path}.continuation_outcome`,
    "continuation",
    log,
  );
  const exit = readRouteOutcome(
    group.exit_outcome,
    `${path}.exit_outcome`,
    "exit",
    log,
  );
  const progress = compileProgressPolicy(group.progress, `${path}.progress`, log);

  if (
    continuation !== null &&
    !membersDeclareOutcome(members, declaredOutcomes, continuation)
  ) {
    log.errors.push(
      issue(
        "unknown-loop-continuation-outcome",
        `continuation outcome ${JSON.stringify(continuation)} is not declared by any member of loop group ${JSON.stringify(group.id)}`,
        `${path}.continuation_outcome`,
      ),
    );
  }
  if (exit !== null && !membersDeclareOutcome(members, declaredOutcomes, exit)) {
    log.errors.push(
      issue(
        "unknown-loop-exit-outcome",
        `exit outcome ${JSON.stringify(exit)} is not declared by any member of loop group ${JSON.stringify(group.id)}`,
        `${path}.exit_outcome`,
      ),
    );
  }

  if (continuation !== null) {
    // The continuation outcome must re-enter the group: an edge that carries it
    // to a node outside the member set is a structural escape, not a route.
    for (const edge of edges) {
      if (edge.outcome !== continuation) continue;
      if (!memberSet.has(edge.from)) continue;
      if (memberSet.has(edge.to)) continue;
      log.errors.push(
        issue(
          "loop-continuation-outside-group",
          `edge ${edge.index} carries continuation outcome ${JSON.stringify(continuation)} of loop group ${JSON.stringify(group.id)} to ${JSON.stringify(edge.to)}, outside the group`,
          `edges[${edge.index}]`,
        ),
      );
    }
  }

  return {
    id: group.id,
    nodes: [...members].sort(compareText),
    maxTraversals: hasLimits ? group.max_traversals : 0,
    continuationOutcome: continuation ?? "",
    exitOutcome: exit ?? "",
    ...(progress === undefined ? {} : { progress }),
  };
}

/**
 * Compile one loop group's declared progress policy.
 *
 * The policy is compiled through the SAME reader the plan inspector uses
 * ({@link readCompiledProgressPolicy}), so the declaration boundary and the load
 * boundary cannot disagree about what a policy is, and a malformed one is
 * reported with the inspector's own code. The declared comparison semantics and
 * comparison object are CARRIED, never resolved: whether this build implements
 * the declared evaluator is a run-path refusal, because capability resolution is
 * not a structural property of the declaration.
 */
function compileProgressPolicy(
  raw: unknown,
  path: string,
  log: IssueLog,
): CompiledProgressPolicy | undefined {
  if (raw === undefined) return undefined;
  const record = isPlainRecord(raw) ? raw : undefined;
  const policy =
    record === undefined
      ? undefined
      : readCompiledProgressPolicy({
        evaluator: record.evaluator,
        version: record.version,
        subject: record.subject,
        maxUnchanged: record.max_unchanged,
      });
  if (policy === undefined) {
    log.errors.push(
      issue(
        "malformed-progress-policy",
        `progress policy at ${path} is not { evaluator, version, subject, max_unchanged } with a non-empty evaluator and subject, a positive safe integer version and a positive safe integer max_unchanged`,
        path,
      ),
    );
    return undefined;
  }
  return policy;
}

/** Read one required loop route outcome, or `null` when it is not one. */
function readRouteOutcome(
  raw: unknown,
  path: string,
  label: string,
  log: IssueLog,
): string | null {
  if (isIdentifierString(raw)) return raw;
  log.errors.push(
    issue(
      "malformed-declaration",
      `${label} outcome at ${path} is ${describeValue(raw)}, not a non-empty outcome id`,
      path,
    ),
  );
  return null;
}

/** Whether any member node declares one outcome id. */
function membersDeclareOutcome(
  members: readonly string[],
  declaredOutcomes: ReadonlyMap<string, ReadonlySet<string>>,
  outcomeId: string,
): boolean {
  return members.some(
    (member) => declaredOutcomes.get(member)?.has(outcomeId) ?? false,
  );
}
