import { describe, expect, it } from "vitest";
import { gradeBenchmarkResult, gradeBenchmarkTrial, selectDrivenOutput } from "../../src/benchmark/grading.ts";
import { BenchmarkJudgeTransportError, type BenchmarkJudgeRequest, type BenchmarkJudgeResponse, type BenchmarkJudgeTransport } from "../../src/benchmark/judge.ts";
import { sha256Hex } from "../../src/benchmark/digest.ts";
import { buildBenchmarkTraceEvidence, isTraceEvidenceTruncated } from "../../src/benchmark/trace-evidence.ts";
import type {
  BenchmarkAssertion,
  BenchmarkCase,
  BenchmarkJudgeConfig,
  BenchmarkJudgeHostActivation,
  BenchmarkWorkerResult,
} from "../../src/benchmark/types.ts";
import { completedResult, observations, PROMPT_DIGEST } from "./fixtures/records.ts";

const item: BenchmarkCase = { id: "one", prompt: "Reply hello", assertions: [{ kind: "equals", value: "hello" }, { kind: "contains", value: "ell" }] };
const result: BenchmarkWorkerResult = {
  protocolVersion: 2, status: "completed", output: "hello",
  turns: [{ index: 0, output: "hello", chars: 5, truncated: false }], stopReason: "turns_complete",
  durationMs: 10, terminationConfirmed: true,
  activation: { roleId: "example-role", provider: "example-provider", model: "model-name", promptDigest: PROMPT_DIGEST },
  usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
};

