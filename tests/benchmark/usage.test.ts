import { describe, expect, it } from "vitest";
import {
  benchmarkUsageSchema,
  classifyUsageEntry,
  parseBenchmarkUsage,
  unknownUsage,
  usageCoverageStatus,
  usageFromCounters,
  zeroUsage,
} from "../../src/benchmark/usage.ts";
import type { BenchmarkUsage } from "../../src/benchmark/types.ts";

const host = (inputTokens: number | null, outputTokens: number | null, costUsd: number | null = null): BenchmarkUsage =>
  ({ inputTokens, outputTokens, costUsd, source: "host" });

describe("benchmark usage coverage derivation", () => {
  it("derives every coverage status from started/accounted counts", () => {
    expect(usageCoverageStatus(0, 0)).toBe("none");
    expect(usageCoverageStatus(3, 3)).toBe("complete");
    expect(usageCoverageStatus(3, 1)).toBe("partial");
    expect(usageCoverageStatus(3, 0)).toBe("unknown");
    // No calls started but a phantom accounted call is never a valid status.
    expect(usageCoverageStatus(0, 1)).toBe("unknown");
  });

  it("emits confirmed zero-call usage that can never be mistaken for a host zero", () => {
    expect(zeroUsage()).toEqual({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
      coverage: { started: 0, accounted: 0, status: "none" },
    });
    expect(unknownUsage()).toEqual({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
    });
  });

  it("builds usage from counters without fabricating zero or hiding partial coverage", () => {
    expect(usageFromCounters({ calls: 0, accountedCalls: 0, inputTokens: 0, outputTokens: 0 })).toEqual(zeroUsage());
    // A call that started but never produced valid usage stays unknown with null totals.
    expect(usageFromCounters({ calls: 2, accountedCalls: 0, inputTokens: 0, outputTokens: 0 })).toEqual({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
      coverage: { started: 2, accounted: 0, status: "unknown" },
    });
    expect(usageFromCounters({ calls: 2, accountedCalls: 1, inputTokens: 7, outputTokens: 3, costUsd: null })).toEqual({
      inputTokens: 7, outputTokens: 3, costUsd: null, source: "host",
      coverage: { started: 2, accounted: 1, status: "partial" },
    });
    expect(usageFromCounters({ calls: 2, accountedCalls: 2, inputTokens: 14, outputTokens: 6 })).toEqual({
      inputTokens: 14, outputTokens: 6, costUsd: null, source: "host",
      coverage: { started: 2, accounted: 2, status: "complete" },
    });
    expect(usageFromCounters({ calls: 1, accountedCalls: 1, inputTokens: 1, outputTokens: 1, costUsd: 0.25 }).costUsd).toBe(0.25);
  });
});

