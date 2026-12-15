import { describe, expect, it } from "vitest";
import { compositeRoleDigest } from "../../src/benchmark/digest.ts";
import { createBenchmarkInteractionResponder, foldInteractionScript } from "../../src/benchmark/interaction.ts";
import { parseBenchmarkRunRecord, renderBenchmarkHtml, summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkInteractionAsk, BenchmarkRunRecord, BenchmarkTrial } from "../../src/benchmark/types.ts";
import { completedResult, observations, role, runRecord, trial, withRoles } from "./fixtures/records.ts";
import { presetActivation } from "./fixtures/presets.ts";

function record(trials: BenchmarkTrial[], overrides: Partial<BenchmarkRunRecord> = {}): BenchmarkRunRecord {
  return runRecord(trials, overrides);
}

describe("benchmark reports", () => {
  it("computes success across the complete case plan", () => {
    const summary = summarizeBenchmarkRun(record([trial("one", 1, true), trial("one", 2, true), trial("two", 1, true), trial("two", 2, false)]));
    expect(summary.successRate).toBe(0.75);
    expect(summary.coverage).toBe(1);
    expect(summary.cases.map((item) => item.successRate)).toEqual([1, 0.5]);
    expect(summary.validTrials).toBe(4);
    expect(summary.missingTrials).toBe(0);
  });

  it("uses equal case weighting for observations and refuses an overall score with missing trials", () => {
    const summary = summarizeBenchmarkRun(record([trial("one", 1, true), trial("one", 2, true), trial("two", 1, false)], { status: "incomplete" }));
    expect(summary.observedCaseSuccessRate).toBe(0.5);
    expect(summary.successRate).toBeNull();
    expect(summary.coverage).toBe(0.75);
    expect(summary.missingTrials).toBe(1);
  });

  it("shows entirely missing cases and does not turn infrastructure errors into semantic failures", () => {
    const broken = trial("one", 1, true);
    broken.result = { ...broken.result, status: "infra_error", turns: [], output: "", stopReason: "not_started", terminationConfirmed: true };
    broken.grade = { verdict: "unscored", assertions: [] };
    const summary = summarizeBenchmarkRun(record([broken], { status: "incomplete" }));
    expect(summary.cases[1]).toMatchObject({ caseId: "two", plannedTrials: 2, trials: 0, successRate: null });
    expect(summary.unscoredTrials).toBe(1);
    expect(summary.failedTrials).toBe(0);
    expect(summary.validTrials).toBe(0);
    expect(summary.successRate).toBeNull();
    expect(summary.observedCaseSuccessRate).toBeNull();
    expect(summary.statuses.infra_error).toBe(1);
  });

  it("counts task timeout as failure and ignores an inconsistent pass grade", () => {
    const timedOut = trial("one", 1, true);
    timedOut.result = { ...timedOut.result, status: "task_timeout", stopReason: "turn_failed" };
    const summary = summarizeBenchmarkRun(record([timedOut], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 }));
    expect(summary.failedTrials).toBe(1);
    expect(summary.successRate).toBe(0);
  });

  it("counts task failure as zero and shows the effective runtime versions", () => {
    const failed = trial("one", 0, true);
    failed.result = { ...failed.result, status: "task_failure", stopReason: "turn_failed", runtime: { dshVersion: "0.2.1-example", roleboxVersion: "2.0.0" } };
    failed.grade = { verdict: "fail", assertions: [] };
    const run = record([failed], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 });
    const summary = summarizeBenchmarkRun(run);
    expect(summary.successRate).toBe(0);
    expect(summary.statuses.task_failure).toBe(1);
    expect(renderBenchmarkHtml(run)).toContain("Runtime: dsh 0.2.1-example; rolebox 2.0.0");
  });

  it("keeps missing usage unknown and labels partial totals", () => {
    const known = trial("one", 1, true);
    known.result = { ...known.result, usage: { source: "host", inputTokens: 12, outputTokens: 0, costUsd: null } };
    const summary = summarizeBenchmarkRun(record([known, trial("one", 2, false)], { status: "incomplete" }));
    expect(summary.usage.inputTokens).toEqual({ observed: 12, knownTrials: 1, unknownTrials: 3, complete: false });
    expect(summary.usage.outputTokens.observed).toBe(0);
    expect(summary.usage.costUsd).toEqual({ observed: null, knownTrials: 0, unknownTrials: 4, complete: false });
    expect(renderBenchmarkHtml(record([known], { status: "incomplete" }))).toContain("12 observed (partial)");
  });

  it("does not claim zero usage from a run with no observations", () => {
    const summary = summarizeBenchmarkRun(record([], { status: "running" }));
    expect(summary.usage.inputTokens.observed).toBeNull();
    expect(summary.usage.costUsd.observed).toBeNull();
    expect(summary.usage.costUsd.complete).toBe(false);
  });

  it("separates judge usage from execution usage and keeps it out of compare-sized totals", () => {
    const judged = trial("one", 0, true);
    judged.result = completedResult({ output: "expected" });
    judged.grade = {
      verdict: "pass",
      assertions: [{
        kind: "llm_judge", passed: true,
        judge: { verdict: "pass", score: 0.9, reason: "Good.", evidence: [], usage: { inputTokens: 30, outputTokens: 10, costUsd: null, source: "host" }, outputDigest: "e".repeat(64), inputTruncated: false },
      }],
    };
    const run = record([judged], { caseIds: ["one"], repetitions: 1, plannedTrials: 1, judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 } });
    const summary = summarizeBenchmarkRun(run);
    expect(summary.usage.inputTokens.observed).toBeNull();
    expect(summary.judgeUsage.inputTokens).toEqual({ observed: 30, knownTrials: 1, unknownTrials: 0, complete: true });
    expect(summary.judgeUsage.outputTokens.observed).toBe(10);
    expect(summary.judgeUsage.costUsd).toEqual({ observed: null, knownTrials: 0, unknownTrials: 1, complete: false });
  });

  it("escapes titles, case IDs, outputs, turns and diagnostics in standalone HTML", () => {
    const hostile = trial("<script>alert(1)</script>", 1, false);
    hostile.result = {
      ...hostile.result,
      output: '<img src=x onerror="alert(2)"> & text',
      turns: [
        { index: 0, output: "first <b>turn</b>", chars: 17, truncated: false },
        { index: 1, output: '<img src=x onerror="alert(2)"> & text', chars: 37, truncated: false },
      ],
      diagnostic: "</pre><script>alert('3')</script>",
    };
    const html = renderBenchmarkHtml(record([hostile], { suiteId: "<unsafe>", caseIds: [hostile.caseId], repetitions: 1, plannedTrials: 1 }));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;unsafe&gt;");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(2)&quot;&gt; &amp; text");
    expect(html).toContain("first &lt;b&gt;turn&lt;/b&gt;");
    expect(html).toContain("Content-Security-Policy");
  });

  it("renders roles, driven turns, observations and judge evidence", () => {
    const judged = trial("one", 0, true);
    judged.result = completedResult({
      turns: [
        { index: 0, output: "turn one", chars: 8, truncated: false },
        { index: 1, output: "turn two", chars: 8, truncated: false },
      ],
      observations: observations({
        tools: { total: 2, errors: 1, byName: { read: 2 } },
        graphs: [{ id: "g1", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n1", status: "settled", outcome: "done" }] }],
        loops: [{ phase: "complete", agent: "fixture", total: 2, current: 2, rounds: 2, failed: false }],
        functions: { active: ["checkpoint"], sessions: 1, states: { checkpoint: { phase: "active", turn: 1, evidence: ["CHECKPOINT_ACTIVE"], tools: ["read"] } } },
        hooks: { "record-tool": { roleId: "example-role", events: ["tool.execute.after"], invocations: 1, failures: 0 } },
        skills: { loaded: ["fixture-note"] },
      }),
    });
    judged.grade = {
      verdict: "pass",
      assertions: [
        { kind: "observed", passed: true, observed: { selector: "loops[0].phase", actual: "complete", truncated: false } },
        { kind: "llm_judge", passed: true, judge: { verdict: "pass", score: 0.8, reason: "Matches.", evidence: ["quote"], usage: { inputTokens: 12, outputTokens: 6, costUsd: null, source: "host" }, outputDigest: "f".repeat(64), inputTruncated: true } },
      ],
    };
    const roles = [role("example-role", "1".repeat(64)), role("reviewer", "2".repeat(64))];
    const run = withRoles(record([judged], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 },
      suiteDigest: "a".repeat(64),
    }), roles, "example-role");
    const html = renderBenchmarkHtml(run);
    expect(html).toContain("Primary role");
    expect(html).toContain("reviewer");
    expect(html).toContain("Turn 1");
    expect(html).toContain("turn two");
    expect(html).toContain("Graphs");
    expect(html).toContain("n1=settled(done)");
    expect(html).toContain("rounds 2/2");
    expect(html).toContain("checkpoint");
    expect(html).toContain("record-tool");
    expect(html).toContain("Observed <code>loops[0].phase</code>");
    expect(html).toContain("Judge: pass; score 0.800; input truncated");
    expect(html).toContain("Judge usage: 12 input / 6 output tokens");
  });
});

