import { describe, expect, it } from "vitest";
import { benchmarkRecordDigest, compareBenchmarkRuns, renderBenchmarkComparisonHtml } from "../../src/benchmark/compare.ts";
import type { BenchmarkRunRecord } from "../../src/benchmark/types.ts";
import { completedResult, role, ROLE_DIGEST, runRecord, trial, withRoles } from "./fixtures/records.ts";

function run(id: string, outcomes = [true, false, false, false]): BenchmarkRunRecord {
  const record = runRecord(outcomes.map((pass, index) => trial(index < 2 ? "one" : "two", index % 2, pass, {
    id: `trial-${index}`,
  })));
  return { ...record, id };
}

function unscored(record: BenchmarkRunRecord, status: "infra_error" | "cancelled"): void {
  record.status = "incomplete";
  record.trials[0]!.result = {
    ...record.trials[0]!.result, status, turns: [], output: "", stopReason: "not_started",
  };
  record.trials[0]!.grade = { verdict: "unscored", assertions: [] };
}

describe("historical benchmark comparisons", () => {
  it("compares complete role revisions using equal case weighting and ratio deltas", () => {
    const baseline = run("baseline");
    const candidate = withRoles(run("candidate", [true, true, true, false]), [role("example-role", "d".repeat(64))]);
    candidate.trials.forEach((item) => { item.result = { ...item.result, activation: { ...item.result.activation!, promptDigest: "e".repeat(64) } }; });
    const comparison = compareBenchmarkRuns(baseline, candidate);
    expect(comparison).toMatchObject({ schemaVersion: 2, mode: "historical", comparable: true, complete: true, successRateDelta: 0.5 });
    expect(comparison.compatibility).toEqual({ status: "comparable", reasons: [] });
    expect(comparison.cases.map((item) => [item.caseId, item.successRateDelta, item.change])).toEqual([
      ["one", 0.5, "improved"], ["two", 0.5, "improved"],
    ]);
    expect(comparison.baseline.summary.successRate).toBe(0.25);
    expect(comparison.candidate.summary.successRate).toBe(0.75);
    expect(comparison.baseline.recordDigest).toBe(benchmarkRecordDigest(baseline));
    expect(comparison.baseline.primaryRoleId).toBe("example-role");
    expect(comparison.baseline.roles).toEqual([role("example-role")]);
    expect(comparison.warnings.join(" ")).toContain("not a fresh paired experiment");
    expect(comparison.warnings.join(" ")).toContain("environment variable values");
  });

  it("reports observed regression and unchanged cases without division by a zero baseline", () => {
    const baseline = run("baseline", [false, false, true, true]);
    const candidate = run("candidate", [false, false, false, false]);
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.successRateDelta).toBe(-0.5);
    expect(result.cases.map((item) => item.change)).toEqual(["unchanged", "regressed"]);
    const fromZero = compareBenchmarkRuns(candidate, baseline);
    expect(fromZero.successRateDelta).toBe(0.5);
  });

  it("rejects a changed suite and also checks plans independently of a claimed suite digest", () => {
    const candidate = run("candidate");
    candidate.suiteDigest = "d".repeat(64);
    let result = compareBenchmarkRuns(run("baseline"), candidate);
    expect(result.compatibility.status).toBe("incompatible");
    expect(result.successRateDelta).toBeNull();
    expect(result.complete).toBe(true);
    expect(result.cases.every((item) => item.successRateDelta === null)).toBe(true);
    candidate.suiteDigest = "a".repeat(64);
    candidate.caseIds = ["one", "replacement"];
    candidate.trials.forEach((item) => { if (item.caseId === "two") item.caseId = "replacement"; });
    result = compareBenchmarkRuns(run("baseline"), candidate);
    expect(result.compatibility.reasons.join(" ")).toContain("Case plans");
    expect(result.cases.map((item) => item.caseId)).toEqual(["one", "replacement", "two"]);
    expect(result.cases[1]!.baseline).toBeNull();
    expect(result.cases[2]!.candidate).toBeNull();
  });

  it("rejects changed repetition counts and suite IDs", () => {
    const candidate = run("candidate");
    candidate.repetitions = 1;
    candidate.plannedTrials = 2;
    candidate.trials = candidate.trials.filter((item) => item.repetition === 0);
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.status).toBe("incompatible");
    const renamed = run("candidate");
    renamed.suiteId = "other";
    expect(compareBenchmarkRuns(run("baseline"), renamed).compatibility.status).toBe("incompatible");
  });

  it("treats legacy missing runtime evidence as unverified while retaining readable scores", () => {
    const baseline = run("baseline");
    baseline.trials.forEach((item) => { item.result = { ...item.result, runtime: undefined }; delete item.result.runtime; });
    const result = compareBenchmarkRuns(baseline, run("candidate"));
    expect(result.compatibility.status).toBe("unverified");
    expect(result.comparable).toBe(false);
    expect(result.complete).toBe(true);
    expect(result.baseline.summary.successRate).toBe(0.25);
    expect(result.successRateDelta).toBeNull();
    expect(result.usage.inputTokens.delta).toBeNull();
    expect(result.duration.meanMsDelta).toBeNull();
  });

  it("rejects mixed and changed runtime versions", () => {
    const candidate = run("candidate");
    candidate.trials[0]!.result = { ...candidate.trials[0]!.result, runtime: { dshVersion: "0.3.0", roleboxVersion: "2.0.0" } };
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.reasons.join(" ")).toContain("mixed runtime");
    candidate.trials.forEach((item) => { item.result = { ...item.result, runtime: { dshVersion: "0.3.0", roleboxVersion: "2.0.0" } }; });
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.reasons.join(" ")).toContain("versions differ");
    candidate.trials.forEach((item) => { item.result = { ...item.result, runtime: { dshVersion: "0.2.1-example", roleboxVersion: "2.1.0" } }; });
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.status).toBe("incompatible");
  });

  it("checks actual observed routing rather than trusting only the suite digest", () => {
    const candidate = run("candidate");
    candidate.trials[0]!.result = { ...candidate.trials[0]!.result, activation: { ...candidate.trials[0]!.result.activation!, model: "other-model" } };
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.reasons.join(" ")).toContain("mixed observed");
    candidate.trials.forEach((item) => { item.result = { ...item.result, activation: { ...item.result.activation!, model: "other-model" } }; });
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.reasons.join(" ")).toContain("routes differ");
    candidate.trials.forEach((item) => { item.result = { ...item.result, activation: { ...item.result.activation!, model: "model-name", provider: "other-provider" } }; });
    expect(compareBenchmarkRuns(run("baseline"), candidate).compatibility.status).toBe("incompatible");
  });

  it("rejects a judge route mismatch even when the suite digest was reused", () => {
    const baseline = run("baseline");
    baseline.judge = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };
    const candidate = run("candidate");
    candidate.judge = { provider: "judge-provider", model: "other-judge", timeoutMs: 120_000 };
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.compatibility.status).toBe("incompatible");
    expect(result.compatibility.reasons.join(" ")).toContain("Judge configurations differ");
    expect(result.baseline.judge).toEqual(baseline.judge);
    expect(result.candidate.judge).toEqual(candidate.judge);
  });

  it("keeps execution failures scored while refusing incomplete overall or case deltas", () => {
    const candidate = run("candidate", [true, true, true, true]);
    candidate.trials[0]!.result = { ...candidate.trials[0]!.result, status: "task_failure", stopReason: "turn_failed" };
    candidate.trials[0]!.grade = { verdict: "fail", assertions: [] };
    candidate.trials[1]!.result = { ...candidate.trials[1]!.result, status: "task_timeout", stopReason: "turn_failed" };
    candidate.trials[1]!.grade = { verdict: "fail", assertions: [] };
    expect(compareBenchmarkRuns(run("baseline"), candidate).candidate.summary.successRate).toBe(0.5);
    for (const status of ["infra_error", "cancelled"] as const) {
      const interrupted = structuredClone(candidate);
      unscored(interrupted, status);
      const result = compareBenchmarkRuns(run("baseline"), interrupted);
      expect(result.complete).toBe(false);
      expect(result.successRateDelta).toBeNull();
      expect(result.cases.every((item) => item.successRateDelta === null)).toBe(true);
      expect(result.candidate.summary.unscoredTrials).toBe(1);
    }
    const missing = structuredClone(candidate);
    missing.status = "incomplete";
    missing.trials.pop();
    const result = compareBenchmarkRuns(run("baseline"), missing);
    expect(result.candidate.summary.missingTrials).toBe(1);
    expect(result.successRateDelta).toBeNull();
    expect(result.duration.meanMsDelta).toBeNull();
  });

  it("does not verify an execution route when no model request was observed", () => {
    const candidate = run("candidate");
    candidate.trials.forEach((item) => {
      item.result = { ...item.result, status: "task_timeout", stopReason: "turn_failed", turns: [{ index: 0, output: "partial", chars: 7, truncated: false }], output: "partial" };
      delete item.result.activation;
      item.grade = { verdict: "fail", assertions: [] };
    });
    const result = compareBenchmarkRuns(run("baseline"), candidate);
    expect(result.complete).toBe(true);
    expect(result.compatibility.status).toBe("unverified");
    expect(result.compatibility.reasons.join(" ")).toContain("no observed provider");
  });

  it("requires complete observations independently for each usage metric and preserves known zero", () => {
    const baseline = run("baseline");
    baseline.trials.forEach((item) => { item.result = { ...item.result, usage: { source: "host", inputTokens: 10, outputTokens: 0, costUsd: null } }; });
    const candidate = run("candidate");
    candidate.trials.forEach((item) => { item.result = { ...item.result, usage: { source: "host", inputTokens: 15, outputTokens: 0, costUsd: null } }; });
    let result = compareBenchmarkRuns(baseline, candidate);
    expect(result.usage.inputTokens.delta).toBe(20);
    expect(result.usage.outputTokens.delta).toBe(0);
    expect(result.usage.costUsd.delta).toBeNull();
    expect(result.usage.costUsd.baseline.observed).toBeNull();
    candidate.trials[0]!.result = { ...candidate.trials[0]!.result, usage: { ...candidate.trials[0]!.result.usage, inputTokens: null } };
    result = compareBenchmarkRuns(baseline, candidate);
    expect(result.usage.inputTokens.delta).toBeNull();
    expect(result.usage.inputTokens.candidate).toMatchObject({ observed: 45, knownTrials: 3, unknownTrials: 1, complete: false });
    expect(result.usage.outputTokens.delta).toBe(0);
    candidate.trials.forEach((item) => { item.result = { ...item.result, usage: { source: "unavailable", inputTokens: null, outputTokens: null, costUsd: null } }; });
    result = compareBenchmarkRuns(baseline, candidate);
    expect(result.usage.inputTokens.candidate.observed).toBeNull();
    expect(result.usage.inputTokens.delta).toBeNull();
  });

  it("includes task timeouts and failures in descriptive worker durations", () => {
    const candidate = run("candidate");
    candidate.trials[0]!.result = { ...candidate.trials[0]!.result, durationMs: 100, status: "task_timeout", stopReason: "turn_failed" };
    candidate.trials[0]!.grade = { verdict: "fail", assertions: [] };
    const result = compareBenchmarkRuns(run("baseline"), candidate);
    expect(result.duration.baseline).toEqual({ observedTrials: 4, complete: true, meanMs: 15, medianMs: 15, minMs: 10, maxMs: 20 });
    expect(result.duration.candidate.meanMs).toBe(37.5);
    expect(result.duration.candidate.medianMs).toBe(20);
    expect(result.duration.meanMsDelta).toBe(22.5);
    expect(result.duration.medianMsDelta).toBe(5);
    expect(result.warnings.join(" ")).toContain("faster failures");
  });

  it("rejects malformed records and nonfinite aggregated usage", () => {
    const bad = run("candidate");
    bad.trials[0]!.grade.verdict = "fail";
    expect(() => compareBenchmarkRuns(run("baseline"), bad)).toThrow("assertion grade");
    const overflow = run("candidate");
    overflow.trials.forEach((item) => { item.result = { ...item.result, usage: { ...item.result.usage, source: "host", inputTokens: 0, outputTokens: 0, costUsd: Number.MAX_VALUE } }; });
    expect(() => compareBenchmarkRuns(run("baseline"), overflow)).toThrow("numeric range");
  });

  it("marks identical role revisions and distinguishes changed content under the same run ID", () => {
    const baseline = run("same");
    const candidate = run("same", [true, true, true, true]);
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.warnings.join(" ")).toContain("same role digest");
    expect(result.warnings.join(" ")).toContain("same run ID has different");
    expect(result.baseline.recordDigest).not.toBe(result.candidate.recordDigest);
  });

  it("warns when participating role ids differ but the suite stays comparable", () => {
    const baseline = run("baseline");
    const candidate = withRoles(run("candidate"), [role("example-role", ROLE_DIGEST), role("reviewer", "9".repeat(64))]);
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.compatibility.status).toBe("comparable");
    expect(result.warnings.join(" ")).toContain("Participating role ids differ");
  });
});

