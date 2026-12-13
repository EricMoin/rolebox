import { errorText } from "../../utils/error-text.ts";
import { compareText, isIdentifierString, isPlainRecord, tupleKey } from "../domain/reading.ts";
import type { JoinConfig } from "../domain/join.ts";
import type { NodeBudgetSpec } from "../domain/budget.ts";
import {
  normalizeWorkerToolPresentation,
  validateWorkerToolPreload,
  type WorkerToolPresentation,
} from "../domain/worker-tools.ts";
import {
  ignoreDeclarationFieldIssue,
  readV3BudgetField,
  readV3JoinField,
  readV3OutcomeDataField,
} from "./declaration-fields.ts";
import type { NodeDeclarationV3 } from "./declaration-v3.ts";
import type { IssueLog } from "./compile-types.ts";
import type {
  CompiledInputRef,
  CompiledNode,
  CompiledOutcome,
  CompiledOutcomeData,
} from "./plan.ts";
import { issue, nodePath } from "./compile-support.ts";
import type { CompileContext, OutcomeCompileScope } from "./compile-context.ts";
import {
  authorizeCompletion,
  readCompletionPolicy,
  toPlanCompletion,
} from "./compile-completion.ts";
import { readAcceptance } from "./compile-acceptance.ts";
import { bindContract } from "./compile-contract.ts";

/** Compile one node, reporting every defect at its own path. */
export function compileNode(
  node: NodeDeclarationV3,
  context: CompileContext,
): CompiledNode {
  const base = nodePath(node.id);
  const outcomes = compileOutcomes(node, context);
  const inputs = readInputs({
    raw: node.inputs,
    base,
    nodeId: node.id,
    declaredOutcomes: context.declaredOutcomes,
    log: context.log,
  });

  if (node.outcomes.length === 0) {
    context.log.errors.push(
      issue(
        "missing-outcomes",
        `node ${JSON.stringify(node.id)} declares no outcomes — a v3 node declares at least one`,
        base,
      ),
    );
  }

  const completion = readCompletionPolicy(node.completion);
  const planCompletion = toPlanCompletion(completion);
  if (completion.kind === "invalid") {
    context.log.errors.push(
      issue(
        "malformed-declaration",
        `completion policy of node ${JSON.stringify(node.id)} is not { mode: "explicit" } or { mode: "natural", outcome }`,
        `${base}.completion`,
      ),
    );
  } else if (completion.kind === "duplicate-natural") {
    context.log.errors.push(
      issue(
        "duplicate-natural-completion",
        `node ${JSON.stringify(node.id)} carries more than one natural-completion claim — a natural policy names exactly one outcome`,
        `${base}.completion`,
      ),
    );
  } else if (
    completion.kind === "natural" &&
    !outcomes.some((outcome) => outcome.id === completion.outcome)
  ) {
    context.log.errors.push(
      issue(
        "natural-completion-unknown-outcome",
        `natural completion of node ${JSON.stringify(node.id)} names outcome ${JSON.stringify(completion.outcome)}, which the node does not declare`,
        `${base}.completion`,
      ),
    );
  } else if (completion.kind === "natural") {
    // The mapping is well-formed, so it is authorized (or not) against the
    // installed capability. An unauthorized mapping is a DRAFT reason, never a
    // rewrite of the declared policy: the plan carries the request and the
    // caller is told exactly what is missing.
    authorizeCompletion({
      nodeId: node.id,
      outcome: completion.outcome,
      base,
      context: context.completion,
      log: context.log,
    });
  } else if (completion.kind === "absent" || completion.kind === "explicit") {
    // Nothing to check: an absent policy leaves the plan's completion open and
    // an explicit policy needs no mapping. Named here so the guard below is the
    // last arm — a new CompletionReading member fails to compile instead of
    // falling through and compiling with no completion policy.
  } else {
    const unhandled: never = completion;
    throw new Error(
      `completion reading ${JSON.stringify(unhandled)} has no compiler handling`,
    );
  }

  const contractRef = bindContract(node, context);

  const join = readJoin(node.join);
  if (node.join !== undefined && join === null) {
    context.log.errors.push(
      issue(
        "malformed-declaration",
        `join of node ${JSON.stringify(node.id)} is not a JoinConfig: { strategy: "all" | "any" } or { strategy: "quorum", quorum: N } with a positive integer N`,
        `${base}.join`,
      ),
    );
  }

  const budget = readBudget(node.budget);
  if (node.budget !== undefined && budget === null) {
    context.log.errors.push(
      issue(
        "malformed-declaration",
        `budget of node ${JSON.stringify(node.id)} is invalid or unsupported; max_retries is unavailable until automatic retries are implemented`,
        `${base}.budget`,
      ),
    );
  }

  // THE DECLARED HOST-TOOL GRANT TRAVELS WITH THE NODE (A21 / §3.3). The
  // front-end has already normalized it (trimmed, unique, sorted) when the
  // declaration came through `parseGraphDeclarationV3`; this reader is the
  // COMPILER's own shape check, so a hand-authored declaration that reaches
  // `compileGraph` directly can never put a non-string entry into a plan the
  // worker boundary matches tool names against.
  const tools = readDeclaredTools(node.tools, `${base}.tools`, context.log);
  let toolPresentation: WorkerToolPresentation | undefined;
  try {
    toolPresentation = normalizeWorkerToolPresentation(node.toolPresentation);
    validateWorkerToolPreload(toolPresentation);
  } catch (error) {
    context.log.errors.push(
      issue("malformed-declaration", errorText(error), `${base}.toolPresentation`),
    );
  }

  return {
    id: node.id,
    agent: node.agent,
    prompt: node.prompt,
    outcomes,
    ...(planCompletion === undefined ? {} : { completion: planCompletion }),
    ...(contractRef === undefined ? {} : { contractRef }),
    ...(join === null ? {} : { join }),
    ...(budget === null ? {} : { budget }),
    ...(inputs === undefined ? {} : { inputs }),
    ...(tools === undefined ? {} : { tools }),
    ...(toolPresentation === undefined ? {} : { toolPresentation }),
  };
}

