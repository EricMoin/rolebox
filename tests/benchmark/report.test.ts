import { describe, expect, it } from "vitest";
import { compositeRoleDigest } from "../../src/benchmark/digest.ts";
import { createBenchmarkInteractionResponder, foldInteractionScript } from "../../src/benchmark/interaction.ts";
import { describeBenchmarkJudgeTrials, parseBenchmarkRunRecord, renderBenchmarkHtml, summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkInteractionAsk, BenchmarkRunBudgetRecord, BenchmarkRunRecord, BenchmarkTrial, BenchmarkUsage } from "../../src/benchmark/types.ts";
import { collectBudgetEntries, evaluateBenchmarkBudget, initialBudgetRecord } from "../../src/benchmark/budget.ts";
import { buildProgressSnapshot, progressEvidence } from "../../src/benchmark/progress.ts";
import { completedResult, judgeAssertion, matrixRunRecord, observations, role, ROLE_DIGEST, runRecord, trial, withRoles } from "./fixtures/records.ts";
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
        graphs: [{
          id: "g1", phase: "complete", attempts: 1, loops: 0,
          nodes: [{ id: "n1", agent: "fixture", status: "settled", outcome: "done" }],
          edges: [], loopGroups: [], terminalOutcomes: [],
        }],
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
      graphs: Array.from({ length: 33 }, (_, index) => ({
        id: `g${index}`, phase: "complete", attempts: 0, loops: 0,
        nodes: [], edges: [], loopGroups: [], terminalOutcomes: [],
      })),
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

describe("benchmark final reply records", () => {
  function finalReplyRecord(): BenchmarkRunRecord {
    const value = trial("one", 0, true);
    value.result = {
      ...value.result,
      output: "WAITING_DECLARED",
      turns: [{ index: 0, output: "WAITING_DECLARED", chars: "WAITING_DECLARED".length, truncated: false }],
      finalReply: { output: "FINAL_REPLY", chars: "FINAL_REPLY".length, truncated: false, source: "rolebox", turn: 2 },
    };
    return record([value], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 });
  }

  it("validates and renders a final reply alongside the driven turns", () => {
    const original = finalReplyRecord();
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(original)));
    expect(parsed).toEqual(original);
    expect(summarizeBenchmarkRun(parsed)).toMatchObject({ successRate: 1, passedTrials: 1 });
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("<h3>Final reply</h3>");
    expect(html).toContain("Async wake source: rolebox; turn 3");
    expect(html).toContain("<pre>FINAL_REPLY</pre>");
    expect(html).toContain("<h3>Driven turns</h3>");
    expect(html).toContain("<pre>WAITING_DECLARED</pre>");

    // Old records without a final reply render the last driven output block.
    const legacy = trial("one", 0, true);
    legacy.result = { ...legacy.result, output: "WAITING_DECLARED", turns: [{ index: 0, output: "WAITING_DECLARED", chars: 16, truncated: false }] };
    const legacyParsed = parseBenchmarkRunRecord(record([legacy], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 }));
    const legacyHtml = renderBenchmarkHtml(legacyParsed);
    expect(legacyHtml).not.toContain("Final reply");
    expect(legacyHtml).toContain("<pre>WAITING_DECLARED</pre>");
  });

  it("rejects contradictory final reply evidence", () => {
    const mutations: Array<(value: BenchmarkTrial) => void> = [
      value => { value.result.finalReply!.chars = 4; },
      value => { value.result.finalReply!.output = ""; value.result.finalReply!.chars = 0; },
      value => { value.result.finalReply!.source = "user" as never; },
      value => { value.result.finalReply!.turn = -1; },
      value => { value.result.finalReply!.truncated = "no" as never; },
      value => { (value.result.finalReply as unknown as Record<string, unknown>).extra = true; },
      value => { value.result.status = "task_failure"; value.result.stopReason = "turn_failed"; value.grade = { verdict: "fail", assertions: [] }; },
      value => { value.result.turns = []; value.result.output = ""; },
    ];
    for (const mutate of mutations) {
      const run = finalReplyRecord();
      mutate(run.trials[0]!);
      expect(() => parseBenchmarkRunRecord(run)).toThrow();
    }
  });
});

describe("benchmark judge target and workspace evidence", () => {
  function evidenceRecord(judgeExtra: Record<string, unknown>, overrides: Partial<BenchmarkRunRecord> = {}): BenchmarkRunRecord {
    const value = trial("one", 0, true);
    value.grade = {
      verdict: "pass",
      assertions: [{
        kind: "llm_judge", passed: true,
        judge: {
          verdict: "pass", score: 0.9, reason: "Good.", evidence: [],
          outputDigest: "e".repeat(64), inputTruncated: false, ...judgeExtra,
        },
      }],
    };
    return record([value], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 },
      ...overrides,
    });
  }
  const target = { roleId: "example-role", displayName: "Example Reviewer", roleDigest: ROLE_DIGEST };
  const workspace = {
    budgetChars: 2048, includePaths: ["src/core.mjs"], includedPaths: ["src/core.mjs"],
    missingPaths: [], includedCount: 1, omittedCount: 0, truncated: false, redacted: false,
  };

  it("validates target identity against the record and renders it", () => {
    const original = evidenceRecord({ target });
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(original)));
    expect(parsed.trials[0]!.grade.assertions[0]!.judge?.target).toEqual(target);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Judge target: role example-role (Example Reviewer); role digest " + ROLE_DIGEST);
    // Old records with judge evidence but no target remain valid.
    expect(parseBenchmarkRunRecord(evidenceRecord({})).trials[0]!.grade.assertions[0]!.judge?.target).toBeUndefined();
  });

  it("rejects target identity that contradicts the run record", () => {
    const mutations: Array<Record<string, unknown>> = [
      { ...target, roleId: "other-role" },
      { ...target, roleDigest: "0".repeat(64) },
      { ...target, displayName: "bad\u0000name" },
      { ...target, extra: true },
      { ...target, preset: { id: "focused", source: "suite", digest: "f".repeat(64) } },
    ];
    for (const invalid of mutations) {
      expect(() => parseBenchmarkRunRecord(evidenceRecord({ target: invalid })), JSON.stringify(invalid)).toThrow();
    }
    expect(() => parseBenchmarkRunRecord(evidenceRecord({ target: { ...target, roleDigest: "0".repeat(64) } })))
      .toThrow("does not match its role");
    expect(() => parseBenchmarkRunRecord(evidenceRecord({ target: { ...target, roleId: "other-role" } })))
      .toThrow("does not name the primary role");
    // A preset identity must match the selected target preset.
    const run = evidenceRecord({
      target: { ...target, preset: { id: "focused", source: "suite", digest: "f".repeat(64) } },
    }, { targetPreset: { id: "focused", source: "suite", digest: "f".repeat(64) } });
    expect(parseBenchmarkRunRecord(run).trials[0]!.grade.assertions[0]!.judge?.target?.preset?.id).toBe("focused");
    const wrongPreset = evidenceRecord({
      target: { ...target, preset: { id: "strict", source: "suite", digest: "f".repeat(64) } },
    }, { targetPreset: { id: "focused", source: "suite", digest: "f".repeat(64) } });
    expect(() => parseBenchmarkRunRecord(wrongPreset)).toThrow("does not match the selected target preset");
  });

  it("validates workspace summary metadata and renders it", () => {
    const original = evidenceRecord({ workspace });
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(original)));
    expect(parsed.trials[0]!.grade.assertions[0]!.judge?.workspace).toEqual(workspace);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Judge workspace evidence: budget 2048; selected src/core.mjs; included 1; omitted 0; included paths src/core.mjs; missing paths none");
    expect(html).not.toContain("redacted");
    // missingPaths must be a subset of includePaths, so include the missing path explicitly.
    const validMissing = evidenceRecord({ workspace: { ...workspace, includePaths: ["src/core.mjs", "gone.txt"], missingPaths: ["gone.txt"] } });
    expect(parseBenchmarkRunRecord(validMissing).trials[0]!.grade.assertions[0]!.judge?.workspace?.missingPaths)
      .toEqual(["gone.txt"]);
    const htmlFlags = renderBenchmarkHtml(evidenceRecord({ workspace: { ...workspace, truncated: true, redacted: true } }));
    expect(htmlFlags).toContain("truncated");
    expect(htmlFlags).toContain("redacted");
  });

  it("rejects malformed workspace summary metadata", () => {
    const mutations: Array<Record<string, unknown>> = [
      { ...workspace, budgetChars: 1_023 },
      { ...workspace, budgetChars: 65_537 },
      { ...workspace, budgetChars: 2_048.5 },
      { ...workspace, includePaths: ["src/core.mjs", "src/core.mjs"] },
      { ...workspace, includePaths: ["src/core.mjs"], missingPaths: ["other.txt"] },
      { ...workspace, includePaths: ["../escape"] },
      { ...workspace, includedCount: -1 },
      { ...workspace, omittedCount: 1.5 },
      { ...workspace, truncated: "yes" },
      { ...workspace, extra: true },
    ];
    for (const invalid of mutations) {
      expect(() => parseBenchmarkRunRecord(evidenceRecord({ workspace: invalid })), JSON.stringify(invalid)).toThrow();
    }
    expect(() => parseBenchmarkRunRecord(evidenceRecord({
      workspace: { ...workspace, includePaths: ["src/core.mjs", "src/core.mjs"] },
    }))).toThrow("duplicate selected paths");
    expect(() => parseBenchmarkRunRecord(evidenceRecord({
      workspace: { ...workspace, missingPaths: ["other.txt"] },
    }))).toThrow("must be selected paths");
  });
});

