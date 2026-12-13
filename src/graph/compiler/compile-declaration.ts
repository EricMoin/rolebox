import { errorText } from "../../utils/error-text.ts";
import { compareText, tupleKey } from "../domain/reading.ts";
import { readRunBudget, type RunBudgetSpec } from "../domain/budget.ts";
import type { ContractContentSnapshot } from "../contracts/contract-definition.ts";
import { isGraphDeclarationV3, type GraphDeclarationV3, type NodeDeclarationV3 } from "./declaration-v3.ts";
import type {
  CompileOptions,
  CompileResult,
  IssueLog,
} from "./compile-types.ts";
import {
  completionPolicyIdentityIndex,
  completionPolicySnapshotIndex,
  edgeAdjacencyOf,
  failed,
  identityIndex,
  issue,
  nodePath,
  snapshotIndex,
  succeeded,
  unsatisfiableJoinsOf,
  upstreamIn,
} from "./compile-support.ts";
import {
  createCompiledPlan,
  inspectCompiledTopology,
  terminalOutcomesOf,
  type CompiledEdge,
  type CompiledNode,
  type CompiledPlanBody,
  type CompiledUnresolvedRequirement,
} from "./plan.ts";
import { createCompletionContext } from "./compile-completion.ts";
import type { CompileContext } from "./compile-context.ts";
import { compileNode, declaredOutcomeIds } from "./compile-node.ts";
import { compileEdges, readEdges } from "./compile-edges.ts";
import { compileLoopGroups } from "./compile-loop-groups.ts";

/** Compile one guarded declaration. */
export function compileDeclaration(
  declaration: unknown,
  options: CompileOptions | undefined,
): CompileResult {
  if (!isGraphDeclarationV3(declaration)) {
    return failed(
      [
        issue(
          "malformed-declaration",
          "not a v3 graph declaration: expected { version: 3, name, nodes: [...], edges: [...] } with optional loop_groups",
          "$",
        ),
      ],
      [],
    );
  }
  // The graph name IS the graph id. The authoring front-end already refuses a
  // blank name; the direct compiler entry must refuse it too, otherwise it
  // compiles a plan whose persisted definition the reader (which parses the
  // declaration again) can never load.
  if (declaration.name.trim().length === 0) {
    return failed(
      [
        issue(
          "malformed-declaration",
          "name must not be blank — it IS the graph id, and a blank name names no graph",
          "$.name",
        ),
      ],
      [],
    );
  }

  const log: IssueLog = { errors: [], warnings: [] };
  let budget: RunBudgetSpec | undefined;
  try {
    budget = readRunBudget(declaration.budget);
  } catch (error) {
    log.errors.push(issue("malformed-declaration", errorText(error), "$.budget"));
  }
  const nodesById = indexNodes(declaration, log);
  const declaredOutcomes = new Map<string, ReadonlySet<string>>();
  for (const node of nodesById.values()) {
    declaredOutcomes.set(node.id, declaredOutcomeIds(node));
  }
  const edges = readEdges(declaration);
  // CONTENT is keyed by digest (deduplicated); IDENTITY is the separate
  // `(id, revision) → digest` index. See `bindContract`.
  const snapshots = new Map<string, ContractContentSnapshot>();
  const identities = new Map<string, Map<string, string>>();
  // Every acceptance requirement left unresolved because no capability set was
  // supplied. A non-empty list makes the result a DRAFT, never executable.
  const unresolved: CompiledUnresolvedRequirement[] = [];

  // The graph's completion-policy REQUEST is read once and resolved once: every
  // natural mapping of every node is judged against the same installed
  // revision, and the context accumulates the authorizations the plan pins and
  // the mappings it could not authorize.
  const completion = createCompletionContext({
    graphId: declaration.name,
    declaration,
    options,
    log,
  });
  const context: CompileContext = {
    graphId: declaration.name,
    options,
    log,
    declaredOutcomes,
    snapshots,
    identities,
    unresolved,
    completion,
  };
  const nodes: CompiledNode[] = [];
  for (const node of nodesById.values()) {
    nodes.push(compileNode(node, context));
  }
  const compiledEdges = compileEdges(edges, nodesById, declaredOutcomes, log);
  reportInputTopologyIssues(nodes, compiledEdges, log);
  const loopGroups = compileLoopGroups(
    declaration,
    nodesById,
    declaredOutcomes,
    edges,
    log,
  );

  if (log.errors.length > 0) {
    return failed(log.errors, log.warnings);
  }

  const body: CompiledPlanBody = {
    graphId: declaration.name,
    declarationVersion: 3,
    ...(budget === undefined ? {} : { budget }),
    nodes,
    edges: compiledEdges,
    loopGroups,
    contractSnapshots: snapshotIndex(snapshots),
    contractIdentities: identityIndex(identities),
    // The completion-policy CONTENT and IDENTITY this plan pins, then the
    // authorizations that resolve through them (D6). Only policies an
    // authorization actually names are pinned.
    completionPolicySnapshots: completionPolicySnapshotIndex(completion.usedPolicies),
    completionPolicyIdentities: completionPolicyIdentityIndex(completion.usedPolicies),
    completionAuthorizations: Object.freeze(
      [...completion.authorizations].sort((a, b) => compareText(a.nodeId, b.nodeId)),
    ),
    // The explicit terminal is DERIVED from the body the compiler built, with
    // the same helper the inspector checks the list with.
    terminalOutcomes: terminalOutcomesOf(nodes, compiledEdges),
    executability:
      unresolved.length === 0 && completion.unauthorized.length === 0
        ? { kind: "executable" }
        : {
          kind: "draft",
          unresolved,
          unauthorizedCompletions: Object.freeze(
            [...completion.unauthorized].sort(
              (a, b) =>
                compareText(a.nodeId, b.nodeId) ||
                compareText(a.outcome, b.outcome),
            ),
          ),
        },
  };

  // THE WRITER SATISFIES ITS OWN READER: the body the compiler just assembled
  // is inspected by the SAME plan-level rule owner the load gate calls, and a
  // rejection becomes a compile error carrying the inspector's own code. This
  // runs after the declaration-level rules have already passed, so a defect the
  // compiler named itself is never reported twice with a second code.
  const inspection = inspectCompiledTopology(
    body.nodes,
    body.edges,
    body.loopGroups,
    body.terminalOutcomes,
    body.executability,
    {
      authorizations: body.completionAuthorizations,
      snapshots: body.completionPolicySnapshots,
      identities: body.completionPolicyIdentities,
    },
  );
  if (inspection.issues.length > 0) {
    return failed(
      inspection.issues.map((found) => issue(found.code, found.message, "$plan")),
      log.warnings,
    );
  }

  // A JOIN THAT CAN NEVER BE SATISFIED IS REFUSED HERE, not compiled into a
  // run that silently strands the node (see `unsatisfiableJoinsOf`).
  const unsatisfiable = unsatisfiableJoinsOf(body);
  if (unsatisfiable.length > 0) {
    return failed(unsatisfiable, log.warnings);
  }

  return succeeded(createCompiledPlan(body), log.warnings);
}

