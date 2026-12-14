import { describe, expect, it } from "vitest";
import { gradeBenchmarkResult, gradeBenchmarkTrial, selectDrivenOutput } from "../../src/benchmark/grading.ts";
import { BenchmarkJudgeTransportError, type BenchmarkJudgeRequest, type BenchmarkJudgeResponse, type BenchmarkJudgeTransport } from "../../src/benchmark/judge.ts";
import { sha256Hex } from "../../src/benchmark/digest.ts";
import type { BenchmarkAssertion, BenchmarkCase, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";
import { completedResult, observations, PROMPT_DIGEST } from "./fixtures/records.ts";

const item: BenchmarkCase = { id: "one", prompt: "Reply hello", assertions: [{ kind: "equals", value: "hello" }, { kind: "contains", value: "ell" }] };
const result: BenchmarkWorkerResult = {
  protocolVersion: 2, status: "completed", output: "hello",
  turns: [{ index: 0, output: "hello", chars: 5, truncated: false }], stopReason: "turns_complete",
  durationMs: 10, terminationConfirmed: true,
  activation: { roleId: "example-role", provider: "example-provider", model: "model-name", promptDigest: PROMPT_DIGEST },
  usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
};

const judgeConfig = { provider: "judge-provider", model: "judge-model", plugins: [], env: [], timeoutMs: 5_000 };

function caseWith(...assertions: BenchmarkAssertion[]): BenchmarkCase {
  return { id: "one", prompt: "Reply hello", assertions };
}

function turns(...outputs: string[]): NonNullable<BenchmarkWorkerResult["turns"]> {
  return outputs.map((output, index) => ({ index, output, chars: output.length, truncated: false }));
}

function judgeResponse(overrides: Partial<BenchmarkJudgeResponse> = {}): BenchmarkJudgeResponse {
  return {
    protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
    verdict: { verdict: "pass", score: 0.9, reason: "Matches the rubric.", evidence: ["quoted evidence"] },
    outputDigest: "e".repeat(64),
    usage: { inputTokens: 12, outputTokens: 6, costUsd: null, source: "host" },
    ...overrides,
  };
}

describe("benchmark text grading", () => {
  it("requires every exact and substring assertion to pass without silent trimming", async () => {
    expect(await gradeBenchmarkTrial(item, result)).toEqual({ verdict: "pass", assertions: [{ kind: "equals", passed: true }, { kind: "contains", passed: true }] });
    const newline = { ...result, output: "hello\n", turns: turns("hello\n") };
    // The exact assertion is not trimmed and the first failure short-circuits.
    const grade = await gradeBenchmarkTrial(item, newline);
    expect(grade.verdict).toBe("fail");
    expect(grade.assertions).toEqual([{ kind: "equals", passed: false, detail: expect.stringContaining("did not equal") }]);
    // When the exact assertion passes, the substring assertion is evaluated.
    expect((await gradeBenchmarkTrial(caseWith({ kind: "contains", value: "ell" }), newline)).verdict).toBe("pass");
  });

  it("counts task timeout as failure even if partial text meets every assertion", async () => {
    expect(await gradeBenchmarkTrial(item, { ...result, status: "task_timeout", stopReason: "turn_failed" })).toEqual({ verdict: "fail", assertions: [] });
  });

  it("counts a host-confirmed task failure as failure without scoring partial text", async () => {
    expect(await gradeBenchmarkTrial(item, { ...result, status: "task_failure", stopReason: "turn_failed" })).toEqual({ verdict: "fail", assertions: [] });
  });

  it("does not score infrastructure failures, invalid targets, cancellation or unconfirmed completion", async () => {
    for (const status of ["infra_error", "invalid", "cancelled"] as const) {
      expect(await gradeBenchmarkTrial(item, { ...result, status, turns: [], output: "", stopReason: "not_started" })).toEqual({ verdict: "unscored", assertions: [] });
    }
    expect((await gradeBenchmarkTrial(item, { ...result, terminationConfirmed: false })).verdict).toBe("unscored");
  });

  it("can assert deliberate empty output and does not pass an empty assertion set", async () => {
    expect((await gradeBenchmarkTrial(caseWith({ kind: "equals", value: "" }), completedResult({ output: "" }))).verdict).toBe("pass");
    // A validated suite always carries at least one assertion; the grading
    // pipeline itself is vacuously passing for a programmatic empty set.
    expect((await gradeBenchmarkTrial(caseWith(), result)).verdict).toBe("pass");
    expect((await gradeBenchmarkResult(caseWith(), result)).verdict).toBe("fail");
  });

  it("selects a driven turn by 1-based index and defaults to the final turn", () => {
    const multi = completedResult({ turns: turns("first", "second", "third"), output: "third" });
    expect(selectDrivenOutput({}, multi).output).toBe("third");
    expect(selectDrivenOutput({ turn: 1 }, multi).output).toBe("first");
    expect(selectDrivenOutput({ turn: 3 }, multi).output).toBe("third");
    expect(selectDrivenOutput({ turn: 4 }, multi)).toEqual({ found: false, output: "" });
  });

  it("fails an assertion that selects a turn the episode never produced", async () => {
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "equals", value: "second", turn: 2 }), result);
    expect(grade.verdict).toBe("fail");
    expect(grade.assertions[0]).toMatchObject({ kind: "equals", passed: false, detail: expect.stringContaining("selected turn") });
  });

  it("evaluates regex assertions with bounded flags and no sticky/global state", async () => {
    const multi = completedResult({ turns: turns("Alpha", "beta"), output: "beta" });
    expect((await gradeBenchmarkTrial(caseWith({ kind: "regex", pattern: "^alpha$", flags: "i", turn: 1 }), multi)).verdict).toBe("pass");
    const multiline = completedResult({ turns: turns("Alpha\nBeta"), output: "Alpha\nBeta" });
    expect((await gradeBenchmarkTrial(caseWith({ kind: "regex", pattern: "^Alpha.Beta$", flags: "s", turn: 1 }), multiline)).verdict).toBe("pass");
    const failing = await gradeBenchmarkTrial(caseWith({ kind: "regex", pattern: "^beta$", turn: 1 }), multi);
    expect(failing.verdict).toBe("fail");
    expect(failing.assertions[0]!.detail).toContain("pattern");
  });
});

