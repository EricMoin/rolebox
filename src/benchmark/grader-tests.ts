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
  BenchmarkWorkerResult,
  LoadedBenchmarkSuite,
} from "./types.ts";

export interface BenchmarkGraderTestResult {
  id: string;
  kind: BenchmarkAssertionKind;
  expected: { passed: boolean; verdict: "pass" | "fail" | "unscored" };
  observed: { passed: boolean; verdict: "pass" | "fail" | "unscored"; error?: string };
  matched: boolean;
  error?: string;
}

export interface BenchmarkGraderCoverage {
  complete: boolean;
  missing: Array<{ kind: BenchmarkAssertionKind; polarity: "positive" | "negative" }>;
  missingJudgeInfra: boolean;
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
  return {
    protocolVersion: 2,
    status,
    output,
    turns,
    stopReason,
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 1,
    terminationConfirmed: true,
    ...(completed ? {
      activation: { roleId: "primary", provider: "grader", model: "self-test", promptDigest: sha256Hex("grader-self-test") },
      runtime: { dshVersion: "offline", roleboxVersion: "offline" },
    } : {}),
    ...(test.input.observations ? { observations: test.input.observations } : {}),
  };
}

function cannedJudgeTransport(test: BenchmarkGraderTest): BenchmarkJudgeTransport {
  return async () => {
    const sample = test.expect.judge;
    if (!sample) return { protocolVersion: 1, status: "infra_error", durationMs: 1, terminationConfirmed: true, diagnostic: "Missing canned judge sample." };
    if ("kind" in sample) {
      if (sample.kind === "timeout") {
        return { protocolVersion: 1, status: "timeout", durationMs: 1, terminationConfirmed: true, diagnostic: "Canned judge timeout." };
      }
      throw new BenchmarkJudgeTransportError(sample.diagnostic ?? "Canned judge infrastructure failure.");
    }
    return {
      protocolVersion: 1,
      status: "completed",
      durationMs: 1,
      terminationConfirmed: true,
      verdict: { verdict: sample.verdict, score: sample.score, reason: sample.reason, evidence: sample.evidence },
      ...(sample.usage ? { usage: sample.usage } : {}),
      outputDigest: sha256Hex(JSON.stringify(sample)),
    };
  };
}

export function coverageFor(loaded: LoadedBenchmarkSuite): BenchmarkGraderCoverage {
  const missing: BenchmarkGraderCoverage["missing"] = [];
  if (!loaded.graders) return { complete: false, missing, missingJudgeInfra: false };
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
  return { complete: missing.length === 0 && !missingJudgeInfra, missing, missingJudgeInfra };
}

/** Run every grader self-test in file order against the real grading pipeline. */
export async function testBenchmarkGraders(loaded: LoadedBenchmarkSuite): Promise<BenchmarkGraderTestReport> {
  const tests: BenchmarkGraderTestResult[] = [];
  for (const test of loaded.graders?.tests ?? []) {
    const workspace = loaded.graders?.workspaces[test.id];
    const result = syntheticResult(test);
    const grade = await gradeBenchmarkTrial(test.assertion.kind === "llm_judge"
      ? { id: test.id, prompt: "", assertions: [test.assertion] }
      : { id: test.id, prompt: "", assertions: [test.assertion] }, result, {
      ...(workspace ? { workspace: workspace.fixture } : {}),
      ...(workspace?.checks ? { checks: workspace.checks } : {}),
      ...(test.assertion.kind === "llm_judge" ? { judge: { provider: "grader", model: "self-test", plugins: [], env: [], timeoutMs: 1_000 } } : {}),
      ...(test.assertion.kind === "llm_judge" ? { judgeTransport: cannedJudgeTransport(test) } : {}),
    });
    const observed = {
      passed: grade.verdict === "pass",
      verdict: grade.verdict,
      ...(grade.error ? { error: grade.error } : {}),
    };
    const matched = observed.passed === test.expect.passed
      && observed.verdict === test.expect.verdict
      && (test.expect.errorContains === undefined || (grade.error ?? "").includes(test.expect.errorContains));
    tests.push({
      id: test.id,
      kind: test.assertion.kind,
      expected: { passed: test.expect.passed, verdict: test.expect.verdict },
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