/**
 * Index the declared nodes by id, reporting duplicate ids.
 *
 * The FIRST declaration of an id is the canonical one: it is what edges bind
 * against and what the plan carries. Duplicates are reported in id order (not
 * declaration order), so reordering a declaration cannot reorder its errors.
 */
function indexNodes(
  declaration: GraphDeclarationV3,
  log: IssueLog,
): Map<string, NodeDeclarationV3> {
  const indicesById = new Map<string, number[]>();
  declaration.nodes.forEach((node, index) => {
    const indices = indicesById.get(node.id);
    if (indices === undefined) {
      indicesById.set(node.id, [index]);
      return;
    }
    indices.push(index);
  });
  for (const id of [...indicesById.keys()].sort(compareText)) {
    const indices = indicesById.get(id);
    if (indices !== undefined && indices.length > 1) {
      log.errors.push(
        issue(
          "duplicate-node-id",
          `node id ${JSON.stringify(id)} is declared ${indices.length} times (at nodes[${indices.join("], nodes[")}]) — one node id has exactly one declaration`,
          nodePath(id),
        ),
      );
    }
  }
  const byId = new Map<string, NodeDeclarationV3>();
  for (const node of declaration.nodes) {
    if (!byId.has(node.id)) byId.set(node.id, node);
  }
  return new Map(
    [...byId.entries()].sort(([a], [b]) => compareText(a, b)),
  );
}

/**
 * EVERY DECLARED INPUT MUST COME FROM AN UPSTREAM NODE (§3.5). A reference to a
 * node that no declared edge path can reach is not an input, it is a guess
 * about what the consumer was supposed to receive — and it is refused HERE,
 * where the plan is built, rather than resolved into something arbitrary at
 * dispatch time.
 *
 * The reverse adjacency and trigger-edge key set are built ONCE for the whole
 * graph; the old scan rebuilt/re-scanned the edge list per input.
 */
function reportInputTopologyIssues(
  nodes: readonly CompiledNode[],
  compiledEdges: readonly CompiledEdge[],
  log: IssueLog,
): void {
  const adjacency = edgeAdjacencyOf(compiledEdges);
  const edgeKeys = new Set<string>();
  for (const edge of compiledEdges) {
    edgeKeys.add(tupleKey([edge.from, edge.to, edge.outcome]));
  }
  for (const node of nodes) {
    const inputs = node.inputs ?? [];
    if (inputs.length === 0) continue;
    const upstream = upstreamIn(adjacency, node.id);
    for (const input of inputs) {
      if (
        input.when === "triggered" &&
        !edgeKeys.has(tupleKey([input.from, node.id, input.outcome]))
      ) {
        log.errors.push(
          issue(
            "input-trigger-not-edge",
            `node ${JSON.stringify(node.id)} declares a triggered input ${JSON.stringify(input.from)}/${JSON.stringify(input.outcome)}, but no matching incoming edge can trigger it`,
            nodePath(node.id) + ".inputs",
          ),
        );
      }
      if (!upstream.has(input.from)) {
        log.errors.push(
          issue(
            "input-not-upstream",
            `node ${JSON.stringify(node.id)} consumes the accepted result of ${JSON.stringify(input.from)}, but no declared edge path leads from that node to this one — a consumer's input is an UPSTREAM result`,
            nodePath(node.id) + ".inputs",
          ),
        );
      }
    }
  }
}