const judgeConfig = { provider: "judge-provider", model: "judge-model", plugins: [], env: [], timeoutMs: 5_000, roles: [] };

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

  it("grades an interactions selector and fails it when the trial ran no responder", async () => {
    const configured = observations({
      interactions: {
        responder: "script", asks: 1, answered: 1, aborted: 0, timedOut: 0, cancelled: 0,
        unmatched: 0, invalid: 0, infraError: 0,
      },
    });
    const pass = await gradeBenchmarkTrial(
      caseWith({ kind: "observed", selector: "interactions.answered", gte: 1 }),
      completedResult({ observations: configured }),
    );
    expect(pass.verdict).toBe("pass");
    expect(pass.assertions[0]).toMatchObject({
      kind: "observed", passed: true,
      observed: { selector: "interactions.answered", actual: 1, truncated: false },
    });
    const unconfigured = await gradeBenchmarkTrial(
      caseWith({ kind: "observed", selector: "interactions.answered", gte: 1 }),
      completedResult({ observations: observations() }),
    );
    expect(unconfigured.verdict).toBe("fail");
    expect(unconfigured.assertions[0]).toMatchObject({
      kind: "observed", passed: false,
      observed: { selector: "interactions.answered", actual: null, truncated: false },
    });
    expect(unconfigured.assertions[0]!.detail).toContain("did not resolve");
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


describe("benchmark trace query grading and judge trace summary payloads", () => {
  const HASH = `v1:${"a".repeat(16)}`;
  function primarySession(overrides: Record<string, unknown> = {}) {
    return {
      session: "primary-session", parent: null, primary: true, kind: "primary" as const, relation: "primary" as const,
      roleId: "fixture", roleSource: "primary-role" as const, agent: "fixture", agentSource: "primary-role" as const,
      lineageSource: "primary" as const,
      tools: { total: 1, errors: 0, byName: { read: 1 } },
      files: { reads: 1, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 1, errors: 0 },
      ...overrides,
    };
  }
  function workerSession(overrides: Record<string, unknown> = {}) {
    return primarySession({
      session: "worker-session", parent: "primary-session", primary: false,
      kind: "subagent", relation: "descendant", roleId: "fixture", roleSource: "graph-node",
      agent: "fixture--worker", agentSource: "graph-node", lineageSource: "subagent-start",
      graph: { graph: "graph-a", node: "work", attempt: "work#1" },
      tools: { total: 2, errors: 0, byName: { read: 1, write: 1 } },
      files: { reads: 1, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      ...overrides,
    });
  }
  function traceResult() {
    const value = observations({
      graphs: [{
        id: "graph-a", phase: "complete", attempts: 1, loops: 0,
        nodes: [{ id: "work", agent: "fixture--worker", status: "settled", outcome: "done" }],
        edges: [], loopGroups: [], terminalOutcomes: [],
        origin: { session: "primary-session", agent: "fixture", relation: "primary" },
      }],
      sessions: [primarySession(), workerSession()],
      fileEvents: [
        {
          seq: 1, at: 1,
          actor: { session: "worker-session", roleId: "fixture", agent: "fixture--worker", relation: "descendant" },
          tool: "write", op: "write", workspace: true, path: "src/impl.ts", version: HASH,
          exists: true, result: "ok",
        },
        {
          seq: 2, at: 2,
          actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
          tool: "read", op: "read", workspace: true, path: "src/impl.ts", version: HASH,
          exists: true, result: "ok", readClass: "first", fresh: true, independent: true, final: true,
          lastMutation: { seq: 1, session: "worker-session", roleId: "fixture", agent: "fixture--worker", op: "write", version: HASH },
        },
      ],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 2, stored: 2 },
        fileEvents: { total: 2, stored: 2 },
      },
    });
    return completedResult({ observations: value });
  }

  it("grades where queries on the matched element count and stops the judge on deterministic failure", async () => {
    const source = traceResult();
    const pass = await gradeBenchmarkTrial(caseWith(
      { kind: "observed", selector: "fileEvents", where: [
        { field: "fresh", equals: true },
        { field: "final", equals: true },
        { field: "actor.session", notEqualsField: "lastMutation.session" },
      ], gte: 1 },
      { kind: "observed", selector: "sessions", where: [
        { field: "relation", equals: "descendant" },
        { field: "roleId", equalsTarget: "role" },
      ], equals: 1 },
    ), source);
    expect(pass.verdict, JSON.stringify(pass)).toBe("pass");
    expect(pass.assertions[0]).toMatchObject({
      kind: "observed", passed: true,
      observed: { selector: "fileEvents", actual: 1, truncated: false },
    });
    // Passing assertions keep the compact evidence shape without a detail.
    expect(pass.assertions[0]!.detail).toBeUndefined();
    expect(pass.assertions[1]!.observed).toMatchObject({ actual: 1, truncated: false });

    const fail = await gradeBenchmarkTrial(caseWith(
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "delete" }], equals: 1 },
    ), source);
    expect(fail.verdict).toBe("fail");
    expect(fail.assertions[0]).toMatchObject({
      kind: "observed", passed: false,
      observed: { selector: "fileEvents", actual: 0, truncated: false },
    });
    expect(fail.assertions[0]!.detail).toContain("matched 0 of 2 elements");

    let calls = 0;
    const stopped = await gradeBenchmarkTrial(caseWith(
      { kind: "observed", selector: "fileEvents", where: [{ field: "op", equals: "delete" }], gte: 1 },
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), source, {
      judge: judgeConfig,
      judgeTransport: async () => { calls += 1; return judgeResponse(); },
    });
    expect(stopped.verdict).toBe("fail");
    expect(calls).toBe(0);
    expect(stopped.assertions).toHaveLength(2);
    expect(stopped.assertions[1]).toMatchObject({ kind: "llm_judge", passed: false, skipped: true });
  });

  it("sends raw observations and a compact trace summary when the observations fit", async () => {
    let captured: BenchmarkJudgeRequest | undefined;
    const grade = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), traceResult(), {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(grade.verdict).toBe("pass");
    expect(captured!.observations).toBeDefined();
    expect(captured!.inputTruncated).toBe(false);
    expect(captured!.traceSummary).toBeDefined();
    expect(captured!.traceSummary).toMatchObject({
      version: 1,
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
      primary: { session: "primary-session", roleId: "fixture", agent: "fixture" },
      totals: {
        sessions: 2, graphs: 1, nestedGraphs: 0, tools: { total: 3, errors: 0 },
        files: { reads: 1, writes: 1, finalReads: 1 },
      },
      truncated: { observations: false, sessions: false, graphs: false, detail: false },
    });
    expect(captured!.traceSummary!.sessions.map(entry => entry.files.finalReads)).toEqual([1, 0]);
    expect(captured!.traceSummary!.sessions.map(entry => entry.session)).toEqual(["primary-session", "worker-session"]);
    expect(captured!.traceSummary!.graphs[0]).toMatchObject({
      id: "graph-a", nested: false,
      origin: { session: "primary-session", relation: "primary", roleId: "fixture", agent: "fixture" },
    });
    expect("observationsVersion" in captured!.traceSummary!).toBe(false);
    const summaryText = JSON.stringify(captured!.traceSummary);
    expect(summaryText.length).toBeLessThanOrEqual(4_096);
    expect(summaryText).not.toContain("src/impl.ts");
  });

  it("keeps the trace summary when oversized raw observations are omitted and marks truncation visible", async () => {
    const longName = (prefix: string) => prefix + "x".repeat(200 - prefix.length);
    const oversized = observations({
      sessions: Array.from({ length: 8 }, (_, index) => primarySession({
        session: longName(`s${index}`),
        parent: index === 0 ? null : longName("p0"),
        primary: index === 0,
        kind: index === 0 ? "primary" : "subagent",
        relation: index === 0 ? "primary" : "descendant",
        tools: {
          total: 100,
          errors: 1,
          byName: Object.fromEntries(Array.from({ length: 32 }, (_, tool) => [longName(`tool${tool}`), 1])),
        },
      })),
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 8, stored: 8 },
        fileEvents: { total: 0, stored: 0 },
      },
    });
    expect(JSON.stringify(oversized).length).toBeGreaterThan(8_192);
    let captured: BenchmarkJudgeRequest | undefined;
    const grade = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: oversized }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(grade.verdict).toBe("pass");
    expect(captured!.observations).toBeUndefined();
    expect(captured!.inputTruncated).toBe(true);
    expect(captured!.traceSummary).toBeDefined();
    expect(JSON.stringify(captured!.traceSummary).length).toBeLessThanOrEqual(4_096);
    expect(captured!.traceSummary!.truncated.sessions).toBe(true);
    expect(captured!.traceSummary!.totals.sessions).toBe(8);
    expect(captured!.traceSummary!.primary).not.toBeNull();
  });

  it("marks inputTruncated when summary caps or observation overflow truncate a small raw tree", async () => {
    const capped = observations({
      sessions: Array.from({ length: 7 }, (_, index) => primarySession({
        session: `session-${index}`,
        parent: index === 0 ? null : "session-0",
        primary: index === 0,
        kind: index === 0 ? "primary" : "subagent",
        relation: index === 0 ? "primary" : "descendant",
      })),
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 7, stored: 7 },
        fileEvents: { total: 0, stored: 0 },
      },
    });
    expect(JSON.stringify(capped).length).toBeLessThan(8_192);
    let captured: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: capped }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured!.observations).toBeDefined();
    expect(captured!.inputTruncated).toBe(true);
    expect(captured!.traceSummary!.truncated).toMatchObject({ sessions: true, observations: false });

    const overflow = observations({
      sessions: [primarySession()],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 9, stored: 1 },
        fileEvents: { total: 300, stored: 0 },
      },
    });
    expect(JSON.stringify(overflow).length).toBeLessThan(8_192);
    let overflowed: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: overflow }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { overflowed = request; return judgeResponse(); },
    });
    expect(overflowed!.observations).toBeDefined();
    expect(overflowed!.inputTruncated).toBe(true);
    expect(overflowed!.traceSummary!.truncated.observations).toBe(true);

    const manyGraphs = observations({
      graphs: Array.from({ length: 5 }, (_, index) => ({
        id: `g${index}`, phase: "complete" as const, attempts: 0, loops: 0,
        nodes: [], edges: [], loopGroups: [], terminalOutcomes: [],
      })),
      sessions: [primarySession()],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 0, stored: 0 },
      },
    });
    expect(JSON.stringify(manyGraphs).length).toBeLessThan(8_192);
    let graphCapped: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: manyGraphs }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { graphCapped = request; return judgeResponse(); },
    });
    expect(graphCapped!.observations).toBeDefined();
    expect(graphCapped!.inputTruncated).toBe(true);
    expect(graphCapped!.traceSummary!.truncated.graphs).toBe(true);
    expect(graphCapped!.traceSummary!.graphs).toHaveLength(4);
  });

  it("derives a bounded trace summary for a current observation tree with no sessions", async () => {
    let captured: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: observations() }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured!.observations?.version).toBe(3);
    expect(captured!.inputTruncated).toBe(false);
    expect(captured!.traceSummary).toBeDefined();
    expect("observationsVersion" in captured!.traceSummary!).toBe(false);
    expect(captured!.traceSummary).toMatchObject({
      primary: null,
      sessions: [],
      totals: { sessions: 0, graphs: 0, nestedGraphs: 0 },
      truncated: { observations: false, sessions: false, graphs: false, detail: false },
    });
    expect(JSON.stringify(captured!.traceSummary).length).toBeLessThanOrEqual(4_096);
  });

  it("attaches derived trace evidence only when observations exist and never persists it", async () => {
    let withObservations: BenchmarkJudgeRequest | undefined;
    const observedGrade = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: observations() }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { withObservations = request; return judgeResponse(); },
    });
    expect(withObservations!.traceEvidence).toEqual(buildBenchmarkTraceEvidence(observations()));
    expect(withObservations!.traceEvidence).toMatchObject({
      version: 1, complete: true,
      graphs: { total: 0, shown: 0, complete: true, entries: [] },
      writes: { complete: true, totalEvents: 0, storedEvents: 0, sessions: [] },
      truncated: { assets: false, graphs: false, writes: false, timing: false, detail: false },
    });
    expect("assets" in withObservations!.traceEvidence!).toBe(false);
    expect(isTraceEvidenceTruncated(withObservations!.traceEvidence!)).toBe(false);
    expect(withObservations!.traceSummary).toBeDefined();
    expect(withObservations!.inputTruncated).toBe(false);
    expect(observedGrade.verdict).toBe("pass");
    expect(JSON.stringify(observedGrade)).not.toContain("traceEvidence");

    let withoutObservations: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult(), {
      judge: judgeConfig,
      judgeTransport: async (request) => { withoutObservations = request; return judgeResponse(); },
    });
    expect(withoutObservations!.traceSummary).toBeUndefined();
    expect(withoutObservations!.traceEvidence).toBeUndefined();
    expect("traceEvidence" in withoutObservations!).toBe(false);
    expect("traceSummary" in withoutObservations!).toBe(false);
  });

  it("keeps trace evidence complete when oversized raw observations are omitted", async () => {
    const longName = (prefix: string) => prefix + "x".repeat(200 - prefix.length);
    const oversized = observations({
      sessions: Array.from({ length: 8 }, (_, index) => primarySession({
        session: longName(`s${index}`),
        parent: index === 0 ? null : longName("p0"),
        primary: index === 0,
        kind: index === 0 ? "primary" : "subagent",
        relation: index === 0 ? "primary" : "descendant",
        tools: {
          total: 100,
          errors: 1,
          byName: Object.fromEntries(Array.from({ length: 32 }, (_, tool) => [longName(`tool${tool}`), 1])),
        },
      })),
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 8, stored: 8 },
        fileEvents: { total: 0, stored: 0 },
      },
    });
    expect(JSON.stringify(oversized).length).toBeGreaterThan(8_192);
    let captured: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: oversized }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured!.observations).toBeUndefined();
    expect(captured!.inputTruncated).toBe(true);
    expect(captured!.traceSummary).toBeDefined();
    expect(captured!.traceSummary!.truncated.sessions).toBe(true);
    expect(captured!.traceEvidence).toEqual(buildBenchmarkTraceEvidence(oversized));
    expect(captured!.traceEvidence!.complete).toBe(true);
    expect(captured!.traceEvidence!.primary).not.toBeNull();
    expect(isTraceEvidenceTruncated(captured!.traceEvidence!)).toBe(false);
  });

  it("marks inputTruncated when trace evidence alone is truncated on a small raw tree", async () => {
    const small = observations({
      graphs: [{
        id: "wide", phase: "complete", attempts: 1, loops: 0,
        nodes: Array.from({ length: 13 }, (_, index) => ({
          id: `n${index}`, agent: "agent", status: "settled" as const,
        })),
        edges: [], loopGroups: [], terminalOutcomes: [],
      }],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 0, stored: 0 },
        fileEvents: { total: 0, stored: 0 },
      },
    });
    expect(JSON.stringify(small).length).toBeLessThan(8_192);
    let captured: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), completedResult({ observations: small }), {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured!.observations).toBeDefined();
    expect(captured!.traceSummary).toBeDefined();
    expect(captured!.traceSummary!.truncated).toMatchObject({
      sessions: false, graphs: false, detail: false, observations: false,
    });
    expect(captured!.traceEvidence).toEqual(buildBenchmarkTraceEvidence(small));
    expect(captured!.traceEvidence!.graphs.entries[0]).toMatchObject({
      nodesTotal: 13, nodesTruncated: true,
    });
    expect(captured!.traceEvidence!.graphs.complete).toBe(false);
    expect(captured!.traceEvidence!.truncated.graphs).toBe(true);
    expect(isTraceEvidenceTruncated(captured!.traceEvidence!)).toBe(true);
    expect(captured!.inputTruncated).toBe(true);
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