describe("benchmark record identity", () => {
  it("ignores object, trial and case ordering without mutating the caller", () => {
    const original = run("example");
    const reordered = structuredClone(original);
    reordered.trials.reverse();
    reordered.caseIds.reverse();
    reordered.trials[0]!.result = { ...reordered.trials[0]!.result, runtime: { roleboxVersion: "2.0.0", dshVersion: "0.2.1-example" } };
    const before = JSON.stringify(reordered);
    expect(benchmarkRecordDigest(reordered)).toBe(benchmarkRecordDigest(original));
    expect(JSON.stringify(reordered)).toBe(before);
    expect(compareBenchmarkRuns(original, reordered).compatibility.status).toBe("comparable");
  });

  it("binds all recorded evidence and normalizes optional undefined properties", () => {
    const original = run("example");
    const changed = structuredClone(original);
    changed.trials[0]!.result = { ...changed.trials[0]!.result, output: "different evidence", turns: [{ index: 0, output: "different evidence", chars: 18, truncated: false }] };
    expect(benchmarkRecordDigest(changed)).not.toBe(benchmarkRecordDigest(original));
    const optional = structuredClone(original);
    optional.trials[0]!.result = { ...optional.trials[0]!.result, diagnostic: undefined };
    expect(benchmarkRecordDigest(optional)).toBe(benchmarkRecordDigest(original));
    expect(benchmarkRecordDigest(JSON.parse(JSON.stringify(optional)))).toBe(benchmarkRecordDigest(original));
  });

  it("rejects schema v1 records instead of digesting unreadable evidence", () => {
    const original = run("example");
    expect(() => benchmarkRecordDigest({ ...original, schemaVersion: 1 } as unknown as BenchmarkRunRecord)).toThrow("schema v1");
  });
});

