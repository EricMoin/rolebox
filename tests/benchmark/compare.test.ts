import { describe, expect, it } from "vitest";
import {
  benchmarkRecordDigest,
  compareBenchmarkCandidates,
  compareBenchmarkMatrixRuns,
  compareBenchmarkRuns,
  renderBenchmarkComparisonHtml,
} from "../../src/benchmark/compare.ts";
import type { BenchmarkRunRecord } from "../../src/benchmark/types.ts";
import {
  completedResult,
  judgeAssertion,
  matrixCandidateRecord,
  matrixRunRecord,
  role,
  roleDigestFor,
  ROLE_DIGEST,
  runRecord,
  trial,
  withRoles,
} from "./fixtures/records.ts";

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

  it("covers final reply and judge target/workspace evidence in the record digest", () => {
    const baseline = run("same");
    const withFinal = run("same");
    withFinal.trials[0]!.result = {
      ...withFinal.trials[0]!.result,
      finalReply: { output: "FINAL", chars: 5, truncated: false, source: "rolebox", turn: 2 },
    };
    expect(benchmarkRecordDigest(withFinal)).not.toBe(benchmarkRecordDigest(baseline));
    expect(benchmarkRecordDigest(withFinal)).toBe(benchmarkRecordDigest(withFinal));

    const withJudgeEvidence = (extra: Record<string, unknown>) => {
      const value = run("same");
      value.judge = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };
      value.trials[0]!.grade = {
        verdict: "pass",
        assertions: [{
          kind: "llm_judge", passed: true,
          judge: {
            verdict: "pass", score: 0.9, reason: "Good.", evidence: [],
            outputDigest: "e".repeat(64), inputTruncated: false, ...extra,
          },
        }],
      };
      return value;
    };
    const target = { roleId: "example-role", displayName: "Example Reviewer", roleDigest: ROLE_DIGEST };
    expect(benchmarkRecordDigest(withJudgeEvidence({ target }))).not.toBe(benchmarkRecordDigest(withJudgeEvidence({})));
    expect(benchmarkRecordDigest(withJudgeEvidence({ target: { ...target, displayName: "Other" } })))
      .not.toBe(benchmarkRecordDigest(withJudgeEvidence({ target })));
    const workspace = {
      budgetChars: 2048, includePaths: ["src/core.mjs"], includedPaths: ["src/core.mjs"],
      missingPaths: [], includedCount: 1, omittedCount: 0, truncated: false, redacted: false,
    };
    expect(benchmarkRecordDigest(withJudgeEvidence({ workspace }))).not.toBe(benchmarkRecordDigest(withJudgeEvidence({})));
    expect(benchmarkRecordDigest(withJudgeEvidence({ workspace: { ...workspace, truncated: true } })))
      .not.toBe(benchmarkRecordDigest(withJudgeEvidence({ workspace })));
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


const judgeConfig = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };

function judgedRun(
  id: string,
  scores: number[],
  options: { roleId?: string; roleDigest?: string; complete?: boolean; cases?: string[]; primaryOverrides?: Partial<BenchmarkRunRecord> } = {},
): BenchmarkRunRecord {
  const roleId = options.roleId ?? "example-role";
  const cases = options.cases ?? ["one", "two"];
  const record = runRecord(scores.map((score, index) => {
    const passed = score >= 0.5;
    const value = trial(cases[index]!, 0, passed, {
      id: `trial-${index}`,
      result: completedResult({
        output: "expected",
        activation: { roleId, provider: "example-provider", model: "model-name", promptDigest: "d".repeat(64) },
      }),
      grade: {
        verdict: passed ? "pass" : "fail",
        assertions: [judgeAssertion(score, { verdict: passed ? "pass" : "fail", passed })],
      },
    });
    return value;
  }), {
    id, caseIds: cases, repetitions: 1, plannedTrials: scores.length,
    judge: judgeConfig,
    caseJudgeAssertions: Object.fromEntries(scores.map((_, index) => [cases[index]!, 1])),
    ...(options.roleId !== undefined
      ? { roles: [role(options.roleId, options.roleDigest ?? roleDigestFor(options.roleId))] }
      : {}),
    ...(options.roleId !== undefined ? { primaryRoleId: options.roleId } : {}),
    ...(options.complete === false ? { status: "incomplete" as const } : {}),
    ...options.primaryOverrides,
  });
  if (options.complete === false) {
    record.trials.pop();
  }
  return record;
}

