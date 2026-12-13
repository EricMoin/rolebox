import { errorText } from "../../utils/error-text.ts";

// ── Budget specs (declaration content) ──────────────────────────────────────

/**
 * Per-node resource budget (maps to DispatchManager per-session limits).
 *
 * Field ownership (P1): the SPEC is immutable definition content — the compiler
 * copies it into `CompiledPlan.nodes[].budget`, and a changed limit is a new
 * plan revision rather than an edit of a running graph.
 * Writers: the declaration/compile path only; no run, worker or recovery path
 * writes a spec.
 * Replaces: nothing — this is the same declared vocabulary the v3 declaration
 * grammar and the compiler already consume (`src/graph/compiler/compile.ts`
 * reads exactly these keys); only its home moved.
 */
export interface NodeBudgetSpec {
  /** Max input tokens for this node */
  max_input_tokens?: number;
  /** Max output tokens for this node */
  max_output_tokens?: number;
  /** Max cumulative cost for this node (USD) */
  max_cost_usd?: number;
  /** Wall-clock timeout for this node (ms) */
  timeout_ms?: number;
  /** Reserved syntax; rejected until automatic retries are implemented. */
  max_retries?: number;
}

/** Immutable limits shared by every attempt in one run. */
export interface RunBudgetSpec {
  readonly max_executions?: number;
}

export function readRunBudget(value: unknown): RunBudgetSpec | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("run budget must be an object");
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "max_executions") throw new Error(`unsupported run budget field: ${key}`);
  }
  const count = record.max_executions;
  if (count === undefined) return Object.freeze({});
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new Error("max_executions must be a non-negative safe integer");
  }
  return Object.freeze({ max_executions: count });
}

/**
 * Retired declaration vocabulary. V3 run limits are RunBudgetSpec.
 *
 * @deprecated Kept only for type-level compatibility with legacy importers; no
 * runtime path reads or writes this shape.
 */
export interface GraphBudgetSpec {
  /** Max total input tokens across all nodes */
  max_total_input_tokens?: number;
  /** Max total output tokens across all nodes */
  max_total_output_tokens?: number;
  /** Max total cost across all nodes (USD) */
  max_total_cost_usd?: number;
}

// ── Budget state (runtime consumption) ──────────────────────────────────────

/**
 * Recorded usage totals for display. Limits and reservations are enforced per
 * attempt in the store.
 */
export interface BudgetState {
  /** Total dispatch sessions spawned across all nodes */
  sessionsSpawned: number;
  /** Total input tokens consumed across all nodes */
  totalInputTokens: number;
  /** Total output tokens consumed across all nodes */
  totalOutputTokens: number;
  /** Total cost consumed across all nodes (USD) */
  totalCost: number;
}

/**
 * The name this consumption state carried inside the retired v2 engine-state
 * container, kept as an alias so existing importers of that name keep resolving
 * — one definition, two names, never two shapes.
 *
 * @deprecated Legacy alias; prefer {@link BudgetState}.
 */
export type GraphBudgetState = BudgetState;

// ── The P3 budget model: authorized limits, usage, and the refusal ──────────

/** Per-node resource dimensions; run execution limits use RunBudgetSpec. */
export type BudgetLimitKind =
  | "duration_ms"
  | "input_tokens"
  | "output_tokens"
  | "cost_usd";

/**
 * Compile-time completeness assertion: `Missing` is the set of keys the list it
 * is instantiated with omits, so anything but `never` fails to compile here.
 */
type MissingKeysAreNever<Missing extends never> = Missing;

/**
 * Every authorized limit dimension, in canonical order.
 *
 * The list had no consumer; the completeness assertion below is what keeps it
 * honest, so adding a dimension to the union without adding it here fails to
 * compile instead of leaving a third, silently short enumeration.
 */
export const BUDGET_LIMIT_KINDS = Object.freeze([
  "duration_ms",
  "input_tokens",
  "output_tokens",
  "cost_usd",
] as const satisfies readonly BudgetLimitKind[]);

type _BudgetLimitKindsComplete = MissingKeysAreNever<
  Exclude<BudgetLimitKind, (typeof BUDGET_LIMIT_KINDS)[number]>
>;

