/**
 * Offline grader self-tests (`bench test-graders`).
 *
 * Every grader test runs the real grading pipeline against a synthetic worker
 * result. `llm_judge` tests inject a canned transport, so no DSH host boots and
 * no model request is ever made.
 */

import { sha256Hex } from "./digest.ts";
import { gradeBenchmarkTrial } from "./grading.ts";
import { BenchmarkJudgeTransportError, type BenchmarkJudgeTransport } from "./judge.ts";
import type {
  BenchmarkAssertionKind,
  BenchmarkGraderTest,
  BenchmarkJudgeConfig,
  BenchmarkWorkerResult,
  LoadedBenchmarkSuite,
} from "./types.ts";

export interface BenchmarkGraderTestResult {
  id: string;
  kind: BenchmarkAssertionKind;
  expected: { passed: boolean; verdict: "pass" | "fail" | "unscored"; role?: string; preset?: string };
  observed: { passed: boolean; verdict: "pass" | "fail" | "unscored"; error?: string; role?: string; preset?: string };
  matched: boolean;
  error?: string;
}

export interface BenchmarkGraderCoverage {
  complete: boolean;
  missing: Array<{ kind: BenchmarkAssertionKind; polarity: "positive" | "negative" }>;
  missingJudgeInfra: boolean;
  /** The suite selects judge presets but no sample asserts preset activation. */
  missingJudgePreset: boolean;
}

export interface BenchmarkGraderTestReport {
  suite: string;
  tests: BenchmarkGraderTestResult[];
  coverage: BenchmarkGraderCoverage;
  matched: boolean;
}

function syntheticResult(test: BenchmarkGraderTest): BenchmarkWorkerResult {
  const status = test.input.status ?? "completed";
  const stopReason = test.input.stopReason
    ?? (status === "completed" ? "turns_complete" : test.input.turns?.length ? "turn_failed" : "not_started");
  let turns = (test.input.turns ?? []).map((turn, index) => ({
    index: turn.index ?? index,
    output: turn.output,
    chars: turn.output.length,
    truncated: false,
  }));
  if (turns.length === 0 && test.input.output !== undefined) {
    turns = [{ index: 0, output: test.input.output, chars: test.input.output.length, truncated: false }];
  }
  const output = test.input.output ?? turns.at(-1)?.output ?? "";
  const completed = status === "completed";
  const finalReplyInput = test.input.finalReply;
  return {
    protocolVersion: 2,
    status,
    output,
    turns,
    stopReason,
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 1,
    terminationConfirmed: true,
    ...(completed && turns.length > 0 && finalReplyInput !== undefined
      ? {
        finalReply: {
          output: finalReplyInput.output,
          chars: finalReplyInput.output.length,
          truncated: finalReplyInput.truncated ?? false,
          source: finalReplyInput.source,
          turn: finalReplyInput.turn,
        },
      }
      : {}),
    ...(completed ? {
      activation: { roleId: "primary", provider: "grader", model: "self-test", promptDigest: sha256Hex("grader-self-test") },
      runtime: { dshVersion: "offline", roleboxVersion: "offline" },
    } : {}),
    ...(test.input.observations ? { observations: test.input.observations } : {}),
  };
}

/**
 * Canned offline judge. It echoes the requested role by default so a wrong
 * selection in the grading pipeline surfaces as a mismatch; `activatedRole`
 * overrides the claim and `null` reports no activation at all.
 */
function cannedJudgeTransport(test: BenchmarkGraderTest): BenchmarkJudgeTransport {
  return async (request) => {
    const sample = test.expect.judge;
    if (!sample) return { protocolVersion: 1, status: "infra_error", durationMs: 1, terminationConfirmed: true, diagnostic: "Missing canned judge sample." };
    if ("kind" in sample) {
      if (sample.kind === "timeout") {
        return { protocolVersion: 1, status: "timeout", durationMs: 1, terminationConfirmed: true, diagnostic: "Canned judge timeout." };
      }
      throw new BenchmarkJudgeTransportError(sample.diagnostic ?? "Canned judge infrastructure failure.");
    }
    const activatedRole = sample.activatedRole === null ? undefined : sample.activatedRole ?? request.roleId;
    const activation = request.roleId === undefined || activatedRole === undefined
      ? undefined
      : {
        roleId: activatedRole,
        provider: request.provider,
        model: request.model,
        promptDigest: sha256Hex(`grader:${activatedRole}`),
      };
    const activatedPreset = sample.activatedPreset === null ? undefined : sample.activatedPreset ?? request.preset?.id;
    const presetActivation = request.preset === undefined || activatedPreset === undefined
      ? undefined
      : {
        id: activatedPreset,
        source: request.preset.source,
        digest: request.preset.digest,
        modulesDigest: sha256Hex(`grader-preset:${activatedPreset}`),
        moduleCount: 1,
        promptVerified: request.preset.promptContains !== undefined,
      };
    return {
      protocolVersion: 1,
      status: "completed",
      durationMs: 1,
      terminationConfirmed: true,
      verdict: { verdict: sample.verdict, score: sample.score, reason: sample.reason, evidence: sample.evidence },
      ...(sample.usage ? { usage: sample.usage } : {}),
      outputDigest: sha256Hex(JSON.stringify(sample)),
      ...(activation ? { activation } : {}),
      ...(presetActivation ? { presetActivation } : {}),
    };
  };
}