describe("benchmark result validation", () => {
  function validRecord(): BenchmarkRunRecord {
    return record([trial("one", 0, true)], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      suiteDigest: "a".repeat(64),
    });
  }

  it("accepts a complete v2 result and partially observed interrupted records", () => {
    expect(parseBenchmarkRunRecord(validRecord())).toEqual(validRecord());
    const interrupted = { ...validRecord(), status: "incomplete" as const, trials: [], completedAt: undefined };
    delete interrupted.completedAt;
    expect(parseBenchmarkRunRecord(interrupted).status).toBe("incomplete");
    const failed = validRecord();
    failed.trials[0]!.result = { ...failed.trials[0]!.result, status: "task_failure", stopReason: "turn_failed", runtime: { dshVersion: "0.2.1-example", roleboxVersion: "2.0.0" } };
    failed.trials[0]!.grade = { verdict: "fail", assertions: [] };
    expect(parseBenchmarkRunRecord(failed).trials[0]!.result.runtime).toEqual(failed.trials[0]!.result.runtime);
  });

  it("rejects v1 records with an actionable migration message", () => {
    expect(() => parseBenchmarkRunRecord({ ...validRecord(), schemaVersion: 1 })).toThrow("schema v1");
    expect(() => parseBenchmarkRunRecord({ ...validRecord(), schemaVersion: 1 })).toThrow("re-run under v2");
    expect(() => parseBenchmarkRunRecord({ ...validRecord(), schemaVersion: 3 })).toThrow("Invalid or unsupported");
  });

  it("rejects invalid measured quantities", () => {
    const corrupt = validRecord();
    corrupt.trials[0]!.result.usage.costUsd = -1;
    expect(() => parseBenchmarkRunRecord(corrupt)).toThrow("schema");
    corrupt.trials[0]!.result.usage.costUsd = 0;
    expect(() => parseBenchmarkRunRecord(corrupt)).toThrow("usage provenance");
  });

  it("validates role identity, uniqueness, ordering and the composite digest", () => {
    const unsorted = validRecord();
    unsorted.roles = [role("zeta", "1".repeat(64)), role("alpha", "2".repeat(64))];
    unsorted.roleDigest = compositeRoleDigest(unsorted.roles);
    expect(() => parseBenchmarkRunRecord(unsorted)).toThrow("sorted");

    const duplicate = validRecord();
    duplicate.roles = [role("alpha", "1".repeat(64)), role("alpha", "2".repeat(64))];
    duplicate.roleDigest = compositeRoleDigest(duplicate.roles);
    expect(() => parseBenchmarkRunRecord(duplicate)).toThrow("duplicate role ids");

    const mismatch = validRecord();
    mismatch.roleDigest = "0".repeat(64);
    expect(() => parseBenchmarkRunRecord(mismatch)).toThrow("role digest");

    const missingPrimary = validRecord();
    missingPrimary.roles = [role("other", "1".repeat(64))];
    missingPrimary.roleDigest = compositeRoleDigest(missingPrimary.roles);
    missingPrimary.primaryRoleId = "absent";
    expect(() => parseBenchmarkRunRecord(missingPrimary)).toThrow("primary role");
  });

  it("rejects duplicate, out-of-range or unplanned trial identities", () => {
    const duplicate = validRecord();
    duplicate.trials.push({ ...duplicate.trials[0]!, id: "another" });
    expect(() => parseBenchmarkRunRecord(duplicate)).toThrow("duplicate or unplanned");
    const range = validRecord();
    range.trials[0]!.repetition = 1;
    expect(() => parseBenchmarkRunRecord(range)).toThrow("duplicate or unplanned");
    const unplanned = validRecord();
    unplanned.trials[0]!.caseId = "other";
    expect(() => parseBenchmarkRunRecord(unplanned)).toThrow("duplicate or unplanned");
    expect(() => parseBenchmarkRunRecord({ ...validRecord(), plannedTrials: 2 })).toThrow("inconsistent trial plan");
  });

  it("rejects contradictory grades and false completion claims", () => {
    const changed = validRecord();
    changed.trials[0]!.grade.assertions[0]!.passed = false;
    expect(() => parseBenchmarkRunRecord(changed)).toThrow("pass verdict requires every assertion");
    const infra = validRecord();
    infra.trials[0]!.result = { ...infra.trials[0]!.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
    expect(() => parseBenchmarkRunRecord(infra)).toThrow("inconsistent with execution status");
    expect(() => parseBenchmarkRunRecord({ ...validRecord(), trials: [] })).toThrow("claims completion");
    const unconfirmed = validRecord();
    unconfirmed.trials[0]!.result = { ...unconfirmed.trials[0]!.result, status: "task_timeout", stopReason: "turn_failed", terminationConfirmed: false };
    unconfirmed.trials[0]!.grade = { verdict: "fail", assertions: [] };
    expect(() => parseBenchmarkRunRecord(unconfirmed)).toThrow("claims completion");
    const missingActivation = validRecord();
    delete missingActivation.trials[0]!.result.activation;
    expect(() => parseBenchmarkRunRecord(missingActivation)).toThrow("without activation evidence");
  });

  it("validates driven turn evidence and activation identity", () => {
    const mismatch = validRecord();
    mismatch.trials[0]!.result = { ...mismatch.trials[0]!.result, output: "other", turns: [{ index: 0, output: "expected", chars: 8, truncated: false }] };
    expect(() => parseBenchmarkRunRecord(mismatch)).toThrow("final driven turn");

    const gap = validRecord();
    gap.trials[0]!.result = { ...gap.trials[0]!.result, turns: [{ index: 1, output: "expected", chars: 8, truncated: false }] };
    expect(() => parseBenchmarkRunRecord(gap)).toThrow("turn evidence is inconsistent");

    const chars = validRecord();
    chars.trials[0]!.result = { ...chars.trials[0]!.result, turns: [{ index: 0, output: "expected", chars: 1, truncated: false }] };
    expect(() => parseBenchmarkRunRecord(chars)).toThrow("turn evidence is inconsistent");

    const wrongRole = validRecord();
    wrongRole.trials[0]!.result = { ...wrongRole.trials[0]!.result, activation: { ...wrongRole.trials[0]!.result.activation!, roleId: "other" } };
    expect(() => parseBenchmarkRunRecord(wrongRole)).toThrow("primary role");

    const emptyTurns = validRecord();
    emptyTurns.trials[0]!.result = { ...emptyTurns.trials[0]!.result, turns: [], output: "" };
    expect(() => parseBenchmarkRunRecord(emptyTurns)).toThrow("at least one driven turn");

    const badStop = validRecord();
    badStop.trials[0]!.result = { ...badStop.trials[0]!.result, stopReason: "stop_when" };
    expect(parseBenchmarkRunRecord(badStop).trials[0]!.result.stopReason).toBe("stop_when");

    const failedNoTurn = validRecord();
    failedNoTurn.status = "incomplete";
    failedNoTurn.trials[0]!.result = { ...failedNoTurn.trials[0]!.result, status: "task_failure", turns: [], output: "" };
    failedNoTurn.trials[0]!.grade = { verdict: "fail", assertions: [] };
    expect(() => parseBenchmarkRunRecord(failedNoTurn)).toThrow("not_started");
  });

  it("reports semantic evidence failures at their owning validation stage", () => {
    const validRecord = (): BenchmarkRunRecord => record([trial("one", 0, true)], { caseIds: ["one"], repetitions: 1, plannedTrials: 1, suiteDigest: "a".repeat(64) });

    const misplaced = validRecord();
    Object.assign(misplaced.trials[0]!.grade.assertions[0]!, { path: "result.txt" });
    expect(() => parseBenchmarkRunRecord(misplaced)).toThrow("unexpected path");

    const workspaceMissing = validRecord();
    workspaceMissing.trials[0]!.grade.assertions = [{ kind: "file_exists", path: "result.txt", passed: true }];
    expect(() => parseBenchmarkRunRecord(workspaceMissing)).toThrow("require captured workspace evidence");

    const noCompletionTime = validRecord();
    delete noCompletionTime.completedAt;
    expect(() => parseBenchmarkRunRecord(noCompletionTime)).toThrow("claims completion");

    const duplicatePlan = validRecord();
    duplicatePlan.caseIds = ["one", "one"];
    duplicatePlan.plannedTrials = 2;
    expect(() => parseBenchmarkRunRecord(duplicatePlan)).toThrow("inconsistent trial plan");
  });

  it("enforces observed, skipped and judge evidence ownership", () => {
    // A skipped judge assertion is evidence-free and does not require a judge
    // configuration, because no judge call produced a verdict.
    const skipped = validRecord();
    skipped.trials[0]!.grade = { verdict: "fail", assertions: [{ kind: "llm_judge", passed: false, skipped: true }] };
    expect(parseBenchmarkRunRecord(skipped).trials[0]!.grade.assertions[0]!.skipped).toBe(true);

    const skippedEquals = validRecord();
    skippedEquals.trials[0]!.grade = { verdict: "fail", assertions: [{ kind: "equals", passed: false, skipped: true }] };
    expect(() => parseBenchmarkRunRecord(skippedEquals)).toThrow("skipped evidence");

    const skippedOnPass = validRecord();
    skippedOnPass.trials[0]!.grade = { verdict: "pass", assertions: [{ kind: "llm_judge", passed: true, skipped: true }] };
    skippedOnPass.judge = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };
    expect(() => parseBenchmarkRunRecord(skippedOnPass)).toThrow("skipped evidence");

    const misplacedJudge = validRecord();
    misplacedJudge.judge = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };
    misplacedJudge.trials[0]!.grade = { verdict: "fail", assertions: [{ kind: "equals", passed: false, judge: { verdict: "pass", score: 1, reason: "x", evidence: [], outputDigest: "e".repeat(64), inputTruncated: false } }] };
    expect(() => parseBenchmarkRunRecord(misplacedJudge)).toThrow("judge evidence");

    const judgeWithoutConfig = validRecord();
    judgeWithoutConfig.trials[0]!.grade = { verdict: "pass", assertions: [{ kind: "llm_judge", passed: true, judge: { verdict: "pass", score: 1, reason: "x", evidence: [], outputDigest: "e".repeat(64), inputTruncated: false } }] };
    expect(() => parseBenchmarkRunRecord(judgeWithoutConfig)).toThrow("requires a judge configuration");

    const observedWithoutEvidence = validRecord();
    observedWithoutEvidence.trials[0]!.grade = { verdict: "pass", assertions: [{ kind: "observed", passed: true, observed: { selector: "turns.count", actual: 1, truncated: false } }] };
    expect(() => parseBenchmarkRunRecord(observedWithoutEvidence)).toThrow("requires observations");

    const misplacedObserved = validRecord();
    misplacedObserved.trials[0]!.grade = { verdict: "pass", assertions: [{ kind: "equals", passed: true, observed: { selector: "turns.count", actual: 1, truncated: false } }] };
    expect(() => parseBenchmarkRunRecord(misplacedObserved)).toThrow("observed kind");
  });

  it("validates observation cross-checks and bounds", () => {
    const withObservations = (value: ReturnType<typeof observations>): BenchmarkRunRecord => {
      const run = validRecord();
      run.trials[0]!.result = { ...run.trials[0]!.result, observations: value };
      return run;
    };

    expect(parseBenchmarkRunRecord(withObservations(observations())).trials[0]!.result.observations).toBeDefined();

    const inconsistentTeam = observations({
      team: { reported: false, teams: 1, members: 2, peerSessions: 1, events: 1, peerMessages: 1, turns: 1, deliveries: 0, errors: 0 },
    });
    expect(() => parseBenchmarkRunRecord(withObservations(inconsistentTeam))).toThrow("team observations");

    const missingState = observations({ functions: { active: ["checkpoint"], sessions: 1, states: {} } });
    expect(() => parseBenchmarkRunRecord(withObservations(missingState))).toThrow("without state");

    const unknownRole = observations({ hooks: { "record-tool": { roleId: "ghost", events: ["event"], invocations: 1, failures: 0 } } });
    expect(() => parseBenchmarkRunRecord(withObservations(unknownRole))).toThrow("unknown role");

    const tooManyGraphs = observations({
      graphs: Array.from({ length: 33 }, (_, index) => ({ id: `g${index}`, phase: "complete", attempts: 0, loops: 0, nodes: [] })),
    });
    expect(() => parseBenchmarkRunRecord(withObservations(tooManyGraphs))).toThrow("schema");
  });
});