describe("benchmark observation version records", () => {
  function observationsRecord(value: unknown): BenchmarkRunRecord {
    const item = trial("one", 0, true);
    item.result = { ...item.result, observations: value as never };
    return record([item], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 });
  }

  it("accepts and renders current graph topology", () => {
    const modern = observations({
      graphs: [{
        id: "g", phase: "complete", attempts: 2, loops: 1,
        nodes: [
          { id: "work", agent: "worker-role", status: "settled", outcome: "done" },
          { id: "review", agent: "reviewer-role", status: "settled", outcome: "approve" },
        ],
        edges: [{ from: "work", to: "review", outcome: "done" }],
        loopGroups: [{
          id: "loop-a", nodes: ["work", "review"], maxTraversals: 3,
          continuationOutcome: "revise", exitOutcome: "approve", traversals: 2,
        }],
        terminalOutcomes: [{ node: "review", outcome: "approve" }],
        stopReason: "progress-stalled",
      }],
    });
    const parsed = parseBenchmarkRunRecord(observationsRecord(modern));
    expect(parsed.trials[0]!.result.observations?.version).toBe(3);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("work=settled(done)");
    expect(html).toContain("node agents work=worker-role, review=reviewer-role");
    expect(html).toContain("edges work→review(done)");
    expect(html).toContain("loop groups loop-a[work, review; max 3; traversals 2; continue revise; exit approve]");
    expect(html).toContain("terminal outcomes review(approve)");
    expect(html).toContain("stop reason progress-stalled");
  });

  it("accepts current trace observations and renders trace and graph origin evidence", () => {
    const HASH = `v1:${"a".repeat(16)}`;
    const modern = observations({
      graphs: [{
        id: "outer", phase: "complete", attempts: 1, loops: 0,
        nodes: [{ id: "work", agent: "fixture--worker", status: "settled", outcome: "done" }],
        edges: [], loopGroups: [], terminalOutcomes: [],
        origin: { session: "primary-session", agent: "fixture", relation: "primary" },
      }, {
        id: "escaped", phase: "ready", attempts: 0, loops: 0, nodes: [], edges: [], loopGroups: [], terminalOutcomes: [],
        origin: { session: "<script>alert(1)</script>", relation: "other" },
      }],
      sessions: [{
        session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
        roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
        lineageSource: "primary",
        tools: { total: 1, errors: 0, byName: { read: 1 } },
        files: { reads: 1, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      }, {
        session: "worker-session", parent: "primary-session", primary: false, kind: "subagent", relation: "descendant",
        roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
        lineageSource: "subagent-start",
        tools: { total: 0, errors: 0, byName: {} },
        files: { reads: 0, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      }],
      fileEvents: [{
        seq: 1, at: 1,
        actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
        tool: "read", op: "read", workspace: true, path: "src/impl.ts", version: HASH,
        exists: true, result: "ok", readClass: "first", fresh: false, independent: false, final: false,
      }],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 2, stored: 2 },
        fileEvents: { total: 1, stored: 1 },
      },
    });
    const parsed = parseBenchmarkRunRecord(observationsRecord(modern));
    expect(parsed.trials[0]!.result.observations?.version).toBe(3);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("<dt>Trace</dt>");
    expect(html).toContain("Sessions 2 stored (2 total); File events 1 stored (1 total)");
    expect(html).toContain("sources fsObserved=yes, subagentStart=yes, sessionCreated=yes, graphOrigin=yes; truncated no");
    expect(html).toContain("origin primary-session (primary) as fixture");
    expect(html).toContain("origin &lt;script&gt;alert(1)&lt;/script&gt; (other)");
    expect(html).not.toContain("<script>alert(1)</script>");
    // Truncation is rendered visibly from the total/stored gap.
    const truncated = observations({
      ...modern,
      trace: { ...modern.trace, fileEvents: { total: 300, stored: 1 } },
    });
    expect(renderBenchmarkHtml(parseBenchmarkRunRecord(observationsRecord(truncated)))).toContain("truncated yes");
  });

  it("rejects current trace counters that disagree with their stored arrays", () => {
    const base = observations({
      sessions: [{
        session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
        roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown", lineageSource: "primary",
        tools: { total: 0, errors: 0, byName: {} },
        files: { reads: 0, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      }],
      trace: {
        sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 0, stored: 0 },
      },
    });
    expect(parseBenchmarkRunRecord(observationsRecord(base)).trials[0]!.result.observations?.version).toBe(3);
    const withEvent = observations({
      ...base,
      fileEvents: [{
        seq: 1, at: 1,
        actor: { session: "primary-session", roleId: null, agent: null, relation: "primary" },
        tool: "read", op: "read", workspace: true, path: "src/impl.ts", version: null,
        exists: false, result: "ok", readClass: "first", fresh: false, independent: false, final: false,
      }],
      trace: { ...base.trace, fileEvents: { total: 1, stored: 1 } },
    });
    expect(parseBenchmarkRunRecord(observationsRecord(withEvent)).trials[0]!.result.observations?.version).toBe(3);
    const mutations: Array<[string, unknown]> = [
      ["stored sessions mismatch", { ...base, trace: { ...base.trace, sessions: { total: 1, stored: 0 } } }],
      ["stored file events mismatch", { ...withEvent, trace: { ...withEvent.trace, fileEvents: { total: 1, stored: 0 } } }],
      ["session total below stored", { ...base, trace: { ...base.trace, sessions: { total: 0, stored: 1 } } }],
      ["file event total below stored", { ...withEvent, trace: { ...withEvent.trace, fileEvents: { total: 0, stored: 1 } } }],
    ];
    for (const [label, observationsValue] of mutations) {
      expect(() => parseBenchmarkRunRecord(observationsRecord(observationsValue)), label).toThrow("Benchmark trace observation");
    }
  });

  it("rejects legacy, unknown and old-shape observation records", () => {
    for (const version of [1, 2, 4]) {
      expect(() => parseBenchmarkRunRecord(observationsRecord({ ...observations(), version })), `version ${version}`)
        .toThrow();
    }
    expect(() => parseBenchmarkRunRecord(observationsRecord({ ...observations(), version: undefined }))).toThrow();
    // A version 2 tree that carries current graph topology but omits trace
    // sections is still rejected: version and shape are both literal.
    expect(() => parseBenchmarkRunRecord(observationsRecord({
      ...observations(),
      version: 2,
      graphs: [{
        id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", agent: "a", status: "settled" }],
        edges: [], loopGroups: [], terminalOutcomes: [],
      }],
    }))).toThrow();
    // Old v1 graph shape is rejected even under the current version.
    expect(() => parseBenchmarkRunRecord(observationsRecord({
      ...observations(),
      graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", status: "settled" }] }],
    }))).toThrow();
    for (const missing of ["sessions", "fileEvents", "trace"] as const) {
      const oldShape: Record<string, unknown> = { ...observations() };
      delete oldShape[missing];
      expect(() => parseBenchmarkRunRecord(observationsRecord(oldShape)), `missing ${missing}`).toThrow();
    }
  });
});


const judgeConfig = { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 };

function judgedTrial(
  caseId: string,
  repetition: number,
  assertions: BenchmarkTrial["grade"]["assertions"],
  options: { verdict?: "pass" | "fail" | "unscored"; error?: string; result?: Partial<BenchmarkTrial["result"]>; presetActivation?: BenchmarkTrial["result"]["presetActivation"] } = {},
): BenchmarkTrial {
  const value = trial(caseId, repetition, true);
  value.grade = {
    verdict: options.verdict ?? (assertions.every((item) => item.passed && !item.skipped) ? "pass" : "fail"),
    assertions,
    ...(options.error !== undefined ? { error: options.error } : {}),
  };
  if (options.result) value.result = { ...value.result, ...options.result };
  if (options.presetActivation) value.result = { ...value.result, presetActivation: options.presetActivation };
  return value;
}