/**
 * The brand that makes a `NodeBudgetLimits` a READING rather than a shape.
 *
 * The four ceilings below are each optional and numeric, so without a mark a
 * `Record<string, unknown>` — a raw persisted payload — was assignable to this
 * type: `const limits: NodeBudgetLimits = raw` compiled, and the budget API
 * could not require that {@link nodeBudgetLimitsOf}, the only reader that turns
 * raw limits into checked ones, had run (F-24/A-10). The symbol is
 * module-private and is never written at runtime, so the declared values and
 * every comparison against them are unchanged; only the type states who
 * produced one.
 */
declare const validatedBudgetLimits: unique symbol;

/**
 * The declared ceilings of ONE node, as the compiled plan authorizes them.
 *
 * Every ceiling is OPTIONAL and an absent field means the declaration declared
 * no ceiling for that dimension — it does NOT mean zero and it does NOT mean
 * unlimited-because-defaulted: absent is read as "nothing to enforce", which is
 * the declaration's own silence.
 *
 * A value of this type can only be obtained from {@link nodeBudgetLimitsOf} (or
 * by extending a value it produced): the required brand below is the reader's
 * output mark, so an arbitrary record is no longer a substitute for reading.
 */
export interface NodeBudgetLimits {
  /** `timeout_ms` — the wall-clock ceiling for this node's attempt. */
  readonly durationMs?: number;
  /** `max_input_tokens`. */
  readonly inputTokens?: number;
  /** `max_output_tokens`. */
  readonly outputTokens?: number;
  /** `max_cost_usd`. */
  readonly costUsd?: number;
  /** True only for the ceilings {@link nodeBudgetLimitsOf} read. */
  readonly [validatedBudgetLimits]: true;
}

/** The `NodeBudgetLimits` field one limit dimension is carried by. */
type BudgetLimitField = keyof NodeBudgetLimits & keyof BudgetUsageAmounts;

/** The mutable vessel the reader fills in before the brand is applied. */
type OpenNodeBudgetLimits = Partial<Record<BudgetLimitField, number>>;

/**
 * Apply the reader's provenance brand and freeze the reading.
 *
 * The brand is module-private and this is the only function that writes it, so
 * this module is the single place a `NodeBudgetLimits` can come into existence:
 * a caller may extend a reading (see {@link NO_BUDGET_LIMITS}) but cannot invent
 * one from a raw record. It validates nothing of its own — the reader is
 * {@link nodeBudgetLimitsOf}, and its checks are what make these values honest.
 */
function mintNodeBudgetLimits(limits: OpenNodeBudgetLimits): NodeBudgetLimits {
  return Object.freeze(limits) as NodeBudgetLimits;
}

/**
 * The ceilings of a node that declared none: exactly what the reader returns
 * for an `undefined` spec. Exported for callers that must hand the budget API a
 * value even when the node declared no ceiling.
 */
export const NO_BUDGET_LIMITS: NodeBudgetLimits = mintNodeBudgetLimits({});

/**
 * Recorded usage along every dimension. Execution count is bounded per run.
 *
 * `executions` is a COUNT OF DISPATCHES, not a sum of anything the host
 * reports: one armed dispatch is one execution, which is why it is a fact even
 * when the host never reports a token count. The other four are zero only when
 * nothing was reported for that dimension; "not reported" is a different fact
 * and is carried by the reservation's own status, never by a zero here.
 */
