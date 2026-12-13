import type { CompiledPlan } from "../compiler/plan.ts";
import {
  NO_BUDGET_LIMITS, buildBudgetReport, hasBudgetLimits, nodeBudgetLimitsOf, readRunBudget,
  type BudgetUsageAmounts, type NodeBudgetLimits,
} from "../domain/budget.ts";
import type {
  AcceptanceLedger,
  AcceptanceLedgerTx,
  BudgetLedger,
  BudgetUsageResult,
  RunControlLedger,
} from "../ledger/types.ts";
import { errorText } from "../../utils/error-text.ts";
import { dispatchEffectIdOf } from "./dispatch-effects.ts";
import { ledgerReadRefusal, readRuntimeClock, refused } from "./runtime-refusals.ts";
import { describeValue, isRecord } from "../domain/reading.ts";
import type {
  OutcomeAttemptUsage,
  OutcomeBudgetReading, OutcomeBudgetUsageEntry,
  OutcomeBudgetUsageOutcome, OutcomeBudgetUsageReport,
  OutcomeRuntimeRefusal,
} from "./runtime-contract.ts";

/**
 * One usage report as this runtime read it: the validated attempts and the
 * report's own `now`, or the refusal that names why it could not be read.
 *
 * The shape is the ingress's answer, so the caller never holds a half-checked
 * record: either the value was read exactly or it was refused by name.
 */
type OutcomeBudgetUsageReading =
  | { readonly kind: "ok"; readonly attempts: readonly OutcomeAttemptUsage[]; readonly now: number | undefined }
  | { readonly kind: "malformed"; readonly refusal: OutcomeRuntimeRefusal };

/**
 * The closed key sets of the usage-report ingress, as literals so a field
 * added to the contract without updating the reader is a compile error rather
 * than a silently accepted (or silently ignored) key.
 */
const USAGE_REPORT_KEY_LITERALS = [
  "attempts",
  "now",
] as const satisfies readonly (keyof OutcomeBudgetUsageReport)[];

const ATTEMPT_USAGE_KEY_LITERALS = [
  "nodeId",
  "attemptId",
  "executions",
  "durationMs",
  "inputTokens",
  "outputTokens",
  "costUsd",
] as const satisfies readonly (keyof OutcomeAttemptUsage)[];

type AssertNever<T extends never> = T;
type _EveryUsageReportFieldIsRead = AssertNever<
  Exclude<keyof OutcomeBudgetUsageReport, (typeof USAGE_REPORT_KEY_LITERALS)[number]>
>;
type _EveryAttemptUsageFieldIsRead = AssertNever<
  Exclude<keyof OutcomeAttemptUsage, (typeof ATTEMPT_USAGE_KEY_LITERALS)[number]>
>;

const USAGE_REPORT_KEYS: readonly string[] = USAGE_REPORT_KEY_LITERALS;
const ATTEMPT_USAGE_KEYS: readonly string[] = ATTEMPT_USAGE_KEY_LITERALS;

/** Budget claims join the caller's transaction; usage reconciliation owns its transaction. */
export class OutcomeRuntimeBudget {
  private readonly graphId: string;
  private readonly planRevision: string;
  private readonly budgetLimits: ReadonlyMap<string, NodeBudgetLimits>;
  private readonly budgetLimitRefusal: OutcomeRuntimeRefusal | undefined;
  private readonly declaresRunBudgetLimit: boolean;
  private readonly declaresNodeBudgetLimit: boolean;

