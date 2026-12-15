import { describe, expect, it } from "vitest";
import {
  assembleBudgetRecord,
  checkBudgetExceeded,
  collectBudgetEntries,
  evaluateBenchmarkBudget,
  initialBudgetRecord,
} from "../../src/benchmark/budget.ts";
import { zeroUsage } from "../../src/benchmark/usage.ts";
import type { BenchmarkInteractionAsk, BenchmarkTrial, BenchmarkUsage } from "../../src/benchmark/types.ts";
import { completedResult, judgeAssertion } from "./fixtures/records.ts";

const complete = (inputTokens: number, outputTokens = 0, costUsd: number | null = null): BenchmarkUsage => ({
  inputTokens, outputTokens, costUsd, source: "host",
  coverage: { started: 1, accounted: 1, status: "complete" },
});
const partial = (inputTokens: number, outputTokens = 0): BenchmarkUsage => ({
  inputTokens, outputTokens, costUsd: null, source: "host",
  coverage: { started: 2, accounted: 1, status: "partial" },
});
const unknownCoverage = (started = 1): BenchmarkUsage => ({
  inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
  coverage: { started, accounted: 0, status: "unknown" },
});
const legacyHost = (inputTokens: number, outputTokens = 0, costUsd: number | null = null): BenchmarkUsage => ({
  inputTokens, outputTokens, costUsd, source: "host",
});

