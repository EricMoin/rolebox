/**
 * Pure run-level budget evaluation.
 *
 * The budget is an explicit suite resource ceiling on top of the existing
 * trial scheduler — never a concurrency gate. Counted sources are the target
 * trial, the judge and the interaction simulator. Unknown or partial metering
 * never passes: any non-complete coverage on an authored dimension fails closed
 * to `unknown`.
 */

import { classifyUsageEntry, type UsageKey } from "./usage.ts";
import type {
  BenchmarkBudgetDimension,
  BenchmarkBudgetDimensionCoverage,
  BenchmarkBudgetLimits,
  BenchmarkRunBudgetRecord,
  BenchmarkTrial,
  BenchmarkUsage,
  BenchmarkUsageTotals,
} from "./types.ts";

export type BenchmarkBudgetSource = "target" | "judge" | "simulator";

export interface BenchmarkBudgetEntry {
  source: BenchmarkBudgetSource;
  usage?: BenchmarkUsage;
}

const USAGE_KEYS: readonly UsageKey[] = ["inputTokens", "outputTokens", "costUsd"];
const DIMENSIONS: readonly BenchmarkBudgetDimension[] = ["wallMs", "inputTokens", "outputTokens", "costUsd"];
const SOURCES: readonly BenchmarkBudgetSource[] = ["target", "judge", "simulator"];

/** Collect every metered entry of recorded trials using the report scope definitions. */
export function collectBudgetEntries(trials: readonly BenchmarkTrial[]): BenchmarkBudgetEntry[] {
  const entries: BenchmarkBudgetEntry[] = [];
  for (const trial of trials) {
    entries.push({ source: "target", usage: trial.result.usage });
  }
  for (const trial of trials) {
    for (const assertion of trial.grade.assertions) {
      if (assertion.judge === undefined) continue;
      entries.push({ source: "judge", usage: assertion.judge.usage });
    }
  }
  for (const trial of trials) {
    const evidence = trial.result.interactions;
    if (evidence?.responder !== "simulator") continue;
    for (const ask of evidence.asks) {
      entries.push({ source: "simulator", usage: ask.simulator?.usage });
    }
    for (let index = 0; index < evidence.droppedAsks; index++) {
      entries.push({ source: "simulator", usage: undefined });
    }
  }
  return entries;
}

function emptyTotals(): BenchmarkUsageTotals {
  return { inputTokens: null, outputTokens: null, costUsd: null };
}

function addKnown(target: BenchmarkUsageTotals, key: UsageKey, value: number): void {
  target[key] = (target[key] ?? 0) + value;
}

function emptyCoverage(): BenchmarkBudgetDimensionCoverage {
  return { status: "complete", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 0 };
}

function coverageStatus(complete: number, partial: number, unknown: number): "complete" | "partial" | "unknown" {
  if (unknown > 0) return "unknown";
  if (partial > 0) return "partial";
  return "complete";
}

export function initialBudgetRecord(limits: BenchmarkBudgetLimits, planned: number): BenchmarkRunBudgetRecord {
  return {
    limits,
    status: "within",
    elapsedMs: 0,
    observed: { target: emptyTotals(), judge: emptyTotals(), simulator: emptyTotals(), total: emptyTotals() },
    coverage: { inputTokens: emptyCoverage(), outputTokens: emptyCoverage(), costUsd: emptyCoverage() },
    trials: { planned, recorded: 0, started: 0, unstarted: 0, cancelled: 0 },
  };
}

export interface BudgetEvaluationInput {
  limits: BenchmarkBudgetLimits;
  entries: readonly BenchmarkBudgetEntry[];
  /** Latest in-flight target snapshot usages; contribute only to the exceeded check. */
  inFlight?: readonly BenchmarkUsage[];
  elapsedMs: number;
  trials?: BenchmarkRunBudgetRecord["trials"];
  /** Sticky trigger from an earlier evaluation in this attempt or a previous one. */
  previousTrigger?: BenchmarkRunBudgetRecord["trigger"];
  /** "exceeded-only" skips the unknown/coverage verdict (continuous in-flight checks). */
  mode?: "full" | "exceeded-only";
  /** Trial whose settlement or snapshot triggered a new stop. */
  triggerTrialId?: string;
}

type BudgetTrigger = NonNullable<BenchmarkRunBudgetRecord["trigger"]>;