/**
 * Read one node's declared HOST-tool grant as the PLAN carries it.
 *
 * The front-end owns the grammar's exact refusals (the cap, the empty array,
 * the blank entry) and the normalization (trim, de-duplicate, sort); this
 * reader is the compiler's own shape check over an already-structural value, so
 * a declaration handed straight to `compileGraph` cannot smuggle a non-string
 * entry into a persisted grant. A malformed list is REFUSED rather than
 * narrowed: running a node under a smaller grant than it declared would be a
 * silent policy change.
 */
function readDeclaredTools(
  raw: unknown,
  path: string,
  log: IssueLog,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    log.errors.push(
      issue(
        "malformed-declaration",
        `tools at ${path} is not an array of host tool names`,
        path,
      ),
    );
    return undefined;
  }
  const names = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      log.errors.push(
        issue(
          "malformed-declaration",
          `tools at ${path} carries an entry that is not a non-blank host tool name`,
          path,
        ),
      );
      return undefined;
    }
    names.add(entry.trim());
  }
  return [...names].sort(compareText);
}

/** The declaration inputs one node's input reader resolves against. */
interface InputReadInput {
  readonly raw: unknown;
  readonly base: string;
  readonly nodeId: string;
  readonly declaredOutcomes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly log: IssueLog;
}

/**
 * Read a node's declared DOWNSTREAM INPUTS and resolve each against the declared
 * graph (§3.5).
 *
 * Fixed at compile time, and refused here rather than guessed at run time: a
 * reference to a node the graph does not declare, to an outcome that node does
 * not declare, to the node itself, or a repeated reference, is an error — the
 * plan is not produced at all. A node never reads "the latest result of some
 * type", which is exactly the global-slot shape the plan forbids.
 *
 * UPSTREAM-NESS is checked separately, in the declaration compiler, because it
 * needs the compiled edges.
 */
function readInputs(
  input: InputReadInput,
): readonly CompiledInputRef[] | undefined {
  const { raw, base, nodeId, declaredOutcomes, log } = input;
  if (raw === undefined) return undefined;
  const path = `${base}.inputs`;
  if (!Array.isArray(raw)) {
    log.errors.push(
      issue(
        "malformed-declaration",
        `inputs at ${path} is not an array of { from, outcome }`,
        path,
      ),
    );
    return undefined;
  }
  const refs: CompiledInputRef[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index++) {
    const entryPath = `${path}[${index}]`;
    const entry: unknown = raw[index];
    if (!isPlainRecord(entry)) {
      log.errors.push(
        issue("malformed-declaration", `input at ${entryPath} is not an object`, entryPath),
      );
      continue;
    }
    const from = entry.from;
    const outcome = entry.outcome;
    if (entry.when !== undefined && entry.when !== "triggered") {
      log.errors.push(
        issue("malformed-declaration", `input at ${entryPath}.when must be "triggered" when present`, entryPath + ".when"),
      );
      continue;
    }
    if (!isIdentifierString(from) || !isIdentifierString(outcome)) {
      log.errors.push(
        issue(
          "malformed-declaration",
          `input at ${entryPath} is not { from, outcome } with non-empty strings`,
          entryPath,
        ),
      );
      continue;
    }
    if (from === nodeId) {
      log.errors.push(
        issue(
          "self-referential-input",
          `node ${JSON.stringify(nodeId)} declares an input from itself at ${entryPath} — a node consumes the accepted result of an UPSTREAM node, never its own`,
          entryPath,
        ),
      );
      continue;
    }
    const producer = declaredOutcomes.get(from);
    if (producer === undefined) {
      log.errors.push(
        issue(
          "unknown-input-node",
          `input at ${entryPath} names node ${JSON.stringify(from)}, which this graph does not declare`,
          entryPath,
        ),
      );
      continue;
    }
    if (!producer.has(outcome)) {
      log.errors.push(
        issue(
          "unknown-input-outcome",
          `input at ${entryPath} names outcome ${JSON.stringify(outcome)}, which node ${JSON.stringify(from)} does not declare`,
          entryPath,
        ),
      );
      continue;
    }
    const key = tupleKey([from, outcome]);
    if (seen.has(key)) {
      log.errors.push(
        issue(
          "duplicate-input",
          `input at ${entryPath} repeats ${JSON.stringify(from)}/${JSON.stringify(outcome)} — one accepted result is consumed once`,
          entryPath,
        ),
      );
      continue;
    }
    seen.add(key);
    refs.push(Object.freeze({
      from,
      outcome,
      ...(entry.when === undefined ? {} : { when: "triggered" as const }),
    }));
  }
  return refs.length === 0 ? undefined : Object.freeze(refs);
}