describe("benchmark JSON schema grading", () => {
  const schema = {
    type: "object",
    required: ["status", "count"],
    additionalProperties: false,
    properties: {
      status: { enum: ["ok", "ready"] },
      count: { type: "integer", minimum: 1, maximum: 10 },
      tags: { type: "array", items: { type: "string", pattern: "^[a-z]+$" }, uniqueItems: true },
    },
  };

  it("accepts raw JSON, a fenced json block and reports a path on failure", async () => {
    const raw = completedResult({ output: "{\"status\":\"ok\",\"count\":2}" });
    expect((await gradeBenchmarkTrial(caseWith({ kind: "json_schema", schema }), raw)).verdict).toBe("pass");
    const fenced = completedResult({ output: "Here is the result:\n```json\n{\"status\":\"ready\",\"count\":10,\"tags\":[\"one\",\"two\"]}\n```\n" });
    expect((await gradeBenchmarkTrial(caseWith({ kind: "json_schema", schema }), fenced)).verdict).toBe("pass");
    const invalid = await gradeBenchmarkTrial(caseWith({ kind: "json_schema", schema }), completedResult({ output: "{\"status\":\"ok\",\"count\":0}" }));
    expect(invalid.verdict).toBe("fail");
    expect(invalid.assertions[0]!.detail).toContain("$.count");
    expect(invalid.assertions[0]!.detail).not.toContain("0");
  });

  it("fails when no JSON document can be extracted", async () => {
    for (const output of ["no json here", "{not json}", "```json\n[1,2,3]\n``` trailing"]) {
      const grade = await gradeBenchmarkTrial(caseWith({ kind: "json_schema", schema }), completedResult({ output }));
      expect(grade.verdict, output).toBe("fail");
      expect(grade.assertions[0]!.detail).toContain("extractable JSON");
    }
  });

  it("evaluates the selected turn's JSON, not the final output", async () => {
    const multi = completedResult({
      turns: turns("{\"status\":\"ok\",\"count\":2}", "not json"), output: "not json",
    });
    expect((await gradeBenchmarkTrial(caseWith({ kind: "json_schema", schema, turn: 1 }), multi)).verdict).toBe("pass");
    expect((await gradeBenchmarkTrial(caseWith({ kind: "json_schema", schema }), multi)).verdict).toBe("fail");
  });
});