describe("benchmark usage parser", () => {
  it("accepts legacy host and unavailable usage without coverage exactly as before", () => {
    expect(parseBenchmarkUsage(host(10, 5, null))).toEqual(host(10, 5, null));
    expect(parseBenchmarkUsage(host(10, null, null))).toEqual(host(10, null, null));
    expect(parseBenchmarkUsage({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" }))
      .toEqual({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" });
    expect(parseBenchmarkUsage(host(0, 0, 0))).toEqual(host(0, 0, 0));
  });

  it("accepts every consistent coverage combination and round-trips it", () => {
    const cases: BenchmarkUsage[] = [
      { ...host(10, 5), coverage: { started: 1, accounted: 1, status: "complete" } },
      { ...host(10, 5), coverage: { started: 3, accounted: 2, status: "partial" } },
      { ...host(0, null), coverage: { started: 2, accounted: 2, status: "complete" } },
      { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 2, accounted: 0, status: "unknown" } },
      zeroUsage(),
    ];
    for (const usage of cases) {
      expect(parseBenchmarkUsage(usage)).toEqual(usage);
      expect(benchmarkUsageSchema.safeParse(usage).success).toBe(true);
    }
  });

  it("rejects every inconsistent coverage or provenance combination", () => {
    const invalid: unknown[] = [
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "unavailable" },
      { inputTokens: -1, outputTokens: 1, costUsd: null, source: "host" },
      { inputTokens: 1.5, outputTokens: 1, costUsd: null, source: "host" },
      { inputTokens: 1, outputTokens: 1, costUsd: Number.POSITIVE_INFINITY, source: "host" },
      { inputTokens: 1, outputTokens: 1, costUsd: 0, source: "other" },
      { ...host(1, 1), coverage: { started: 2, accounted: 3, status: "complete" } },
      { ...host(1, 1), coverage: { started: 2, accounted: 1, status: "complete" } },
      { ...host(1, 1), coverage: { started: 2, accounted: 2, status: "partial" } },
      { ...host(1, 1), coverage: { started: 0, accounted: 0, status: "none" } },
      { ...host(1, 1), coverage: { started: 1, accounted: 1, status: "unknown" } },
      { ...host(1, 1), coverage: { started: 1, accounted: 1 } },
      { ...host(1, 1), coverage: { started: 1, accounted: 1, status: "complete", extra: true } },
      { ...host(1, 1), coverage: "complete" },
      { ...host(1, 1), coverage: null },
    ];
    for (const value of invalid) {
      expect(parseBenchmarkUsage(value), JSON.stringify(value)).toBeUndefined();
      expect(benchmarkUsageSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
    expect(benchmarkUsageSchema.safeParse({ ...host(1, 1), extra: true }).success).toBe(false);
    for (const value of [
      null, [], "host", 3,
      { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 1, accounted: 1, status: "complete" } },
      { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 2, accounted: 1, status: "partial" } },
      { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 2, accounted: 0, status: "complete" } },
    ]) {
      expect(benchmarkUsageSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
      if (value !== null && typeof value === "object" && !Array.isArray(value) && "coverage" in value) {
        expect(parseBenchmarkUsage(value), JSON.stringify(value)).toBeUndefined();
      }
    }
  });

  it("validates properties in order and never reads later getters after an early rejection", () => {
    let touched = false;
    const value = {
      inputTokens: -1,
      get outputTokens() { touched = true; return null; },
      get costUsd() { touched = true; return null; },
      get source() { touched = true; return "host"; },
    };
    expect(parseBenchmarkUsage(value)).toBeUndefined();
    expect(touched).toBe(false);
  });
});

describe("benchmark usage entry classification", () => {
  it("treats a confirmed zero-call entry as known zero for every dimension including cost", () => {
    const entry = zeroUsage();
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      expect(classifyUsageEntry(entry, key)).toEqual({ kind: "known", value: 0, covered: true });
    }
  });

  it("never reports unknown or partial lower bounds as fully covered values", () => {
    expect(classifyUsageEntry(undefined, "inputTokens")).toEqual({ kind: "unknown" });
    expect(classifyUsageEntry(unknownUsage(), "inputTokens")).toEqual({ kind: "unknown" });
    expect(classifyUsageEntry({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
      coverage: { started: 2, accounted: 0, status: "unknown" },
    }, "inputTokens")).toEqual({ kind: "unknown" });
    const partial = { ...host(10, 5), coverage: { started: 2, accounted: 1, status: "partial" } } as BenchmarkUsage;
    expect(classifyUsageEntry(partial, "inputTokens")).toEqual({ kind: "known", value: 10, covered: false });
    expect(classifyUsageEntry(partial, "outputTokens")).toEqual({ kind: "known", value: 5, covered: false });
    expect(classifyUsageEntry({ ...partial, inputTokens: null }, "inputTokens")).toEqual({ kind: "unknown" });
  });

  it("keeps complete coverage with a null dimension unknown (dsh cost) rather than zero", () => {
    const complete = { ...host(10, 5, null), coverage: { started: 1, accounted: 1, status: "complete" } } as BenchmarkUsage;
    expect(classifyUsageEntry(complete, "inputTokens")).toEqual({ kind: "known", value: 10, covered: true });
    expect(classifyUsageEntry(complete, "outputTokens")).toEqual({ kind: "known", value: 5, covered: true });
    expect(classifyUsageEntry(complete, "costUsd")).toEqual({ kind: "unknown" });
  });

  it("keeps legacy host classification unchanged and legacy unavailable unknown", () => {
    expect(classifyUsageEntry(host(12, 0, null), "inputTokens")).toEqual({ kind: "known", value: 12, covered: true });
    expect(classifyUsageEntry(host(12, 0, null), "outputTokens")).toEqual({ kind: "known", value: 0, covered: true });
    expect(classifyUsageEntry(host(12, 0, null), "costUsd")).toEqual({ kind: "unknown" });
    expect(classifyUsageEntry(host(null, 5, null), "inputTokens")).toEqual({ kind: "unknown" });
    expect(classifyUsageEntry({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" }, "inputTokens"))
      .toEqual({ kind: "unknown" });
  });
});