describe("benchmark workspace result evidence", () => {
  function workspaceRecord(): BenchmarkRunRecord {
    const value = trial("repair", 0, true);
    value.workspace = {
      fixtureDigest: "d".repeat(64), resultDigest: "e".repeat(64), artifactDirectory: `artifacts/${value.id}/workspace`,
      changes: [
        { path: "src/sum.mjs", kind: "modified", beforeDigest: "1".repeat(64), afterDigest: "2".repeat(64),
          beforeText: "export const sum = () => -1;", afterText: "export const sum = () => 0;",
          beforeExecutable: false, afterExecutable: true, contentOmitted: false },
        { path: "result.bin", kind: "added", beforeDigest: null, afterDigest: "3".repeat(64),
          beforeText: null, afterText: null, beforeExecutable: null, afterExecutable: false, contentOmitted: true },
        { path: "obsolete.txt", kind: "deleted", beforeDigest: "4".repeat(64), afterDigest: null,
          beforeText: "obsolete", afterText: null, beforeExecutable: false, afterExecutable: null, contentOmitted: false },
      ],
    };
    value.grade = { verdict: "pass", assertions: [
      { kind: "file_exists", path: "src/sum.mjs", passed: true },
      { kind: "file_equals", path: "src/sum.mjs", passed: true },
      { kind: "file_contains", path: "src/sum.mjs", passed: true },
      { kind: "command", passed: true, command: { status: "completed", exitCode: 0, stdout: "All checks passed",
        stderr: "", durationMs: 12, terminationConfirmed: true, truncated: false } },
    ] };
    return record([value], { caseIds: ["repair"], repetitions: 1, plannedTrials: 1 });
  }

  it("preserves file changes and command evidence through validation and offline HTML", () => {
    const original = workspaceRecord();
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(original)));
    expect(parsed).toEqual(original);
    expect(summarizeBenchmarkRun(parsed)).toMatchObject({ successRate: 1, coverage: 1, passedTrials: 1, unscoredTrials: 0 });
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Workspace changes");
    expect(html).toContain("artifacts/repair-0/workspace");
    expect(html).toContain("src/sum.mjs · modified");
    expect(html).toContain("result.bin · added");
    expect(html).toContain("obsolete.txt · deleted");
    expect(html).toContain("Executable: false → true");
    expect(html).toContain("export const sum = () =&gt; -1;");
    expect(html).toContain("export const sum = () =&gt; 0;");
    expect(html).toContain("Binary or oversized content omitted");
    expect(html).toContain("Command: completed; exit code: 0; 12 ms; cleanup confirmed: yes");
    expect(html).toContain("All checks passed");
  });

  it("rejects missing or misplaced assertion evidence", () => {
    const mutations: Array<(value: BenchmarkTrial) => void> = [
      value => { delete value.grade.assertions[0]!.path; },
      value => { delete value.grade.assertions[3]!.command; },
      value => { value.grade.assertions[0]!.command = value.grade.assertions[3]!.command; },
      value => { value.grade.assertions[3]!.path = "src/sum.mjs"; },
      value => { value.grade.assertions[0]!.path = "../outside"; },
      value => { value.grade.assertions[3]!.command!.exitCode = null; },
      value => { value.grade.assertions[3]!.command!.status = "timeout"; },
      value => { value.grade.assertions[3]!.command!.terminationConfirmed = false; },
    ];
    for (const mutate of mutations) {
      const run = workspaceRecord();
      mutate(run.trials[0]!);
      expect(() => parseBenchmarkRunRecord(run)).toThrow();
    }
  });

  it("requires captured workspace evidence for file and command grades", () => {
    for (const kind of ["file_exists", "command"] as const) {
      const run = workspaceRecord();
      const value = run.trials[0]!;
      value.grade.assertions = value.grade.assertions.filter(assertion => assertion.kind === kind);
      delete value.workspace;
      expect(() => parseBenchmarkRunRecord(run)).toThrow();
    }
  });

  it("refuses workspace evidence from failed or unconfirmed model executions", () => {
    const failed = workspaceRecord();
    failed.trials[0]!.result = { ...failed.trials[0]!.result, status: "task_failure", stopReason: "turn_failed" };
    failed.trials[0]!.grade = { verdict: "fail", assertions: [] };
    expect(() => parseBenchmarkRunRecord(failed)).toThrow();
    const unconfirmed = workspaceRecord();
    unconfirmed.status = "incomplete";
    unconfirmed.trials[0]!.result = { ...unconfirmed.trials[0]!.result, terminationConfirmed: false };
    unconfirmed.trials[0]!.grade = { verdict: "unscored", assertions: [] };
    expect(() => parseBenchmarkRunRecord(unconfirmed)).toThrow();
  });

  it("rejects contradictory workspace identity and file states", () => {
    const mutations: Array<(value: BenchmarkTrial) => void> = [
      value => { value.workspace!.artifactDirectory = "artifacts/another-trial/workspace"; },
      value => { value.workspace!.artifactDirectory = "../workspace"; },
      value => { value.workspace!.changes.push({ ...value.workspace!.changes[0]! }); },
      value => { value.workspace!.changes[0]!.path = "../../outside"; },
      value => { value.workspace!.changes[0]!.kind = "added"; },
      value => { value.workspace!.changes[0]!.beforeExecutable = null; },
      value => { value.workspace!.changes[0]!.afterExecutable = null; },
      value => { value.workspace!.changes[1]!.beforeText = "unexpected prior content"; },
      value => { value.workspace!.changes[2]!.afterExecutable = false; },
    ];
    for (const mutate of mutations) {
      const run = workspaceRecord();
      mutate(run.trials[0]!);
      expect(() => parseBenchmarkRunRecord(run)).toThrow();
    }
  });

  it("keeps grader errors unscored even after successful model execution", () => {
    for (const confirmed of [true, false]) {
      const run = workspaceRecord();
      run.status = "incomplete";
      const value = run.trials[0]!;
      value.grade.verdict = "unscored";
      value.grade.error = confirmed ? "The checker could not start" : "Checker cleanup could not be confirmed";
      value.grade.terminationConfirmed = confirmed;
      const command = value.grade.assertions[3]!;
      command.passed = false;
      Object.assign(command.command!, { status: "error", exitCode: null, terminationConfirmed: confirmed });
      const parsed = parseBenchmarkRunRecord(run);
      expect(summarizeBenchmarkRun(parsed)).toMatchObject({ successRate: null, observedCaseSuccessRate: null,
        coverage: 0, validTrials: 0, failedTrials: 0, unscoredTrials: 1, statuses: { completed: 1 } });
      expect(renderBenchmarkHtml(parsed)).toContain("Grading error (unscored)");
      expect(() => parseBenchmarkRunRecord({ ...run, status: "completed" })).toThrow("claims completion");
      value.grade.verdict = "fail";
      expect(() => parseBenchmarkRunRecord(run)).toThrow("grading errors must remain unscored");
    }
  });

  it("scores a confirmed command timeout as failure without inventing a model failure", () => {
    const run = workspaceRecord();
    const value = run.trials[0]!;
    value.grade.verdict = "fail";
    value.grade.assertions[3]!.passed = false;
    Object.assign(value.grade.assertions[3]!.command!, { status: "timeout", exitCode: null, truncated: true });
    const parsed = parseBenchmarkRunRecord(run);
    expect(summarizeBenchmarkRun(parsed)).toMatchObject({ successRate: 0, coverage: 1, failedTrials: 1,
      unscoredTrials: 0, statuses: { completed: 1, task_timeout: 0 } });
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Command: timeout; exit code: unavailable");
    expect(html).toContain("output truncated");
  });

  it("escapes file paths, before/after content, and grader output and errors", () => {
    const run = workspaceRecord();
    run.status = "incomplete";
    const value = run.trials[0]!;
    const path = 'src/<img onerror="alert(1)">.mjs';
    value.workspace!.changes[0]!.path = path;
    value.workspace!.changes[0]!.beforeText = "</pre><script>alert('before')</script>";
    value.workspace!.changes[0]!.afterText = '<svg onload="alert(2)"> & result';
    value.grade.assertions[0]!.path = path;
    value.grade.verdict = "unscored";
    value.grade.error = "<script>alert('grader')</script>";
    const command = value.grade.assertions[3]!;
    command.passed = false;
    Object.assign(command.command!, { status: "error", exitCode: null,
      stdout: '<img src=x onerror="alert(3)">', stderr: "</pre><script>alert('stderr')</script>" });
    const html = renderBenchmarkHtml(parseBenchmarkRunRecord(run));
    for (const raw of ["<img", "<script", "<svg"]) expect(html).not.toContain(raw);
    expect(html).toContain("src/&lt;img onerror=&quot;alert(1)&quot;&gt;.mjs");
    expect(html).toContain("&lt;/pre&gt;&lt;script&gt;alert(&#39;before&#39;)&lt;/script&gt;");
    expect(html).toContain("&lt;svg onload=&quot;alert(2)&quot;&gt; &amp; result");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(3)&quot;&gt;");
    expect(html).toContain("&lt;/pre&gt;&lt;script&gt;alert(&#39;stderr&#39;)&lt;/script&gt;");
    expect(html).toContain("Grading error (unscored): &lt;script&gt;alert(&#39;grader&#39;)&lt;/script&gt;");
  });
});