interface ObservedBudgetEvidence {
  observed: BenchmarkRunBudgetRecord["observed"];
  coverage: BenchmarkRunBudgetRecord["coverage"];
}

function observeEntries(entries: readonly BenchmarkBudgetEntry[]): ObservedBudgetEvidence {
  const observed: BenchmarkRunBudgetRecord["observed"] = {
    target: emptyTotals(), judge: emptyTotals(), simulator: emptyTotals(), total: emptyTotals(),
  };
  const coverage = {
    inputTokens: emptyCoverage(), outputTokens: emptyCoverage(), costUsd: emptyCoverage(),
  };
  // Source/dimension sums (partial lower bounds included).
  for (const entry of entries) {
    for (const key of USAGE_KEYS) {
      const classified = classifyUsageEntry(entry.usage, key);
      if (classified.kind !== "known") continue;
      addKnown(observed[entry.source], key, classified.value);
      const bucket = coverage[key];
      bucket.knownEntries += 1;
      if (classified.covered) bucket.completeEntries += 1;
      else bucket.partialEntries += 1;
    }
    for (const key of USAGE_KEYS) {
      const classified = classifyUsageEntry(entry.usage, key);
      if (classified.kind === "unknown") coverage[key].unknownEntries += 1;
    }
  }
  for (const key of USAGE_KEYS) {
    let total: number | null = null;
    for (const source of SOURCES) {
      const value = observed[source][key];
      if (value !== null) total = (total ?? 0) + value;
    }
    observed.total[key] = total;
    const bucket = coverage[key];
    bucket.status = coverageStatus(bucket.completeEntries, bucket.partialEntries, bucket.unknownEntries);
  }
  return { observed, coverage };
}

function triggerOf(dimension: BenchmarkBudgetDimension, reason: BudgetTrigger["reason"], trialId?: string): BudgetTrigger {
  return { dimension, reason, ...(trialId !== undefined ? { trialId } : {}) };
}

function assembleBudgetResult(
  limits: BenchmarkBudgetLimits,
  status: BenchmarkRunBudgetRecord["status"],
  trigger: BenchmarkRunBudgetRecord["trigger"],
  elapsedMs: number,
  observed: BenchmarkRunBudgetRecord["observed"],
  coverage: BenchmarkRunBudgetRecord["coverage"],
  trials: BenchmarkRunBudgetRecord["trials"] | undefined,
  entriesLength: number,
): BenchmarkRunBudgetRecord {
  return {
    limits,
    status,
    ...(trigger !== undefined ? { trigger } : {}),
    elapsedMs: Math.max(0, Math.trunc(elapsedMs)),
    observed,
    coverage,
    trials: trials ?? {
      planned: Math.max(1, entriesLength),
      recorded: entriesLength,
      started: 0,
      unstarted: 0,
      cancelled: 0,
    },
  };
}

function recordedTriggerSupported(
  input: RecordedBudgetEvaluationInput,
  trigger: BudgetTrigger,
  observed: BenchmarkRunBudgetRecord["observed"],
  coverage: BenchmarkRunBudgetRecord["coverage"],
): boolean {
  const limit = input.limits[trigger.dimension];
  if (limit === undefined) return false;
  if (trigger.reason === "limit_reached") {
    if (trigger.dimension === "wallMs") return input.elapsedMs >= limit;
    const total = observed.total[trigger.dimension];
    return total !== null && total >= limit;
  }
  if (trigger.dimension === "wallMs") return false;
  return coverage[trigger.dimension].status !== "complete";
}