describe("benchmark judge role grading", () => {
  const JUDGE_DIGEST = "a".repeat(64);
  const REVIEWER_DIGEST = "b".repeat(64);
  const PROMPT = "d".repeat(64);

  function rolefulJudge(overrides: Partial<BenchmarkJudgeConfig> = {}): BenchmarkJudgeConfig {
    return {
      provider: "judge-provider", model: "judge-model", plugins: [], env: [], timeoutMs: 5_000,
      role: "judge",
      roles: [
        { id: "judge", reference: "./roles/judge", source: "directory", directory: "/fixture/judge", digest: JUDGE_DIGEST },
        { id: "reviewer", reference: "reviewer", source: "declared", directory: "/fixture/reviewer", digest: REVIEWER_DIGEST },
      ],
      ...overrides,
    };
  }

  function activation(roleId: string, overrides: Partial<BenchmarkJudgeHostActivation> = {}): BenchmarkJudgeHostActivation {
    return { roleId, provider: "judge-provider", model: "judge-model", promptDigest: PROMPT, ...overrides };
  }

  function judged(overrides: Record<string, unknown> = {}): BenchmarkCase {
    return caseWith({ kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: false, ...overrides });
  }

  it("sends the default judge role and records activation with the parent-owned digest", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const grade = await gradeBenchmarkTrial(judged(), result, {
      judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
      judgeTransport: async (request) => { requests.push(request); return judgeResponse({ activation: activation("judge") }); },
    });
    expect(grade.verdict).toBe("pass");
    expect(requests[0]).toMatchObject({ roleId: "judge", rolesDirectory: "/fixture/judge-roles" });
    expect(grade.assertions[0]!.judge!.activation).toEqual({ ...activation("judge"), roleDigest: JUDGE_DIGEST });
    expect(grade.assertions[0]!.judge!.usage).toEqual({ inputTokens: 12, outputTokens: 6, costUsd: null, source: "host" });
  });

  it("lets an assertion override the default judge role and verifies the echoed role", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const grade = await gradeBenchmarkTrial(judged({ role: "reviewer" }), result, {
      judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
      judgeTransport: async (request) => { requests.push(request); return judgeResponse({ activation: activation(request.roleId!) }); },
    });
    expect(grade.verdict).toBe("pass");
    expect(requests[0]).toMatchObject({ roleId: "reviewer", rolesDirectory: "/fixture/judge-roles" });
    expect(grade.assertions[0]!.judge!.activation).toEqual({ ...activation("reviewer"), roleDigest: REVIEWER_DIGEST });
  });

  it("treats a missing or wrong activation as unscored, never as a failed verdict", async () => {
    for (const [label, value] of [
      ["missing", undefined],
      ["wrong role", activation("reviewer")],
    ] as const) {
      const grade = await gradeBenchmarkTrial(caseWith(
        { kind: "llm_judge", rubric: "First", minScore: 0.5, includeWorkspace: false },
        { kind: "llm_judge", rubric: "Second", minScore: 0.5, includeWorkspace: false },
      ), result, {
        judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
        judgeTransport: async () => judgeResponse(value ? { activation: value } : {}),
      });
      expect(grade.verdict, label).toBe("unscored");
      expect(grade.error, label).toContain("did not activate the requested judge role");
      expect(grade.assertions.every((entry) => entry.skipped === true), label).toBe(true);
      expect(grade.assertions.some((entry) => entry.judge !== undefined), label).toBe(false);
    }
  });

  it("rejects an activation whose observed route differs from the judge route", async () => {
    for (const changed of [{ provider: "other-provider" }, { model: "other-model" }]) {
      const grade = await gradeBenchmarkTrial(judged(), result, {
        judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
        judgeTransport: async () => judgeResponse({ activation: activation("judge", changed) }),
      });
      expect(grade.verdict).toBe("unscored");
      expect(grade.error).toContain("unexpected provider or model route");
      expect(grade.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
    }
  });

  it("rejects an activation that was never requested by a roleless judge", async () => {
    const grade = await gradeBenchmarkTrial(judged(), result, {
      judge: judgeConfig,
      judgeTransport: async () => judgeResponse({ activation: activation("judge") }),
    });
    expect(grade.verdict).toBe("unscored");
    expect(grade.error).toContain("role activation that was not requested");
    expect(grade.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
  });

  it("keeps the roleless request and evidence free of role fields", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const grade = await gradeBenchmarkTrial(judged(), result, {
      judgeRolesDirectory: "/fixture/judge-roles",
      judge: judgeConfig,
      judgeTransport: async (request) => { requests.push(request); return judgeResponse(); },
    });
    expect(grade.verdict).toBe("pass");
    expect(requests[0]!.roleId).toBeUndefined();
    expect(requests[0]!.rolesDirectory).toBeUndefined();
    expect(grade.assertions[0]!.judge!.activation).toBeUndefined();
  });

  it("refuses an unconfigured role and an unmaterialized judge directory", async () => {
    let calls = 0;
    const unknown = await gradeBenchmarkTrial(judged({ role: "ghost" }), result, {
      judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
      judgeTransport: async () => { calls++; return judgeResponse({ activation: activation("ghost") }); },
    });
    expect(unknown.verdict).toBe("unscored");
    expect(unknown.error).toBe('The judge role "ghost" is not configured for this suite.');
    expect(calls).toBe(0);

    const unmaterialized = await gradeBenchmarkTrial(judged(), result, { judge: rolefulJudge() });
    expect(unmaterialized.verdict).toBe("unscored");
    expect(unmaterialized.error).toBe("Judge roles are not materialized for this trial.");
    expect(unmaterialized.assertions.every((entry) => entry.skipped === true)).toBe(true);
    expect(unmaterialized.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
  });

  it("keeps roleful timeout, infra and invalid classifications identical to roleless ones", async () => {
    const options = { judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles" };
    for (const [factory, diagnostic] of [
      [async () => { throw new BenchmarkJudgeTransportError("Judge provider route is missing."); }, "route is missing"],
      [async () => judgeResponse({ status: "timeout", verdict: undefined, diagnostic: "judge timed out" }), "timed out"],
      [async () => judgeResponse({ status: "infra_error", verdict: undefined, diagnostic: "judge host failed" }), "judge host failed"],
      [async () => judgeResponse({ verdict: undefined }), "did not contain a verdict"],
      [async () => judgeResponse({ terminationConfirmed: false }), "did not confirm termination"],
    ] as const) {
      const grade = await gradeBenchmarkTrial(caseWith(
        { kind: "llm_judge", rubric: "First", minScore: 0.5, includeWorkspace: false },
        { kind: "llm_judge", rubric: "Second", minScore: 0.5, includeWorkspace: false },
      ), result, { ...options, judgeTransport: factory });
      expect(grade.verdict).toBe("unscored");
      expect(grade.error).toContain(diagnostic);
      expect(grade.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
    }
  });

  it("ignores an activation attached to a timeout instead of trusting it", async () => {
    const grade = await gradeBenchmarkTrial(judged(), result, {
      judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
      judgeTransport: async () => judgeResponse({ status: "timeout", verdict: undefined, activation: activation("judge"), diagnostic: "judge timed out" }),
    });
    expect(grade.verdict).toBe("unscored");
    expect(grade.error).toContain("timed out");
    expect(grade.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
  });

  it("keeps judge usage out of the worker result", async () => {
    const grade = await gradeBenchmarkTrial(judged(), result, {
      judge: rolefulJudge(), judgeRolesDirectory: "/fixture/judge-roles",
      judgeTransport: async () => judgeResponse({ activation: activation("judge") }),
    });
    expect(grade.assertions[0]!.judge!.usage).toEqual({ inputTokens: 12, outputTokens: 6, costUsd: null, source: "host" });
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" });
  });
});

describe("benchmark agent preset grading", () => {
  const FOCUSED_DIGEST = "f".repeat(64);
  const STRICT_DIGEST = "c".repeat(64);

  function presetJudge(overrides: Partial<BenchmarkJudgeConfig> = {}): BenchmarkJudgeConfig {
    return {
      provider: "judge-provider", model: "judge-model", plugins: [], env: [], timeoutMs: 5_000, roles: [],
      preset: "focused",
      presets: [
        { id: "focused", source: "suite", digest: FOCUSED_DIGEST },
        { id: "strict", source: "installed", digest: STRICT_DIGEST, promptContains: "STRICT_MARKER" },
      ],
      ...overrides,
    };
  }

  function presetWorker(overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
    return {
      ...completedResult(),
      presetActivation: {
        id: "focused", source: "suite", digest: FOCUSED_DIGEST,
        modulesDigest: "a".repeat(64), moduleCount: 1, promptVerified: false,
      },
      ...overrides,
    };
  }

  const targetPreset = { id: "focused", source: "suite" as const, digest: FOCUSED_DIGEST };
  const judged = (overrides: Record<string, unknown> = {}): BenchmarkCase =>
    caseWith({ kind: "llm_judge", rubric: "Rubric", minScore: 0.5, includeWorkspace: false, ...overrides });

  it("sends the default judge preset, keeps the requested directory and records the verified preset", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const grade = await gradeBenchmarkTrial(judged(), presetWorker(), {
      judge: presetJudge(), judgePresetsDirectory: "/fixture/judge-presets", targetPreset,
      judgeTransport: async (request) => {
        requests.push(request);
        return judgeResponse({ presetActivation: {
          id: "focused", source: "suite", digest: FOCUSED_DIGEST,
          modulesDigest: "b".repeat(64), moduleCount: 2, promptVerified: false,
        } });
      },
    });
    expect(grade.verdict).toBe("pass");
    expect(requests[0]).toMatchObject({
      preset: { id: "focused", source: "suite", digest: FOCUSED_DIGEST },
      presetsDirectory: "/fixture/judge-presets",
    });
    expect(grade.assertions[0]!.judge!.preset).toEqual({
      id: "focused", source: "suite", digest: FOCUSED_DIGEST,
      modulesDigest: "b".repeat(64), moduleCount: 2, promptVerified: false,
    });
  });

  it("lets an assertion override the default judge preset and verifies that revision", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const grade = await gradeBenchmarkTrial(judged({ preset: "strict" }), presetWorker(), {
      judge: presetJudge(), judgePresetsDirectory: "/fixture/judge-presets", targetPreset,
      judgeTransport: async (request) => {
        requests.push(request);
        return judgeResponse({ presetActivation: {
          id: "strict", source: "installed", digest: STRICT_DIGEST,
          modulesDigest: "c".repeat(64), moduleCount: 1, promptVerified: true,
        } });
      },
    });
    expect(grade.verdict).toBe("pass");
    expect(requests[0]!.preset).toEqual({
      id: "strict", source: "installed", digest: STRICT_DIGEST, promptContains: "STRICT_MARKER",
    });
    expect(grade.assertions[0]!.judge!.preset).toMatchObject({ id: "strict", promptVerified: true });
  });

  it("treats a missing, wrong-id or inconsistent judge preset revision as unscored", async () => {
    const variants: Array<[string, Partial<BenchmarkJudgeResponse>, string]> = [
      ["missing", {}, "did not mount the requested judge preset"],
      ["wrong id", { presetActivation: {
        id: "strict", source: "suite", digest: FOCUSED_DIGEST,
        modulesDigest: "b".repeat(64), moduleCount: 1, promptVerified: false,
      } }, "did not mount the requested judge preset"],
      ["wrong digest", { presetActivation: {
        id: "focused", source: "suite", digest: STRICT_DIGEST,
        modulesDigest: "b".repeat(64), moduleCount: 1, promptVerified: false,
      } }, "unexpected preset revision"],
      ["wrong source", { presetActivation: {
        id: "focused", source: "installed", digest: FOCUSED_DIGEST,
        modulesDigest: "b".repeat(64), moduleCount: 1, promptVerified: false,
      } }, "unexpected preset revision"],
      ["prompt evidence", { presetActivation: {
        id: "focused", source: "suite", digest: FOCUSED_DIGEST,
        modulesDigest: "b".repeat(64), moduleCount: 1, promptVerified: true,
      } }, "inconsistent preset prompt evidence"],
    ];
    for (const [label, response, diagnostic] of variants) {
      const grade = await gradeBenchmarkTrial(caseWith(
        { kind: "llm_judge", rubric: "First", minScore: 0.5, includeWorkspace: false },
        { kind: "llm_judge", rubric: "Second", minScore: 0.5, includeWorkspace: false },
      ), presetWorker(), {
        judge: presetJudge(), judgePresetsDirectory: "/fixture/judge-presets", targetPreset,
        judgeTransport: async () => judgeResponse(response),
      });
      expect(grade.verdict, label).toBe("unscored");
      expect(grade.error, label).toContain(diagnostic);
      expect(grade.assertions.some((entry) => entry.judge !== undefined), label).toBe(false);
      expect(grade.assertions.every((entry) => entry.skipped === true), label).toBe(true);
    }
  });

  it("rejects a preset activation that a preset-less judge reports", async () => {
    const grade = await gradeBenchmarkTrial(judged(), presetWorker(), {
      judge: presetJudge({ preset: undefined, presets: undefined }),
      targetPreset,
      judgeTransport: async () => judgeResponse({ presetActivation: {
        id: "focused", source: "suite", digest: FOCUSED_DIGEST,
        modulesDigest: "b".repeat(64), moduleCount: 1, promptVerified: false,
      } }),
    });
    expect(grade.verdict).toBe("unscored");
    expect(grade.error).toContain("preset activation that was not requested");
    expect(grade.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
  });

  it("refuses an unconfigured or unmaterialized judge preset before spawning a judge", async () => {
    let calls = 0;
    const unknown = await gradeBenchmarkTrial(judged({ preset: "ghost" }), presetWorker(), {
      judge: presetJudge(), judgePresetsDirectory: "/fixture/judge-presets", targetPreset,
      judgeTransport: async () => { calls++; return judgeResponse(); },
    });
    expect(unknown.verdict).toBe("unscored");
    expect(unknown.error).toBe('The judge preset "ghost" is not configured for this suite.');
    expect(calls).toBe(0);

    const unmaterialized = await gradeBenchmarkTrial(judged(), presetWorker(), {
      judge: presetJudge(), targetPreset,
    });
    expect(unmaterialized.verdict).toBe("unscored");
    expect(unmaterialized.error).toBe("Judge presets are not materialized for this trial.");
    expect(unmaterialized.assertions.every((entry) => entry.skipped === true)).toBe(true);
  });

  it("keeps timeout, infrastructure and contract failures unscored even with valid preset evidence", async () => {
    const valid = {
      id: "focused", source: "suite" as const, digest: FOCUSED_DIGEST,
      modulesDigest: "b".repeat(64), moduleCount: 1, promptVerified: false,
    };
    const options = { judge: presetJudge(), judgePresetsDirectory: "/fixture/judge-presets", targetPreset };
    for (const [factory, diagnostic] of [
      [async () => { throw new BenchmarkJudgeTransportError("Judge provider route is missing."); }, "route is missing"],
      [async () => judgeResponse({ status: "timeout", verdict: undefined, presetActivation: valid, diagnostic: "judge timed out" }), "timed out"],
      [async () => judgeResponse({ status: "infra_error", verdict: undefined, presetActivation: valid, diagnostic: "judge host failed" }), "judge host failed"],
      [async () => judgeResponse({ verdict: undefined, presetActivation: valid }), "did not contain a verdict"],
    ] as const) {
      const grade = await gradeBenchmarkTrial(judged(), presetWorker(), { ...options, judgeTransport: factory });
      expect(grade.verdict).toBe("unscored");
      expect(grade.error).toContain(diagnostic);
      expect(grade.assertions.some((entry) => entry.judge !== undefined)).toBe(false);
    }
  });

  it("verifies the target preset evidence before any assertion and never silently scores it", async () => {
    const cases = caseWith({ kind: "equals", value: "expected" });
    const matching = await gradeBenchmarkTrial(cases, presetWorker(), { targetPreset });
    expect(matching.verdict).toBe("pass");

    const expectedActivation = {
      id: "focused", source: "suite" as const, digest: FOCUSED_DIGEST,
      modulesDigest: "a".repeat(64), moduleCount: 1, promptVerified: false,
    };
    const variants: Array<[string, Partial<BenchmarkWorkerResult> | undefined, string | undefined]> = [
      ["missing", { presetActivation: undefined }, "did not report the selected agent preset"],
      ["wrong id", { presetActivation: { ...expectedActivation, id: "strict" } }, "does not match the suite selection"],
      ["wrong digest", { presetActivation: { ...expectedActivation, digest: STRICT_DIGEST } }, "revision does not match the suite selection"],
      ["wrong source", { presetActivation: { ...expectedActivation, source: "installed" } }, "revision does not match the suite selection"],
      ["prompt evidence", { presetActivation: { ...expectedActivation, promptVerified: true } }, "inconsistent preset prompt evidence"],
    ];
    for (const [label, overrides, diagnostic] of variants) {
      const grade = await gradeBenchmarkTrial(cases, presetWorker(overrides), { targetPreset });
      expect(grade.verdict, label).toBe("unscored");
      expect(grade.error, label).toContain(diagnostic!);
      expect(grade.assertions, label).toEqual([]);
    }

    const unrequested = await gradeBenchmarkTrial(cases, presetWorker());
    expect(unrequested.verdict).toBe("unscored");
    expect(unrequested.error).toContain("preset activation that was not requested");
  });

  it("keeps a prompt-marker mismatch diagnostic on the target preset path", async () => {
    const marked = { id: "focused", source: "suite" as const, digest: FOCUSED_DIGEST, promptContains: "MARK" };
    const grade = await gradeBenchmarkTrial(caseWith({ kind: "equals", value: "expected" }), presetWorker({
      presetActivation: {
        id: "focused", source: "suite", digest: FOCUSED_DIGEST,
        modulesDigest: "a".repeat(64), moduleCount: 1, promptVerified: false,
      },
    }), { targetPreset: marked });
    expect(grade.verdict).toBe("unscored");
    expect(grade.error).toBe("The trial reported inconsistent preset prompt evidence.");
  });
});

describe("benchmark final reply and target evidence grading", () => {
  const finalReply: NonNullable<BenchmarkWorkerResult["finalReply"]> = {
    output: "FINAL_REPLY", chars: "FINAL_REPLY".length, truncated: false, source: "rolebox", turn: 3,
  };

  function withFinalReply(overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
    return {
      ...result,
      turns: turns("first", "waiting for graph"),
      output: "waiting for graph",
      finalReply,
      ...overrides,
    };
  }

  it("selects the final reply by default and keeps explicit turns on driven turns", () => {
    const multi = withFinalReply();
    expect(selectDrivenOutput({}, multi)).toEqual({ found: true, output: "FINAL_REPLY" });
    expect(selectDrivenOutput({ turn: 1 }, multi)).toEqual({ found: true, output: "first" });
    expect(selectDrivenOutput({ turn: 2 }, multi)).toEqual({ found: true, output: "waiting for graph" });
    expect(selectDrivenOutput({ turn: 3 }, multi)).toEqual({ found: false, output: "" });
    // Without a final reply the last driven turn remains the fallback.
    const legacy = withFinalReply({ finalReply: undefined });
    expect(selectDrivenOutput({}, legacy)).toEqual({ found: true, output: "waiting for graph" });
  });

  it("grades default text assertions with the final reply and explicit turns with driven text", async () => {
    const multi = withFinalReply();
    const pass = await gradeBenchmarkTrial(caseWith(
      { kind: "equals", value: "FINAL_REPLY" },
      { kind: "equals", value: "waiting for graph", turn: 2 },
      { kind: "contains", value: "first", turn: 1 },
    ), multi);
    expect(pass.verdict).toBe("pass");
    expect((await gradeBenchmarkTrial(caseWith({ kind: "equals", value: "waiting for graph" }), multi)).verdict).toBe("fail");
    const missing = await gradeBenchmarkTrial(caseWith({ kind: "equals", value: "x", turn: 3 }), multi);
    expect(missing.verdict).toBe("fail");
    expect(missing.assertions[0]!.detail).toContain("selected turn");
  });

  it("fails an explicit turn that only the final reply would cover before calling the judge", async () => {
    let calls = 0;
    const grade = await gradeBenchmarkTrial(
      caseWith({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false, turn: 3 }),
      withFinalReply(),
      { judge: judgeConfig, judgeTransport: async () => { calls += 1; return judgeResponse(); } },
    );
    expect(calls).toBe(0);
    expect(grade.verdict).toBe("fail");
    expect(grade.assertions[0]!.detail).toContain("did not produce the selected turn");
  });

  it("sends the selected final reply to the judge and marks its truncation", async () => {
    const requests: BenchmarkJudgeRequest[] = [];
    const transport: BenchmarkJudgeTransport = async (request) => { requests.push(request); return judgeResponse(); };
    const multi = withFinalReply({ finalReply: { ...finalReply, truncated: true } });
    await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false }), multi, {
      judge: judgeConfig, judgeTransport: transport,
    });
    await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false, turn: 2 }), multi, {
      judge: judgeConfig, judgeTransport: transport,
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.output).toBe("FINAL_REPLY");
    expect(requests[0]!.inputTruncated).toBe(true);
    expect(requests[1]!.output).toBe("waiting for graph");
    expect(requests[1]!.inputTruncated).toBe(false);
  });

  it("builds the target identity without prompt text and records it in judge evidence", async () => {
    let captured: BenchmarkJudgeRequest | undefined;
    const targetPreset = { id: "focused", source: "suite" as const, digest: "c".repeat(64), promptContains: "PRESET_PROMPT_SECRET" };
    const presetResult: BenchmarkWorkerResult = {
      ...result,
      presetActivation: {
        id: "focused", source: "suite", digest: "c".repeat(64),
        modulesDigest: "d".repeat(64), moduleCount: 1, promptVerified: true,
      },
    };
    const grade = await gradeBenchmarkTrial(
      caseWith({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false }),
      presetResult,
      {
        judge: judgeConfig,
        targetRole: { roleId: "example-role", displayName: "Example Reviewer", roleDigest: "b".repeat(64) },
        targetPreset,
        judgeTransport: async (request) => { captured = request; return judgeResponse(); },
      },
    );
    expect(captured?.target).toEqual({
      roleId: "example-role",
      displayName: "Example Reviewer",
      roleDigest: "b".repeat(64),
      preset: { id: "focused", source: "suite", digest: "c".repeat(64) },
    });
    expect(JSON.stringify(captured?.target)).not.toContain("PRESET_PROMPT_SECRET");
    expect(JSON.stringify(captured?.target)).not.toContain("promptContains");
    expect(grade.assertions[0]!.judge?.target).toEqual(captured?.target);
    expect(grade.assertions[0]!.judge?.workspace).toBeUndefined();

    let withoutDisplay: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false }), result, {
      judge: judgeConfig,
      targetRole: { roleId: "example-role", roleDigest: "b".repeat(64) },
      judgeTransport: async (request) => { withoutDisplay = request; return judgeResponse(); },
    });
    expect(withoutDisplay?.target).toEqual({ roleId: "example-role", roleDigest: "b".repeat(64) });
    expect("displayName" in withoutDisplay!.target!).toBe(false);

    let noTarget: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith({ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false }), result, {
      judge: judgeConfig,
      judgeTransport: async (request) => { noTarget = request; return judgeResponse(); },
    });
    expect(noTarget?.target).toBeUndefined();
    expect("target" in noTarget!).toBe(false);
  });

  it("applies the per-case workspace budget and records workspace metadata only when a summary was included", async () => {
    const summaryEvidence = {
      budgetChars: 1024,
      includePaths: ["src/z/core.mjs"],
      includedPaths: ["src/z/core.mjs"],
      missingPaths: [],
      includedCount: 1,
      omittedCount: 0,
      truncated: false,
      redacted: false,
    };
    const item: BenchmarkCase = {
      id: "one", prompt: "Reply hello",
      assertions: [{ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: true }],
      judgeEvidence: { includePaths: ["src/z/core.mjs"], summaryMaxChars: 1024 },
    };
    let captured: BenchmarkJudgeRequest | undefined;
    const grade = await gradeBenchmarkTrial(item, result, {
      judge: judgeConfig,
      workspaceSummary: "y".repeat(3_000),
      workspaceSummaryEvidence: summaryEvidence,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured!.workspaceSummary).toHaveLength(1024);
    expect(captured!.inputTruncated).toBe(true);
    expect(grade.assertions[0]!.judge?.workspace).toEqual(summaryEvidence);

    // Metadata truncation alone marks the judge input truncated even when the
    // supplied string is already inside the budget.
    let metadataCaptured: BenchmarkJudgeRequest | undefined;
    const metadataGrade = await gradeBenchmarkTrial(item, result, {
      judge: judgeConfig,
      workspaceSummary: "short summary",
      workspaceSummaryEvidence: { ...summaryEvidence, truncated: true },
      judgeTransport: async (request) => { metadataCaptured = request; return judgeResponse(); },
    });
    expect(metadataCaptured!.workspaceSummary).toBe("short summary");
    expect(metadataCaptured!.inputTruncated).toBe(true);
    expect(metadataGrade.assertions[0]!.judge?.workspace).toMatchObject({ truncated: true });

    // includeWorkspace:false never sends or records workspace evidence.
    let omitted: BenchmarkJudgeRequest | undefined;
    const omittedItem: BenchmarkCase = {
      id: "one", prompt: "Reply hello",
      assertions: [{ kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false }],
      judgeEvidence: { summaryMaxChars: 1024 },
    };
    const omittedGrade = await gradeBenchmarkTrial(omittedItem, result, {
      judge: judgeConfig,
      workspaceSummary: "short summary",
      workspaceSummaryEvidence: summaryEvidence,
      judgeTransport: async (request) => { omitted = request; return judgeResponse(); },
    });
    expect(omitted!.workspaceSummary).toBeUndefined();
    expect(omittedGrade.assertions[0]!.judge?.workspace).toBeUndefined();
  });
});