describe("benchmark judge role records", () => {
  const JUDGE_ROLE = { id: "judge", digest: "1".repeat(64) };
  const REVIEWER_ROLE = { id: "reviewer", digest: "2".repeat(64) };
  const judgeConfig = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };

  function rolefulRecord(overrides: Partial<BenchmarkRunRecord> = {}): BenchmarkRunRecord {
    const value = trial("one", 0, true);
    value.grade = {
      verdict: "pass",
      assertions: [{
        kind: "llm_judge", passed: true,
        judge: {
          verdict: "pass", score: 0.9, reason: "Good.", evidence: [],
          outputDigest: "e".repeat(64), inputTruncated: false,
          activation: {
            roleId: "judge", roleDigest: JUDGE_ROLE.digest,
            provider: "judge-provider", model: "judge-model", promptDigest: "d".repeat(64),
          },
        },
      }],
    };
    return record([value], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      judge: { ...judgeConfig, role: "judge", roles: [JUDGE_ROLE, REVIEWER_ROLE] },
      ...overrides,
    });
  }

  it("accepts a roleful judge record and renders the default role and activation", () => {
    const original = rolefulRecord();
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(original)));
    expect(parsed.judge).toEqual(original.judge);
    expect(summarizeBenchmarkRun(parsed)).toMatchObject({ successRate: 1, passedTrials: 1 });
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("default role judge");
    expect(html).toContain(`roles judge (${JUDGE_ROLE.digest}), reviewer (${REVIEWER_ROLE.digest})`);
    expect(html).toContain("Judge activation: role judge; route judge-provider/judge-model");
    expect(html).toContain(`role digest ${JUDGE_ROLE.digest}`);
  });

  it("accepts a roleful record whose judge evidence has no activation", () => {
    const value = rolefulRecord();
    delete value.trials[0]!.grade.assertions[0]!.judge!.activation;
    expect(parseBenchmarkRunRecord(value).trials[0]!.grade.assertions[0]!.judge!.activation).toBeUndefined();
  });

  it("validates the judge role set shape and default membership", () => {
    const expectError = (overrides: Record<string, unknown>, message: string | RegExp): void => {
      const value = rolefulRecord();
      value.judge = { ...value.judge!, ...overrides } as BenchmarkRunRecord["judge"];
      expect(() => parseBenchmarkRunRecord(value), JSON.stringify(overrides)).toThrow(message);
    };
    expectError({ roles: undefined }, "requires its judge roles");
    const withoutRole = rolefulRecord();
    delete withoutRole.judge!.role;
    expect(() => parseBenchmarkRunRecord(withoutRole)).toThrow("require a default role");
    expectError({ role: "ghost" }, "not part of its judge roles");
    expectError({ roles: [REVIEWER_ROLE, JUDGE_ROLE] }, "sorted by id");
    expectError({ roles: [JUDGE_ROLE, JUDGE_ROLE] }, "must be unique");
    expectError({ roles: [] }, "Invalid or unsupported benchmark result schema");
    expectError({ role: "bad--id" }, "Invalid or unsupported benchmark result schema");
  });

  it("cross-checks activation identity and digest against the judge role set", () => {
    const unknown = rolefulRecord();
    unknown.trials[0]!.grade.assertions[0]!.judge!.activation!.roleId = "ghost";
    expect(() => parseBenchmarkRunRecord(unknown)).toThrow("unknown judge role");
    const mismatch = rolefulRecord();
    mismatch.trials[0]!.grade.assertions[0]!.judge!.activation!.roleDigest = "0".repeat(64);
    expect(() => parseBenchmarkRunRecord(mismatch)).toThrow("does not match its judge role");
    const roleless = rolefulRecord();
    roleless.judge = { ...judgeConfig };
    expect(() => parseBenchmarkRunRecord(roleless)).toThrow("requires a judge role configuration");
    const badPrompt = rolefulRecord();
    badPrompt.trials[0]!.grade.assertions[0]!.judge!.activation!.promptDigest = "nope";
    expect(() => parseBenchmarkRunRecord(badPrompt)).toThrow("Invalid or unsupported benchmark result schema");
  });

  it("keeps old roleless judge records parsing and comparable", () => {
    const value = record([trial("one", 0, true)], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 },
    });
    expect(parseBenchmarkRunRecord(value).judge).toEqual(value.judge);
  });
});