export function evaluateBenchmarkBudget(input: BudgetEvaluationInput): BenchmarkRunBudgetRecord {
  const { observed, coverage } = observeEntries(input.entries);
  // In-flight lower bounds (used only for the exceeded comparison).
  const inFlightTotals = emptyTotals();
  for (const usage of input.inFlight ?? []) {
    for (const key of USAGE_KEYS) {
      const classified = classifyUsageEntry(usage, key);
      if (classified.kind === "known") addKnown(inFlightTotals, key, classified.value);
    }
  }
  const lowerBound = (key: UsageKey): number | null => {
    const recorded = observed.total[key];
    const pending = inFlightTotals[key];
    if (recorded === null && pending === null) return null;
    return (recorded ?? 0) + (pending ?? 0);
  };

  let trigger: BenchmarkRunBudgetRecord["trigger"];
  let status: BenchmarkRunBudgetRecord["status"] = "within";
  if (input.previousTrigger !== undefined) {
    trigger = input.previousTrigger;
    status = trigger.reason === "limit_reached" ? "exceeded" : "unknown";
  } else {
    for (const dimension of DIMENSIONS) {
      const limit = input.limits[dimension];
      if (limit === undefined) continue;
      const exceeded = dimension === "wallMs"
        ? input.elapsedMs >= limit
        : (() => {
          const value = lowerBound(dimension);
          return value !== null && value >= limit;
        })();
      if (exceeded) {
        trigger = triggerOf(dimension, "limit_reached", input.triggerTrialId);
        status = "exceeded";
        break;
      }
    }
    if (trigger === undefined && input.mode !== "exceeded-only") {
      for (const dimension of DIMENSIONS) {
        if (dimension === "wallMs") continue;
        const limit = input.limits[dimension];
        if (limit === undefined) continue;
        if (input.entries.length > 0 && coverage[dimension].status !== "complete") {
          trigger = triggerOf(dimension, "usage_unknown", input.triggerTrialId);
          status = "unknown";
          break;
        }
      }
    }
  }
  return assembleBudgetResult(input.limits, status, trigger, input.elapsedMs, observed, coverage, input.trials, input.entries.length);
}

export interface RecordedBudgetEvaluationInput {
  limits: BenchmarkBudgetLimits;
  entries: readonly BenchmarkBudgetEntry[];
  elapsedMs: number;
  trials?: BenchmarkRunBudgetRecord["trials"];
  /** Sticky trigger from an earlier evaluation or persisted state. */
  previousTrigger?: BenchmarkRunBudgetRecord["trigger"];
  /** Trial whose settlement or snapshot triggered a new stop. */
  triggerTrialId?: string;
}

/**
 * Report-valid budget state derived strictly from recorded trials and elapsed
 * time. In-flight snapshots only drive stop decisions as lower bounds; a
 * persisted trigger survives only while recorded evidence (or elapsed wall
 * time) can still prove it, so an unconfirmed terminating worker can never
 * save an `exceeded`/`limit_reached` block whose recorded totals do not prove
 * the limit.
 */
export function evaluateRecordedBudget(input: RecordedBudgetEvaluationInput): BenchmarkRunBudgetRecord {
  const { observed, coverage } = observeEntries(input.entries);
  let trigger: BenchmarkRunBudgetRecord["trigger"];
  let status: BenchmarkRunBudgetRecord["status"] = "within";
  if (input.previousTrigger !== undefined
    && recordedTriggerSupported(input, input.previousTrigger, observed, coverage)) {
    trigger = input.previousTrigger;
    status = trigger.reason === "limit_reached" ? "exceeded" : "unknown";
  } else {
    for (const dimension of DIMENSIONS) {
      const limit = input.limits[dimension];
      if (limit === undefined) continue;
      const exceeded = dimension === "wallMs"
        ? input.elapsedMs >= limit
        : (() => {
          const value = observed.total[dimension];
          return value !== null && value >= limit;
        })();
      if (exceeded) {
        trigger = triggerOf(dimension, "limit_reached", input.triggerTrialId);
        status = "exceeded";
        break;
      }
    }
    if (trigger === undefined) {
      for (const dimension of DIMENSIONS) {
        if (dimension === "wallMs") continue;
        const limit = input.limits[dimension];
        if (limit === undefined) continue;
        if (input.entries.length > 0 && coverage[dimension].status !== "complete") {
          trigger = triggerOf(dimension, "usage_unknown", input.triggerTrialId);
          status = "unknown";
          break;
        }
      }
    }
  }
  return assembleBudgetResult(input.limits, status, trigger, input.elapsedMs, observed, coverage, input.trials, input.entries.length);
}

/** Evaluate only the exceeded condition (continuous in-flight / wall checks). */
export function checkBudgetExceeded(
  input: Omit<BudgetEvaluationInput, "mode">,
): BenchmarkRunBudgetRecord["trigger"] | undefined {
  return evaluateBenchmarkBudget({ ...input, mode: "exceeded-only" }).trigger;
}

/** Alias for assembling a complete budget record from an evaluation input. */
export function assembleBudgetRecord(input: BudgetEvaluationInput): BenchmarkRunBudgetRecord {
  return evaluateBenchmarkBudget(input);
}