describe("benchmark asset-load telemetry grading", () => {
  function primarySession() {
    return {
      session: "primary-session", parent: null, primary: true, kind: "primary" as const, relation: "primary" as const,
      roleId: "fixture", roleSource: "primary-role" as const, agent: "fixture", agentSource: "primary-role" as const,
      lineageSource: "primary" as const,
      tools: { total: 1, errors: 0, byName: { load_role_skill: 1 } },
      files: { reads: 0, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
    };
  }

  function assetEvent(name: string, overrides: Record<string, unknown> = {}) {
    return {
      seq: 1, at: 1,
      actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" as const },
      tool: "load_role_skill", loader: "role-skill" as const, kind: "skill" as const,
      name, success: true, turn: 1, step: 0,
      beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
      ...overrides,
    };
  }

  function assetObservations(options: {
    events?: Array<ReturnType<typeof assetEvent>>;
    sessions?: Array<ReturnType<typeof primarySession>>;
    assetTotal?: number;
    storedTotal?: number;
  } = {}) {
    const events = options.events ?? [assetEvent("fixture-note")];
    const sessions = options.sessions ?? [primarySession()];
    return observations({
      sessions,
      assetEvents: events as never,
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true, assetEvents: true },
        sessions: { total: sessions.length, stored: sessions.length },
        fileEvents: { total: 0, stored: 0 },
        assetEvents: { total: options.assetTotal ?? events.length, stored: options.storedTotal ?? events.length },
      } as never,
    });
  }

  it("grades assetEvents queries and sends asset telemetry in the judge payload", async () => {
    const source = completedResult({ observations: assetObservations() });
    const passing = await gradeBenchmarkTrial(caseWith(
      { kind: "observed", selector: "assetEvents", where: [
        { field: "kind", equals: "skill" },
        { field: "success", equals: true },
        { field: "actor.session", equalsTarget: "session" },
        { field: "beforeFirstWrite", equals: true },
      ], gte: 1 },
    ), source);
    expect(passing.verdict).toBe("pass");
    expect(passing.assertions[0]).toMatchObject({
      kind: "observed", passed: true,
      observed: { selector: "assetEvents", actual: 1, truncated: false },
    });
    const failing = await gradeBenchmarkTrial(caseWith(
      { kind: "observed", selector: "assetEvents", where: [
        { field: "kind", equals: "skill" }, { field: "success", equals: false },
      ], gte: 1 },
    ), source);
    expect(failing.verdict).toBe("fail");
    expect(failing.assertions[0]).toMatchObject({
      kind: "observed", passed: false,
      observed: { selector: "assetEvents", actual: 0, truncated: false },
    });

    let captured: BenchmarkJudgeRequest | undefined;
    const graded = await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), source, {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(graded.verdict).toBe("pass");
    expect(captured!.observations).toBeDefined();
    expect(captured!.inputTruncated).toBe(false);
    const summary = captured!.traceSummary!;
    expect(summary.sources.assetEvents).toBe(true);
    expect(summary.sessions[0]!.assets).toMatchObject({
      attempts: 1, ok: 1, failed: 0,
      skills: ["fixture-note"],
      beforeFirstWrite: 1, beforeFirstWriteInTurn: 1, beforeFirstGraphDeclare: 0,
      truncated: false,
    });
    expect(summary.assets).toMatchObject({
      attempts: 1, ok: 1, failed: 0,
      beforeFirstWrite: 1, sessionsWithAttempts: 1, sessionsWithSuccess: 1, truncated: false,
    });
    expect(summary.truncated).toMatchObject({ observations: false, sessions: false, graphs: false, detail: false, assets: false });
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(4_096);
    expect(JSON.stringify(summary)).not.toContain("fixture-note\"}\"");
  });

  it("marks inputTruncated when asset capacity or per-session name lists truncate", async () => {
    // Capacity overflow makes the raw observations still fit (< 8 KiB) while
    // the asset section is a retained-prefix lower bound.
    const overflowed = completedResult({
      observations: assetObservations({
        events: [assetEvent("fixture-note"), assetEvent("other-skill", { seq: 2 })],
        assetTotal: 300,
        storedTotal: 2,
      }),
    });
    expect(JSON.stringify(overflowed.observations).length).toBeLessThan(8_192);
    let captured: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), overflowed, {
      judge: judgeConfig,
      judgeTransport: async (request) => { captured = request; return judgeResponse(); },
    });
    expect(captured!.inputTruncated).toBe(true);
    expect(captured!.observations).toBeDefined();
    expect(captured!.traceSummary!.truncated).toMatchObject({ observations: true, assets: true });
    expect(captured!.traceSummary!.assets).toMatchObject({ attempts: 300, ok: 2, truncated: true });
    expect(JSON.stringify(captured!.traceSummary).length).toBeLessThanOrEqual(4_096);

    // Five distinct success names in one session hit the per-session list cap:
    // that is asset truncation and must reach the judge as inputTruncated.
    const listCapped = completedResult({
      observations: assetObservations({
        events: ["s1", "s2", "s3", "s4", "s5"].map((name, index) => assetEvent(name, { seq: index + 1 })),
      }),
    });
    expect(JSON.stringify(listCapped.observations).length).toBeLessThan(8_192);
    let capped: BenchmarkJudgeRequest | undefined;
    await gradeBenchmarkTrial(caseWith(
      { kind: "llm_judge", rubric: "R", minScore: 0.5, includeWorkspace: false },
    ), listCapped, {
      judge: judgeConfig,
      judgeTransport: async (request) => { capped = request; return judgeResponse(); },
    });
    expect(capped!.traceSummary!.sessions[0]!.assets).toMatchObject({
      attempts: 5, ok: 5, skills: ["s1", "s2", "s3", "s4"], truncated: true,
    });
    expect(capped!.traceSummary!.truncated.assets).toBe(true);
    expect(capped!.inputTruncated).toBe(true);
  });
});