describe("benchmark continuous judge scores", () => {
  it("aggregates multiple judge assertions per trial with equal-case weighting and exact denominators", () => {
    const run = record([
      judgedTrial("multi", 0, [judgeAssertion(0.8), judgeAssertion(0.6)]),
      judgedTrial("multi", 1, [judgeAssertion(0.9), judgeAssertion(0.5)]),
      judgedTrial("single", 0, [judgeAssertion(0.9)]),
      judgedTrial("single", 1, [judgeAssertion(0.3, { verdict: "fail", passed: false })], { verdict: "fail" }),
    ], {
      caseIds: ["multi", "single"], repetitions: 2, plannedTrials: 4,
      judge: judgeConfig, caseJudgeAssertions: { multi: 2, single: 1 },
    });
    const summary = summarizeBenchmarkRun(run);
    expect(summary.successRate).toBe(0.75);
    expect(summary.cases.map((item) => item.caseId)).toEqual(["multi", "single"]);
    // Case "multi": per-trial mean (0.7, 0.7); case "single": mean (0.9, 0.3).
    expect(summary.cases[0]!.judgeScore).toMatchObject({
      weighting: "equal-per-case", provenance: "recorded", eligible: true,
      trials: 2, recordedTrials: 2, scoredTrials: 2, completeTrials: 2,
      unknownTrials: 0, missingTrials: 0, partialTrials: 0,
      declaredAssertions: 4, scoredAssertions: 4, assertionCoverage: 1,
      observedScore: 0.7, score: 0.7, complete: true, unknownReasons: {},
    });
    expect(summary.cases[1]!.judgeScore).toMatchObject({
      declaredAssertions: 2, scoredAssertions: 2, assertionCoverage: 1,
      observedScore: 0.6, score: 0.6, complete: true,
    });
    // Global complete score is the unweighted mean of case scores, not a pooled trial mean.
    expect(summary.judgeScore).toMatchObject({
      weighting: "equal-per-case", provenance: "recorded", eligible: true,
      trials: 4, recordedTrials: 4, scoredTrials: 4, completeTrials: 4,
      unknownTrials: 0, missingTrials: 0, partialTrials: 0,
      declaredAssertions: 6, scoredAssertions: 6, assertionCoverage: 1,
      observedScore: expect.closeTo(0.65, 10), score: expect.closeTo(0.65, 10), complete: true, unknownReasons: {},
    });
    // The pass/fail verdict threshold itself is untouched by the continuous score.
    expect(summary.passedTrials).toBe(3);
    expect(summary.failedTrials).toBe(1);
  });

  it("weights observed scores equally per case and leaks no skipped, task-failed, unscored or missing value as zero", () => {
    const partial = judgedTrial("partial", 0, [
      judgeAssertion(0.4, { verdict: "fail", passed: false, reason: "SECRET-JUDGE-REASON" }),
      judgeAssertion(0, { skipped: true }),
    ], { verdict: "fail" });
    const deterministic = judgedTrial("deterministic", 0, [
      { kind: "equals", passed: false },
      judgeAssertion(0, { skipped: true }),
    ], { verdict: "fail" });
    const taskFailed = judgedTrial("task", 0, [], { verdict: "fail" });
    taskFailed.result = { ...taskFailed.result, status: "task_failure", stopReason: "turn_failed" };
    const infra = judgedTrial("infra", 0, [], { verdict: "unscored" });
    infra.result = { ...infra.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
    const unscoredPrior = judgedTrial("unscored-prior", 0, [
      judgeAssertion(0.9, { reason: "SECRET-EVIDENCE-REASON", evidence: ["SECRET-EVIDENCE"] }),
      judgeAssertion(0, { skipped: true }),
    ], { verdict: "unscored", error: "The LLM judge timed out." });
    const run = record([
      judgedTrial("ok", 0, [judgeAssertion(0.8, { reason: "SECRET-JUDGE-REASON", evidence: ["SECRET-EVIDENCE"] })]),
      partial, deterministic, taskFailed, infra, unscoredPrior,
    ], {
      caseIds: ["ok", "partial", "deterministic", "task", "infra", "unscored-prior", "missing"],
      repetitions: 1, plannedTrials: 7, status: "incomplete",
      judge: judgeConfig,
      caseJudgeAssertions: {
        ok: 1, partial: 2, deterministic: 1, task: 1, infra: 1, "unscored-prior": 2, missing: 1,
      },
    });
    const summary = summarizeBenchmarkRun(run);
    // Pass/fail summary is unchanged and independent of the judge scores.
    expect(summary.successRate).toBeNull();
    expect(summary.observedCaseSuccessRate).toBe(0.25);
    expect(summary.passedTrials).toBe(1);
    expect(summary.failedTrials).toBe(3);
    expect(summary.unscoredTrials).toBe(2);
    const byCase = new Map(summary.cases.map((item) => [item.caseId, item.judgeScore]));
    expect(byCase.get("ok")).toMatchObject({
      eligible: true, trials: 1, recordedTrials: 1, scoredTrials: 1, completeTrials: 1,
      unknownTrials: 0, missingTrials: 0, partialTrials: 0,
      declaredAssertions: 1, scoredAssertions: 1, assertionCoverage: 1,
      observedScore: 0.8, score: 0.8, complete: true, unknownReasons: {},
    });
    expect(byCase.get("partial")).toMatchObject({
      eligible: true, trials: 1, recordedTrials: 1, scoredTrials: 1, completeTrials: 0,
      unknownTrials: 0, missingTrials: 0, partialTrials: 1,
      declaredAssertions: 2, scoredAssertions: 1, assertionCoverage: 0.5,
      observedScore: 0.4, score: null, complete: false,
      unknownReasons: { partial_judge_evidence: 1 },
    });
    expect(byCase.get("deterministic")).toMatchObject({
      scoredTrials: 0, completeTrials: 0, unknownTrials: 1, declaredAssertions: 1,
      scoredAssertions: 0, assertionCoverage: 0, observedScore: null, score: null,
      unknownReasons: { judge_not_run: 1 },
    });
    expect(byCase.get("task")).toMatchObject({
      scoredTrials: 0, unknownTrials: 1, scoredAssertions: 0, observedScore: null,
      unknownReasons: { task_failed: 1 },
    });
    expect(byCase.get("infra")).toMatchObject({
      scoredTrials: 0, unknownTrials: 1, scoredAssertions: 0, observedScore: null,
      unknownReasons: { trial_unscored: 1 },
    });
    // A prior valid judge score on an unscored trial is shown in detail but never counted.
    expect(byCase.get("unscored-prior")).toMatchObject({
      trials: 1, recordedTrials: 1, scoredTrials: 0, completeTrials: 0, unknownTrials: 1,
      declaredAssertions: 2, scoredAssertions: 0, assertionCoverage: 0,
      observedScore: null, score: null, unknownReasons: { trial_unscored: 1 },
    });
    expect(byCase.get("missing")).toMatchObject({
      trials: 1, recordedTrials: 0, scoredTrials: 0, unknownTrials: 1, missingTrials: 1,
      declaredAssertions: 1, scoredAssertions: 0, assertionCoverage: 0,
      observedScore: null, score: null, unknownReasons: {},
    });
    expect(summary.judgeScore).toMatchObject({
      weighting: "equal-per-case", provenance: "recorded", eligible: true,
      trials: 7, recordedTrials: 6, scoredTrials: 2, completeTrials: 1,
      unknownTrials: 5, missingTrials: 1, partialTrials: 1,
      declaredAssertions: 9, scoredAssertions: 2, assertionCoverage: 2 / 9,
      observedScore: expect.closeTo(0.6, 10), score: null, complete: false,
      unknownReasons: {
        partial_judge_evidence: 1, judge_not_run: 1, task_failed: 1, trial_unscored: 2,
      },
    });
    // Per-trial / per-assertion detail carries fixed enums and numbers only, never judge text.
    const details = describeBenchmarkJudgeTrials(run);
    expect(details.map((item) => item.trialId)).toEqual(["ok-0", "partial-0", "deterministic-0", "task-0", "infra-0", "unscored-prior-0"]);
    expect(JSON.stringify(details)).not.toContain("SECRET-");
    const detail = new Map(details.map((item) => [item.caseId, item]));
    expect(detail.get("ok")).toEqual({
      trialId: "ok-0", caseId: "ok", declaredAssertions: 1, validAssertions: 1, coverage: 1,
      score: 0.8, complete: true, counted: true,
      assertions: [{ assertionIndex: 0, kind: "llm_judge", status: "scored", score: 0.8, passed: true, counted: true }],
    });
    expect(detail.get("partial")).toMatchObject({
      declaredAssertions: 2, validAssertions: 1, coverage: 0.5, score: 0.4,
      complete: false, counted: true, reason: "partial_judge_evidence",
    });
    expect(detail.get("partial")!.assertions).toEqual([
      { assertionIndex: 0, kind: "llm_judge", status: "scored", score: 0.4, passed: false, counted: true },
      { assertionIndex: 1, kind: "llm_judge", status: "skipped", score: null, passed: false, counted: false, reason: "skipped" },
    ]);
    expect(detail.get("deterministic")).toMatchObject({
      declaredAssertions: 1, validAssertions: 0, coverage: 0, score: null,
      complete: false, counted: true, reason: "judge_not_run",
    });
    expect(detail.get("deterministic")!.assertions[0]).toEqual({
      assertionIndex: 0, kind: "llm_judge", status: "skipped", score: null, passed: false, counted: false, reason: "skipped",
    });
    // Task-failed trials have declared not_run assertions; their score stays unknown.
    expect(detail.get("task")).toMatchObject({
      declaredAssertions: 1, validAssertions: 0, coverage: 0, score: null,
      complete: false, counted: true, reason: "task_failed",
    });
    expect(detail.get("task")!.assertions[0]).toEqual({
      assertionIndex: 0, kind: "llm_judge", status: "not_run", score: null, passed: false, counted: false, reason: "not_run",
    });
    expect(detail.get("infra")).toMatchObject({
      declaredAssertions: 1, validAssertions: 0, coverage: 0, score: null,
      complete: false, counted: false, reason: "trial_unscored",
    });
    // Unscored prior judge evidence is reported but not counted.
    expect(detail.get("unscored-prior")).toMatchObject({
      declaredAssertions: 2, validAssertions: 0, coverage: 0, score: null,
      complete: false, counted: false, reason: "trial_unscored",
    });
    expect(detail.get("unscored-prior")!.assertions).toEqual([
      { assertionIndex: 0, kind: "llm_judge", status: "scored", score: 0.9, passed: true, counted: false, reason: "trial_unscored" },
      { assertionIndex: 1, kind: "llm_judge", status: "skipped", score: null, passed: false, counted: false, reason: "skipped" },
    ]);
  });

  it("keeps observed scores equal-per-case when recorded coverage differs between cases", () => {
    const run = record([
      judgedTrial("dense", 0, [judgeAssertion(0.9)]),
      judgedTrial("dense", 1, [judgeAssertion(0.9)]),
      judgedTrial("sparse", 0, [judgeAssertion(0.2, { verdict: "fail", passed: false })], { verdict: "fail" }),
    ], {
      caseIds: ["dense", "sparse"], repetitions: 2, plannedTrials: 4, status: "incomplete",
      judge: judgeConfig, caseJudgeAssertions: { dense: 1, sparse: 1 },
    });
    const summary = summarizeBenchmarkRun(run);
    expect(summary.cases[0]!.judgeScore).toMatchObject({ observedScore: 0.9, score: 0.9, complete: true });
    expect(summary.cases[1]!.judgeScore).toMatchObject({
      trials: 2, recordedTrials: 1, scoredTrials: 1, completeTrials: 1,
      unknownTrials: 1, missingTrials: 1, observedScore: 0.2, score: null, complete: false,
    });
    // Equal weight per observed case: (0.9 + 0.2) / 2, not the trial mean 2.0 / 3.
    expect(summary.judgeScore).toMatchObject({
      trials: 4, recordedTrials: 3, scoredTrials: 3, completeTrials: 3,
      unknownTrials: 1, missingTrials: 1, declaredAssertions: 4, scoredAssertions: 3,
      assertionCoverage: 0.75, observedScore: 0.55, score: null, complete: false,
    });
  });

  it("derives legacy v2 judge denominators with derived provenance and never invents zero", () => {
    const legacyComplete = record([
      judgedTrial("legacy", 0, [judgeAssertion(0.8), judgeAssertion(0.6)]),
    ], { caseIds: ["legacy"], repetitions: 1, plannedTrials: 1, judge: judgeConfig });
    expect(parseBenchmarkRunRecord(legacyComplete).caseJudgeAssertions).toBeUndefined();
    const derivedSummary = summarizeBenchmarkRun(legacyComplete);
    expect(derivedSummary.successRate).toBe(1);
    expect(derivedSummary.cases[0]!.judgeScore).toMatchObject({
      provenance: "derived", eligible: true, declaredAssertions: 2, scoredAssertions: 2,
      assertionCoverage: 1, observedScore: 0.7, score: 0.7, complete: true,
    });
    expect(derivedSummary.judgeScore).toMatchObject({
      provenance: "derived", eligible: true, declaredAssertions: 2, observedScore: 0.7,
      score: 0.7, complete: true,
    });
    // A legacy case whose trials all failed before any judge call has an unknown
    // denominator: never zero and never an authoritative score.
    const failed = judgedTrial("failed", 0, [], { verdict: "fail" });
    failed.result = { ...failed.result, status: "task_failure", stopReason: "turn_failed" };
    const ambiguous = record([failed], {
      caseIds: ["failed"], repetitions: 1, plannedTrials: 1, judge: judgeConfig,
    });
    expect(parseBenchmarkRunRecord(ambiguous).caseJudgeAssertions).toBeUndefined();
    const ambiguousSummary = summarizeBenchmarkRun(ambiguous);
    expect(ambiguousSummary.cases[0]!.judgeScore).toMatchObject({
      provenance: "derived", eligible: false, declaredAssertions: null,
      assertionCoverage: null, observedScore: null, score: null, complete: false,
    });
    expect(ambiguousSummary.judgeScore).toMatchObject({
      provenance: "derived", eligible: false, declaredAssertions: null,
      assertionCoverage: null, observedScore: null, score: null, complete: false,
    });
    // A legacy deterministic-only record cannot distinguish N=0 from N>0.
    const plain = record([trial("plain", 0, true)], {
      caseIds: ["plain"], repetitions: 1, plannedTrials: 1,
    });
    const plainSummary = summarizeBenchmarkRun(parseBenchmarkRunRecord(plain));
    expect(plainSummary.judgeScore).toMatchObject({
      provenance: "derived", eligible: false, declaredAssertions: null, assertionCoverage: null,
      observedScore: null, score: null, complete: false,
    });
    // A new recorded record distinguishes a deterministic-only case as known N=0.
    const recorded = record([
      judgedTrial("judged", 0, [judgeAssertion(0.8)]),
      trial("plain", 0, true),
    ], {
      caseIds: ["judged", "plain"], repetitions: 1, plannedTrials: 2,
      judge: judgeConfig, caseJudgeAssertions: { judged: 1 },
    });
    const recordedSummary = summarizeBenchmarkRun(parseBenchmarkRunRecord(recorded));
    expect(recordedSummary.judgeScore).toMatchObject({
      provenance: "recorded", eligible: true, declaredAssertions: 1, scoredAssertions: 1,
      assertionCoverage: 1, observedScore: 0.8, score: 0.8, complete: true,
    });
    const plainCase = recordedSummary.cases.find((item) => item.caseId === "plain")!.judgeScore;
    expect(plainCase).toMatchObject({
      provenance: "recorded", eligible: false, declaredAssertions: 0, assertionCoverage: 0,
      observedScore: null, score: null, complete: false,
    });
  });

  it("rejects inconsistent case judge declarations while accepting a task failure with no assertions", () => {
    const valid = () => record([
      judgedTrial("one", 0, [judgeAssertion(0.8)]),
    ], {
      caseIds: ["one"], repetitions: 1, plannedTrials: 1,
      judge: judgeConfig, caseJudgeAssertions: { one: 1 },
    });
    expect(parseBenchmarkRunRecord(valid()).caseJudgeAssertions).toEqual({ one: 1 });
    const reject = (mutate: (value: BenchmarkRunRecord) => void, pattern?: string) => {
      const value = valid();
      mutate(value);
      if (pattern) expect(() => parseBenchmarkRunRecord(value)).toThrow(pattern);
      else expect(() => parseBenchmarkRunRecord(value)).toThrow();
    };
    reject((value) => { value.caseJudgeAssertions = {}; }, "must not be empty");
    reject((value) => { value.caseJudgeAssertions = { other: 1 }; }, "unknown case");
    reject((value) => { value.caseJudgeAssertions = { one: 0 }; });
    reject((value) => { value.caseJudgeAssertions = { one: 5 }; });
    reject((value) => { value.caseJudgeAssertions = { one: 1.5 }; });
    // Fewer judge entries than declared while the trial has assertion evidence.
    reject((value) => {
      value.caseJudgeAssertions = { one: 2 };
    }, "does not match its declared count");
    // More judge entries than the case declares.
    reject((value) => {
      value.trials[0]!.grade = {
        verdict: "fail",
        assertions: [judgeAssertion(0.8), judgeAssertion(0.2, { verdict: "fail", passed: false })],
      };
    }, "more judge assertions than its case declares");
    // A passing trial must have evidence for every declared judge assertion.
    const noEvidence = valid();
    noEvidence.trials[0]!.grade = {
      verdict: "pass",
      assertions: [judgeAssertion(0.8, { judge: false, passed: true, verdict: "pass" })],
    };
    expect(() => parseBenchmarkRunRecord(noEvidence)).toThrow("passing trial requires every declared judge assertion to pass");
    // A counted trial with deterministic evidence but zero judge entries mismatches N(c)>0.
    const skippedAll = valid();
    skippedAll.trials[0]!.grade = {
      verdict: "fail",
      assertions: [{ kind: "equals", passed: false }],
    };
    skippedAll.caseJudgeAssertions = { one: 2 };
    expect(() => parseBenchmarkRunRecord(skippedAll)).toThrow("does not match its declared count");
    // A task failure carries no assertion evidence at all; declared denominators stay accepted.
    const task = valid();
    task.trials[0]!.result = { ...task.trials[0]!.result, status: "task_failure", stopReason: "turn_failed" };
    task.trials[0]!.grade = { verdict: "fail", assertions: [] };
    task.caseJudgeAssertions = { one: 2 };
    expect(parseBenchmarkRunRecord(task).caseJudgeAssertions).toEqual({ one: 2 });
    // Passing a record that still has a skipped judge entry is rejected too.
    const skippedPass = valid();
    skippedPass.trials[0]!.grade = {
      verdict: "pass",
      assertions: [judgeAssertion(0.8), judgeAssertion(0, { skipped: true })],
    };
    skippedPass.caseJudgeAssertions = { one: 2 };
    expect(() => parseBenchmarkRunRecord(skippedPass)).toThrow();
  });
});

describe("benchmark matrix records and reports", () => {
  it("validates matrix record plans, candidate identities, schedule rules and trial scope", () => {
    const fresh = () => matrixRunRecord({
      caseIds: ["one"], repetitions: 1,
      candidates: [{ id: "alpha", teammates: ["reviewer"] }, { id: "beta" }],
    });
    expect(parseBenchmarkRunRecord(fresh()).candidates!.map((entry) => entry.id)).toEqual(["alpha", "beta"]);
    const reject = (mutate: (value: BenchmarkRunRecord) => void, pattern?: string) => {
      const value = fresh();
      mutate(value);
      if (pattern) expect(() => parseBenchmarkRunRecord(value), pattern).toThrow(pattern);
      else expect(() => parseBenchmarkRunRecord(value)).toThrow();
    };
    reject((value) => { value.candidates!.reverse(); }, "candidates must be sorted by id");
    reject((value) => { value.candidates![1]!.id = "alpha"; }, "candidate ids must be unique");
    reject((value) => { value.candidates![0]!.roles.reverse(); }, "candidate roles must be sorted by id");
    reject((value) => { value.candidates![0]!.primaryRoleId = "ghost"; }, "primary role is not part of its roles");
    reject((value) => { value.candidates![0]!.roleDigest = "0".repeat(64); }, "candidate role digest does not match its roles");
    reject((value) => { value.candidates![0]!.roles[0]!.digest = "0".repeat(64); }, "candidate role digest does not match its roles");
    reject((value) => { value.roles.pop(); }, "roles do not match its candidates");
    reject((value) => { value.candidates![0]!.roles[0]!.id = "x"; }, "candidate roles must be sorted by id");
    reject((value) => { delete value.schedule; }, "candidates require a schedule");
    reject((value) => { value.schedule!.trialCount += 1; }, "trial count does not match its plan");
    reject((value) => { value.schedule = { mode: "random", trialCount: value.plannedTrials }; }, "random schedule requires a seed");
    reject((value) => { value.schedule = { mode: "sequential", seed: 3, trialCount: value.plannedTrials }; }, "seed is only valid for random mode");
    reject((value) => { value.plannedTrials += 1; }, "inconsistent trial plan");
    reject((value) => { value.primaryRoleId = value.candidates![0]!.primaryRoleId; }, "must not combine candidates with a primary role");
    reject((value) => { value.targetPreset = { id: "focused", source: "suite", digest: "f".repeat(64) }; }, "candidates must not declare a target preset");
    reject((value) => { delete value.trials[0]!.candidateId; }, "matrix trials require a candidate id");
    reject((value) => { value.trials[0]!.candidateId = "ghost"; }, "unknown candidate");
    reject((value) => { value.trials[1]!.candidateId = "alpha"; }, "duplicate or unplanned trials");
    reject((value) => { value.trials[1]!.id = value.trials[0]!.id; }, "duplicate or unplanned trials");
    reject((value) => { value.trials[0]!.repetition = 1; }, "duplicate or unplanned trials");
    reject((value) => { value.trials[0]!.caseId = "ghost"; }, "duplicate or unplanned trials");
    // Trial-scoped activation evidence is validated against that trial's candidate.
    reject((value) => {
      value.trials[0]!.result.activation!.roleId = value.candidates![1]!.primaryRoleId;
    }, "Benchmark activation does not name the primary role");
    // Candidate schemas are non-empty and bounded.
    reject((value) => { value.candidates = []; });
    // Single-target records keep their old plan rules and reject matrix fields.
    const single = record([trial("one", 0, true)], { caseIds: ["one"], repetitions: 1, plannedTrials: 1 });
    expect(parseBenchmarkRunRecord(single).primaryRoleId).toBe("example-role");
    expect(() => parseBenchmarkRunRecord({
      ...single, schedule: { mode: "sequential", trialCount: 1 },
    })).toThrow("schedule requires candidates");
    const missingPrimary = { ...single };
    delete missingPrimary.primaryRoleId;
    expect(() => parseBenchmarkRunRecord(missingPrimary)).toThrow("requires a primary role");
    expect(() => parseBenchmarkRunRecord({
      ...single, trials: [{ ...single.trials[0]!, candidateId: "alpha" }],
    })).toThrow("must not name a candidate without candidates");
  });

  it("scopes judge targets, presets and observation hooks to each trial's candidate", () => {
    const candidates = [
      { id: "alpha", targetPreset: { id: "focused", source: "suite" as const, digest: "f".repeat(64) } },
      { id: "beta" },
    ];
    const build = (mutate?: (value: BenchmarkRunRecord) => void) => {
      const value = matrixRunRecord({
        candidates,
        caseIds: ["one"], repetitions: 1, judge: judgeConfig, caseJudgeAssertions: { one: 1 },
        trial: (trialValue, context) => {
          const primary = context.candidate.roles.find((entry) => entry.id === context.candidate.primaryRoleId)!;
          const isAlpha = context.candidate.id === "alpha";
          trialValue.grade = {
            verdict: "pass",
            assertions: [judgeAssertion(0.8, {
              target: {
                roleId: primary.id,
                roleDigest: primary.digest,
                ...(isAlpha ? { preset: { id: "focused", source: "suite", digest: "f".repeat(64) } } : {}),
              },
            })],
          };
          if (isAlpha) {
            trialValue.result = {
              ...trialValue.result,
              presetActivation: presetActivation("focused", { digest: "f".repeat(64) }),
              observations: observations({
                hooks: { "hook": { roleId: primary.id, events: ["tool.execute.after"], invocations: 1, failures: 0 } },
              }),
            };
          }
        },
      });
      mutate?.(value);
      return value;
    };
    const valid = build();
    expect(parseBenchmarkRunRecord(valid).trials[0]!.grade.assertions[0]!.judge?.target?.roleId).toBe("role-alpha");
    expect(parseBenchmarkRunRecord(valid).trials[1]!.grade.assertions[0]!.judge?.target?.roleId).toBe("role-beta");
    const reject = (mutate: (value: BenchmarkRunRecord) => void, pattern: string) => {
      expect(() => parseBenchmarkRunRecord(build(mutate)), pattern).toThrow(pattern);
    };
    // The judge target must name that trial's candidate primary role and digest.
    reject((value) => {
      value.trials[0]!.grade.assertions[0]!.judge!.target!.roleId = "role-beta";
    }, "judge target does not name the primary role");
    reject((value) => {
      value.trials[0]!.grade.assertions[0]!.judge!.target!.roleDigest = "0".repeat(64);
    }, "judge target role digest does not match its role");
    reject((value) => {
      value.trials[0]!.grade.assertions[0]!.judge!.target!.preset = { id: "strict", source: "suite", digest: "f".repeat(64) };
    }, "judge target preset does not match the selected target preset");
    // Preset activation must match that candidate's targetPreset; beta has none.
    reject((value) => {
      value.trials[0]!.result.presetActivation = presetActivation("focused", { digest: "0".repeat(64) });
    }, "preset activation does not match the selected target preset");
    reject((value) => {
      value.trials[1]!.result = { ...value.trials[1]!.result, presetActivation: presetActivation("focused") };
    }, "preset activation requires a target preset configuration");
    // Hook observations must name a role in that trial's candidate scope.
    reject((value) => {
      value.trials[1]!.result = {
        ...value.trials[1]!.result,
        observations: observations({
          hooks: { "hook": { roleId: "role-alpha", events: ["tool.execute.after"], invocations: 1, failures: 0 } },
        }),
      };
    }, "hook observations reference an unknown role");
    // A target preset on the judge evidence without a declared preset also fails.
    reject((value) => {
      value.trials[1]!.grade.assertions[0]!.judge!.target!.preset = { id: "focused", source: "suite", digest: "f".repeat(64) };
    }, "judge target preset requires a target preset configuration");
  });

  it("summarizes each candidate independently and treats candidates as complete apart from the run status", () => {
    const run = matrixRunRecord({
      candidates: [{ id: "alpha" }, { id: "beta" }],
      caseIds: ["one"], repetitions: 1,
      status: "incomplete",
      trial: (value, context) => {
        if (context.candidate.id === "beta") {
          value.result = { ...value.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
          value.grade = { verdict: "unscored", assertions: [] };
        }
      },
    });
    const summary = summarizeBenchmarkRun(run);
    expect(summary.successRate).toBeNull();
    expect(summary.candidates!.map((entry) => entry.candidateId)).toEqual(["alpha", "beta"]);
    expect(summary.candidates![0]).toMatchObject({
      candidateId: "alpha", primaryRoleId: "role-alpha", provider: "example-provider", model: "model-name",
      plannedTrials: 1, recordedTrials: 1, passedTrials: 1, failedTrials: 0, unscoredTrials: 0,
      successRate: 1, observedCaseSuccessRate: 1, complete: true,
      cases: [expect.objectContaining({ caseId: "one", plannedTrials: 1, successRate: 1 })],
    });
    expect(summary.candidates![1]).toMatchObject({
      candidateId: "beta", primaryRoleId: "role-beta",
      plannedTrials: 1, recordedTrials: 1, passedTrials: 0, failedTrials: 0, unscoredTrials: 1,
      successRate: null, observedCaseSuccessRate: null, complete: false,
      statuses: expect.objectContaining({ infra_error: 1 }),
    });
    expect(summary.candidates![1]!.cases[0]).toMatchObject({
      caseId: "one", plannedTrials: 1, trials: 1, unscored: 1, successRate: null,
    });
    // Whole-run cases pool every candidate trial; equal case weighting still applies.
    expect(summary.cases[0]).toMatchObject({ caseId: "one", plannedTrials: 2, trials: 2 });
    expect(summary.plannedTrials).toBe(2);
    expect(summary.unscoredTrials).toBe(1);
    expect(summary.missingTrials).toBe(0);
  });

  it("aggregates judge scores per candidate, reports candidate comparisons and renders both in HTML", () => {
    const run = matrixRunRecord({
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
    const summary = summarizeBenchmarkRun(run);
    expect(summary.successRate).toBe(0.75);
    const alpha = summary.candidates!.find((entry) => entry.candidateId === "alpha")!;
    const beta = summary.candidates!.find((entry) => entry.candidateId === "beta")!;
    expect(alpha).toMatchObject({ successRate: 1, complete: true });
    expect(beta).toMatchObject({ successRate: 0.5, complete: true });
    expect(alpha.judgeScore).toMatchObject({
      eligible: true, trials: 1, recordedTrials: 1, scoredTrials: 1, completeTrials: 1,
      declaredAssertions: 1, scoredAssertions: 1, assertionCoverage: 1,
      observedScore: 0.9, score: 0.9, complete: true,
    });
    expect(beta.judgeScore).toMatchObject({
      eligible: true, declaredAssertions: 1, scoredAssertions: 1,
      observedScore: 0.4, score: 0.4, complete: true,
    });
    // Whole-run judge score uses all eligible trials and remains complete here.
    expect(summary.judgeScore).toMatchObject({
      eligible: true, trials: 2, recordedTrials: 2, scoredTrials: 2, completeTrials: 2,
      declaredAssertions: 2, scoredAssertions: 2, assertionCoverage: 1,
      observedScore: 0.65, score: 0.65, complete: true,
    });
    const html = renderBenchmarkHtml(run);
    expect(html).toContain("Candidate conditions");
    expect(html).toContain("<h2>Candidates</h2>");
    expect(html).toContain("Candidate summaries");
    expect(html).toContain("Candidate-to-candidate comparisons");
    expect(html).toContain("alpha");
    expect(html).toContain("beta");
    expect(html).toContain("role-alpha");
    expect(html).toContain("role-beta");
    expect(html).toContain("cross-role");
    expect(html).toContain("Cross-role candidate comparison");
    expect(html).toContain("no statistical significance tests or confidence intervals are computed");
    expect(html).toContain("Observed judge score");
    expect(html).toContain("Complete judge score");
    expect(html).toContain("llm_judge #1: scored; score 0.900; passed: yes; counted: yes");
    expect(html).toContain("alpha · one · repetition 1");
    // Candidate-to-candidate comparison is descriptive and includes per-case and overall values.
    const details = describeBenchmarkJudgeTrials(run);
    expect(details.map((item) => [item.candidateId, item.caseId, item.score])).toEqual([
      ["alpha", "one", 0.9], ["alpha", "two", null], ["beta", "one", 0.4], ["beta", "two", null],
    ]);
  });

  it("renders judge scores, coverage, reasons and derived legacy provenance in HTML", () => {
    const run = record([
      judgedTrial("judged", 0, [judgeAssertion(0.8)]),
      judgedTrial("partial", 0, [
        judgeAssertion(0.4, { verdict: "fail", passed: false }),
        judgeAssertion(0, { skipped: true }),
      ], { verdict: "fail" }),
    ], {
      caseIds: ["judged", "partial"], repetitions: 1, plannedTrials: 2,
      judge: judgeConfig, caseJudgeAssertions: { judged: 1, partial: 2 },
    });
    const html = renderBenchmarkHtml(run);
    expect(html).toContain("Observed judge score: 0.600");
    expect(html).toContain("<dt>Complete judge score</dt><dd>Unknown — incomplete or unavailable judge-score coverage; not an overall result");
    expect(html).toContain("incomplete or unavailable judge-score coverage; not an overall result");
    expect(html).toContain("judge assertions: 2/3 (66.7%)");
    expect(html).toContain("partial_judge_evidence: 1");
    expect(html).toContain("provenance: recorded");
    expect(html).toContain("llm_judge #1: scored; score 0.400; passed: no; counted: yes");
    expect(html).toContain("llm_judge #2: skipped; score unknown; passed: no; counted: no; reason: skipped");
    // Legacy derived records are labelled and unknown counts are not fabricated as zero.
    const legacy = record([judgedTrial("legacy", 0, [judgeAssertion(0.8)])], {
      caseIds: ["legacy"], repetitions: 1, plannedTrials: 1, judge: judgeConfig,
    });
    const legacyHtml = renderBenchmarkHtml(legacy);
    expect(legacyHtml).toContain("provenance: derived");
    expect(legacyHtml).toContain("legacy record; counts derived from judge evidence");
    const ambiguousTrial = judgedTrial("failed", 0, [], { verdict: "fail" });
    ambiguousTrial.result = { ...ambiguousTrial.result, status: "task_failure", stopReason: "turn_failed" };
    const ambiguous = record([ambiguousTrial], {
      caseIds: ["failed"], repetitions: 1, plannedTrials: 1, judge: judgeConfig,
    });
    const ambiguousHtml = renderBenchmarkHtml(ambiguous);
    expect(ambiguousHtml).toContain("<dt>Observed judge score</dt><dd>Unknown</dd>");
    expect(ambiguousHtml).toContain("provenance: derived");
    expect(ambiguousHtml).toContain("judge assertions: 0/unknown (Unknown)");
    expect(ambiguousHtml).toContain("valid assertions: 0/unknown (unknown)");
  });

  it("escapes hostile candidate routes and preserves matrix condition labels in HTML", () => {
    const hostileProvider = "<img src=x onerror=alert(1)>";
    const hostileModel = "<b>model</b>";
    const run = matrixRunRecord({
      caseIds: ["one"], repetitions: 1,
    });
    const alpha = run.candidates!.find((item) => item.id === "alpha")!;
    alpha.provider = hostileProvider;
    alpha.model = hostileModel;
    for (const item of run.trials) {
      if (item.candidateId !== "alpha") continue;
      item.result = {
        ...item.result,
        activation: { ...item.result.activation!, provider: hostileProvider, model: hostileModel },
      };
    }
    const parsed = parseBenchmarkRunRecord(run);
    const html = renderBenchmarkHtml(parsed);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>model</b>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;b&gt;model&lt;/b&gt;");
  });
});


describe("benchmark report P1.6/P1.7 evidence fields", () => {
  const p1Usage = (inputTokens: number, status: "complete" | "partial" | "unknown" | "none"): BenchmarkUsage => {
    if (status === "none") return { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 0, accounted: 0, status } };
    if (status === "unknown") return { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 2, accounted: 0, status } };
    return {
      inputTokens, outputTokens: 0, costUsd: null, source: "host",
      coverage: { started: status === "partial" ? 2 : 1, accounted: 1, status },
    };
  };
  const p1Trial = (overrides: Partial<BenchmarkTrial> = {}): BenchmarkTrial => ({
    id: "000000", caseId: "one", repetition: 0,
    result: completedResult({ output: "yes" }),
    grade: { verdict: "pass", assertions: [{ kind: "equals", passed: true }] },
    ...overrides,
  });
  const p1Record = (trials: BenchmarkTrial[], overrides: Partial<BenchmarkRunRecord> = {}): BenchmarkRunRecord =>
    runRecord(trials, { caseIds: ["one"], repetitions: 1, plannedTrials: 1, ...overrides });
  const partialCapture = {
    completeness: "partial" as const, trialStatus: "task_timeout" as const,
    files: 1, bytes: 4, omittedFiles: 0, omittedBytes: 0, reason: "trial_incomplete" as const,
  };
  const timeoutTrial = (workspace?: BenchmarkTrial["workspace"]): BenchmarkTrial => p1Trial({
    result: completedResult({
      status: "task_timeout", output: "", turns: [], stopReason: "not_started",
    }),
    grade: { verdict: "fail", assertions: [] },
    ...(workspace !== undefined ? { workspace } : {}),
  });

  it("keeps legacy v2 records free of new optional fields and summary shapes", () => {
    const legacy = p1Record([p1Trial()]);
    const parsed = parseBenchmarkRunRecord(legacy);
    expect(parsed.budget).toBeUndefined();
    const summary = summarizeBenchmarkRun(parsed);
    expect(summary).not.toHaveProperty("budget");
    expect(summary.usage.inputTokens).toEqual({ observed: null, knownTrials: 0, unknownTrials: 1, complete: false });
    expect(summary.usage.inputTokens).not.toHaveProperty("coverage");
    expect(summary.judgeUsage.inputTokens).not.toHaveProperty("coverage");
    expect(summary.interactionUsage.inputTokens).not.toHaveProperty("coverage");
    const html = renderBenchmarkHtml(parsed);
    expect(html).not.toContain("<dt>Budget</dt>");
    expect(html).not.toContain("Partial workspace capture");
    expect(html).not.toContain("<p>Progress:");
    expect(html).not.toContain("Interruption reason:");
  });

  it("adds the usage coverage summary only when at least one entry carries coverage", () => {
    const complete = p1Record([p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(10, "complete") }) })]);
    const completeSummary = summarizeBenchmarkRun(parseBenchmarkRunRecord(complete));
    expect(completeSummary.usage.inputTokens).toEqual({
      observed: 10, knownTrials: 1, unknownTrials: 0, complete: true,
      coverage: { completeEntries: 1, partialEntries: 0, unknownEntries: 0, missingEntries: 0, startedCalls: 1, accountedCalls: 1 },
    });
    expect(completeSummary.usage.costUsd).toEqual({
      observed: null, knownTrials: 0, unknownTrials: 1, complete: false,
      coverage: { completeEntries: 0, partialEntries: 0, unknownEntries: 1, missingEntries: 0, startedCalls: 1, accountedCalls: 1 },
    });
    const html = renderBenchmarkHtml(parseBenchmarkRunRecord(complete));
    expect(html).toContain("coverage complete 1 / partial 0 / unknown 0 / missing 0 (calls accounted/started 1/1)");

    const partial = p1Record([p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(10, "partial") }) })]);
    const partialSummary = summarizeBenchmarkRun(parseBenchmarkRunRecord(partial));
    expect(partialSummary.usage.inputTokens).toEqual({
      observed: 10, knownTrials: 1, unknownTrials: 0, complete: false,
      coverage: { completeEntries: 0, partialEntries: 1, unknownEntries: 0, missingEntries: 0, startedCalls: 2, accountedCalls: 1 },
    });
    expect(renderBenchmarkHtml(parseBenchmarkRunRecord(partial))).toContain("10 observed (partial)");

    const unknown = p1Record([p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(0, "unknown") }) })]);
    const unknownSummary = summarizeBenchmarkRun(parseBenchmarkRunRecord(unknown));
    expect(unknownSummary.usage.inputTokens).toEqual({
      observed: null, knownTrials: 0, unknownTrials: 1, complete: false,
      coverage: { completeEntries: 0, partialEntries: 0, unknownEntries: 1, missingEntries: 0, startedCalls: 2, accountedCalls: 0 },
    });

    const none = p1Record([p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(0, "none") }) })]);
    const noneSummary = summarizeBenchmarkRun(parseBenchmarkRunRecord(none));
    expect(noneSummary.usage.inputTokens).toEqual({
      observed: 0, knownTrials: 1, unknownTrials: 0, complete: true,
      coverage: { completeEntries: 1, partialEntries: 0, unknownEntries: 0, missingEntries: 0, startedCalls: 0, accountedCalls: 0 },
    });
    expect(noneSummary.usage.costUsd).toMatchObject({ observed: 0, complete: true });

    // Missing planned trials are reported as missing entries in the coverage block.
    const missing = p1Record([p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(10, "complete") }) })], {
      caseIds: ["one", "two"], repetitions: 1, plannedTrials: 2, status: "incomplete",
    });
    expect(summarizeBenchmarkRun(parseBenchmarkRunRecord(missing)).usage.inputTokens.coverage).toMatchObject({
      completeEntries: 1, unknownEntries: 0, missingEntries: 1, startedCalls: 1, accountedCalls: 1,
    });
  });

  it("validates progress evidence and interruption reasons", () => {
    const snapshot = buildProgressSnapshot({
      sequence: 1, phase: "drive", elapsedMs: 100, heartbeatAt: 1_700_000_000_000, lastActivityAt: 1_700_000_000_000,
      turnStarted: 1, turnCompleted: 0, turnOutputs: [], usage: { inputTokens: 10, outputTokens: 0, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } },
      activity: { graphs: { total: 2, active: 1 }, nodes: { total: 2, active: 1 }, loops: { total: 0, active: 0 }, teams: { total: 0, active: 0 }, agents: { total: 3, active: 2 } },
    });
    const progress = progressEvidence({ snapshots: 1, lastSnapshot: snapshot, stalled: false, stallTimeoutMs: 1_000 });
    const withProgress = p1Record([p1Trial({ result: completedResult({ output: "yes", progress }) })]);
    const parsed = parseBenchmarkRunRecord(withProgress);
    expect(parsed.trials[0]!.result.progress).toEqual(progress);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Progress: last phase drive; elapsed 100 ms; snapshots 1; stalled: no (threshold 1000 ms); turns 1/0; graphs 1/2; loops 0/0; teams 0/0; agents 2/3.");

    const timedOut = timeoutTrial();
    timedOut.result = { ...timedOut.result, progress };
    expect(parseBenchmarkRunRecord(p1Record([timedOut])).trials[0]!.result.progress).toEqual(progress);

    // Invalid progress evidence: unconfirmed result, malformed bounds, missing last.
    const unconfirmed = p1Trial({ result: completedResult({ output: "yes", terminationConfirmed: false, progress }) });
    unconfirmed.grade = { verdict: "unscored", assertions: [], error: "Termination could not be confirmed." };
    expect(() => parseBenchmarkRunRecord(p1Record([unconfirmed], { status: "incomplete" })))
      .toThrow("Benchmark progress evidence requires confirmed termination");
    const badProgress = p1Record([p1Trial({ result: completedResult({ output: "yes", progress: { snapshots: 1, stalled: false, stallTimeoutMs: 1_000 } }) })]);
    expect(() => parseBenchmarkRunRecord(badProgress)).toThrow();
    const badThreshold = p1Record([p1Trial({ result: completedResult({ output: "yes", progress: { ...progress!, stallTimeoutMs: 999 } }) })]);
    expect(() => parseBenchmarkRunRecord(badThreshold)).toThrow();
    const badTurns = p1Record([p1Trial({ result: completedResult({ output: "yes", progress: { ...progress!, last: { ...progress!.last!, turns: { started: 0, completed: 1 } } } }) })]);
    expect(() => parseBenchmarkRunRecord(badTurns)).toThrow();

    const cancelledResult = completedResult({
      status: "cancelled", output: "", turns: [], stopReason: "not_started",
      usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 0, accounted: 0, status: "none" } },
      interruptionReason: "budget_exceeded",
    });
    const cancelledTrial = p1Trial({ result: cancelledResult, grade: { verdict: "unscored", assertions: [] } });
    const cancelled = parseBenchmarkRunRecord(p1Record([cancelledTrial], { status: "incomplete" }));
    expect(cancelled.trials[0]!.result.interruptionReason).toBe("budget_exceeded");
    expect(renderBenchmarkHtml(cancelled)).toContain("Interruption reason: budget_exceeded");
    const wrongStatus = p1Record([p1Trial({ result: completedResult({ output: "yes", interruptionReason: "budget_exceeded" }) })]);
    expect(() => parseBenchmarkRunRecord(wrongStatus)).toThrow("Benchmark interruption reason is only valid for cancelled results");
    const unknownReason = p1Record([p1Trial({ result: { ...cancelledResult, interruptionReason: "budget_unknown" as const }, grade: { verdict: "unscored", assertions: [] } })], { status: "incomplete" });
    expect(parseBenchmarkRunRecord(unknownReason).trials[0]!.result.interruptionReason).toBe("budget_unknown");
  });

  it("accepts partial workspace captures on incomplete trials and completed unscored trials", () => {
    const evidence = {
      fixtureDigest: "b".repeat(64), resultDigest: "c".repeat(64),
      artifactDirectory: "artifacts/000000/workspace", changes: [], capture: partialCapture,
    };
    const timedOut = timeoutTrial(evidence);
    const parsed = parseBenchmarkRunRecord(p1Record([timedOut]));
    expect(parsed.trials[0]!.workspace?.capture).toEqual(partialCapture);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Partial workspace capture (trial status: task_timeout; reason: trial_incomplete)");
    expect(html).toContain("artifacts: <code>artifacts/000000/workspace</code>");

    const completedPartial = p1Trial({
      workspace: {
        ...evidence,
        capture: { ...partialCapture, trialStatus: "completed", reason: "bounds", omittedFiles: 1, omittedBytes: 5, omittedPaths: ["huge.bin"] },
      },
      grade: { verdict: "unscored", assertions: [], error: "Workspace evidence could not be captured within supported file limits." },
    });
    const completedParsed = parseBenchmarkRunRecord(p1Record([completedPartial], { status: "incomplete" }));
    expect(completedParsed.trials[0]!.workspace?.capture?.reason).toBe("bounds");
    expect(renderBenchmarkHtml(completedParsed)).toContain("1 omitted");
  });

  it("rejects partial evidence that claims completeness, supports assertions or mismatch status", () => {
    const base = {
      fixtureDigest: "b".repeat(64), resultDigest: "c".repeat(64),
      artifactDirectory: "artifacts/000000/workspace", changes: [],
    };
    const expectInvalid = (trialValue: BenchmarkTrial, pattern: string | RegExp, recordOverrides: Partial<BenchmarkRunRecord> = {}) => {
      expect(() => parseBenchmarkRunRecord(p1Record([trialValue], recordOverrides))).toThrow(pattern);
    };
    // Partial capture on a scored completed trial is forbidden.
    expectInvalid(p1Trial({ workspace: { ...base, capture: { ...partialCapture, trialStatus: "completed" } } }),
      "Benchmark partial workspace capture cannot support a scored completed trial", { status: "incomplete" });
    // Partial capture on completed unscored needs a grade error and zero assertions.
    expectInvalid(p1Trial({
      workspace: { ...base, capture: { ...partialCapture, trialStatus: "completed" } },
      grade: { verdict: "unscored", assertions: [] },
    }), "Benchmark partial workspace capture cannot support a scored completed trial", { status: "incomplete" });
    // Partial capture on completed with assertions is also rejected.
    expectInvalid(p1Trial({
      workspace: { ...base, capture: { ...partialCapture, trialStatus: "completed" } },
      grade: { verdict: "unscored", assertions: [{ kind: "equals", passed: true }], error: "x" },
    }), "Benchmark partial workspace capture cannot support a scored completed trial", { status: "incomplete" });
    // Partial capture needs a reason.
    const noReason = timeoutTrial({
      ...base,
      capture: { completeness: "partial", trialStatus: "task_timeout", files: 1, bytes: 4, omittedFiles: 0, omittedBytes: 0 },
    });
    expectInvalid(noReason, "Benchmark partial workspace capture requires a reason");
    // Complete capture cannot describe an incomplete or partially omitted workspace.
    const completeOnTimeout = timeoutTrial({
      ...base,
      capture: { completeness: "complete", trialStatus: "task_timeout", files: 1, bytes: 4, omittedFiles: 0, omittedBytes: 0 },
    });
    expectInvalid(completeOnTimeout, "Benchmark complete workspace capture must describe a complete trial workspace");
    const completeWithOmissions = p1Trial({
      workspace: { ...base, capture: { completeness: "complete", trialStatus: "completed", files: 1, bytes: 4, omittedFiles: 1, omittedBytes: 4 } },
    });
    expectInvalid(completeWithOmissions, "Benchmark complete workspace capture must describe a complete trial workspace");
    // Capture status must match result status.
    const mismatch = timeoutTrial({
      ...base,
      capture: { ...partialCapture, trialStatus: "completed" },
    });
    expectInvalid(mismatch, "Benchmark workspace capture status does not match the trial result");
    // Capture requires confirmed termination.
    const unconfirmed = timeoutTrial({
      ...base,
      capture: partialCapture,
    });
    unconfirmed.result = { ...unconfirmed.result, terminationConfirmed: false };
    expectInvalid(unconfirmed, "Benchmark workspace capture requires confirmed termination", { status: "incomplete" });
    // A legacy workspace record without capture is still only valid for completed confirmation.
    const legacyOnTimeout = timeoutTrial({ ...base });
    expectInvalid(legacyOnTimeout, "Benchmark workspace evidence requires confirmed task completion");
    // Partial evidence may not support file/command assertion evidence (belt and braces).
    const assertionTrial = timeoutTrial({ ...base, capture: partialCapture });
    assertionTrial.grade = {
      verdict: "unscored", assertions: [{ kind: "file_contains", path: "src/sum.mjs", passed: true }], error: "x",
    };
    expectInvalid(assertionTrial, "Benchmark partial workspace capture cannot support file or command assertions");
  });

  it("validates budget blocks, summarizes them and renders HTML details", () => {
    const trialValue = p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(10, "complete") }) });
    const entries = collectBudgetEntries([trialValue]);
    const makeBudget = (limits: BenchmarkRunBudgetRecord["limits"], elapsedMs = 10) => evaluateBenchmarkBudget({
      limits, entries, elapsedMs,
      trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 0 },
    });
    const within = { ...p1Record([trialValue]), budget: makeBudget({ inputTokens: 100 }) };
    const parsedWithin = parseBenchmarkRunRecord(within);
    expect(parsedWithin.budget?.status).toBe("within");
    const summary = summarizeBenchmarkRun(parsedWithin);
    expect(summary.budget).toEqual(parsedWithin.budget);
    const html = renderBenchmarkHtml(parsedWithin);
    expect(html).toContain("<dt>Budget</dt><dd>Status: within; limits: inputTokens 100; trigger: none; elapsed 10 ms;");
    expect(html).toContain("trials started 1, unstarted 0, cancelled 0, recorded 1, planned 1.");

    // A budget that is exceeded or unknown may never certify a completed run.
    const exceeded = { ...p1Record([trialValue], { status: "incomplete" }), budget: makeBudget({ inputTokens: 5 }) };
    expect(parseBenchmarkRunRecord(exceeded).budget?.trigger).toEqual({ dimension: "inputTokens", reason: "limit_reached" });
    expect(renderBenchmarkHtml(parseBenchmarkRunRecord(exceeded))).toContain("Status: exceeded");
    expect(() => parseBenchmarkRunRecord({ ...p1Record([trialValue]), budget: makeBudget({ inputTokens: 5 }) }))
      .toThrow("Benchmark completed result requires a within run budget");

    const unknownUsage = p1Trial({ result: completedResult({ output: "yes", usage: p1Usage(10, "complete") }) });
    const unknownBudget = evaluateBenchmarkBudget({
      limits: { costUsd: 5 }, entries: collectBudgetEntries([unknownUsage]), elapsedMs: 10,
      trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 0 },
    });
    expect(parseBenchmarkRunRecord({ ...p1Record([unknownUsage], { status: "incomplete" }), budget: unknownBudget }).budget?.status).toBe("unknown");
    expect(() => parseBenchmarkRunRecord({ ...p1Record([unknownUsage]), budget: unknownBudget }))
      .toThrow("Benchmark completed result requires a within run budget");

    const invalidBudgets: Array<[BenchmarkRunBudgetRecord, string | RegExp]> = [
      [{ ...makeBudget({ inputTokens: 100 }), trigger: { dimension: "inputTokens", reason: "usage_unknown" } }, "within status must not carry a trigger"],
      [{ ...makeBudget({ inputTokens: 5 }), trigger: undefined } as unknown as BenchmarkRunBudgetRecord, "stop status requires a trigger"],
      [{ ...makeBudget({ inputTokens: 100 }), status: "exceeded", trigger: { dimension: "wallMs", reason: "limit_reached" } }, "trigger dimension is not limited"],
      [{ ...makeBudget({ inputTokens: 100 }), status: "exceeded", trigger: { dimension: "inputTokens", reason: "usage_unknown" } }, "exceeded status requires a limit trigger"],
      [{ ...makeBudget({ inputTokens: 100 }), status: "unknown", trigger: { dimension: "inputTokens", reason: "limit_reached" } }, "unknown status requires an unknown-usage trigger"],
      [{ ...makeBudget({ wallMs: 100 }, 10), status: "exceeded", trigger: { dimension: "wallMs", reason: "limit_reached" } }, "exceeded status conflicts with its wall limit"],
      [{ ...makeBudget({ inputTokens: 100 }), observed: { ...makeBudget({ inputTokens: 100 }).observed, total: { inputTokens: 99, outputTokens: null, costUsd: null } } }, "observed totals are inconsistent"],
      [{ ...makeBudget({ inputTokens: 100 }), coverage: { ...makeBudget({ inputTokens: 100 }).coverage, inputTokens: { status: "complete", knownEntries: 5, completeEntries: 1, partialEntries: 1, unknownEntries: 2 } } }, "coverage counts are inconsistent"],
      [{ ...makeBudget({ inputTokens: 100 }), coverage: { ...makeBudget({ inputTokens: 100 }).coverage, inputTokens: { status: "partial", knownEntries: 1, completeEntries: 1, partialEntries: 0, unknownEntries: 0 } } }, "coverage status is inconsistent with its counts"],
      [{ ...makeBudget({ inputTokens: 100 }), trials: { planned: 1, recorded: 2, started: 1, unstarted: 0, cancelled: 0 } }, "trial accounting is inconsistent"],
      [{ ...makeBudget({ inputTokens: 100 }), trials: { planned: 1, recorded: 1, started: 2, unstarted: 0, cancelled: 0 } }, "trial accounting is inconsistent"],
      [{ ...makeBudget({ inputTokens: 100 }), trials: { planned: 1, recorded: 1, started: 1, unstarted: 2, cancelled: 0 } }, "trial accounting is inconsistent"],
      [{ ...makeBudget({ inputTokens: 100 }), trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 2, reused: 2 } }, "trial accounting is inconsistent"],
      [{ ...makeBudget({ inputTokens: 100 }), status: "unknown", trigger: { dimension: "inputTokens", reason: "usage_unknown" }, coverage: { ...makeBudget({ inputTokens: 100 }).coverage, inputTokens: { status: "complete", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 0 } } }, "unknown status requires incomplete coverage"],
    ];
    for (const [budget, pattern] of invalidBudgets) {
      const broken = { ...p1Record([trialValue], { status: "incomplete" }), budget };
      expect(() => parseBenchmarkRunRecord(broken), JSON.stringify(budget)).toThrow(pattern);
    }
    // An initial (empty) budget block must be report-valid.
    const initial = { ...p1Record([], { caseIds: ["one"], repetitions: 1, plannedTrials: 1, status: "incomplete", completedAt: undefined }), budget: initialBudgetRecord({ inputTokens: 100 }, 1) };
    expect(parseBenchmarkRunRecord(initial).budget?.status).toBe("within");
  });
});