describe("benchmark agent preset records", () => {
  const FOCUSED = { id: "focused", source: "suite" as const, digest: "f".repeat(64) };
  const STRICT = { id: "strict", source: "installed" as const, digest: "c".repeat(64) };
  const activation = (preset: typeof FOCUSED | typeof STRICT, overrides: Record<string, unknown> = {}) => ({
    ...preset, modulesDigest: "a".repeat(64), moduleCount: 1, promptVerified: false, ...overrides,
  });

  function presetRecord(overrides: Partial<BenchmarkRunRecord> = {}): BenchmarkRunRecord {
    const value = trial("one", 0, true);
    value.result = { ...value.result, presetActivation: activation(FOCUSED) };
    value.grade = {
      verdict: "pass",
      assertions: [{
        kind: "llm_judge", passed: true,
        judge: {
          verdict: "pass", score: 0.9, reason: "Good.", evidence: [],
          outputDigest: "e".repeat(64), inputTruncated: false,
          preset: activation(STRICT, { modulesDigest: "b".repeat(64), moduleCount: 2, promptVerified: true }),
        },
      }],
    };
    return record([value], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      targetPreset: FOCUSED,
      judge: {
        provider: "judge-provider", model: "judge-model", timeoutMs: 120_000,
        preset: "focused", presets: [FOCUSED, STRICT],
      },
      ...overrides,
    });
  }

  it("accepts a preset record and renders the target and judge preset evidence", () => {
    const original = presetRecord();
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(original)));
    expect(parsed.targetPreset).toEqual(FOCUSED);
    expect(parsed.judge?.preset).toBe("focused");
    expect(parsed.judge?.presets).toEqual([FOCUSED, STRICT]);
    expect(parsed.trials[0]!.result.presetActivation).toEqual(activation(FOCUSED));
    expect(parsed.trials[0]!.grade.assertions[0]!.judge!.preset).toEqual(
      activation(STRICT, { modulesDigest: "b".repeat(64), moduleCount: 2, promptVerified: true }),
    );
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Target preset");
    expect(html).toContain(`focused (suite)`);
    expect(html).toContain(FOCUSED.digest);
    expect(html).toContain("Preset: focused (suite)");
    expect(html).toContain("Judge preset: strict (installed)");
    expect(html).toContain("2 active modules");
    expect(html).toContain(`default preset focused; presets focused (suite, ${FOCUSED.digest}), strict (installed, ${STRICT.digest})`);
  });

  it("rejects trial preset evidence without a configured target preset", () => {
    const value = presetRecord();
    delete value.targetPreset;
    expect(() => parseBenchmarkRunRecord(value)).toThrow("preset activation requires a target preset configuration");
  });

  it("cross-checks target activation identity and revision against the record", () => {
    for (const [overrides, message] of [
      [{ id: "strict" }, "does not name the selected target preset"],
      [{ digest: "0".repeat(64) }, "does not match the selected target preset"],
      [{ source: "installed" }, "does not match the selected target preset"],
    ] as const) {
      const value = presetRecord();
      value.trials[0]!.result.presetActivation = activation(FOCUSED, overrides);
      expect(() => parseBenchmarkRunRecord(value), JSON.stringify(overrides)).toThrow(message);
    }
  });

  it("validates the judge preset set shape and default membership", () => {
    const expectError = (mutate: (value: BenchmarkRunRecord) => void, message: string | RegExp): void => {
      const value = presetRecord();
      mutate(value);
      expect(() => parseBenchmarkRunRecord(value)).toThrow(message);
    };
    expectError((value) => { delete value.judge!.preset; }, "require a default preset");
    expectError((value) => { delete value.judge!.presets; }, "requires its judge presets");
    expectError((value) => { value.judge!.preset = "ghost"; }, "not part of its judge presets");
    expectError((value) => { value.judge!.presets = [STRICT, FOCUSED]; }, "sorted by id");
    expectError((value) => { value.judge!.presets = [FOCUSED, FOCUSED]; }, "must be unique");
    expectError((value) => { value.judge!.presets = []; }, "Invalid or unsupported benchmark result schema");
  });

  it("rejects judge preset evidence that does not belong to the configured judge presets", () => {
    const unknown = presetRecord();
    unknown.trials[0]!.grade.assertions[0]!.judge!.preset = activation({ id: "ghost", source: "suite", digest: "0".repeat(64) });
    expect(() => parseBenchmarkRunRecord(unknown)).toThrow("does not match its judge preset");

    const mismatch = presetRecord();
    mismatch.trials[0]!.grade.assertions[0]!.judge!.preset = activation(STRICT, { digest: "0".repeat(64) });
    expect(() => parseBenchmarkRunRecord(mismatch)).toThrow("does not match its judge preset");

    const roleless = presetRecord();
    roleless.judge = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };
    expect(() => parseBenchmarkRunRecord(roleless)).toThrow("requires a judge preset configuration");
  });

  it("keeps a preset-less record parsing with no preset fields in JSON", () => {
    const value = record([trial("one", 0, true)], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 },
    });
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(value)));
    expect(parsed.targetPreset).toBeUndefined();
    expect(parsed.judge?.preset).toBeUndefined();
    expect(parsed.judge?.presets).toBeUndefined();
    expect(JSON.stringify(parsed)).not.toContain("preset");
  });
});