function usageTrial(usage: BenchmarkUsage | undefined, options: {
  judgeUsage?: BenchmarkUsage;
  simulator?: Array<BenchmarkUsage | undefined>;
  droppedAsks?: number;
} = {}): BenchmarkTrial {
  const result = completedResult({ usage: usage ?? { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" } });
  if (options.simulator !== undefined || options.droppedAsks !== undefined) {
    const asks = (options.simulator ?? []).map((askUsage, index): BenchmarkInteractionAsk => ({
      sequence: index + 1,
      questionIds: ["confirm"],
      questions: [],
      ruleIds: [],
      responder: "simulator",
      outcome: "answered",
      answers: [{ id: "confirm", selected: ["yes"] }],
      durationMs: 1,
      simulator: {
        roleId: null, presetId: null, roleVerified: false, presetVerified: false,
        inputTruncated: false, terminationConfirmed: true,
        ...(askUsage !== undefined ? { usage: askUsage } : {}),
      },
    }));
    result.interactions = {
      responder: "simulator",
      asks,
      droppedAsks: options.droppedAsks ?? 0,
      counts: { answered: asks.length, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 },
    };
  }
  const assertions = options.judgeUsage === undefined ? [] : [(() => {
    const assertion = judgeAssertion(0.8);
    assertion.judge = { ...assertion.judge!, usage: options.judgeUsage };
    return assertion;
  })()];
  return {
    id: "000000", caseId: "one", repetition: 0,
    result,
    grade: { verdict: assertions.length > 0 ? "pass" : "pass", assertions: assertions.length > 0 ? assertions : [{ kind: "equals", passed: true }] },
  };
}

describe("benchmark run budget evaluation", () => {
  it("starts within with null observations and complete zero-entry coverage", () => {
    const record = initialBudgetRecord({ inputTokens: 100, wallMs: 10_000 }, 4);
    expect(record).toEqual({
      limits: { inputTokens: 100, wallMs: 10_000 },
      status: "within",
      elapsedMs: 0,
      observed: {
        target: { inputTokens: null, outputTokens: null, costUsd: null },
        judge: { inputTokens: null, outputTokens: null, costUsd: null },
        simulator: { inputTokens: null, outputTokens: null, costUsd: null },
        total: { inputTokens: null, outputTokens: null, costUsd: null },
      },
      coverage: {
        inputTokens: { status: "complete", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 0 },
        outputTokens: { status: "complete", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 0 },
        costUsd: { status: "complete", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 0 },
      },
      trials: { planned: 4, recorded: 0, started: 0, unstarted: 0, cancelled: 0 },
    });
  });

  it("triggers at >= for each usage dimension and keeps complete totals null until known", () => {
    const trial = usageTrial(complete(10, 5, 1.5));
    const entries = collectBudgetEntries([trial]);
    const within = evaluateBenchmarkBudget({ limits: { inputTokens: 11, outputTokens: 6, costUsd: 2 }, entries, elapsedMs: 0 });
    expect(within.status).toBe("within");
    expect(within.trigger).toBeUndefined();
    expect(within.observed.total).toEqual({ inputTokens: 10, outputTokens: 5, costUsd: 1.5 });
    expect(within.coverage.inputTokens).toEqual({ status: "complete", knownEntries: 1, completeEntries: 1, partialEntries: 0, unknownEntries: 0 });

    for (const [limits, dimension] of [
      [{ inputTokens: 10 }, "inputTokens"],
      [{ outputTokens: 5 }, "outputTokens"],
      [{ costUsd: 1.5 }, "costUsd"],
    ] as const) {
      const evaluated = evaluateBenchmarkBudget({ limits, entries, elapsedMs: 0, triggerTrialId: "000000" });
      expect(evaluated.status, dimension).toBe("exceeded");
      expect(evaluated.trigger).toEqual({ dimension, reason: "limit_reached", trialId: "000000" });
    }
    const singleDimension = evaluateBenchmarkBudget({ limits: { inputTokens: 5 }, entries, elapsedMs: 0 });
    expect(singleDimension.observed).toMatchObject({
      target: { inputTokens: 10, outputTokens: 5, costUsd: 1.5 },
      total: { inputTokens: 10, outputTokens: 5, costUsd: 1.5 },
    });
  });

  it("triggers wall time at >= and prioritizes wall before usage dimensions", () => {
    const entries = collectBudgetEntries([usageTrial(complete(100))]);
    const under = evaluateBenchmarkBudget({ limits: { wallMs: 100, inputTokens: 1_000 }, entries, elapsedMs: 99 });
    expect(under.status).toBe("within");
    const at = evaluateBenchmarkBudget({ limits: { wallMs: 100, inputTokens: 10 }, entries, elapsedMs: 100 });
    expect(at.status).toBe("exceeded");
    expect(at.trigger).toEqual({ dimension: "wallMs", reason: "limit_reached" });
    const both = evaluateBenchmarkBudget({ limits: { wallMs: 100, inputTokens: 10 }, entries, elapsedMs: 150 });
    expect(both.trigger).toEqual({ dimension: "wallMs", reason: "limit_reached" });
    expect(both.elapsedMs).toBe(150);
    expect(evaluateBenchmarkBudget({ limits: { wallMs: 100 }, entries: [], elapsedMs: -5 }).elapsedMs).toBe(0);
    expect(evaluateBenchmarkBudget({ limits: { wallMs: 100 }, entries: [], elapsedMs: 12.9 }).elapsedMs).toBe(12);
  });

  it("treats a confirmed zero-call entry as known zero and never as unknown", () => {
    const trial = usageTrial(zeroUsage());
    const evaluated = evaluateBenchmarkBudget({
      limits: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 }, entries: collectBudgetEntries([trial]), elapsedMs: 0,
    });
    expect(evaluated.status).toBe("within");
    expect(evaluated.observed.target).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(evaluated.observed.total).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
    expect(evaluated.coverage.inputTokens).toEqual({ status: "complete", knownEntries: 1, completeEntries: 1, partialEntries: 0, unknownEntries: 0 });
    expect(evaluated.coverage.costUsd.completeEntries).toBe(1);
  });

  it("fails closed to unknown on partial, unknown or missing dimension values and dropped asks", () => {
    const partialEval = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries: collectBudgetEntries([usageTrial(partial(10))]), elapsedMs: 0,
    });
    expect(partialEval.status).toBe("unknown");
    expect(partialEval.trigger).toEqual({ dimension: "inputTokens", reason: "usage_unknown" });
    expect(partialEval.observed.total.inputTokens).toBe(10);
    expect(partialEval.coverage.inputTokens).toEqual({ status: "partial", knownEntries: 1, completeEntries: 0, partialEntries: 1, unknownEntries: 0 });

    const unknownEval = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries: collectBudgetEntries([usageTrial(unknownCoverage())]), elapsedMs: 0,
    });
    expect(unknownEval.status).toBe("unknown");
    expect(unknownEval.observed.total.inputTokens).toBeNull();
    expect(unknownEval.coverage.inputTokens.unknownEntries).toBe(1);

    const costNull = evaluateBenchmarkBudget({
      limits: { costUsd: 5 }, entries: collectBudgetEntries([usageTrial(complete(10, 5, null))]), elapsedMs: 0,
    });
    expect(costNull.status).toBe("unknown");
    expect(costNull.trigger).toEqual({ dimension: "costUsd", reason: "usage_unknown" });
    expect(costNull.coverage.costUsd).toEqual({ status: "unknown", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 1 });

    // An exceeded lower bound wins over the unknown verdict (checked first, deterministic).
    const both = evaluateBenchmarkBudget({
      limits: { inputTokens: 5 }, entries: collectBudgetEntries([usageTrial(partial(10))]), elapsedMs: 0,
    });
    expect(both.status).toBe("exceeded");
    expect(both.trigger).toEqual({ dimension: "inputTokens", reason: "limit_reached" });
  });

  it("counts target, judge and simulator entries and flags simulator dropped asks as unknown", () => {
    const trial = usageTrial(complete(4), {
      judgeUsage: complete(3),
      simulator: [complete(2), undefined],
      droppedAsks: 1,
    });
    const entries = collectBudgetEntries([trial]);
    expect(entries.map((entry) => entry.source)).toEqual(["target", "judge", "simulator", "simulator", "simulator"]);
    const evaluated = evaluateBenchmarkBudget({ limits: { inputTokens: 100 }, entries, elapsedMs: 0 });
    expect(evaluated.observed).toEqual({
      target: { inputTokens: 4, outputTokens: 0, costUsd: null },
      judge: { inputTokens: 3, outputTokens: 0, costUsd: null },
      simulator: { inputTokens: 2, outputTokens: 0, costUsd: null },
      total: { inputTokens: 9, outputTokens: 0, costUsd: null },
    });
    expect(evaluated.coverage.inputTokens).toEqual({ status: "unknown", knownEntries: 3, completeEntries: 3, partialEntries: 0, unknownEntries: 2 });
    expect(evaluated.status).toBe("unknown");
    // Exceeding the summed total triggers even with an unknown sibling entry.
    const exceeded = evaluateBenchmarkBudget({ limits: { inputTokens: 9 }, entries, elapsedMs: 0 });
    expect(exceeded.status).toBe("exceeded");
    expect(exceeded.trigger).toEqual({ dimension: "inputTokens", reason: "limit_reached" });
  });

  it("does not trigger unknown when there are no recorded entries yet", () => {
    const evaluated = evaluateBenchmarkBudget({ limits: { inputTokens: 1, costUsd: 1 }, entries: [], elapsedMs: 0 });
    expect(evaluated.status).toBe("within");
    expect(evaluated.observed.total).toEqual({ inputTokens: null, outputTokens: null, costUsd: null });
  });

  it("uses in-flight lower bounds only for the exceeded check", () => {
    const entries = collectBudgetEntries([usageTrial(complete(60))]);
    const exceeded = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries, inFlight: [partial(50)], elapsedMs: 0, triggerTrialId: "000001",
    });
    expect(exceeded.status).toBe("exceeded");
    expect(exceeded.trigger).toEqual({ dimension: "inputTokens", reason: "limit_reached", trialId: "000001" });
    // In-flight unknown/partial never triggers unknown; recorded totals exclude in-flight.
    expect(exceeded.observed.total.inputTokens).toBe(60);
    const partialWithin = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries, inFlight: [unknownCoverage(3)], elapsedMs: 0, mode: "exceeded-only",
    });
    expect(partialWithin.status).toBe("within");
    expect(partialWithin.trigger).toBeUndefined();
    const fullUnknown = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries: collectBudgetEntries([usageTrial(partial(10))]), inFlight: [], elapsedMs: 0,
    });
    expect(fullUnknown.status).toBe("unknown");
    expect(checkBudgetExceeded({
      limits: { inputTokens: 100 }, entries: collectBudgetEntries([usageTrial(partial(10))]), elapsedMs: 0,
    })).toBeUndefined();
    expect(checkBudgetExceeded({
      limits: { inputTokens: 5 }, entries: collectBudgetEntries([usageTrial(partial(10))]), elapsedMs: 0,
    })).toEqual({ dimension: "inputTokens", reason: "limit_reached" });
  });

  it("keeps a sticky trigger from an earlier evaluation and maps its reason to status", () => {
    const stickyExceeded = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries: [], elapsedMs: 0,
      previousTrigger: { dimension: "inputTokens", reason: "limit_reached", trialId: "000000" },
    });
    expect(stickyExceeded.status).toBe("exceeded");
    expect(stickyExceeded.trigger).toEqual({ dimension: "inputTokens", reason: "limit_reached", trialId: "000000" });
    const stickyUnknown = evaluateBenchmarkBudget({
      limits: { inputTokens: 100 }, entries: collectBudgetEntries([usageTrial(complete(1))]), elapsedMs: 0,
      previousTrigger: { dimension: "costUsd", reason: "usage_unknown" },
    });
    expect(stickyUnknown.status).toBe("unknown");
    expect(stickyUnknown.trigger).toEqual({ dimension: "costUsd", reason: "usage_unknown" });
    expect(stickyUnknown.observed.total.inputTokens).toBe(1);
  });

  it("counts legacy host usage exactly like old summaries and never invents cost", () => {
    const trial = usageTrial(legacyHost(12, 3, null));
    const evaluated = evaluateBenchmarkBudget({ limits: { inputTokens: 100, costUsd: 1 }, entries: collectBudgetEntries([trial]), elapsedMs: 0 });
    expect(evaluated.observed.total).toEqual({ inputTokens: 12, outputTokens: 3, costUsd: null });
    expect(evaluated.coverage.inputTokens.status).toBe("complete");
    expect(evaluated.coverage.costUsd.unknownEntries).toBe(1);
    expect(evaluated.status).toBe("unknown");
    const costLegacy = evaluateBenchmarkBudget({ limits: { costUsd: 2 }, entries: collectBudgetEntries([usageTrial(legacyHost(1, 1, 1.9))]), elapsedMs: 0 });
    expect(costLegacy.status).toBe("within");
  });

  it("assembles default trial accounting and truncates elapsed independently of entry ordering", () => {
    const entries = collectBudgetEntries([usageTrial(complete(1)), usageTrial(complete(2))]);
    const assembled = assembleBudgetRecord({ limits: { inputTokens: 10 }, entries, elapsedMs: 0 });
    expect(assembled.trials).toEqual({ planned: 2, recorded: 2, started: 0, unstarted: 0, cancelled: 0 });
    expect(assembled.observed.target.inputTokens).toBe(3);
    expect(assembled.observed.judge.inputTokens).toBeNull();
    expect(assembled.observed.simulator.inputTokens).toBeNull();
    const empty = assembleBudgetRecord({ limits: { inputTokens: 10 }, entries: [], elapsedMs: 0 });
    expect(empty.trials).toEqual({ planned: 1, recorded: 0, started: 0, unstarted: 0, cancelled: 0 });
  });
});