describe("historical comparison HTML", () => {
  it("renders percentage points, unavailable costs and role/judge evidence in offline HTML", () => {
    const baseline = run("baseline");
    baseline.judge = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };
    const candidate = run("candidate", [true, true, true, false]);
    candidate.judge = baseline.judge;
    const comparison = compareBenchmarkRuns(baseline, candidate);
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("+50.0 pp");
    expect(html).toContain("costUsd");
    expect(html).toContain("Unavailable (partial or missing); 0 known, 4 unknown");
    expect(html).toContain(comparison.baseline.recordDigest);
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("not a fresh paired experiment");
    expect(html).toContain("example-role (primary)");
    expect(html).toContain("judge-provider/judge-model");
  });

  it("escapes all text derived from records and comparison diagnostics", () => {
    const baseline = run("<script>baseline</script>");
    const candidate = run("candidate");
    for (const record of [baseline, candidate]) {
      record.suiteId = "<img src=x>";
      record.caseIds[0] = "<svg onload=evil>";
      record.trials.forEach((item) => { if (item.caseId === "one") item.caseId = record.caseIds[0]!; });
    }
    const comparison = compareBenchmarkRuns(baseline, candidate);
    comparison.compatibility.reasons.push("<script>reason</script>");
    comparison.warnings.push("<script>warning</script>");
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<svg");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("&lt;script&gt;reason&lt;/script&gt;");
    expect(html).toContain("&lt;script&gt;warning&lt;/script&gt;");
  });
});