describe("benchmark interaction reports", () => {
  const question = {
    id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes", "no"], truncated: false,
  };
  const answer = { id: "confirm", selected: ["yes"] };
  const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
  const scriptCondition = { responder: "script" as const, scriptDigest: "a".repeat(64), simulator: null };
  const simulatorCondition = {
    responder: "simulator" as const,
    scriptDigest: null,
    simulator: {
      provider: "example-provider", model: "model-name", timeoutMs: 5_000,
      role: { id: "sim-user", digest: "b".repeat(64) },
      preset: { id: "sim-preset", source: "suite" as const, digest: "c".repeat(64) },
    },
  };
  function ask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sequence: 1, questionIds: ["confirm"], questions: [question], ruleIds: ["confirm"],
      responder: "script", outcome: "answered", answers: [answer], durationMs: 1,
      ...overrides,
    };
  }
  function evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { responder: "script", asks: [ask()], droppedAsks: 0, counts: { ...counts }, ...overrides };
  }
  function runWith(
    interaction: unknown,
    interactionEvidence: unknown,
    overrides: Partial<BenchmarkRunRecord> = {},
  ): BenchmarkRunRecord {
    const item = trial("one", 0, true);
    item.result = { ...item.result, interactions: interactionEvidence as BenchmarkTrial["result"]["interactions"] };
    return record([item], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      interaction: interaction as BenchmarkRunRecord["interaction"],
      ...overrides,
    });
  }
  function errorOf(value: unknown): string {
    try { parseBenchmarkRunRecord(value); return "the record was accepted"; }
    catch (error) { return error instanceof Error ? error.message : String(error); }
  }

  it("accepts a script condition and renders its evidence and rules", () => {
    const run = runWith(scriptCondition, evidence());
    const parsed = parseBenchmarkRunRecord(run);
    expect(parsed.interaction).toEqual(scriptCondition);
    const summary = summarizeBenchmarkRun(parsed);
    expect(summary.interactionUsage).toEqual({
      inputTokens: { observed: null, knownTrials: 0, unknownTrials: 0, complete: false },
      outputTokens: { observed: null, knownTrials: 0, unknownTrials: 0, complete: false },
      costUsd: { observed: null, knownTrials: 0, unknownTrials: 0, complete: false },
    });
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("<dt>Interaction</dt><dd>script; script digest <code>");
    expect(html).toContain("Interaction evidence");
    expect(html).toContain("rules: confirm");
    expect(html).toContain("Answers: confirm: yes");
  });

  it("keeps simulator usage separate from the target and renders it", () => {
    const simulatorAsk = ask({
      responder: "simulator", ruleIds: [],
      simulator: {
        roleId: "sim-user", presetId: "sim-preset", roleVerified: true, presetVerified: true,
        inputTruncated: false, terminationConfirmed: true,
        usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
        activation: { roleId: "sim-user", provider: "example-provider", model: "model-name", promptDigest: "d".repeat(64) },
        presetActivation: presetActivation("sim-preset", { digest: "c".repeat(64) }),
      },
    });
    const simulatorEvidence = {
      responder: "simulator" as const,
      asks: [simulatorAsk as unknown as BenchmarkInteractionAsk],
      droppedAsks: 0,
      counts: { ...counts },
    };
    const item = trial("one", 0, true);
    item.result = {
      ...item.result,
      usage: { inputTokens: 20, outputTokens: 10, costUsd: null, source: "host" },
      interactions: simulatorEvidence,
    };
    const run = record([item], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      interaction: simulatorCondition,
    });
    const parsed = parseBenchmarkRunRecord(run);
    const summary = summarizeBenchmarkRun(parsed);
    // The simulator's tokens never enter the target totals.
    expect(summary.usage.inputTokens.observed).toBe(20);
    expect(summary.usage.outputTokens.observed).toBe(10);
    expect(summary.interactionUsage.inputTokens).toEqual({ observed: 9, knownTrials: 1, unknownTrials: 0, complete: true });
    expect(summary.interactionUsage.outputTokens).toEqual({ observed: 4, knownTrials: 1, unknownTrials: 0, complete: true });
    expect(summary.interactionUsage.costUsd).toEqual({ observed: null, knownTrials: 0, unknownTrials: 1, complete: false });
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Simulator input tokens");
    expect(html).toContain("Simulator usage: 9 input / 4 output tokens");
    expect(html).toContain("Simulator activation: role sim-user");
    expect(html).toContain("Simulator preset: sim-preset");
  });

  it("accepts malformed-batch snapshots as recorded invalid evidence", async () => {
    const interaction = {
      responder: "script" as const,
      workspace: "/workspace",
      script: foldInteractionScript({
        onUnmatched: "error",
        rules: [{ id: "any", match: { any: true }, answer: { selected: ["yes"] } }],
      }),
      context: { caseId: "case-1", turns: ["task"] },
    };
    const inputQuestion = (id: string) => ({
      id, question: "Overwrite the existing file?", header: "Confirm",
      options: [{ label: "yes" }, { label: "no" }],
    });
    const longPrefix = "d".repeat(200);
    const batches: Array<[string, unknown[]]> = [
      ["zero-question batch", []],
      ["empty question id", [inputQuestion("")]],
      ["duplicate question ids", [inputQuestion("dup"), inputQuestion("dup")]],
      ["more than sixteen questions", Array.from({ length: 17 }, (_, index) => inputQuestion(`q${index}`))],
      ["over-long ids clipping to duplicates", [inputQuestion(`${longPrefix}x`), inputQuestion(`${longPrefix}y`)]],
    ];
    for (const [label, questions] of batches) {
      const responder = createBenchmarkInteractionResponder(interaction);
      await expect(responder.respond({ kind: "user_questions", questions: questions as never }))
        .rejects.toMatchObject({ code: "BENCHMARK_SCRIPT_INVALID" });
      const snapshot = responder.snapshot();
      const item = trial("one", 0, false);
      item.result = {
        ...completedResult({ status: "invalid", stopReason: "not_started", turns: [], output: "" }),
        interactions: snapshot,
      };
      item.grade = { verdict: "unscored", assertions: [] };
      const run = record([item], {
        caseIds: ["one"], repetitions: 1, plannedTrials: 1, status: "incomplete", interaction: scriptCondition,
      });
      const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(run)));
      const evidence = parsed.trials[0]!.result.interactions!;
      expect(evidence, label).toMatchObject({
        responder: "script",
        counts: { invalid: 1 },
        fatal: { status: "invalid" },
      });
      const ask = evidence.asks[0]!;
      expect(ask.outcome, label).toBe("invalid");
      expect(ask.answers, label).toBeNull();
      expect(ask.diagnostic, label).toContain("SCRIPT_INVALID");
      expect(ask.diagnostic, label).toContain("evidence normalized for schema safety");
      expect(ask.questionIds.length, label).toBeGreaterThanOrEqual(1);
      expect(new Set(ask.questionIds).size, label).toBe(ask.questionIds.length);
      expect(ask.questions.map((entry) => entry.id), label).toEqual(ask.questionIds);
      expect(ask.ruleIds, label).toHaveLength(ask.questionIds.length);
    }
  });

  it("round-trips a malformed nine-option batch with clipped truncated evidence", async () => {
    const interaction = {
      responder: "script" as const,
      workspace: "/workspace",
      script: foldInteractionScript({
        onUnmatched: "error",
        rules: [{ id: "any", match: { any: true }, answer: { selected: ["l0"] } }],
      }),
      context: { caseId: "case-1", turns: ["task"] },
    };
    const allOptions = Array.from({ length: 9 }, (_, index) => ({ label: `l${index}` }));
    const responder = createBenchmarkInteractionResponder(interaction);
    await expect(responder.respond({
      kind: "user_questions",
      questions: [{ id: "many", question: "Pick one?", header: "Choice", options: allOptions }],
    })).rejects.toMatchObject({ code: "BENCHMARK_SCRIPT_INVALID" });
    const snapshot = responder.snapshot();
    expect(snapshot.asks[0]!.questions[0]).toMatchObject({
      id: "many",
      options: ["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"],
      truncated: true,
    });
    const item = trial("one", 0, false);
    item.result = {
      ...completedResult({ status: "invalid", stopReason: "not_started", turns: [], output: "" }),
      interactions: snapshot,
    };
    item.grade = { verdict: "unscored", assertions: [] };
    const run = record([item], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1, status: "incomplete", interaction: scriptCondition,
    });
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(run)));
    const ask = parsed.trials[0]!.result.interactions!.asks[0]!;
    expect(ask.outcome).toBe("invalid");
    expect(ask.answers).toBeNull();
    expect(ask.ruleIds).toEqual([null]);
    expect(ask.questions[0]).toMatchObject({
      id: "many",
      options: ["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"],
      truncated: true,
    });
  });

  it("counts a simulator ask with absent or unusable usage as unknown", () => {
    const rolelessCondition = {
      responder: "simulator" as const,
      scriptDigest: null,
      simulator: { provider: "example-provider", model: "model-name", timeoutMs: 5_000, role: null, preset: null },
    };
    const detail = (usage?: Record<string, unknown>) => ({
      roleId: null, presetId: null, roleVerified: false, presetVerified: false,
      inputTruncated: false, terminationConfirmed: true,
      ...(usage ? { usage } : {}),
    });
    const simulatorAsk = (sequence: number, simulator?: Record<string, unknown>) => ask({
      sequence, responder: "simulator", ruleIds: [], ...(simulator ? { simulator } : {}),
    });
    const item = trial("one", 0, true);
    item.result = {
      ...completedResult({ output: "expected" }),
      interactions: {
        responder: "simulator",
        asks: [
          simulatorAsk(1, detail({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" })),
          simulatorAsk(2, detail()),
          simulatorAsk(3, detail({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" })),
        ] as unknown as BenchmarkInteractionAsk[],
        droppedAsks: 0,
        counts: { ...counts, answered: 3 },
      },
      observations: observations({ interactions: {
        responder: "simulator", asks: 3, answered: 3, aborted: 0, timedOut: 0, cancelled: 0,
        unmatched: 0, invalid: 0, infraError: 0,
        simulator: { role: null, preset: null, roleVerified: false, presetVerified: false, inputTokens: null, outputTokens: null },
      } }),
    };
    const run = record([item], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1, interaction: rolelessCondition,
    });
    const parsed = parseBenchmarkRunRecord(run);
    const summary = summarizeBenchmarkRun(parsed);
    const observedAsks = parsed.trials[0]!.result.observations!.interactions!.asks;
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      const entry = summary.interactionUsage[key];
      expect(entry.knownTrials + entry.unknownTrials, key).toBe(observedAsks);
    }
    expect(summary.interactionUsage.inputTokens).toEqual({ observed: 9, knownTrials: 1, unknownTrials: 2, complete: false });
    expect(summary.interactionUsage.outputTokens).toEqual({ observed: 4, knownTrials: 1, unknownTrials: 2, complete: false });
    expect(summary.interactionUsage.costUsd).toEqual({ observed: null, knownTrials: 0, unknownTrials: 3, complete: false });
    // The partial observation projection keeps token totals unknown too.
    expect(parsed.trials[0]!.result.observations!.interactions!.simulator).toMatchObject({
      inputTokens: null, outputTokens: null,
    });
  });

  it("counts a simulator ask with no simulator detail as unknown usage", () => {
    const rolelessCondition = {
      responder: "simulator" as const,
      scriptDigest: null,
      simulator: { provider: "example-provider", model: "model-name", timeoutMs: 5_000, role: null, preset: null },
    };
    const item = trial("one", 0, true);
    item.result = {
      ...completedResult({ output: "expected" }),
      interactions: {
        responder: "simulator",
        asks: [
          ask({
            sequence: 1, responder: "simulator", ruleIds: [],
            simulator: {
              roleId: null, presetId: null, roleVerified: false, presetVerified: false,
              inputTruncated: false, terminationConfirmed: true,
              usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
            },
          }),
          // Recorded by the simulator responder for a rejected batch or a
          // pre-start cancellation: it is still a simulator ask whose usage
          // was never observed.
          ask({
            sequence: 2, responder: "simulator", ruleIds: [],
            outcome: "invalid", answers: null,
            diagnostic: "SIMULATOR_INVALID: question id \"dup\" appears more than once in the batch",
          }),
        ] as unknown as BenchmarkInteractionAsk[],
        droppedAsks: 0,
        counts: { ...counts, answered: 1, invalid: 1 },
      },
    };
    const run = record([item], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1, interaction: rolelessCondition,
    });
    const parsed = parseBenchmarkRunRecord(run);
    const summary = summarizeBenchmarkRun(parsed);
    expect(summary.interactionUsage.inputTokens).toEqual({ observed: 9, knownTrials: 1, unknownTrials: 1, complete: false });
    expect(summary.interactionUsage.outputTokens).toEqual({ observed: 4, knownTrials: 1, unknownTrials: 1, complete: false });
    expect(summary.interactionUsage.costUsd).toEqual({ observed: null, knownTrials: 0, unknownTrials: 2, complete: false });
  });

  it("counts dropped simulator asks in the usage denominator and never marks a partial total complete", () => {
    const rolelessCondition = {
      responder: "simulator" as const,
      scriptDigest: null,
      simulator: { provider: "example-provider", model: "model-name", timeoutMs: 5_000, role: null, preset: null },
    };
    const hostUsage = { inputTokens: 9, outputTokens: 4, costUsd: 0.5, source: "host" };
    const detail = {
      roleId: null, presetId: null, roleVerified: false, presetVerified: false,
      inputTruncated: false, terminationConfirmed: true, usage: hostUsage,
    };
    const simulatorEvidence = (detailed: number, dropped: number): NonNullable<BenchmarkTrial["result"]["interactions"]> => ({
      responder: "simulator",
      asks: Array.from({ length: detailed }, (_, index) => ask({
        sequence: index + 1, responder: "simulator", ruleIds: [], simulator: detail,
      }) as unknown as BenchmarkInteractionAsk),
      droppedAsks: dropped,
      counts: { ...counts, answered: detailed + dropped },
    });
    const runFor = (detailed: number, dropped: number) => {
      const item = trial("one", 0, true);
      item.result = {
        ...completedResult({ output: "expected" }),
        interactions: simulatorEvidence(detailed, dropped),
      };
      return parseBenchmarkRunRecord(record([item], {
        caseIds: ["one"], repetitions: 1, plannedTrials: 1, interaction: rolelessCondition,
      }));
    };
    // Every one of the 64 detailed asks has usable host usage, but the one ask
    // omitted by the evidence cap is still an entry in the denominator and
    // keeps every key incomplete.
    const capped = summarizeBenchmarkRun(runFor(64, 1));
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      const entry = capped.interactionUsage[key];
      expect(entry.knownTrials + entry.unknownTrials, key).toBe(65);
      expect(entry.complete, key).toBe(false);
    }
    expect(capped.interactionUsage.inputTokens).toEqual({ observed: 576, knownTrials: 64, unknownTrials: 1, complete: false });
    expect(capped.interactionUsage.outputTokens).toEqual({ observed: 256, knownTrials: 64, unknownTrials: 1, complete: false });
    expect(capped.interactionUsage.costUsd).toEqual({ observed: 32, knownTrials: 64, unknownTrials: 1, complete: false });
    // Fewer detailed asks than the cap plus dropped asks behaves the same: the
    // total includes the dropped asks and no key is complete.
    const short = summarizeBenchmarkRun(runFor(3, 2));
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      const entry = short.interactionUsage[key];
      expect(entry.knownTrials + entry.unknownTrials, key).toBe(5);
      expect(entry.complete, key).toBe(false);
    }
    expect(short.interactionUsage.inputTokens).toEqual({ observed: 27, knownTrials: 3, unknownTrials: 2, complete: false });
    expect(short.interactionUsage.outputTokens).toEqual({ observed: 12, knownTrials: 3, unknownTrials: 2, complete: false });
    expect(short.interactionUsage.costUsd).toEqual({ observed: 1.5, knownTrials: 3, unknownTrials: 2, complete: false });

    // Script evidence keeps its own behavior: dropped asks are not simulator
    // usage entries, so all interaction usage stays empty and incomplete.
    const script = summarizeBenchmarkRun(parseBenchmarkRunRecord(runWith(scriptCondition, evidence({
      droppedAsks: 2, counts: { ...counts, answered: 3 },
    }))));
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      expect(script.interactionUsage[key], key).toEqual({ observed: null, knownTrials: 0, unknownTrials: 0, complete: false });
    }
    // An unconfigured run has no interaction usage entries either.
    const unconfigured = summarizeBenchmarkRun(parseBenchmarkRunRecord(record([trial("one", 0, true)], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
    })));
    for (const key of ["inputTokens", "outputTokens", "costUsd"] as const) {
      expect(unconfigured.interactionUsage[key], key).toEqual({ observed: null, knownTrials: 0, unknownTrials: 0, complete: false });
    }
  });

  it("rejects inconsistent interaction conditions and evidence", () => {
    const invalid: Array<[string, unknown]> = [
      ["script without a digest", runWith({ responder: "script", scriptDigest: null, simulator: null }, evidence())],
      ["script with a simulator", runWith({ responder: "script", scriptDigest: "a".repeat(64), simulator: simulatorCondition.simulator }, evidence())],
      ["simulator with a script digest", runWith({ ...simulatorCondition, scriptDigest: "a".repeat(64) }, evidence())],
      ["simulator without a configuration", runWith({ responder: "simulator", scriptDigest: null, simulator: null }, evidence())],
      ["evidence under no condition", runWith(undefined, evidence())],
      ["completed trial without evidence", runWith(scriptCondition, undefined)],
      ["evidence for another responder", runWith(scriptCondition, { ...evidence(), responder: "simulator" })],
      ["ask sequence gap", runWith(scriptCondition, evidence({ asks: [ask({ sequence: 2 })] }))],
      ["script rule ids missing", runWith(scriptCondition, evidence({ asks: [ask({ ruleIds: [] })] }))],
      ["answers on a non-answered ask", runWith(scriptCondition, evidence({ asks: [ask({ outcome: "aborted", answers: null })] }))],
      ["answered without answers", runWith(scriptCondition, evidence({ asks: [ask({ answers: null })] }))],
      ["counts do not cover asks", runWith(scriptCondition, evidence({ counts: { ...counts, answered: 2 } }))],
      ["counts smaller than details", runWith(scriptCondition, evidence({ counts: { ...counts, answered: 0, invalid: 1 } }))],
      ["fatal status disagrees with the trial", runWith(scriptCondition, evidence({ fatal: { status: "invalid", diagnostic: "x" } }))],
      ["question evidence id mismatch", runWith(scriptCondition, evidence({ asks: [ask({ questionIds: ["other"] })] }))],
      ["answers do not cover questions", runWith(scriptCondition, evidence({ asks: [ask({ answers: [] })] }))],
      ["observations name another responder", (() => {
        const run = runWith(scriptCondition, evidence());
        run.trials[0]!.result.observations = observations({ interactions: {
          responder: "simulator", asks: 1, answered: 1, aborted: 0, timedOut: 0, cancelled: 0,
          unmatched: 0, invalid: 0, infraError: 0,
        } });
        return run;
      })()],
      ["observations counts mismatch", (() => {
        const run = runWith(scriptCondition, evidence());
        run.trials[0]!.result.observations = observations({ interactions: {
          responder: "script", asks: 1, answered: 0, aborted: 1, timedOut: 0, cancelled: 0,
          unmatched: 0, invalid: 0, infraError: 0,
        } });
        return run;
      })()],
    ];
    for (const [label, value] of invalid) {
      expect(errorOf(value), label).not.toBe("the record was accepted");
    }
  });

  it("rejects a simulator detail that contradicts the recorded role or preset", () => {
    const baseDetail = {
      roleId: "sim-user", presetId: "sim-preset", roleVerified: true, presetVerified: true,
      inputTruncated: false, terminationConfirmed: true,
      activation: { roleId: "sim-user", provider: "example-provider", model: "model-name", promptDigest: "d".repeat(64) },
      presetActivation: presetActivation("sim-preset", { digest: "c".repeat(64) }),
    };
    const simulatorEvidence = (detail: Record<string, unknown>) => ({
      responder: "simulator",
      asks: [ask({ responder: "simulator", ruleIds: [], simulator: detail })],
      droppedAsks: 0,
      counts: { ...counts },
    });
    expect(parseBenchmarkRunRecord(runWith(simulatorCondition, simulatorEvidence(baseDetail))).interaction?.responder).toBe("simulator");
    for (const [label, detail, message] of [
      ["role revision", { ...baseDetail, roleId: "other" }, "different role or preset"],
      ["preset revision", { ...baseDetail, presetId: "other" }, "different role or preset"],
      ["role verified without activation", { ...baseDetail, activation: undefined }, "role verification is inconsistent"],
      ["preset digest mismatch", { ...baseDetail, presetActivation: presetActivation("sim-preset", { digest: "e".repeat(64) }) }, "preset verification is inconsistent"],
    ] as const) {
      expect(errorOf(runWith(simulatorCondition, simulatorEvidence(detail))), label).toContain(message);
    }
    // Observation cross-checks: a verified fact must name an id, and counts
    // must cover their own ask total.
    const verifiedWithoutId = runWith(simulatorCondition, simulatorEvidence(baseDetail));
    verifiedWithoutId.trials[0]!.result.observations = observations({ interactions: {
      responder: "simulator", asks: 1, answered: 1, aborted: 0, timedOut: 0, cancelled: 0,
      unmatched: 0, invalid: 0, infraError: 0,
      simulator: { role: null, preset: null, roleVerified: true, presetVerified: false, inputTokens: null, outputTokens: null },
    } });
    expect(errorOf(verifiedWithoutId)).toContain("verify a role without an id");
    const inconsistent = trial("one", 0, true);
    inconsistent.result = {
      ...completedResult({ output: "", turns: [], status: "invalid", stopReason: "not_started" }),
      observations: observations({ interactions: {
        responder: "script", asks: 2, answered: 1, aborted: 0, timedOut: 0, cancelled: 0,
        unmatched: 0, invalid: 0, infraError: 0,
      } }),
    };
    inconsistent.grade = { verdict: "unscored", assertions: [] };
    expect(errorOf(record([inconsistent], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1, status: "incomplete", interaction: scriptCondition,
    }))).toContain("not internally consistent");
  });
});