export interface BudgetUsageAmounts {
  readonly executions: number;
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

/** No usage at all — the state of a node nothing has been dispatched for. */
export const ZERO_BUDGET_USAGE: BudgetUsageAmounts = Object.freeze({
  executions: 0,
  durationMs: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});

/** The sum of two usage readings, dimension by dimension. */
export function addBudgetUsage(
  left: BudgetUsageAmounts,
  right: BudgetUsageAmounts,
): BudgetUsageAmounts {
  return Object.freeze({
    executions: left.executions + right.executions,
    durationMs: left.durationMs + right.durationMs,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    costUsd: left.costUsd + right.costUsd,
  });
}

/**
 * One dimension of one node whose RECORDED usage exceeds its DECLARED ceiling.
 *
 * `overBy` is the ACTUAL excess (`used - limit`), never clamped and never
 * rounded away: plan §4 P3 requires an external billing feedback delay to be
 * reported as the real overrun rather than as "no overrun". `limit` and `used`
 * are the two recorded facts the excess is derived from, so a reader can check
 * the arithmetic instead of trusting it.
 */
export interface BudgetOverrun {
  readonly nodeId: string;
  readonly kind: BudgetLimitKind;
  readonly limit: number;
  readonly used: number;
  /** `used - limit`, always > 0 for an overrun. */
  readonly overBy: number;
}

/**
 * Why a per-node budget spec is not one this build can enforce.
 *
 * The spec here is the PLAN's own `NodeBudgetSpec`, which the compiler copies
 * from the declaration. A value that reaches the runtime with a key the grammar
 * never authorizes cannot be enforced, and enforcing SOMETHING ELSE (ignoring
 * the key, or treating it as a default) would be exactly the silent widening
 * plan §7 forbids. It is refused by name.
 */
export interface BudgetLimitRefusal {
  readonly code: "budget-limit-unauthorized" | "budget-limit-invalid";
  /** The offending key, in the spec's own vocabulary. */
  readonly key: string;
  readonly message: string;
}

/** The verdict of reading one node's declared ceilings. */
export type BudgetLimitReading =
  | { readonly kind: "ok"; readonly limits: NodeBudgetLimits }
  | { readonly kind: "refused"; readonly refusal: BudgetLimitRefusal };

/**
 * Every budget key the v3 grammar declares, in the runtime vocabulary's
 * declaration order.
 *
 * SINGLE SOURCE for the grammar-level key lists in `declaration-fields.ts`
 * (`V3_BUDGET_FIELDS`) and `parse-declaration-v3.ts` (`BUDGET_KEYS`); those
 * modules derive from this list instead of restating it. The completeness
 * assertion below refuses a `NodeBudgetSpec` key this list omits.
 */
export const NODE_BUDGET_KEYS = [
  "max_input_tokens",
  "max_output_tokens",
  "max_cost_usd",
  "timeout_ms",
  "max_retries",
] as const satisfies readonly (keyof NodeBudgetSpec)[];

type _NodeBudgetKeysComplete = MissingKeysAreNever<
  Exclude<keyof NodeBudgetSpec, (typeof NODE_BUDGET_KEYS)[number]>
>;

/**
 * The budget keys the v3 grammar declares, and which of them this build reads,
 * as ONE list of key → limit-dimension pairs.
 *
 * `satisfies` refuses a key the model does not declare (minus the retired
 * `max_retries`) and the completeness assertion beside it refuses a model key
 * this list omits, so the authorized set and the dimension lookup below can
 * never disagree: a ceiling that is accepted is always a ceiling this build can
 * enforce. EXPORTED so `tests/graph/compiler-vocabulary-type-guards.test.ts`
 * pins the same link.
 */
export const BUDGET_KEY_DIMENSIONS = [
  ["max_input_tokens", "input_tokens"],
  ["max_output_tokens", "output_tokens"],
  ["max_cost_usd", "cost_usd"],
  ["timeout_ms", "duration_ms"],
] as const satisfies readonly (readonly [
  keyof Omit<NodeBudgetSpec, "max_retries">,
  BudgetLimitKind,
])[];

type _BudgetKeysComplete = MissingKeysAreNever<
  Exclude<keyof Omit<NodeBudgetSpec, "max_retries">, (typeof BUDGET_KEY_DIMENSIONS)[number][0]>
>;

/**
 * Every limit dimension and the `NodeBudgetLimits` / `BudgetUsageAmounts` field
 * that carries it, as ONE list in canonical reporting order.
 *
 * Both readers of a dimension use this list: `budgetOverrunsOf` compares each
 * dimension's declared ceiling against its recorded usage, and
 * `nodeBudgetLimitsOf` writes a ceiling into the field its dimension owns.
 * Before this list each reader spelled the four dimensions out by hand — four
 * `compare` calls, and an if/else whose final `else` claimed `cost_usd` — so a
 * fifth `BudgetLimitKind` would have been compared nowhere and recorded as
 * `cost_usd`. The completeness assertion below makes either a compile error
 * instead. EXPORTED so `tests/graph/compiler-vocabulary-type-guards.test.ts`
 * pins the same link.
 */
export const BUDGET_LIMIT_FIELDS = [
  ["duration_ms", "durationMs"],
  ["input_tokens", "inputTokens"],
  ["output_tokens", "outputTokens"],
  ["cost_usd", "costUsd"],
] as const satisfies readonly (readonly [
  BudgetLimitKind,
  keyof NodeBudgetLimits & keyof BudgetUsageAmounts,
])[];

type _BudgetLimitFieldsComplete = MissingKeysAreNever<
  Exclude<BudgetLimitKind, (typeof BUDGET_LIMIT_FIELDS)[number][0]>
>;

/** The budget keys this build enforces, derived from the one list above. */
const AUTHORIZED_BUDGET_KEYS: ReadonlySet<string> = new Set<string>(
  BUDGET_KEY_DIMENSIONS.map(([key]) => key),
);

/** Per-node resource ceilings, derived from the one list above. */
const LIMIT_KEYS: ReadonlyMap<string, BudgetLimitKind> = new Map<string, BudgetLimitKind>(
  BUDGET_KEY_DIMENSIONS.map(([key, dimension]): [string, BudgetLimitKind] => [key, dimension]),
);

/** The ceiling field each dimension is carried by, derived from the list above. */
const LIMIT_FIELDS: ReadonlyMap<BudgetLimitKind, BudgetLimitField> = new Map<
  BudgetLimitKind,
  BudgetLimitField
>(BUDGET_LIMIT_FIELDS.map(([kind, field]): [BudgetLimitKind, BudgetLimitField] => [kind, field]));

/**
 * Read one node's declared ceilings, or refuse the spec by name.
 *
 * The spec is UNTRUSTED until this reader has checked it — hence `unknown`, not
 * a record that merely looks like a limit bag — and the reading it returns is
 * the only branded `NodeBudgetLimits` there is.
 *
 * TOTAL over ordinary records: the caller gets either the four authorized
 * ceilings or a named refusal, so a plan whose budget this build cannot read
 * exactly is blocked BEFORE anything is dispatched rather than run with a subset
 * of its declared limits. Values must be finite and non-negative — the parser
 * already enforces that for a declared graph, and this check exists so a spec
 * assembled by ANY other path (a host-built plan, a fixture) cannot smuggle in
 * `NaN`, `Infinity` or a negative ceiling that would make the store's comparison
 * vacuous.
 *
 * TOTAL even for a hostile accessor/Proxy: an input whose key enumeration or
 * property read throws is refused as `budget-limit-invalid` rather than
 * escaping as a raw exception from runtime initialization.
 */
export function nodeBudgetLimitsOf(spec: unknown): BudgetLimitReading {
  try {
    return readNodeBudgetLimits(spec);
  } catch (error) {
    return refusedLimit(
      "budget-limit-invalid",
      "$",
      "the per-node budget spec could not be read safely (" +
      errorText(error) +
      "), so no declared ceiling could be read — nothing was dispatched under it",
    );
  }
}

function readNodeBudgetLimits(spec: unknown): BudgetLimitReading {
  const limits: OpenNodeBudgetLimits = {};
  if (spec === undefined) {
    return Object.freeze({ kind: "ok", limits: mintNodeBudgetLimits(limits) });
  }
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
    return refusedLimit(
      "budget-limit-invalid",
      "$",
      "the per-node budget is not an object, so no declared ceiling could be read",
    );
  }
  const record = spec as Readonly<Record<string, unknown>>;
  for (const key of Object.keys(record)) {
    if (key === "max_retries") {
      return refusedLimit("budget-limit-unauthorized", key, "max_retries is not supported: automatic retries are not implemented");
    }
    if (!AUTHORIZED_BUDGET_KEYS.has(key)) {
      return refusedLimit(
        "budget-limit-unauthorized",
        key,
        "the v3 grammar authorizes no per-node budget key " +
        JSON.stringify(key) +
        " (it declares max_input_tokens / max_output_tokens / max_cost_usd / " +
        "timeout_ms), so this build neither enforces it nor " +
        "defaults it — nothing was dispatched under a budget it cannot read",
      );
    }
    const dimension = LIMIT_KEYS.get(key);
    if (dimension === undefined) continue;
    const value = record[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      return refusedLimit(
        "budget-limit-invalid",
        key,
        "the declared ceiling " +
        JSON.stringify(key) +
        " is not a finite non-negative number, so no honest comparison against " +
        "recorded usage exists — nothing was dispatched under it",
      );
    }
    const field = LIMIT_FIELDS.get(dimension);
    if (field === undefined) continue;
    if (key === "timeout_ms" && value === 0) continue;
    limits[field] = value;
  }
  return Object.freeze({ kind: "ok", limits: mintNodeBudgetLimits(limits) });
}

