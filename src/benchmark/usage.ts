/**
 * Shared benchmark usage contract.
 *
 * One parser, one zod schema and one coverage classifier so the worker
 * protocol, the judge/simulator envelopes, suite grader samples and run
 * records cannot disagree about what a usage observation means.
 *
 * Coverage is additive: legacy usage without `coverage` keeps the exact old
 * rules (`unavailable` requires all-null counts; `host` allows null
 * dimensions). New metered sources emit call coverage so partial or unknown
 * metering is visible and can never be mistaken for a complete zero.
 */

import { z } from "zod";
import type {
  BenchmarkUsage,
  BenchmarkUsageCoverage,
  BenchmarkUsageCoverageStatus,
} from "./types.ts";

export type UsageKey = "inputTokens" | "outputTokens" | "costUsd";

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Single derivation used by every parser and builder. */
export function usageCoverageStatus(started: number, accounted: number): BenchmarkUsageCoverageStatus {
  if (started === 0 && accounted === 0) return "none";
  if (started > 0 && accounted === started) return "complete";
  if (started > 0 && accounted > 0 && accounted < started) return "partial";
  return "unknown";
}

/** Confirmed zero calls: known zero totals, never a fabricated host zero. */
export function zeroUsage(): BenchmarkUsage {
  return {
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    source: "unavailable",
    coverage: { started: 0, accounted: 0, status: "none" },
  };
}

/** Usage emitted for counters that never account a single call: unknown, no coverage. */
export function unknownUsage(): BenchmarkUsage {
  return { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" };
}

/**
 * Build usage from per-source call counters.
 *
 * No calls is confirmed zero (`none`); some accounted calls carry observed
 * lower-bound totals with `partial`/`complete` coverage; started calls with
 * no accounted call are `unknown` with all-null totals.
 */
export function usageFromCounters(input: {
  calls: number;
  accountedCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number | null;
}): BenchmarkUsage {
  if (input.calls === 0) return zeroUsage();
  if (input.accountedCalls > 0) {
    const complete = input.accountedCalls === input.calls;
    return {
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      costUsd: input.costUsd ?? null,
      source: "host",
      coverage: {
        started: input.calls,
        accounted: input.accountedCalls,
        status: complete ? "complete" : "partial",
      },
    };
  }
  return {
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    source: "unavailable",
    coverage: { started: input.calls, accounted: 0, status: "unknown" },
  };
}

function sameCoverageStatus(left: BenchmarkUsageCoverageStatus, right: BenchmarkUsageCoverageStatus): boolean {
  return left === right;
}

/** Strict usage parser shared by the worker, judge and simulator protocols. */
export function parseBenchmarkUsage(value: unknown): BenchmarkUsage | undefined {
  if (!isObject(value)) return undefined;
  // Validate each property before reading the next one so malformed input
  // short-circuits without touching later getters.
  const input = value.inputTokens;
  if (input !== null && !isCount(input)) return undefined;
  const output = value.outputTokens;
  if (output !== null && !isCount(output)) return undefined;
  const cost = value.costUsd;
  if (cost !== null && (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0)) return undefined;
  if (value.source !== "host" && value.source !== "unavailable") return undefined;
  const source = value.source;
  if (source === "unavailable" && (input !== null || output !== null || cost !== null)) return undefined;
  let coverage: BenchmarkUsageCoverage | undefined;
  if (value.coverage !== undefined) {
    const raw = value.coverage;
    if (!isObject(raw)) return undefined;
    const keys = Object.keys(raw);
    if (keys.length !== 3 || !["started", "accounted", "status"].every((key) => Object.hasOwn(raw, key))) return undefined;
    const { started, accounted, status } = raw;
    if (!isCount(started) || !isCount(accounted) || accounted > started) return undefined;
    if (status !== "complete" && status !== "partial" && status !== "unknown" && status !== "none") return undefined;
    if (!sameCoverageStatus(status, usageCoverageStatus(started, accounted))) return undefined;
    if (source === "unavailable" && (accounted !== 0 || (status !== "unknown" && status !== "none"))) return undefined;
    if (source === "host" && (accounted < 1 || (status !== "complete" && status !== "partial"))) return undefined;
    coverage = { started, accounted, status };
  }
  return {
    inputTokens: input,
    outputTokens: output,
    costUsd: cost,
    source,
    ...(coverage !== undefined ? { coverage } : {}),
  };
}

const coverageSchema = z.object({
  started: z.number().int().nonnegative(),
  accounted: z.number().int().nonnegative(),
  status: z.enum(["complete", "partial", "unknown", "none"]),
}).strict();

export const benchmarkUsageSchema: z.ZodType<BenchmarkUsage> = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().finite().nonnegative().nullable(),
  source: z.enum(["host", "unavailable"]),
  coverage: coverageSchema.optional(),
}).strict().superRefine((usage, context) => {
  if (usage.source === "unavailable"
    && (usage.inputTokens !== null || usage.outputTokens !== null || usage.costUsd !== null)) {
    context.addIssue({ code: "custom", message: "Unavailable usage must carry null counts" });
    return;
  }
  if (usage.coverage === undefined) return;
  const { started, accounted, status } = usage.coverage;
  if (!Number.isSafeInteger(started) || started < 0 || !Number.isSafeInteger(accounted) || accounted < 0) {
    context.addIssue({ code: "custom", message: "Usage coverage counts must be non-negative integers" });
    return;
  }
  if (accounted > started) {
    context.addIssue({ code: "custom", message: "Usage coverage accounted calls exceed started calls" });
    return;
  }
  if (status !== usageCoverageStatus(started, accounted)) {
    context.addIssue({ code: "custom", message: "Usage coverage status does not match its call counts" });
    return;
  }
  if (usage.source === "unavailable" && (accounted !== 0 || (status !== "unknown" && status !== "none"))) {
    context.addIssue({ code: "custom", message: "Unavailable usage must have unknown or zero-call coverage" });
  }
  if (usage.source === "host" && (accounted < 1 || (status !== "complete" && status !== "partial"))) {
    context.addIssue({ code: "custom", message: "Host usage must account for at least one call" });
  }
});

export type UsageClassification =
  | { readonly kind: "known"; readonly value: number; readonly covered: boolean }
  | { readonly kind: "unknown" };

/**
 * Classify one usage entry for one dimension.
 *
 * `known` with `covered: false` is a lower bound (partial call coverage).
 * `none` is a confirmed zero for every dimension, including cost. A complete
 * call coverage with a null dimension value (dsh cost) is unknown for that
 * dimension, never zero.
 */
export function classifyUsageEntry(usage: BenchmarkUsage | undefined, key: UsageKey): UsageClassification {
  if (usage === undefined) return { kind: "unknown" };
  const numeric = typeof usage[key] === "number" && Number.isFinite(usage[key]) && usage[key]! >= 0;
  const coverage = usage.coverage;
  if (coverage === undefined) {
    if (usage.source === "host" && numeric) return { kind: "known", value: usage[key]!, covered: true };
    return { kind: "unknown" };
  }
  if (coverage.status === "none") return { kind: "known", value: 0, covered: true };
  if (coverage.status === "unknown") return { kind: "unknown" };
  if (!numeric) return { kind: "unknown" };
  return { kind: "known", value: usage[key]!, covered: coverage.status === "complete" };
}