const scriptInteraction = { responder: "script" as const, scriptDigest: "a".repeat(64), simulator: null };
function scriptEvidence(): Record<string, unknown> {
  return {
    responder: "script",
    asks: [{
      sequence: 1, questionIds: ["confirm"],
      questions: [{ id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes"], truncated: false }],
      ruleIds: ["confirm"], responder: "script", outcome: "answered",
      answers: [{ id: "confirm", selected: ["yes"] }], durationMs: 1,
    }],
    droppedAsks: 0,
    counts: { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 },
  };
}
function withScriptInteraction(record: BenchmarkRunRecord): BenchmarkRunRecord {
  record.interaction = scriptInteraction;
  for (const item of record.trials) item.result = { ...item.result, interactions: scriptEvidence() as never };
  return record;
}

function crossRolePair(): { baseline: BenchmarkRunRecord; candidate: BenchmarkRunRecord } {
  const baseline = judgedRun("baseline", [0.8, 0.6], { roleId: "example-role" });
  const candidate = judgedRun("candidate", [0.9, 0.7], { roleId: "other-role" });
  return { baseline, candidate };
}

describe("explicit cross-role comparisons", () => {
  it("rejects different primary roles by default and labels the disabled condition", () => {
    const { baseline, candidate } = crossRolePair();
    const comparison = compareBenchmarkRuns(baseline, candidate);
    expect(comparison.comparable).toBe(false);
    expect(comparison.complete).toBe(true);
    expect(comparison.compatibility).toEqual({
      status: "incompatible",
      reasons: ["Primary roles differ."],
    });
    expect(comparison.successRateDelta).toBeNull();
    expect(comparison.judgeScoreDelta).toBeNull();
    expect(comparison.judgeScoreReason).toBe("conditions not comparable");
    expect(comparison.crossRole).toBe(true);
    expect(comparison.condition).toEqual({
      samePrimaryRole: false,
      crossRole: true,
      allowCrossRole: false,
      baselinePrimaryRoleId: "example-role",
      candidatePrimaryRoleId: "other-role",
      candidateAlignment: "single-target",
    });
    expect(comparison.warnings.join(" ")).toContain("Cross-role comparison is disabled by default");
    expect(comparison.warnings.join(" ")).toContain("example-role vs other-role");
    expect(comparison.cases.every((item) => item.successRateDelta === null && item.judgeScoreDelta === null)).toBe(true);
    expect(comparison.cases.every((item) => item.judgeScoreReason === "conditions not comparable")).toBe(true);
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("Condition: cross-role; baseline primary role example-role; candidate primary role other-role; candidate alignment: single-target; cross-role allowed: no.");
    expect(html).toContain("Cross-role comparison is disabled by default");
    expect(html).toContain("Primary roles differ.");
  });

  it("allows differing primary roles only with explicit opt-in and marks the different condition", () => {
    const { baseline, candidate } = crossRolePair();
    const comparison = compareBenchmarkRuns(baseline, candidate, { allowCrossRole: true });
    expect(comparison).not.toHaveProperty("comparability");
    expect(comparison.comparable).toBe(true);
    expect(comparison.complete).toBe(true);
    expect(comparison.compatibility).toEqual({ status: "comparable", reasons: [] });
    expect(comparison.crossRole).toBe(true);
    expect(comparison.condition).toMatchObject({
      samePrimaryRole: false,
      crossRole: true,
      allowCrossRole: true,
      baselinePrimaryRoleId: "example-role",
      candidatePrimaryRoleId: "other-role",
      candidateAlignment: "single-target",
    });
    expect(comparison.successRateDelta).toBe(0);
    // Baseline judge score: mean(0.8, 0.6) = 0.7; candidate: mean(0.9, 0.7) = 0.8.
    expect(comparison.judgeScoreDelta).toBeCloseTo(0.1, 10);
    expect(comparison.cases.map((item) => [item.judgeScoreDelta, item.judgeScoreChange])).toEqual([
      [expect.closeTo(0.1, 10), "improved"],
      [expect.closeTo(0.1, 10), "improved"],
    ]);
    expect(comparison.warnings.join(" ")).toContain(
      "Cross-role comparison: the baseline and candidate primary roles differ (example-role vs other-role). The sides are different experimental conditions",
    );
    expect(comparison.warnings.join(" ")).toContain("descriptive differences between roles");
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("Condition: cross-role;");
    expect(html).toContain("cross-role allowed: yes.");
    expect(html).toContain("Cross-role comparison: the baseline and candidate primary roles differ (example-role vs other-role).");
    expect(html).toContain("Overall complete judge score change");
    expect(html).toContain("0.100");
  });

  it("keeps every non-role comparability gate enforced under allowCrossRole", () => {
    const pair = crossRolePair();
    const baseline = withScriptInteraction(pair.baseline);
    const baseCandidate = withScriptInteraction(pair.candidate);
    const check = (mutate: (candidate: BenchmarkRunRecord) => void, reason: string, status: "incompatible" | "unverified" = "incompatible") => {
      const candidate = structuredClone(baseCandidate);
      mutate(candidate);
      const comparison = compareBenchmarkRuns(baseline, candidate, { allowCrossRole: true });
      expect(comparison.compatibility.status, reason).toBe(status);
      expect(comparison.compatibility.reasons.join(" | "), reason).toContain(reason);
      expect(comparison.comparable, reason).toBe(false);
      expect(comparison.successRateDelta, reason).toBeNull();
      expect(comparison.judgeScoreDelta, reason).toBeNull();
    };
    check((value) => { value.suiteDigest = "d".repeat(64); }, "Suite identity or frozen non-role conditions differ.");
    check((value) => { value.suiteId = "other-suite"; }, "Suite identity or frozen non-role conditions differ.");
    check((value) => { value.judge = { ...judgeConfig, model: "other-judge" }; }, "Judge configurations differ.");
    check((value) => { value.judge = { ...judgeConfig, timeoutMs: 60_000 }; }, "Judge configurations differ.");
    check((value) => {
      value.interaction = { ...scriptInteraction, scriptDigest: "b".repeat(64) };
    }, "Interaction configurations differ.");
    check((value) => {
      value.repetitions = 2;
      value.plannedTrials = 4;
      for (const item of [...value.trials]) {
        value.trials.push({ ...structuredClone(item), id: `${item.id}-r1`, repetition: 1 });
      }
    }, "Case plans or repetition counts differ.");
    check((value) => {
      value.trials.forEach((item) => { item.result = { ...item.result, runtime: { dshVersion: "9.9.9", roleboxVersion: "2.0.0" } }; });
    }, "Recorded dsh or rolebox runtime versions differ.");
    check((value) => {
      value.trials.forEach((item) => { item.result = { ...item.result, activation: { ...item.result.activation!, model: "other-model" } }; });
    }, "Observed provider or model routes differ.");
    check((value) => {
      value.trials[0]!.result = { ...value.trials[0]!.result, activation: { ...value.trials[0]!.result.activation!, model: "other-model" } };
    }, "Candidate contains mixed observed provider or model routes.");
    check((value) => {
      value.trials[0]!.result = { ...value.trials[0]!.result, runtime: { dshVersion: "0.2.1-example", roleboxVersion: "9.9.9" } };
    }, "Candidate contains mixed runtime versions.");
    check((value) => {
      value.trials.forEach((item) => { delete item.result.runtime; });
    }, "Candidate has missing runtime version evidence.", "unverified");
    // The opt-in does not turn an unverified comparison into a comparable one.
    const unverified = structuredClone(baseCandidate);
    unverified.trials.forEach((item) => { delete item.result.runtime; });
    const comparison = compareBenchmarkRuns(baseline, unverified, { allowCrossRole: true });
    expect(comparison.compatibility.status).toBe("unverified");
    expect(comparison.complete).toBe(true);
  });

  it("computes judge deltas only from comparable complete scores and reports bounded reasons", () => {
    const baseline = judgedRun("baseline", [0.8, 0.8]);
    // Per-case mixed: case one unchanged, case two regressed.
    const candidate = judgedRun("candidate", [0.8, 0.5]);
    const comparison = compareBenchmarkRuns(baseline, candidate);
    expect(comparison.comparable).toBe(true);
    expect(comparison.complete).toBe(true);
    expect(comparison.judgeScoreDelta).toBeCloseTo(-0.15, 10);
    expect(comparison.cases.map((item) => [item.caseId, item.judgeScoreDelta, item.judgeScoreChange])).toEqual([
      ["one", 0, "unchanged"],
      ["two", expect.closeTo(-0.3, 10), "regressed"],
    ]);
    // Incomplete side: observed scores stay visible, deltas and authoritative values are null.
    const incomplete = judgedRun("candidate", [0.9, 0.9], { complete: false });
    const partial = compareBenchmarkRuns(baseline, incomplete);
    expect(partial.complete).toBe(false);
    expect(partial.judgeScoreDelta).toBeNull();
    expect(partial.judgeScoreReason).toBe("at least one side is incomplete");
    expect(partial.baseline.summary.judgeScore.score).toBe(0.8);
    expect(partial.candidate.summary.judgeScore.score).toBeNull();
    expect(partial.candidate.summary.judgeScore.observedScore).toBe(0.9);
    expect(partial.cases.every((item) => item.judgeScoreDelta === null
      && item.judgeScoreReason === "at least one side is incomplete")).toBe(true);
    // Judge coverage incomplete while both task summaries remain complete.
    const partialJudge = judgedRun("candidate", [0.8, 0.8], { cases: ["one", "two"] });
    partialJudge.caseJudgeAssertions = { one: 1, two: 2 };
    partialJudge.trials[1]!.grade = {
      verdict: "fail",
      assertions: [judgeAssertion(0.4, { verdict: "fail", passed: false }), judgeAssertion(0, { skipped: true })],
    };
    const coverage = compareBenchmarkRuns(baseline, partialJudge);
    expect(coverage.comparable).toBe(true);
    expect(coverage.complete).toBe(true);
    expect(coverage.judgeScoreDelta).toBeNull();
    expect(coverage.judgeScoreReason).toBe("judge score coverage incomplete");
    expect(coverage.cases.find((item) => item.caseId === "two")).toMatchObject({
      judgeScoreDelta: null, judgeScoreReason: "judge score coverage incomplete", judgeScoreChange: "not_compared",
    });
    // A legacy record with no authoritative judge score produces a fixed reason, never zero.
    const plain = structuredClone(baseline);
    delete plain.caseJudgeAssertions;
    for (const item of plain.trials) item.grade = { verdict: "pass", assertions: [{ kind: "equals", passed: true }] };
    const legacyReason = compareBenchmarkRuns(baseline, plain);
    expect(legacyReason.judgeScoreDelta).toBeNull();
    expect(legacyReason.judgeScoreReason).toBe("legacy record has no authoritative judge score");
    // Per-case: a deterministic-only case on both sides has no judge assertions.
    const mixed = judgedRun("mixed-baseline", [0.8, 0.6], { cases: ["judged", "plain"] });
    mixed.caseJudgeAssertions = { judged: 1 };
    mixed.trials[1]!.grade = { verdict: "pass", assertions: [{ kind: "equals", passed: true }] };
    const mixedCandidate = judgedRun("mixed-candidate", [0.7, 0.6], { cases: ["judged", "plain"] });
    mixedCandidate.caseJudgeAssertions = { judged: 1 };
    mixedCandidate.trials[1]!.grade = { verdict: "pass", assertions: [{ kind: "equals", passed: true }] };
    const mixedComparison = compareBenchmarkRuns(mixed, mixedCandidate);
    expect(mixedComparison.comparable).toBe(true);
    expect(mixedComparison.judgeScoreDelta).toBeCloseTo(-0.1, 10);
    const plainCase = mixedComparison.cases.find((item) => item.caseId === "plain")!;
    expect(plainCase).toMatchObject({
      judgeScoreDelta: null, judgeScoreChange: "not_compared",
      judgeScoreReason: "one or both sides have no judge assertions",
    });
    // Legacy derived records that are complete still expose a comparable score.
    const legacy = judgedRun("legacy", [0.8, 0.8]);
    delete legacy.caseJudgeAssertions;
    delete baseline.caseJudgeAssertions;
    const legacyDelta = compareBenchmarkRuns(baseline, legacy);
    expect(legacyDelta.judgeScoreDelta).toBe(0);
  });

  it("renders per-case judge values, unknown reasons and escaping in comparison HTML", () => {
    const baseline = judgedRun("baseline", [0.8, 0.8]);
    const candidate = judgedRun("candidate", [0.8, 0.5]);
    candidate.trials[1]!.grade = {
      verdict: "fail",
      assertions: [
        judgeAssertion(0.4, { verdict: "fail", passed: false }),
        judgeAssertion(0, { skipped: true }),
      ],
    };
    candidate.caseJudgeAssertions = { one: 1, two: 2 };
    const comparison = compareBenchmarkRuns(baseline, candidate);
    const html = renderBenchmarkComparisonHtml(comparison);
    expect(html).toContain("Baseline judge");
    expect(html).toContain("Candidate judge");
    expect(html).toContain("Judge change");
    expect(html).toContain("Judge observation");
    expect(html).toContain("Unavailable (judge score coverage incomplete)");
    expect(html).toContain("observed 0.800");
    expect(html).toContain("Judge score");
    expect(html).toContain("unknown reasons:");
    expect(html).toContain("not a fresh paired experiment");
    // Hostile case IDs in per-case rows are escaped.
    const hostile = judgedRun("hostile", [0.8, 0.8], { cases: ["<img src=x>", "two"] });
    const hostileComparison = compareBenchmarkRuns(baseline, hostile);
    const hostileHtml = renderBenchmarkComparisonHtml(hostileComparison);
    expect(hostileHtml).not.toContain("<img");
    expect(hostileHtml).toContain("&lt;img src=x&gt;");
  });
});

describe("matrix candidate selection and comparison", () => {
  function matrix(id: string, overrides: Parameters<typeof matrixRunRecord>[0] = {}): BenchmarkRunRecord {
    const record = matrixRunRecord({
      candidates: [{ id: "alpha" }, { id: "beta" }],
      caseIds: ["one"], repetitions: 1,
      ...overrides,
    });
    return { ...record, id };
  }

  it("requires explicit candidate selection for multi-candidate sides and explains the flags", () => {
    const baseline = matrix("baseline");
    const candidate = matrix("candidate");
    expect(() => compareBenchmarkRuns(baseline, candidate))
      .toThrow("Baseline run contains multiple candidates (alpha, beta); select one with --baseline-candidate");
    expect(() => compareBenchmarkRuns(baseline, candidate, { baselineCandidate: "alpha" }))
      .toThrow("Candidate run contains multiple candidates (alpha, beta); select one with --candidate");
    expect(() => compareBenchmarkRuns(baseline, candidate, { baselineCandidate: "ghost", candidateCandidate: "alpha" }))
      .toThrow('Baseline run has no candidate "ghost"; available candidates: alpha, beta');
    expect(() => compareBenchmarkRuns(baseline, candidate, { baselineCandidate: "alpha", candidateCandidate: "ghost" }))
      .toThrow('Candidate run has no candidate "ghost"; available candidates: alpha, beta');
    const single = run("single");
    expect(() => compareBenchmarkRuns(single, single, { baselineCandidate: "alpha" })).toThrow("Baseline run has no candidates");
    expect(() => compareBenchmarkRuns(single, single, { candidateCandidate: "alpha" })).toThrow("Candidate run has no candidates");
    // A one-candidate matrix auto-selects; a candidate flag is still rejected on the other side.
    const one = matrix("one", { candidates: [{ id: "only" }] });
    expect(() => compareBenchmarkRuns(single, one, { baselineCandidate: "x" })).toThrow("Baseline run has no candidates");
    expect(() => compareBenchmarkRuns(one, single, { candidateCandidate: "x" })).toThrow("Candidate run has no candidates");
  });

  it("auto-selects a one-candidate matrix, labels same/cross/mixed candidate alignment and enforces cross-role opt-in", () => {
    const one = matrix("one", { candidates: [{ id: "only" }] });
    const same = compareBenchmarkRuns(one, one);
    expect(same.comparable).toBe(true);
    expect(same.condition).toMatchObject({
      candidateAlignment: "same-candidate",
      baselineCandidateId: "only",
      candidateCandidateId: "only",
      crossRole: false,
      samePrimaryRole: true,
    });
    expect(same.baseline.candidateId).toBe("only");
    expect(same.candidate.candidateId).toBe("only");
    expect(same.baseline.primaryRoleId).toBe("role-only");
    // Different selected candidate ids are an explicit cross-candidate comparison.
    const other = matrix("other", { candidates: [{ id: "other" }] });
    const cross = compareBenchmarkRuns(one, other, { allowCrossRole: true });
    expect(cross.comparable).toBe(true);
    expect(cross.condition).toMatchObject({
      candidateAlignment: "cross-candidate",
      baselineCandidateId: "only",
      candidateCandidateId: "other",
      crossRole: true,
      allowCrossRole: true,
    });
    expect(cross.warnings.join(" ")).toContain(
      "The selected candidates differ (baseline candidate only vs candidate other); the comparison describes different configured candidates.",
    );
    expect(cross.successRateDelta).toBe(0);
    // Without the cross-role flag the differing primary roles still block the pair.
    const denied = compareBenchmarkRuns(one, other);
    expect(denied.comparable).toBe(false);
    expect(denied.compatibility.reasons).toContain("Primary roles differ.");
    expect(denied.condition.candidateAlignment).toBe("cross-candidate");
    // A matrix side compared to a single-target record is a mixed alignment.
    const single = runRecord(one.trials, {
      id: "single", caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      roles: [role("role-only", roleDigestFor("role-only"))],
      primaryRoleId: "role-only",
    });
    single.trials = [structuredClone(one.trials[0]!)];
    delete single.trials[0]!.candidateId;
    const mixed = compareBenchmarkRuns(one, single, { allowCrossRole: true });
    expect(mixed.comparable).toBe(true);
    expect(mixed.condition).toMatchObject({
      candidateAlignment: "mixed",
      baselineCandidateId: "only",
      crossRole: false,
      samePrimaryRole: true,
    });
    expect(mixed.condition.candidateCandidateId).toBeUndefined();
    // A multi-candidate side selects exactly the requested candidate summary.
    const multi = matrix("multi");
    const selected = compareBenchmarkRuns(multi, multi, { baselineCandidate: "alpha", candidateCandidate: "alpha" });
    expect(selected.comparable).toBe(true);
    expect(selected.baseline.summary.candidates).toBeUndefined();
    expect(selected.baseline.summary.plannedTrials).toBe(1);
    expect(selected.baseline.roleDigest).toBe(matrixCandidateRecord({ id: "alpha" }).roleDigest);
    // The candidate selection must differ per side without crossRole only when primary roles differ.
    const crossCandidate = compareBenchmarkRuns(multi, multi, { baselineCandidate: "alpha", candidateCandidate: "beta" });
    expect(crossCandidate.comparable).toBe(false);
    expect(crossCandidate.condition.candidateAlignment).toBe("cross-candidate");
    expect(crossCandidate.compatibility.reasons).toContain("Primary roles differ.");
  });

  it("treats a selected candidate as complete even when another candidate made the run incomplete", () => {
    const run = matrix("run", {
      status: "incomplete",
      trial: (value, context) => {
        if (context.candidate.id === "beta") {
          value.result = { ...value.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
          value.grade = { verdict: "unscored", assertions: [] };
        }
      },
    });
    const comparison = compareBenchmarkRuns(run, run, { baselineCandidate: "alpha", candidateCandidate: "alpha" });
    expect(comparison.comparable).toBe(true);
    expect(comparison.complete).toBe(true);
    expect(comparison.successRateDelta).toBe(0);
    expect(comparison.baseline.status).toBe("incomplete");
    expect(comparison.baseline.summary.successRate).toBe(1);
    const beta = compareBenchmarkRuns(run, run, { baselineCandidate: "beta", candidateCandidate: "beta" });
    expect(beta.comparable).toBe(true);
    expect(beta.complete).toBe(false);
    expect(beta.successRateDelta).toBeNull();
    expect(beta.baseline.summary.successRate).toBeNull();
    expect(beta.baseline.summary.judgeScore.score).toBeNull();
  });

  it("aligns matrix runs by exact candidate id, reports unaligned ids and refuses single/matrix pairs", () => {
    const baseline = matrix("baseline");
    const candidate = matrix("candidate", {
      trial: (value, context) => {
        if (context.candidate.id === "beta") {
          value.grade = { verdict: "fail", assertions: [{ kind: "equals", passed: false }] };
        }
      },
    });
    const aligned = compareBenchmarkMatrixRuns(baseline, candidate);
    expect(aligned).toMatchObject({
      schemaVersion: 2, mode: "historical-matrix", comparable: true, complete: true,
      compatibility: { status: "comparable", reasons: [] },
      unaligned: { baselineOnly: [], candidateOnly: [] },
    });
    expect(aligned.comparisons.map((item) => item.condition.candidateCandidateId)).toEqual(["alpha", "beta"]);
    expect(aligned.comparisons.map((item) => item.successRateDelta)).toEqual([0, -1]);
    expect(aligned.baseline.candidates.map((item) => item.candidateId)).toEqual(["alpha", "beta"]);
    expect(aligned.candidate.recordDigest).toBe(benchmarkRecordDigest(candidate));
    // Unaligned candidate ids are reported, never paired by position or role.
    const partial = matrix("partial", { candidates: [{ id: "alpha" }, { id: "gamma" }] });
    const unaligned = compareBenchmarkMatrixRuns(baseline, partial);
    expect(unaligned.unaligned).toEqual({ baselineOnly: ["beta"], candidateOnly: ["gamma"] });
    expect(unaligned.comparable).toBe(false);
    expect(unaligned.compatibility.status).toBe("incompatible");
    expect(unaligned.compatibility.reasons).toContain("Candidate sets differ.");
    expect(unaligned.comparisons).toHaveLength(1);
    expect(unaligned.comparisons[0]!.condition.candidateCandidateId).toBe("alpha");
    expect(unaligned.warnings.join(" ")).toContain("not compared");
    // Disjoint candidate sets have no comparison at all.
    const disjoint = matrix("disjoint", { candidates: [{ id: "gamma" }, { id: "delta" }] });
    const none = compareBenchmarkMatrixRuns(baseline, disjoint);
    expect(none.comparisons).toEqual([]);
    expect(none.comparable).toBe(false);
    expect(none.complete).toBe(false);
    expect(none.unaligned).toEqual({ baselineOnly: ["alpha", "beta"], candidateOnly: ["delta", "gamma"] });
    // Single-target vs matrix is incompatible and names the unaligned matrix candidates.
    const single = run("single");
    const mixed = compareBenchmarkMatrixRuns(single, baseline);
    expect(mixed.comparisons).toEqual([]);
    expect(mixed.comparable).toBe(false);
    expect(mixed.complete).toBe(false);
    expect(mixed.unaligned).toEqual({ baselineOnly: [], candidateOnly: ["alpha", "beta"] });
    expect(mixed.compatibility).toEqual({
      status: "incompatible",
      reasons: ["Candidate sets cannot be aligned: one run is single-target and the other is a matrix."],
    });
    const reverse = compareBenchmarkMatrixRuns(baseline, single);
    expect(reverse.unaligned).toEqual({ baselineOnly: ["alpha", "beta"], candidateOnly: [] });
  });

  it("keeps cross-role opt-in explicit for matrix pairs and forwards it to both single-target and matrix records", () => {
    const baseline = matrix("baseline");
    // Build a valid cross-role pair by changing the matrix fixture's role identities.
    const roleMap = new Map<string, string>([["alpha", "other-alpha"], ["beta", "other-beta"]]);
    const candidateRecord = matrixRunRecord({
      candidates: [{ id: "alpha", primaryRoleId: "other-alpha" }, { id: "beta", primaryRoleId: "other-beta" }],
      caseIds: ["one"], repetitions: 1,
    });
    const crossRoleMatrix = { ...candidateRecord, id: "cross-role" };
    const denied = compareBenchmarkMatrixRuns(baseline, crossRoleMatrix);
    expect(denied.comparable).toBe(false);
    expect(denied.compatibility.status).toBe("incompatible");
    expect(denied.compatibility.reasons).toContain("Primary roles differ.");
    expect(denied.comparisons.every((item) => !item.comparable && item.compatibility.reasons.includes("Primary roles differ."))).toBe(true);
    const allowed = compareBenchmarkMatrixRuns(baseline, crossRoleMatrix, { allowCrossRole: true });
    expect(allowed.comparable).toBe(true);
    expect(allowed.complete).toBe(true);
    expect(allowed.compatibility).toEqual({ status: "comparable", reasons: [] });
    expect(allowed.comparisons.every((item) => item.comparable && item.crossRole && item.condition.allowCrossRole)).toBe(true);
    // Single-target pairs pass the same option through.
    const singleBaseline = judgedRun("single-baseline", [0.8, 0.6], { roleId: "example-role" });
    const singleCandidate = judgedRun("single-candidate", [0.9, 0.7], { roleId: "other-role" });
    const singleDenied = compareBenchmarkMatrixRuns(singleBaseline, singleCandidate);
    expect(singleDenied.comparable).toBe(false);
    expect(singleDenied.comparisons[0]!.compatibility.reasons).toContain("Primary roles differ.");
    const singleAllowed = compareBenchmarkMatrixRuns(singleBaseline, singleCandidate, { allowCrossRole: true });
    expect(singleAllowed.comparable).toBe(true);
    expect(singleAllowed.complete).toBe(true);
    expect(singleAllowed.comparisons[0]!.crossRole).toBe(true);
    expect(singleAllowed.baseline.singleTarget).toBe(true);
    expect(singleAllowed.comparisons[0]!.condition.allowCrossRole).toBe(true);
  });

  it("compares candidates within one run descriptively with per-case pass rate and judge delta reasons", () => {
    const matrixRecord = matrixRunRecord({
      candidates: [{ id: "alpha" }, { id: "beta" }],
      caseIds: ["one", "two"], repetitions: 1,
      judge: judgeConfig, caseJudgeAssertions: { one: 1 },
      trial: (value, context) => {
        if (context.caseId === "one") {
          const alpha = context.candidate.id === "alpha";
          value.grade = {
            verdict: alpha ? "pass" : "fail",
            assertions: [judgeAssertion(alpha ? 0.9 : 0.4, alpha
              ? { verdict: "pass", passed: true }
              : { verdict: "fail", passed: false })],
          };
        }
      },
    });
    const comparison = compareBenchmarkCandidates(matrixRecord, "alpha", "beta");
    expect(comparison).toMatchObject({
      schemaVersion: 2, mode: "candidate", runId: "matrix-run",
      baselineCandidateId: "alpha", candidateCandidateId: "beta",
      crossRole: true,
      baselinePrimaryRoleId: "role-alpha", candidatePrimaryRoleId: "role-beta",
      successRateDelta: -0.5,
    });
    expect(comparison.judgeScoreDelta).toBeCloseTo(-0.5, 10);
    expect(comparison.baseline.successRate).toBe(1);
    expect(comparison.candidate.successRate).toBe(0.5);
    expect(comparison.cases.map((item) => [item.caseId, item.successRateDelta, item.judgeScoreDelta, item.judgeScoreChange])).toEqual([
      ["one", -1, expect.closeTo(-0.5, 10), "regressed"],
      ["two", 0, null, "not_compared"],
    ]);
    expect(comparison.cases[1]!.judgeScoreReason).toBe("one or both sides have no judge assertions");
    expect(comparison.warnings.join(" ")).toContain("Candidate comparisons are descriptive observations");
    expect(comparison.warnings.join(" ")).toContain("not a fresh paired experiment");
    expect(comparison.warnings.join(" ")).toContain("Cross-role candidate comparison");
    expect(comparison.warnings.join(" ")).toContain("a significance test");
    expect(comparison).not.toHaveProperty("pValue");
    expect(comparison).not.toHaveProperty("confidenceInterval");
    expect(comparison).not.toHaveProperty("significant");
    // Argument order reverses the sign of the deltas.
    const reverse = compareBenchmarkCandidates(matrixRecord, "beta", "alpha");
    expect(reverse.successRateDelta).toBe(0.5);
    expect(reverse.judgeScoreDelta).toBeCloseTo(0.5, 10);
    // Invalid, unknown and single-target runs throw clear errors.
    expect(() => compareBenchmarkCandidates(matrixRecord, "alpha", "alpha")).toThrow("requires two different candidates");
    expect(() => compareBenchmarkCandidates(matrixRecord, "alpha", "ghost"))
      .toThrow('Benchmark run has no candidate "ghost"; available candidates: alpha, beta');
    expect(() => compareBenchmarkCandidates(run("single"), "alpha", "beta")).toThrow("Benchmark run has no candidates");
    // Incomplete candidates keep observed case rates but refuse overall and judge deltas.
    const incomplete = matrixRunRecord({
      candidates: [{ id: "alpha" }, { id: "beta" }],
      caseIds: ["one"], repetitions: 1, status: "incomplete",
      trial: (value, context) => {
        if (context.candidate.id === "beta") {
          value.result = { ...value.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
          value.grade = { verdict: "unscored", assertions: [] };
        }
      },
    });
    const partial = compareBenchmarkCandidates(incomplete, "alpha", "beta");
    expect(partial.successRateDelta).toBeNull();
    expect(partial.judgeScoreDelta).toBeNull();
    expect(partial.judgeScoreReason).toBe("at least one side is incomplete");
    expect(partial.baseline.successRate).toBe(1);
    expect(partial.candidate.successRate).toBeNull();
    expect(partial.cases[0]).toMatchObject({
      successRateDelta: null, change: "not_compared",
      judgeScoreDelta: null, judgeScoreReason: "at least one side is incomplete",
    });
    // Detailed candidate conditions are warned about, not presented as one controlled condition.
    const conditions = matrixRunRecord({
      candidates: [
        { id: "alpha", teammates: ["reviewer"], provider: "provider-a", model: "model-a", targetPreset: { id: "focused", source: "suite", digest: "f".repeat(64) } },
        { id: "beta", provider: "provider-b", model: "model-b" },
      ],
      caseIds: ["one"], repetitions: 1,
    });
    const conditionWarnings = compareBenchmarkCandidates(conditions, "alpha", "beta").warnings.join(" ");
    expect(conditionWarnings).toContain("Candidate provider or model routes differ");
    expect(conditionWarnings).toContain("Candidate target presets differ");
    expect(conditionWarnings).toContain("Candidate teammate role sets differ");
    expect(conditionWarnings).toContain("across declared candidate conditions");
  });

  it("digests matrix records independently of trial order and candidate trial ordering", () => {
    const run = matrixRunRecord({ caseIds: ["one", "two"], repetitions: 2 });
    const shuffled = structuredClone(run);
    shuffled.trials.reverse();
    expect(benchmarkRecordDigest(shuffled)).toBe(benchmarkRecordDigest(run));
    const other = matrixRunRecord({ caseIds: ["one", "two"], repetitions: 2, candidates: [{ id: "alpha" }, { id: "gamma" }] });
    expect(benchmarkRecordDigest(other)).not.toBe(benchmarkRecordDigest(run));
  });
});