  constructor(
    private readonly plan: CompiledPlan,
    private readonly ledger: AcceptanceLedger,
    private readonly clock: () => number,
  ) {
    this.graphId = plan.graphId;
    this.planRevision = plan.planRevision;
    const limits = new Map<string, NodeBudgetLimits>();
    let limitRefusal: OutcomeRuntimeRefusal | undefined;
    let declaresRun = false;
    let declaresNode = false;
    try {
      declaresRun = readRunBudget(this.plan.budget)?.max_executions !== undefined;
    } catch (error) {
      limitRefusal = Object.freeze({
        code: "budget-limit-unauthorized" as const,
        path: "$.budget",
        message: errorText(error),
      });
    }
    for (const node of this.plan.nodes) {
      const reading = nodeBudgetLimitsOf(node.budget);
      if (reading.kind === "refused") {
        limitRefusal ??= Object.freeze({
          code: "budget-limit-unauthorized" as const,
          path: "$.nodes." + node.id + ".budget." + reading.refusal.key,
          message:
            "outcome-runtime: the declared budget of node " +
            JSON.stringify(node.id) +
            " in plan revision " +
            this.planRevision +
            " is not one this build can enforce (" +
            reading.refusal.code +
            " on " +
            reading.refusal.key +
            "): " +
            reading.refusal.message,
        });
        continue;
      }
      limits.set(node.id, reading.limits);
      if (hasBudgetLimits(reading.limits)) declaresNode = true;
    }
    this.budgetLimits = limits;
    this.budgetLimitRefusal = limitRefusal;
    this.declaresRunBudgetLimit = declaresRun;
    this.declaresNodeBudgetLimit = declaresNode;
  }

  capabilityRefusal(): OutcomeRuntimeRefusal | undefined {
    if (this.budgetLimitRefusal !== undefined) return this.budgetLimitRefusal;
    if (!this.declaresRunBudgetLimit && !this.declaresNodeBudgetLimit) return undefined;
    if (this.ledger.budget !== undefined) return undefined;
    const scope =
      this.declaresRunBudgetLimit && this.declaresNodeBudgetLimit
        ? {
          path: "$.budget",
          declared: "per-node resource budgets and a run-level execution budget",
        }
        : this.declaresRunBudgetLimit
          ? { path: "$.budget", declared: "a run-level execution budget" }
          : { path: "$.nodes", declared: "a per-node resource budget" };
    return Object.freeze({
      code: "budget-unavailable" as const,
      path: scope.path,
      message:
        "outcome-runtime: plan revision " +
        this.planRevision +
        " declares " +
        scope.declared +
        ", and the substrate this runtime holds exposes " +
        "no budget surface — the ceilings could not be recorded as claims, so nothing was " +
        "started, resumed, advanced or settled under them",
    });
  }

  private limitsOfNode(nodeId: string): NodeBudgetLimits {
    // A node that declared no ceiling still hands the budget API a reading:
    // `NO_BUDGET_LIMITS` is exactly what `nodeBudgetLimitsOf(undefined)` returns.
    return this.budgetLimits.get(nodeId) ?? NO_BUDGET_LIMITS;
  }

  /** Reserve before committing the attempt, effect and credential; a refusal rolls them all back. */
  reserveDispatchIn(
    tx: AcceptanceLedgerTx,
    runId: string,
    nodeId: string,
    attemptId: string,
    at: number,
  ): OutcomeRuntimeRefusal | undefined {
    const budget = tx.budget;
    const limits = this.limitsOfNode(nodeId);
    if (budget === undefined) {
      if (!hasBudgetLimits(limits) && this.plan.budget?.max_executions === undefined) return undefined;
      return {
        code: "budget-unavailable",
        path: "$.nodes",
        message:
          "outcome-runtime: node " +
          JSON.stringify(nodeId) +
          " declares a resource budget and the substrate this transaction writes holds no " +
          "budget surface, so the dispatch was not authorized — a ceiling nothing can record " +
          "a claim against is a ceiling nothing enforces",
      };
    }
    const claimed = budget.reserveDispatch({
      maxExecutions: this.plan.budget?.max_executions,
      graphId: this.graphId,
      runId,
      nodeId,
      attemptId,
      effectId: dispatchEffectIdOf(attemptId),
      limits,
      at,
    });
    if (claimed.kind === "reserved" || claimed.kind === "replayed") return undefined;
    const reasons = claimed.exhausted.map((entry) => entry.message).join("; ");
    return {
      code: "budget-exhausted",
      path: "$.nodes." + nodeId + ".budget",
      message:
        "outcome-runtime: the dispatch of node " +
        JSON.stringify(nodeId) +
        " as attempt " +
        JSON.stringify(attemptId) +
        " was NOT authorized by the declared budget (" +
        reasons +
        ") — no attempt, state change, effect or credential record was written for it, and " +
        "an attempt already in flight is not affected: its own claim stands and it runs to " +
        "its settlement",
    };
  }