describe("benchmark judge role compatibility", () => {
  const JUDGE_ROLE = { id: "judge", digest: "1".repeat(64) };
  const REVIEWER_ROLE = { id: "reviewer", digest: "2".repeat(64) };
  const judgeRoute = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };

  function judgedRun(id: string, outcomes = [true, false, false, false], overrides: Record<string, unknown> = {}) {
    const value = run(id, outcomes);
    value.judge = { ...judgeRoute, role: "judge", roles: [JUDGE_ROLE, REVIEWER_ROLE], ...overrides };
    return value;
  }

  it("stays comparable across a judge role revision and warns on per-role digests", () => {
    const baseline = judgedRun("baseline");
    const candidate = judgedRun("candidate", [true, true, true, false], {
      roles: [JUDGE_ROLE, { id: "reviewer", digest: "3".repeat(64) }],
    });
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.compatibility).toEqual({ status: "comparable", reasons: [] });
    expect(result.successRateDelta).toBe(0.5);
    expect(result.warnings.join(" ")).toContain("same judge role ids with different revisions");
    expect(result.warnings.join(" ")).toContain("per-role digests identify the revisions actually observed");
    expect(result.baseline.judge).toEqual(baseline.judge);
    expect(benchmarkRecordDigest(baseline)).not.toBe(benchmarkRecordDigest(candidate));
  });

  it("does not claim a judge role revision when the id sets differ", () => {
    const baseline = judgedRun("baseline");
    const candidate = judgedRun("candidate", [true, true, true, false], {
      roles: [JUDGE_ROLE, { id: "strict", digest: "4".repeat(64) }],
    });
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.compatibility.status).toBe("comparable");
    expect(result.warnings.join(" ")).not.toContain("same judge role ids");
  });

  it("keeps a judge route change incompatible and roleless records unchanged", () => {
    const baseline = judgedRun("baseline");
    const candidate = judgedRun("candidate", [true, true, true, false], { model: "other-judge" });
    const route = compareBenchmarkRuns(baseline, candidate);
    expect(route.compatibility.status).toBe("incompatible");
    expect(route.compatibility.reasons.join(" ")).toContain("Judge configurations differ");

    const plainBaseline = run("baseline");
    const plainCandidate = run("candidate", [true, true, true, false]);
    const plain = compareBenchmarkRuns(plainBaseline, plainCandidate);
    expect(plain.compatibility.status).toBe("comparable");
    expect(plain.warnings.join(" ")).not.toContain("judge role");
    expect(plain.baseline.judge).toBeUndefined();
  });

  it("relies on the suite digest for a changed default judge role", () => {
    // Compare checks the judge condition only; a different default role is a
    // suite revision and must therefore be caught by the suite digest (D11).
    const baseline = judgedRun("baseline");
    const sameDigest = judgedRun("candidate", [true, true, true, false], { role: "reviewer" });
    expect(compareBenchmarkRuns(baseline, sameDigest).compatibility.status).toBe("comparable");
    sameDigest.suiteDigest = "d".repeat(64);
    expect(compareBenchmarkRuns(baseline, sameDigest).compatibility.status).toBe("incompatible");
  });

  it("renders the default judge role in the offline comparison HTML", () => {
    const comparison = compareBenchmarkRuns(judgedRun("baseline"), judgedRun("candidate", [true, true, true, false]));
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("judge-provider/judge-model (role: judge)");
  });
});