describe("benchmark observed grading", () => {
  it("resolves allowlisted selector roots and applies exactly one comparator", async () => {
    const observed = observations({
      turns: { count: 3, completed: 2 },
      loops: [{ phase: "complete", agent: "fixture", total: 2, current: 2, rounds: 2, failed: false }],
      functions: { active: ["checkpoint"], sessions: 1, states: { checkpoint: { phase: "active", turn: 1, evidence: [], tools: ["read"] } } },
    });
    const multi = completedResult({ observations: observed });
    const pass = await gradeBenchmarkTrial(caseWith(
      { kind: "observed", selector: "turns.count", gte: 3 },
      { kind: "observed", selector: "loops[0].phase", equals: "complete" },
      { kind: "observed", selector: "functions.active", contains: "checkpoint" },
      { kind: "observed", selector: "turns.completed", lte: 2 },
      { kind: "observed", selector: "loops[0].failed", equals: false },
    ), multi);
    expect(pass.verdict).toBe("pass");
    expect(pass.assertions.map(assertion => assertion.observed?.actual)).toEqual([3, "complete", ["checkpoint"], 2, false]);
    expect(pass.assertions.every(assertion => assertion.observed?.truncated === false)).toBe(true);
  });

  it("fails a missing selector but leaves a missing observation tree unscored", async () => {
    const observed = observations();
    const missing = await gradeBenchmarkTrial(caseWith({ kind: "observed", selector: "loops[2].phase", equals: "complete" }), completedResult({ observations: observed }));
    expect(missing.verdict).toBe("fail");
    expect(missing.assertions[0]).toMatchObject({ kind: "observed", passed: false, observed: { selector: "loops[2].phase", actual: null, truncated: false } });

    const absent = await gradeBenchmarkTrial(caseWith({ kind: "observed", selector: "turns.count", gte: 1 }), completedResult());
    expect(absent.verdict).toBe("unscored");
    expect(absent.error).toContain("Observation evidence");
    expect(absent.assertions).toEqual([]);
  });

  it("caps oversized observed evidence without breaking the record bound", async () => {
    const names = Array.from({ length: 64 }, (_, index) => `skill-${index}-${"x".repeat(180)}`);
    const observed = observations({ skills: { loaded: names } });
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "observed", selector: "skills.loaded", contains: "missing" }), completedResult({ observations: observed }));
    expect(grade.verdict).toBe("fail");
    const evidence = grade.assertions[0]!.observed!;
    expect(evidence.truncated).toBe(true);
    expect(typeof evidence.actual).toBe("string");
    expect(JSON.stringify(evidence.actual).length).toBeLessThanOrEqual(4_096);
  });
});