/** One named budget-limit refusal. */
function refusedLimit(
  code: BudgetLimitRefusal["code"],
  key: string,
  message: string,
): BudgetLimitReading {
  return Object.freeze({
    kind: "refused" as const,
    refusal: Object.freeze({ code, key, message }),
  });
}

/** Whether the spec declares at least one enforceable ceiling. */
export function hasBudgetLimits(limits: NodeBudgetLimits): boolean {
  for (const [, field] of BUDGET_LIMIT_FIELDS) {
    if (limits[field] !== undefined) return true;
  }
  return false;
}

/**
 * Every dimension of one node whose recorded usage exceeds its declared
 * ceiling, with the ACTUAL excess.
 *
 * `>` rather than `>=`: the legacy v2 bridge treated "at the ceiling" as a
 * breach because it was a PRE-dispatch gate (no headroom left to start). An
 * overrun is a fact about usage that ALREADY happened, and usage exactly at the
 * ceiling did not exceed it — reporting it as an overrun would overstate the
 * bill. What "no headroom" stops is the next DISPATCH, and that rule lives in
 * the store's conditional reservation, not here.
 */
export function budgetOverrunsOf(
  nodeId: string,
  limits: NodeBudgetLimits,
  used: BudgetUsageAmounts,
): readonly BudgetOverrun[] {
  const out: BudgetOverrun[] = [];
  const compare = (kind: BudgetLimitKind, limit: number | undefined, value: number): void => {
    if (limit === undefined || value <= limit) return;
    out.push(
      Object.freeze({ nodeId, kind, limit, used: value, overBy: value - limit }),
    );
  };
  for (const [kind, field] of BUDGET_LIMIT_FIELDS) {
    compare(kind, limits[field], used[field]);
  }
  return Object.freeze(out);
}