describe("benchmark agent preset compatibility", () => {
  const FOCUSED = { id: "focused", source: "suite" as const, digest: "f".repeat(64) };
  const STRICT = { id: "strict", source: "installed" as const, digest: "c".repeat(64) };
  const judgeRoute = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };

  function presetRun(id: string, outcomes = [true, false, false, false], overrides: Partial<BenchmarkRunRecord> = {}) {
    const value = run(id, outcomes);
    return {
      ...value,
      targetPreset: FOCUSED,
      judge: { ...judgeRoute, preset: "focused", presets: [FOCUSED, STRICT] },
      ...overrides,
      id,
    };
  }

  it("renders target and judge preset identity in the offline comparison HTML", () => {
    const comparison = compareBenchmarkRuns(presetRun("baseline"), presetRun("candidate", [true, true, true, false]));
    expect(comparison.compatibility).toEqual({ status: "comparable", reasons: [] });
    expect(comparison.baseline.targetPreset).toEqual(FOCUSED);
    expect(comparison.candidate.judge).toMatchObject({ preset: "focused", presets: [FOCUSED, STRICT] });
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("Target preset");
    expect(html).toContain(`focused (suite); <code>${FOCUSED.digest}</code>`);
    expect(html).toContain(`presets: focused/${FOCUSED.digest}, strict/${STRICT.digest}; default focused`);
    expect(html).toContain("+50.0 pp");
  });

  it("treats a changed preset condition as incompatible through the suite digest", () => {
    const baseline = presetRun("baseline");
    const candidate = presetRun("candidate", [true, true, true, false], {
      suiteDigest: "b".repeat(64),
      targetPreset: { ...FOCUSED, digest: "a".repeat(64) },
      judge: { ...judgeRoute, preset: "focused", presets: [{ ...FOCUSED, digest: "a".repeat(64) }, STRICT] },
    });
    const result = compareBenchmarkRuns(baseline, candidate);
    expect(result.compatibility.status).toBe("incompatible");
    expect(result.compatibility.reasons.join(" ")).toContain("Suite identity or frozen non-role conditions differ");
    expect(result.successRateDelta).toBeNull();
    expect(result.warnings.join(" ")).not.toContain("preset");
  });

  it("keeps a preset-less comparison free of preset conditions and warnings", () => {
    const result = compareBenchmarkRuns(run("baseline"), run("candidate", [true, true, true, false]));
    expect(result.baseline.targetPreset).toBeUndefined();
    expect(result.baseline.judge).toBeUndefined();
    const html = renderBenchmarkComparisonHtml(result);
    expect(html).toContain("<dt>Target preset</dt><dd>none</dd>");
    expect(html).not.toContain("default preset");
    expect(html).not.toContain("presets:");
    expect(result.warnings.join(" ")).not.toContain("preset");
  });
});