describe("benchmark LLM judge grading", () => {
  it("passes a verdict only when verdict is pass and score meets minScore", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const transport: BenchmarkJudgeTransport = async (request) => {
      requests.push(request);
      return judgeResponse();
    };
    const judge = await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "Must be hello.", minScore: 0.6, includeWorkspace: false }), result, {
      judge: judgeConfig, judgeTransport: transport,
    });
    expect(judge.verdict).toBe("pass");
    expect(judge.assertions[0]).toMatchObject({
      kind: "llm_judge", passed: true, judge: { verdict: "pass", score: 0.9, usage: { inputTokens: 12, outputTokens: 6 } },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ protocolVersion: 1, provider: "judge-provider", model: "judge-model", rubric: "Must be hello.", output: "hello", taskTurns: ["Reply hello"] });
    expect(requests[0]!.workspaceSummary).toBeUndefined();
  });

  it("fails a low score without inventing an unscored error", async () => {
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "Rubric", minScore: 0.8, includeWorkspace: false }), result, {
      judge: judgeConfig,
      judgeTransport: async () => judgeResponse({ verdict: { verdict: "pass", score: 0.7, reason: "Close.", evidence: [] } }),
    });
    expect(grade.verdict).toBe("fail");
    expect(grade.assertions[0]).toMatchObject({ kind: "llm_judge", passed: false, judge: { score: 0.7 } });
    expect(grade.error).toBeUndefined();
  });

  it("skips every judge assertion when a deterministic assertion fails and never calls the transport", async () => {
    let calls = 0;
    const grade = await gradeBenchmarkTrial(caseWith(
      { kind: "equals", value: "different" },
      { kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: false },
      { kind: "llm_judge", rubric: "Second rubric", minScore: 0.5, includeWorkspace: false },
    ), result, {
      judge: judgeConfig,
      judgeTransport: async () => { calls++; return judgeResponse(); },
    });
    expect(grade.verdict).toBe("fail");
    expect(grade.assertions.map(assertion => [assertion.kind, assertion.passed, assertion.skipped])).toEqual([
      ["equals", false, undefined],
      ["llm_judge", false, true],
      ["llm_judge", false, true],
    ]);
    expect(calls).toBe(0);
  });

  it("fails a judge assertion that selects an unproduced turn before spawning any judge", async () => {
    let calls = 0;
    const grade = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "First", minScore: 0.5, includeWorkspace: false },
      { kind: "llm_judge", rubric: "Unproduced", minScore: 0.5, includeWorkspace: false, turn: 5 },
    ), result, {
      judge: judgeConfig,
      judgeTransport: async () => { calls++; return judgeResponse(); },
    });
    expect(calls).toBe(0);
    expect(grade.verdict).toBe("fail");
    expect(grade.error).toBeUndefined();
    expect(grade.assertions.map(assertion => [assertion.kind, assertion.passed, assertion.skipped])).toEqual([
      ["llm_judge", false, true],
      ["llm_judge", false, undefined],
    ]);
    expect(grade.assertions[0]!.detail).toContain("turn selection failed");
    expect(grade.assertions[1]!.detail).toContain("did not produce the selected turn");
    expect(grade.assertions.some(assertion => assertion.judge !== undefined)).toBe(false);
  });

  it("stops after the first judge failure and marks later judge assertions skipped", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const grade = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "First", minScore: 0.9, includeWorkspace: false },
      { kind: "llm_judge", rubric: "Second", minScore: 0.1, includeWorkspace: false },
    ), result, {
      judge: judgeConfig,
      judgeTransport: async (request) => { requests.push(request); return judgeResponse({ verdict: { verdict: "pass", score: 0.5, reason: "Partial", evidence: [] } }); },
    });
    expect(grade.verdict).toBe("fail");
    expect(requests).toHaveLength(1);
    expect(grade.assertions.map(assertion => [assertion.passed, assertion.skipped])).toEqual([[false, undefined], [false, true]]);
  });

  it.each([
    ["transport error", async () => { throw new BenchmarkJudgeTransportError("Judge provider route is missing."); }, "route is missing"],
    ["timeout", async () => judgeResponse({ status: "timeout", verdict: undefined, diagnostic: "judge timed out" }), "timed out"],
    ["infra error", async () => judgeResponse({ status: "infra_error", verdict: undefined, diagnostic: "judge host failed" }), "judge host failed"],
    ["missing verdict", async () => judgeResponse({ verdict: undefined }), "did not contain a verdict"],
    ["unconfirmed termination", async () => judgeResponse({ terminationConfirmed: false }), "did not confirm termination"],
  ])("treats a judge %s as unscored and never as a zero score", async (_label, factory, diagnostic) => {
    const grade = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: false },
      { kind: "llm_judge", rubric: "Second", minScore: 0.5, includeWorkspace: false },
    ), result, { judge: judgeConfig, judgeTransport: factory });
    expect(grade.verdict).toBe("unscored");
    expect(grade.error).toContain(diagnostic);
    expect(grade.assertions.some(assertion => assertion.judge !== undefined)).toBe(false);
    // Every untried judge assertion is recorded as skipped, so reports never
    // differ between "no verdict" causes.
    expect(grade.assertions.map(assertion => [assertion.kind, assertion.passed, assertion.skipped])).toEqual([
      ["llm_judge", false, true],
      ["llm_judge", false, true],
    ]);
    if (_label === "unconfirmed termination") expect(grade.terminationConfirmed).toBe(false);
  });

  it("requires an effective judge configuration before spawning a child", async () => {
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: false }), result);
    expect(grade.verdict).toBe("unscored");
    expect(grade.error).toContain("effective judge configuration");
  });

  it("builds a bounded judge payload with truncated input markers", async () => {
    let captured: BenchmarkJudgeRequest | undefined;
    const longOutput = "x".repeat(40_000);
    const observed = observations({ skills: { loaded: Array.from({ length: 64 }, (_, index) => `skill-${index}-${"x".repeat(180)}`) } });
    await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: true }), completedResult({ output: longOutput, observations: observed }), {
      judge: judgeConfig,
      workspaceSummary: "y".repeat(30_000),
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured).toBeDefined();
    expect(captured!.output.length).toBe(32_768);
    expect(captured!.workspaceSummary!.length).toBe(16_384);
    expect(captured!.inputTruncated).toBe(true);
    expect(captured!.observations).toBeUndefined();
  });
});

describe("benchmark text-only grading compatibility", () => {
  it("does not silently score workspace or judge assertions through the text-only API", async () => {
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "file_exists", path: "result.txt" }), result);
    expect(grade.verdict).toBe("unscored");
    expect(grade.assertions).toEqual([]);
    expect(grade.error).toContain("Workspace evidence");
  });

  it("keeps the synchronous text API for equals/contains/regex/schema only", () => {
    expect(gradeBenchmarkResult(item, result)).toMatchObject({ verdict: "pass" });
    const workspace = gradeBenchmarkResult(caseWith({ kind: "file_exists", path: "result.txt" }), result);
    expect(workspace.verdict).toBe("unscored");
    expect(workspace.assertions).toEqual([]);
    expect(workspace.error).toContain("full grading pipeline");
  });

  it("hashes a judge reason/evidence digest when the transport omits one", async () => {
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: false }), result, {
      judge: judgeConfig,
      judgeTransport: async () => judgeResponse({ outputDigest: undefined }),
    });
    expect(grade.assertions[0]!.judge?.outputDigest).toBe(sha256Hex(JSON.stringify({ verdict: "pass", score: 0.9, reason: "Matches the rubric.", evidence: ["quoted evidence"] })));
  });
});