/**
 * Compile a node's outcomes in declaration order for DIAGNOSTICS, then sort the
 * accepted ones by id for the plan: outcomes are an addressable set, so
 * canonical order is id order regardless of how the declaration wrote them.
 */
function compileOutcomes(
  node: NodeDeclarationV3,
  scope: OutcomeCompileScope,
): CompiledOutcome[] {
  const base = nodePath(node.id);
  const accepted: CompiledOutcome[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < node.outcomes.length; index++) {
    const path = `${base}.outcomes[${index}]`;
    const raw: unknown = node.outcomes[index];
    if (!isPlainRecord(raw)) {
      scope.log.errors.push(
        issue("malformed-declaration", `outcome at ${path} is not an object`, path),
      );
      continue;
    }
    const id = raw.id;
    if (!isIdentifierString(id)) {
      scope.log.errors.push(
        issue(
          "malformed-declaration",
          `outcome at ${path} has no non-empty string id`,
          path,
        ),
      );
      continue;
    }
    if (seen.has(id)) {
      scope.log.errors.push(
        issue(
          "duplicate-outcome-id",
          `outcome id ${JSON.stringify(id)} is declared twice on node ${JSON.stringify(node.id)} — one outcome id has exactly one declaration`,
          path,
        ),
      );
      continue;
    }
    seen.add(id);

    const data = readOutcomeData(raw.data);
    if (raw.data !== undefined && data === null) {
      scope.log.errors.push(
        issue(
          "malformed-declaration",
          `data contract at ${path}.data is not { schema, version? }`,
          `${path}.data`,
        ),
      );
    }

    accepted.push({
      id,
      ...(data === null ? {} : { data }),
      acceptance: readAcceptance({
        raw: raw.acceptance,
        outcomePath: path,
        graphId: scope.graphId,
        nodeId: node.id,
        outcomeId: id,
        data: data ?? undefined,
        options: scope.options,
        log: scope.log,
        unresolved: scope.unresolved,
      }),
    });
  }
  return accepted.sort((a, b) => compareText(a.id, b.id));
}

/** Read one outcome's optional data contract. */
function readOutcomeData(raw: unknown): CompiledOutcomeData | null {
  return readV3OutcomeDataField(raw, "$", ignoreDeclarationFieldIssue) ?? null;
}

/**
 * A node's declared outcome ids, including malformed elements' readable ids:
 * an edge that binds an id the node literally declares is not an unknown
 * reference, even when that outcome's own body is defective.
 */
export function declaredOutcomeIds(node: NodeDeclarationV3): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const raw of node.outcomes) {
    if (isPlainRecord(raw) && isIdentifierString(raw.id)) ids.add(raw.id);
  }
  return ids;
}

/** Read a node's optional fan-in config, or `null` when it is not one. */
function readJoin(raw: unknown): JoinConfig | null {
  return readV3JoinField(raw, "$", ignoreDeclarationFieldIssue, {
    rejectQuorumOnSingle: false,
  }) ?? null;
}

/**
 * Read a node's optional budget. Only the runtime's five numeric fields are
 * copied — compilation normalizes to the plan vocabulary, so a non-grammar
 * field is not carried into the plan. A non-finite value is malformed because
 * the canonical digest has no representation for it.
 */
function readBudget(raw: unknown): NodeBudgetSpec | null {
  if (raw === undefined) return null;
  return readV3BudgetField(raw, "$", ignoreDeclarationFieldIssue) ?? null;
}