/** The judge configuration actually used by a self-test sample. */
function selfTestJudge(loaded: LoadedBenchmarkSuite): BenchmarkJudgeConfig {
  return loaded.judge ?? {
    provider: "grader", model: "self-test", plugins: [], env: [], timeoutMs: 1_000, roles: [],
  };
}

export function coverageFor(loaded: LoadedBenchmarkSuite): BenchmarkGraderCoverage {
  const missing: BenchmarkGraderCoverage["missing"] = [];
  if (!loaded.graders) return { complete: false, missing, missingJudgeInfra: false, missingJudgePreset: false };
  const kinds = new Set<BenchmarkAssertionKind>();
  for (const item of loaded.cases) for (const assertion of item.assertions) kinds.add(assertion.kind);
  const tests = loaded.graders.tests;
  for (const kind of kinds) {
    const positive = tests.some((test) => test.assertion.kind === kind && test.expect.verdict === "pass");
    const negative = tests.some((test) => test.assertion.kind === kind && test.expect.verdict === "fail");
    if (!positive) missing.push({ kind, polarity: "positive" });
    if (!negative) missing.push({ kind, polarity: "negative" });
  }
  const missingJudgeInfra = kinds.has("llm_judge") && !tests.some((test) =>
    test.assertion.kind === "llm_judge" && test.expect.judge !== undefined
    && "kind" in test.expect.judge && (test.expect.judge.kind === "infra" || test.expect.judge.kind === "timeout"));
  // Selecting judge presets is a condition; at least one sample must prove the
  // pipeline carries and verifies the preset activation.
  const missingJudgePreset = (loaded.judge?.presets?.length ?? 0) > 0 && !tests.some((test) =>
    test.assertion.kind === "llm_judge" && test.expect.judge !== undefined
    && !("kind" in test.expect.judge) && test.expect.judge.preset !== undefined);
  return {
    complete: missing.length === 0 && !missingJudgeInfra && !missingJudgePreset,
    missing,
    missingJudgeInfra,
    missingJudgePreset,
  };
}

/** Run every grader self-test in file order against the real grading pipeline. */
export async function testBenchmarkGraders(loaded: LoadedBenchmarkSuite): Promise<BenchmarkGraderTestReport> {
  const tests: BenchmarkGraderTestResult[] = [];
  const judge = selfTestJudge(loaded);
  for (const test of loaded.graders?.tests ?? []) {
    const workspace = loaded.graders?.workspaces[test.id];
    const result = syntheticResult(test);
    const grade = await gradeBenchmarkTrial(
      { id: test.id, prompt: "", assertions: [test.assertion] },
      result,
      {
        ...(workspace ? { workspace: workspace.fixture } : {}),
        ...(workspace?.checks ? { checks: workspace.checks } : {}),
        ...(test.assertion.kind === "llm_judge" ? { judge } : {}),
        ...(test.assertion.kind === "llm_judge" ? { judgeTransport: cannedJudgeTransport(test) } : {}),
      },
    );
    const observedRole = grade.assertions
      .flatMap((assertion) => assertion.judge?.activation ? [assertion.judge.activation.roleId] : [])[0];
    const observedPreset = grade.assertions
      .flatMap((assertion) => assertion.judge?.preset ? [assertion.judge.preset.id] : [])[0];
    const observed = {
      passed: grade.verdict === "pass",
      verdict: grade.verdict,
      ...(grade.error ? { error: grade.error } : {}),
      ...(observedRole !== undefined ? { role: observedRole } : {}),
      ...(observedPreset !== undefined ? { preset: observedPreset } : {}),
    };
    const sample = test.expect.judge;
    const expectedRole = sample !== undefined && !("kind" in sample) ? sample.role : undefined;
    const expectedPreset = sample !== undefined && !("kind" in sample) ? sample.preset : undefined;
    const matched = observed.passed === test.expect.passed
      && observed.verdict === test.expect.verdict
      && (test.expect.errorContains === undefined || (grade.error ?? "").includes(test.expect.errorContains))
      && (expectedRole === undefined || observed.verdict === "unscored" || observed.role === expectedRole)
      && (expectedPreset === undefined || observed.verdict === "unscored" || observed.preset === expectedPreset);
    tests.push({
      id: test.id,
      kind: test.assertion.kind,
      expected: {
        passed: test.expect.passed,
        verdict: test.expect.verdict,
        ...(expectedRole !== undefined ? { role: expectedRole } : {}),
        ...(expectedPreset !== undefined ? { preset: expectedPreset } : {}),
      },
      observed,
      matched,
      ...(matched ? {} : { error: "The observed grading outcome did not match the expectation." }),
    });
  }
  const coverage = coverageFor(loaded);
  return {
    suite: loaded.suite.id,
    tests,
    coverage,
    matched: tests.every((test) => test.matched) && coverage.complete,
  };
}