// ── The report: declared limits against recorded usage ──────────────────────

/** One node's usage facts as a substrate records them (structural input). */
export interface BudgetNodeFacts {
  readonly nodeId: string;
  /** Every dispatch of this node in the run. */
  readonly executions: number;
  /** Recorded usage of the attempts whose usage was reported. */
  readonly used: BudgetUsageAmounts;
  /** Outstanding claims of dispatches that have not ended yet. */
  readonly reserved: BudgetUsageAmounts;
  /** Dispatches that ENDED with no usage report: usage unknown, not zero. */
  readonly unknownUsageAttempts: number;
}

/** One node's budget facts, as a report reads them. */
export interface BudgetReportNode {
  readonly nodeId: string;
  /** The ceilings the plan declares for this node; absent fields = none. */
  readonly limits: NodeBudgetLimits;
  /** Every dispatch of this node in the run. */
  readonly executions: number;
  readonly used: BudgetUsageAmounts;
  readonly reserved: BudgetUsageAmounts;
  readonly unknownUsageAttempts: number;
  /** Every dimension whose recorded usage exceeds its ceiling, with the excess. */
  readonly overruns: readonly BudgetOverrun[];
}

/**
 * The budget state of ONE RUN: the declared limits and the recorded usage.
 *
 * `totals.executions` counts every authorized dispatch, while
 * `totals.executions`, `reservedTotals.executions` and
 * `unknownUsageAttempts` account for them separately — so "no usage reported
 * yet" can never be read as "used nothing". `overruns` is the flattened list of
 * every node's overruns; it is empty exactly when nothing recorded exceeded a
 * declared ceiling.
 */
export interface BudgetReport {
  readonly graphId: string;
  /** The run the facts belong to; absent when the graph has never run. */
  readonly runId?: string;
  readonly planRevision: string;
  readonly runLimits?: RunBudgetSpec;
  readonly nodes: readonly BudgetReportNode[];
  readonly totals: BudgetUsageAmounts;
  readonly reservedTotals: BudgetUsageAmounts;
  readonly unknownUsageAttempts: number;
  readonly overruns: readonly BudgetOverrun[];
}

/**
 * Build the report from the plan's declared limits and a substrate's rows.
 *
 * PURE and TOTAL: every plan node is reported (a node nothing dispatched shows
 * its ceilings and zeros, so "declared but unused" and "undeclared" never look
 * alike), the totals are the arithmetic of the rows, and every overrun is
 * recomputed here — `used - limit`, never clamped and never absorbed. Duplicate
 * usage rows for one node are SUMmed rather than overwritten, and totals cover
 * every usage row — including a node id the plan does not declare — so no
 * recorded usage is silently dropped from the arithmetic. The SAME builder
 * serves the runtime's own report and the control answer a `budget-stop`
 * carries, so the two can never disagree about what was overspent.
 */