describe("benchmark interaction comparability", () => {
  const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
  const scriptCondition = { responder: "script" as const, scriptDigest: "a".repeat(64), simulator: null };
  const simulatorCondition = (overrides: Partial<NonNullable<BenchmarkRunRecord["interaction"]>["simulator"] & object> = {}) => ({
    responder: "simulator" as const,
    scriptDigest: null,
    simulator: {
      provider: "example-provider", model: "model-name", timeoutMs: 5_000,
      role: { id: "sim-user", digest: "b".repeat(64) },
      preset: { id: "sim-preset", source: "suite" as const, digest: "c".repeat(64) },
      ...overrides,
    },
  });
  function answerEvidence(): Record<string, unknown> {
    return {
      responder: "script",
      asks: [{
        sequence: 1, questionIds: ["confirm"],
        questions: [{ id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes"], truncated: false }],
        ruleIds: ["confirm"], responder: "script", outcome: "answered",
        answers: [{ id: "confirm", selected: ["yes"] }], durationMs: 1,
      }],
      droppedAsks: 0,
      counts,
    };
  }
  function simulatorEvidence(interaction: NonNullable<BenchmarkRunRecord["interaction"]>): Record<string, unknown> {
    const simulator = interaction.simulator!;
    return {
      responder: "simulator",
      asks: [{
        sequence: 1, questionIds: ["confirm"],
        questions: [{ id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes"], truncated: false }],
        ruleIds: [], responder: "simulator", outcome: "answered",
        answers: [{ id: "confirm", selected: ["yes"] }], durationMs: 1,
        simulator: {
          roleId: simulator.role?.id ?? null, presetId: simulator.preset?.id ?? null,
          roleVerified: simulator.role !== null, presetVerified: simulator.preset !== null,
          inputTruncated: false, terminationConfirmed: true,
          ...(simulator.role ? { activation: {
            roleId: simulator.role.id, provider: simulator.provider, model: simulator.model, promptDigest: "d".repeat(64),
          } } : {}),
          ...(simulator.preset ? { presetActivation: {
            id: simulator.preset.id, source: simulator.preset.source, digest: simulator.preset.digest,
            modulesDigest: "e".repeat(64), moduleCount: 1, promptVerified: true,
          } } : {}),
        },
      }],
      droppedAsks: 0,
      counts,
    };
  }
  function runWithInteraction(
    id: string,
    interaction: BenchmarkRunRecord["interaction"],
    responder: "script" | "simulator" = "script",
    outcomes = [true, false, false, false],
  ): BenchmarkRunRecord {
    const record = run(id, outcomes);
    const evidence = responder === "script" ? answerEvidence() : simulatorEvidence(interaction!);
    for (const item of record.trials) item.result = { ...item.result, interactions: evidence as never };
    record.interaction = interaction;
    return record;
  }

  it("compares identical interaction conditions and rejects every condition change", () => {
    const baseline = runWithInteraction("baseline", scriptCondition);
    expect(compareBenchmarkRuns(baseline, runWithInteraction("candidate", scriptCondition)).compatibility).toEqual({
      status: "comparable", reasons: [],
    });
    const changedScript = runWithInteraction("candidate", { ...scriptCondition, scriptDigest: "f".repeat(64) });
    expect(compareBenchmarkRuns(baseline, changedScript).compatibility).toMatchObject({
      status: "incompatible", reasons: expect.arrayContaining(["Interaction configurations differ."]),
    });
    const simulator = runWithInteraction("baseline", simulatorCondition(), "simulator");
    const changedRoute = runWithInteraction("candidate", simulatorCondition({ model: "other-model" }), "simulator");
    expect(compareBenchmarkRuns(simulator, changedRoute).compatibility.reasons)
      .toContain("Interaction configurations differ.");
    const changedTimeout = runWithInteraction("candidate", simulatorCondition({ timeoutMs: 6_000 }), "simulator");
    expect(compareBenchmarkRuns(simulator, changedTimeout).compatibility.reasons)
      .toContain("Interaction configurations differ.");
    const configured = runWithInteraction("candidate", scriptCondition);
    const plain = run("baseline");
    expect(compareBenchmarkRuns(plain, configured).compatibility.reasons)
      .toContain("Interaction configurations differ.");
  });

  it("identifies simulator role and preset revisions by digest without blocking the comparison", () => {
    const baseline = runWithInteraction("baseline", simulatorCondition(), "simulator");
    const candidate = runWithInteraction("candidate", simulatorCondition({
      role: { id: "sim-user", digest: "f".repeat(64) },
      preset: { id: "sim-preset", source: "suite", digest: "a".repeat(64) },
    }), "simulator");
    const comparison = compareBenchmarkRuns(baseline, candidate);
    expect(comparison.compatibility.status).toBe("comparable");
    expect(comparison.warnings.join(" ")).toContain("same simulator role id with different revisions");
    expect(comparison.warnings.join(" ")).toContain("same simulator preset id with different revisions");
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("Interaction");
    expect(html).toContain("simulator example-provider/model-name");
    expect(html).toContain("role sim-user");
  });
});