  /** Release before claiming successors; delayed usage still reconciles the released reservation. */
  releaseDispatchClaim(
    tx: AcceptanceLedgerTx,
    runId: string,
    nodeId: string,
    attemptId: string,
    at: number,
  ): void {
    tx.budget?.releaseReservation({
      graphId: this.graphId,
      runId,
      nodeId,
      attemptId,
      at,
    });
  }

  /**
   * Record one usage report the PLATFORM measured, or refuse it by name.
   *
   * `report` is `unknown` ON PURPOSE: it arrives from the host boundary, and the
   * reader below is what turns it into the closed record this protocol defines.
   * A report that cannot be read exactly moves nothing — the number it would
   * move is the one an overrun is reported from.
   */
  recordUsage(report: unknown): OutcomeBudgetUsageOutcome {
    const reportReading = this.readUsageReport(report);
    if (reportReading.kind === "malformed") return refused([reportReading.refusal]);
    const at = readRuntimeClock(this.clock, reportReading.now);
    if (typeof at !== "number") return refused([at]);
    const budget = this.ledger.budget;
    if (budget === undefined) {
      return refused([
        {
          code: "budget-unavailable",
          path: "$.attempts",
          message:
            "outcome-runtime: graph " +
            JSON.stringify(this.graphId) +
            " holds no budget surface, so a usage report cannot be recorded against it",
        },
      ]);
    }
    // THE RUN THIS REPORT IS ADDRESSED TO: the run that is current when the bill
    // lands. It is the identity of last resort for an attempt that holds no claim
    // at all; an attempt that DOES hold one is settled against its own run by the
    // store, however long ago that run was superseded.
    let runId: string | undefined;
    try {
      runId = this.ledger.runs?.readRun(this.graphId)?.runId;
    } catch (error) {
      return refused([ledgerReadRefusal(this.graphId, error)]);
    }
    if (runId === undefined) {
      return refused([
        {
          code: "graph-not-started",
          path: "$.attempts",
          message:
            "outcome-runtime: graph " +
            JSON.stringify(this.graphId) +
            " has no run identity, so there is no run whose usage this report could be " +
            "recorded against — usage is a fact about a dispatch an attempt was authorized " +
            "for, and no attempt was",
        },
      ]);
    }
    try {
      const recorded = this.ledger.runInTransaction((tx) => {
        const surface = tx.budget;
        if (surface === undefined) {
          throw new Error(
            "outcome-runtime: the transaction exposes no budget surface although the ledger does",
          );
        }
        const entries: OutcomeBudgetUsageEntry[] = [];
        for (const attempt of reportReading.attempts) {
          const result = surface.reconcileUsage({
            graphId: this.graphId,
            runId,
            nodeId: attempt.nodeId,
            attemptId: attempt.attemptId,
            effectId: dispatchEffectIdOf(attempt.attemptId),
            usage: {
              executions: attempt.executions === undefined ? 1 : attempt.executions,
              durationMs: attempt.durationMs ?? 0,
              inputTokens: attempt.inputTokens ?? 0,
              outputTokens: attempt.outputTokens ?? 0,
              costUsd: attempt.costUsd ?? 0,
            },
            at,
          });
          entries.push(usageEntryOf(result));
        }
        // The ANSWER describes the run the first settled fact belongs to — the
        // attempt's own claim decided that — falling back to the addressed run when
        // this report carried no attempts at all.
        const settledRunId = entries[0]?.runId ?? runId;
        // THE REPORT BELONGS TO THE SAME FAILURE DOMAIN. Reading it inside the
        // transaction means a report read that fails rolls every reconciliation
        // back with it: the call answers `refused` only when nothing was
        // recorded, never after the entries already committed.
        const reading = this.reportAgainst(surface, tx.runs, settledRunId);
        if (reading.kind === "refused") {
          throw new Error(reading.refusal.message);
        }
        return {
          entries: Object.freeze(entries),
          settledRunId,
          report: reading.report,
        };
      });
      return Object.freeze({
        kind: "recorded" as const,
        graphId: this.graphId,
        runId: recorded.settledRunId,
        at,
        entries: recorded.entries,
        report: recorded.report,
      });
    } catch (error) {
      return refused([
        {
          code: "unreadable-state",
          message:
            "outcome-runtime: the usage report for graph " +
            JSON.stringify(this.graphId) +
            " could not be recorded (" +
            errorText(error) +
            ") — the whole report was rolled back, so no partial reconciliation exists",
        },
      ]);
    }
  }