export function buildBudgetReport(input: {
  readonly graphId: string;
  readonly runId?: string;
  readonly planRevision: string;
  readonly runLimits?: RunBudgetSpec;
  readonly nodes: readonly {
    readonly nodeId: string;
    readonly limits: NodeBudgetLimits;
  }[];
  readonly usage: readonly BudgetNodeFacts[];
}): BudgetReport {
  const totals: {
    executions: number;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  } = { executions: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const reservedTotals = { ...totals };
  let unknownUsageAttempts = 0;
  const overruns: BudgetOverrun[] = [];
  const factsByNode = new Map<string, {
    executions: number;
    used: BudgetUsageAmounts;
    reserved: BudgetUsageAmounts;
    unknownUsageAttempts: number;
  }>();
  for (const entry of input.usage) {
    const existing = factsByNode.get(entry.nodeId);
    if (existing === undefined) {
      factsByNode.set(entry.nodeId, {
        executions: entry.executions,
        used: Object.freeze({ ...entry.used }),
        reserved: Object.freeze({ ...entry.reserved }),
        unknownUsageAttempts: entry.unknownUsageAttempts,
      });
      continue;
    }
    factsByNode.set(entry.nodeId, {
      executions: existing.executions + entry.executions,
      used: addBudgetUsage(existing.used, entry.used),
      reserved: addBudgetUsage(existing.reserved, entry.reserved),
      unknownUsageAttempts: existing.unknownUsageAttempts + entry.unknownUsageAttempts,
    });
  }
  // Totals are the arithmetic of EVERY recorded row (aggregated per node for
  // repeated ids), not only of the rows whose node id the plan happens to list.
  for (const own of factsByNode.values()) {
    totals.executions += own.executions;
    totals.durationMs += own.used.durationMs;
    totals.inputTokens += own.used.inputTokens;
    totals.outputTokens += own.used.outputTokens;
    totals.costUsd += own.used.costUsd;
    reservedTotals.executions += own.reserved.executions;
    reservedTotals.durationMs += own.reserved.durationMs;
    reservedTotals.inputTokens += own.reserved.inputTokens;
    reservedTotals.outputTokens += own.reserved.outputTokens;
    reservedTotals.costUsd += own.reserved.costUsd;
    unknownUsageAttempts += own.unknownUsageAttempts;
  }
  const nodes: BudgetReportNode[] = [];
  for (const node of input.nodes) {
    const own = factsByNode.get(node.nodeId);
    const used = own?.used ?? ZERO_BUDGET_USAGE;
    const reserved = own?.reserved ?? ZERO_BUDGET_USAGE;
    const nodeOverruns = budgetOverrunsOf(node.nodeId, node.limits, used);
    for (const overrun of nodeOverruns) overruns.push(overrun);
    nodes.push(
      Object.freeze({
        nodeId: node.nodeId,
        limits: node.limits,
        // EVERY authorized dispatch, whatever its status: the three other
        // counts (reconciled, outstanding, unknown) partition this number.
        executions: own?.executions ?? 0,
        used,
        reserved,
        unknownUsageAttempts: own?.unknownUsageAttempts ?? 0,
        overruns: nodeOverruns,
      }),
    );
  }
  return Object.freeze({
    graphId: input.graphId,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    planRevision: input.planRevision,
    ...(input.runLimits === undefined ? {} : { runLimits: input.runLimits }),
    nodes: Object.freeze(nodes),
    totals: Object.freeze(totals),
    reservedTotals: Object.freeze(reservedTotals),
    unknownUsageAttempts,
    overruns: Object.freeze(overruns),
  });
}

/**
 * The RUN-LEVEL {@link BudgetState} a recorded usage reading reduces to.
 *
 * The legacy four counters are a VIEW of the P3 usage model, not a second
 * authority: `sessionsSpawned` is the execution count (one per armed dispatch),
 * and the three consumption counters are the recorded totals. Duration has no
 * legacy counter, so it is deliberately absent here rather than folded into one.
 */
export function budgetStateOf(usage: BudgetUsageAmounts): BudgetState {
  return Object.freeze({
    sessionsSpawned: usage.executions,
    totalInputTokens: usage.inputTokens,
    totalOutputTokens: usage.outputTokens,
    totalCost: usage.costUsd,
  });
}