  /**
   * Read one usage report from the HOST BOUNDARY, or name why it is not the
   * closed record this protocol defines.
   *
   * THE PARAMETER IS `unknown` ON PURPOSE. This is an untrusted ingress — the
   * amounts arrive from the host wiring, measured by the platform — so the
   * checks below are what MAKE the value this contract, instead of a type the
   * compiler already believed. The validated record is built only after every
   * check has passed, and nothing downstream reads a field this reader did not
   * read first.
   *
   * The checks are closed and ordered: the object itself and its closed key
   * set, the attempts list, then each attempt's closed key set, identity,
   * execution count and four amounts — an unknown key is refused by name so a
   * misspelled amount cannot be silently counted as zero.
   */
  private readUsageReport(report: unknown): OutcomeBudgetUsageReading {
    const fail = (path: string, detail: string): OutcomeRuntimeRefusal => ({
      code: "budget-usage-malformed",
      path,
      message:
        "outcome-runtime: the usage report for graph " +
        JSON.stringify(this.graphId) +
        " is not the closed record this protocol defines — " +
        detail +
        ", so nothing was recorded",
    });
    if (!isRecord(report)) {
      return { kind: "malformed", refusal: fail("$", "the report is not an object") };
    }
    for (const key of Object.keys(report)) {
      if (!USAGE_REPORT_KEYS.includes(key)) {
        return {
          kind: "malformed",
          refusal: fail(
            "$." + key,
            "unknown key " +
            JSON.stringify(key) +
            " — a usage report carries only attempts and now, and an unrecognized field is refused rather than ignored",
          ),
        };
      }
    }
    const rawAttempts = report["attempts"];
    if (!Array.isArray(rawAttempts)) {
      return { kind: "malformed", refusal: fail("$.attempts", "attempts is not a list") };
    }
    const amount = (value: unknown): value is number | undefined =>
      value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
    const count = (value: unknown): value is number | undefined =>
      value === undefined ||
      (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
    const attempts: OutcomeAttemptUsage[] = [];
    for (let index = 0; index < rawAttempts.length; index += 1) {
      const attempt = rawAttempts[index];
      const path = "$.attempts[" + index + "]";
      if (!isRecord(attempt)) {
        return { kind: "malformed", refusal: fail(path, "the entry is not an object") };
      }
      for (const key of Object.keys(attempt)) {
        if (!ATTEMPT_USAGE_KEYS.includes(key)) {
          return {
            kind: "malformed",
            refusal: fail(
              path + "." + key,
              "unknown key " +
              JSON.stringify(key) +
              " — an attempt usage entry carries only nodeId, attemptId, executions, " +
              "durationMs, inputTokens, outputTokens and costUsd, and an unrecognized field " +
              "is refused rather than counted as zero",
            ),
          };
        }
      }
      const nodeId = attempt["nodeId"];
      if (typeof nodeId !== "string" || nodeId.length === 0) {
        return {
          kind: "malformed",
          refusal: fail(path + ".nodeId", "nodeId is not a non-empty string"),
        };
      }
      const attemptId = attempt["attemptId"];
      if (typeof attemptId !== "string" || attemptId.length === 0) {
        return {
          kind: "malformed",
          refusal: fail(path + ".attemptId", "attemptId is not a non-empty string"),
        };
      }
      const executions = attempt["executions"];
      if (!count(executions)) {
        return {
          kind: "malformed",
          refusal: fail(path + ".executions", "executions is not a non-negative safe integer"),
        };
      }
      const durationMs = attempt["durationMs"];
      const inputTokens = attempt["inputTokens"];
      const outputTokens = attempt["outputTokens"];
      const costUsd = attempt["costUsd"];
      if (
        !amount(durationMs) ||
        !amount(inputTokens) ||
        !amount(outputTokens) ||
        !amount(costUsd)
      ) {
        return {
          kind: "malformed",
          refusal: fail(path, "an amount is not a finite non-negative number"),
        };
      }
      attempts.push(Object.freeze({
        nodeId,
        attemptId,
        ...(executions === undefined ? {} : { executions }),
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(costUsd === undefined ? {} : { costUsd }),
      }));
    }
    const rawNow = report["now"];
    // THE CLOCK'S RULE, FOR THE ONE VALUE ITS PARAMETER CANNOT TAKE.
    // `readRuntimeClock` reads `override ?? clock()`, so a NULLISH `now` is the
    // ABSENT case and the clock stands in — the report's own record is valid and
    // nothing is refused, exactly as it was before this reader took `unknown`.
    // Every other value that is not a number cannot be handed to the clock
    // reader (its parameter is a number), and that reader owns the refusal's
    // code, path and wording, so the SAME refusal is answered here: one
    // boundary, one answer, whichever half of the type it came from.
    if (rawNow !== undefined && rawNow !== null && typeof rawNow !== "number") {
      return {
        kind: "malformed",
        refusal: {
          code: "invalid-timestamp",
          path: "$.now",
          message:
            "outcome-runtime: now is " +
            describeValue(rawNow) +
            ", not epoch milliseconds — time is an explicit input and the receipt records " +
            "exactly the value this call was given",
        },
      };
    }
    return {
      kind: "ok",
      attempts: Object.freeze(attempts),
      now: typeof rawNow === "number" ? rawNow : undefined,
    };
  }

  budgetReport(runId?: string): OutcomeBudgetReading {
    return this.reportAgainst(this.ledger.budget, this.ledger.runs, runId);
  }

  private reportAgainst(
    budget: BudgetLedger | undefined,
    runs: RunControlLedger | undefined,
    runId?: string,
  ): OutcomeBudgetReading {
    if (budget === undefined) {
      return {
        kind: "refused",
        refusal: {
          code: "budget-unavailable",
          path: "$.nodes",
          message:
            "outcome-runtime: graph " +
            JSON.stringify(this.graphId) +
            " holds no budget surface, so it has no budget state to report",
        },
      };
    }
    let usage: readonly {
      readonly nodeId: string;
      readonly executions: number;
      readonly used: BudgetUsageAmounts;
      readonly reserved: BudgetUsageAmounts;
      readonly unknownUsageAttempts: number;
    }[];
    try {
      usage = budget.budgetUsageOf(this.graphId, runId);
    } catch (error) {
      return { kind: "refused", refusal: ledgerReadRefusal(this.graphId, error) };
    }
    let resolvedRunId: string | undefined = runId;
    if (resolvedRunId === undefined) {
      try {
        resolvedRunId = runs?.readRun(this.graphId)?.runId;
      } catch (error) {
        return { kind: "refused", refusal: ledgerReadRefusal(this.graphId, error) };
      }
    }
    // The ONE builder the control answer uses too: declared ceilings from the
    // plan, recorded usage from the rows, overruns recomputed — never clamped.
    return {
      kind: "report",
      report: buildBudgetReport({
        graphId: this.graphId,
        ...(resolvedRunId === undefined ? {} : { runId: resolvedRunId }),
        planRevision: this.planRevision,
        nodes: this.plan.nodes.map((node) => ({
          nodeId: node.id,
          limits: this.limitsOfNode(node.id),
        })),
        usage,
        runLimits: this.plan.budget,
      }),
    };
  }
}

function usageEntryOf(result: BudgetUsageResult): OutcomeBudgetUsageEntry {
  const reservation = result.reservation;
  const used = reservation.used;
  const base = {
    runId: reservation.runId,
    nodeId: reservation.nodeId,
    attemptId: reservation.attemptId,
    ...(used === undefined ? {} : { used }),
  };
  switch (result.kind) {
    case "reconciled":
      return Object.freeze({ ...base, outcome: "reconciled" as const });
    case "replayed":
      return Object.freeze({ ...base, outcome: "replayed" as const });
    case "recorded-late":
      return Object.freeze({ ...base, outcome: "recorded-late" as const });
    case "ignored":
      return Object.freeze({
        ...base,
        outcome: "ignored" as const,
        reason: result.reason,
      });
  }
}
