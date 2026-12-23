import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchmarkInteractionError,
  buildSimulatorInstruction,
  buildSimulatorInstructionParts,
  compileInteractionScript,
  createBenchmarkInteractionResponder,
  describeBenchmarkInteraction,
  effectiveInteractionScript,
  evaluateInteractionScript,
  foldInteractionScript,
  interactionScriptDigest,
  parseSimulatorAnswers,
  parseSimulatorResponse,
  runBenchmarkSimulator,
  validateInteractionScript,
  type BenchmarkInteractionResponder,
  type BenchmarkSimulatorRequest,
  type BenchmarkSimulatorResponse,
  type BenchmarkSimulatorTransport,
  type CompiledInteractionScript,
} from "../../src/benchmark/interaction.ts";
import { removeBenchmarkTree } from "../../src/benchmark/cleanup.ts";
import type {
  BenchmarkInteractionConfig,
  BenchmarkInteractionQuestion,
  BenchmarkInteractionScriptInput,
  BenchmarkInteractionSimulatorConfig,
  LoadedBenchmarkSuite,
} from "../../src/benchmark/types.ts";
import { presetActivation, PRESET_A_DIGEST, presetRef } from "./fixtures/presets.ts";

const question = (overrides: Partial<BenchmarkInteractionQuestion> = {}): BenchmarkInteractionQuestion => ({
  id: "confirm",
  question: "Overwrite the existing file?",
  header: "Confirm",
  options: [{ label: "yes" }, { label: "no" }],
  ...overrides,
});

const script = (
  rules: BenchmarkInteractionScriptInput["rules"],
  onUnmatched: BenchmarkInteractionScriptInput["onUnmatched"] = "error",
): BenchmarkInteractionScriptInput => ({ onUnmatched, rules });

const answerRule = (
  id: string,
  match: BenchmarkInteractionScriptInput["rules"][number]["match"],
  selected: string[],
): BenchmarkInteractionScriptInput["rules"][number] => ({ id, match, answer: { selected } });

function compiled(input: BenchmarkInteractionScriptInput): CompiledInteractionScript {
  return compileInteractionScript(foldInteractionScript(input));
}

function failureOf(action: () => unknown): BenchmarkInteractionError {
  try { action(); } catch (error) {
    if (error instanceof BenchmarkInteractionError) return error;
    throw error;
  }
  throw new Error("Expected the operation to fail with a BenchmarkInteractionError");
}

const workspace = "/tmp/benchmark-interaction-fixture";

function scriptRequest(input: BenchmarkInteractionScriptInput, overrides: Record<string, unknown> = {}) {
  return {
    responder: "script" as const,
    workspace,
    script: foldInteractionScript(input),
    context: { caseId: "case-1", turns: ["Complete the task."] },
    ...overrides,
  };
}

const simulatorConfig: BenchmarkInteractionSimulatorConfig = {
  provider: "example-provider",
  model: "model-name",
  plugins: [],
  env: [],
  timeoutMs: 5_000,
};

function simulatorRequest(overrides: Record<string, unknown> = {}) {
  return {
    responder: "simulator" as const,
    workspace,
    moduleRoot: "/tmp/dsh-runtime",
    simulator: { ...simulatorConfig },
    context: { caseId: "case-1", turns: ["Complete the task."] },
    ...overrides,
  };
}

function rolefulSimulatorRequest(overrides: Record<string, unknown> = {}) {
  return simulatorRequest({
    simulator: {
      ...simulatorConfig,
      roleId: "sim-user",
      preset: presetRef("sim-preset", "suite", PRESET_A_DIGEST),
    },
    simulatorRolesDirectory: "/tmp/simulator-roles",
    simulatorPresetsDirectory: "/tmp/simulator-presets",
    ...overrides,
  });
}

function completedResponse(questions: readonly BenchmarkInteractionQuestion[], overrides: Partial<BenchmarkSimulatorResponse> = {}): BenchmarkSimulatorResponse {
  return {
    protocolVersion: 1,
    status: "completed",
    answers: questions.map((item) => ({ id: item.id, selected: ["yes"] })),
    usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
    durationMs: 1,
    terminationConfirmed: true,
    ...overrides,
  };
}

const roleActivation = {
  roleId: "sim-user",
  provider: "example-provider",
  model: "model-name",
  promptDigest: "c".repeat(64),
};

describe("interaction script contract", () => {
  it("rejects every invalid authored rule shape with a structured script error", () => {
    const rule = answerRule("confirm", { questionId: "confirm" }, ["yes"]);
    expect(validateInteractionScript(script([rule]))).toBeUndefined();
    const invalid: Array<[string, BenchmarkInteractionScriptInput]> = [
      ["bad onUnmatched", script([rule], "skip" as never)],
      ["no rules", script([])],
      ["65 rules", script(Array.from({ length: 65 }, (_, index) => answerRule(`r${index}`, { any: true }, ["yes"])))],
      ["bad rule id", script([{ ...rule, id: "bad id" }])],
      ["rule id too long", script([{ ...rule, id: "a".repeat(101) }])],
      ["duplicate id", script([rule, { ...rule }])],
      ["empty match", script([answerRule("empty", {}, ["yes"])])],
      ["any with another criterion", script([answerRule("mixed", { any: true, questionId: "confirm" }, ["yes"])])],
      ["empty questionId", script([answerRule("qid", { questionId: "" }, ["yes"])])],
      ["oversized questionContains", script([answerRule("long", { questionContains: "x".repeat(1_025) }, ["yes"])])],
      ["oversized headerContains", script([answerRule("header", { headerContains: "x".repeat(201) }, ["yes"])])],
      ["bad regex", script([answerRule("regex", { questionRegex: "(" }, ["yes"])])],
      ["oversized regex", script([answerRule("regex", { questionRegex: "x".repeat(1_025) }, ["yes"])])],
      ["empty optionsContainAll", script([answerRule("all", { optionsContainAll: [] }, ["yes"])])],
      ["duplicate optionsContainAny", script([answerRule("any", { optionsContainAny: ["yes", "yes"] }, ["yes"])])],
      ["empty option label", script([answerRule("label", { optionsContainAny: [""] }, ["yes"])])],
      ["nine option labels", script([answerRule("labels", { optionsContainAll: Array.from({ length: 9 }, (_, index) => `l${index}`) }, ["yes"])])],
      ["batchSize zero", script([answerRule("batch", { batchSize: 0 }, ["yes"])])],
      ["batchSize fractional", script([answerRule("batch", { batchSize: 1.5 }, ["yes"])])],
      ["batchSize above cap", script([answerRule("batch", { batchSize: 17 }, ["yes"])])],
      ["answer and abort", script([{ ...rule, abort: true }])],
      ["no action", script([{ id: "none", match: { questionId: "confirm" } }])],
      ["empty answer", script([{ id: "empty-answer", match: { questionId: "confirm" }, answer: {} }])],
      ["empty selected", script([answerRule("selected", { questionId: "confirm" }, [])])],
      ["nine selected", script([answerRule("selected", { questionId: "confirm" }, Array.from({ length: 9 }, (_, index) => `l${index}`))])],
      ["duplicate selected", script([answerRule("selected", { questionId: "confirm" }, ["yes", "yes"])])],
      ["blank custom", script([{ id: "custom", match: { questionId: "confirm" }, answer: { custom: "   " } }])],
      ["oversized custom", script([{ id: "custom", match: { questionId: "confirm" }, answer: { custom: "x".repeat(4_097) } }])],
    ];
    for (const [label, value] of invalid) {
      const error = failureOf(() => validateInteractionScript(value));
      expect(error.code, label).toBe("BENCHMARK_SCRIPT_INVALID");
      expect(error.message, label).toContain("SCRIPT_INVALID");
    }
  });

  it("folds authored actions and re-validates the folded form as defense in depth", () => {
    const folded = foldInteractionScript(script([
      answerRule("answer", { questionId: "confirm" }, ["yes", "no"]),
      { id: "abort", match: { questionId: "danger" }, abort: true },
      { id: "timeout", match: { questionId: "slow" }, timeout: true },
    ], "timeout"));
    expect(folded).toEqual({
      onUnmatched: "timeout",
      rules: [
        { id: "answer", match: { questionId: "confirm" }, action: { kind: "answer", selected: ["yes", "no"] } },
        { id: "abort", match: { questionId: "danger" }, action: { kind: "abort" } },
        { id: "timeout", match: { questionId: "slow" }, action: { kind: "timeout" } },
      ],
    });
    expect(failureOf(() => compileInteractionScript({
      onUnmatched: "error",
      rules: [{ id: "bad", match: { any: true }, action: { kind: "answer" } }],
    })).code).toBe("BENCHMARK_SCRIPT_INVALID");
    expect(failureOf(() => compileInteractionScript({
      onUnmatched: "error",
      rules: [{ id: "bad", match: { any: true }, action: { kind: "abort", selected: ["yes"] } as never }],
    })).code).toBe("BENCHMARK_SCRIPT_INVALID");
    expect(failureOf(() => compileInteractionScript({
      onUnmatched: "error",
      rules: [{ id: "bad", match: { any: true }, action: { kind: "explode" } as never }],
    })).code).toBe("BENCHMARK_SCRIPT_INVALID");
  });

  it("matches the first authored rule per question and ANDs every declared criterion", () => {
    const rules = [
      answerRule("broad", { questionContains: "file" }, ["no"]),
      answerRule("narrow", { questionId: "confirm", headerContains: "Confirm" }, ["yes"]),
    ];
    expect(evaluateInteractionScript(compiled(script(rules)), [question()])).toMatchObject({
      kind: "answers",
      ruleIds: ["broad"],
      answers: [{ id: "confirm", selected: ["no"] }],
    });
    const criteria = compiled(script([
      answerRule("all", {
        questionId: "confirm",
        questionContains: "Overwrite",
        questionRegex: "^Overwrite",
        headerContains: "Confirm",
        optionsContainAll: ["yes", "no"],
        optionsContainAny: ["yes"],
        batchSize: 1,
      }, ["yes"]),
    ]));
    expect(evaluateInteractionScript(criteria, [question()]).kind).toBe("answers");
    expect(evaluateInteractionScript(criteria, [question({ header: "Other" })])).toMatchObject({
      kind: "unmatched",
      ruleIds: [null],
    });
    expect(evaluateInteractionScript(compileInteractionScript(foldInteractionScript(script([
      answerRule("all", { optionsContainAll: ["yes", "maybe"] }, ["yes"]),
    ]))), [question()]).kind).toBe("unmatched");
    expect(evaluateInteractionScript(criteria, [question(), question({ id: "second" })]).kind).toBe("unmatched");
  });

  it("settles a multi-question batch all-or-nothing in question order", () => {
    const rules = [
      answerRule("first", { questionId: "first" }, ["yes"]),
      answerRule("second", { questionId: "second" }, ["no"]),
    ];
    const batch = [question({ id: "first" }), question({ id: "second" })];
    const answered = evaluateInteractionScript(compiled(script(rules)), batch);
    expect(answered).toEqual({
      kind: "answers",
      ruleIds: ["first", "second"],
      answers: [{ id: "first", selected: ["yes"] }, { id: "second", selected: ["no"] }],
    });
    const partial = evaluateInteractionScript(compiled(script([rules[0]!])), batch);
    expect(partial).toMatchObject({ kind: "unmatched", ruleIds: ["first", null] });
    expect(partial).not.toHaveProperty("answers");
    const aborted = evaluateInteractionScript(compiled(script([
      rules[0]!,
      { id: "stop", match: { questionId: "second" }, abort: true },
    ])), batch);
    expect(aborted).toMatchObject({ kind: "abort", ruleIds: ["first", "stop"] });
    expect(aborted).not.toHaveProperty("answers");
  });

  it("applies onUnmatched actions and rejects answers the question cannot accept", () => {
    const unmatched = compiled(script([answerRule("other", { questionId: "other" }, ["yes"])]));
    expect(evaluateInteractionScript(unmatched, [question()]).kind).toBe("unmatched");
    expect(evaluateInteractionScript(compiled(script([answerRule("other", { questionId: "other" }, ["yes"])], "abort")), [question()]).kind).toBe("abort");
    expect(evaluateInteractionScript(compiled(script([answerRule("other", { questionId: "other" }, ["yes"])], "timeout")), [question()]).kind).toBe("timeout");
    const offList = evaluateInteractionScript(compiled(script([
      answerRule("off-list", { any: true }, ["maybe"]),
    ])), [question()]);
    expect(offList).toMatchObject({ kind: "invalid" });
    expect(offList).toMatchObject({ diagnostic: expect.stringContaining("does not offer") });
    expect(evaluateInteractionScript(compiled(script([
      answerRule("labels", { any: true }, ["yes", "no"]),
    ])), [question()]).kind).toBe("invalid");
    expect(evaluateInteractionScript(compiled(script([
      { id: "custom-plus-label", match: { any: true }, answer: { selected: ["yes"], custom: "maybe" } },
    ])), [question()]).kind).toBe("invalid");
    expect(evaluateInteractionScript(compiled(script([
      answerRule("no-labels", { any: true }, ["yes"]),
    ])), [question({ options: [] })]).kind).toBe("invalid");
    expect(evaluateInteractionScript(compiled(script([
      { id: "custom", match: { any: true }, answer: { custom: "maybe" } },
    ])), [question()]).kind).toBe("answers");
    const multi = evaluateInteractionScript(compiled(script([
      answerRule("both", { any: true }, ["yes", "no"]),
    ])), [question({ multiSelect: true })]);
    expect(multi).toMatchObject({ kind: "answers", answers: [{ selected: ["yes", "no"] }] });
  });

  it("treats a case override as a full replacement and never merges it with the default", () => {
    const config: Pick<BenchmarkInteractionConfig, "responder" | "script"> = {
      responder: "script",
      script: script([answerRule("default", { any: true }, ["yes"])]),
    };
    const override = script([answerRule("override", { any: true }, ["no"])], "abort");
    expect(effectiveInteractionScript(config, override)).toEqual(foldInteractionScript(override));
    expect(effectiveInteractionScript(config, undefined)).toEqual(foldInteractionScript(config.script!));
    expect(effectiveInteractionScript({ responder: "simulator" }, override)).toBeUndefined();
  });

  it("digests the default plus sorted case overrides and ignores authored ordering noise", () => {
    const base = script([answerRule("a", { any: true }, ["yes"])]);
    const overrideA = script([answerRule("b", { any: true }, ["no"])]);
    const overrideB = script([answerRule("c", { any: true }, ["maybe"])]);
    const digest = interactionScriptDigest(base, [{ id: "two", script: overrideB }, { id: "one", script: overrideA }]);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(interactionScriptDigest(base, [{ id: "one", script: overrideA }, { id: "two", script: overrideB }])).toBe(digest);
    expect(interactionScriptDigest(base, [{ id: "one", script: overrideA }])).not.toBe(digest);
    expect(interactionScriptDigest(undefined, [])).not.toBe(interactionScriptDigest(base, []));
  });
});

describe("script responder", () => {
  function responder(input: BenchmarkInteractionScriptInput): BenchmarkInteractionResponder {
    return createBenchmarkInteractionResponder(scriptRequest(input));
  }

  it("answers deterministically and records rule ids, sequence and counts", async () => {
    const active = responder(script([
      answerRule("confirm", { questionId: "confirm" }, ["yes"]),
      answerRule("second", { questionId: "second" }, ["no"]),
    ]));
    const first = await active.respond({ kind: "user_questions", questions: [question(), question({ id: "second" })] });
    expect(first).toEqual({ answers: [{ id: "confirm", selected: ["yes"] }, { id: "second", selected: ["no"] }] });
    await active.respond({ kind: "user_questions", questions: [question()] });
    expect(active.identity).toEqual({ responder: "script", simulator: null });
    const snapshot = active.snapshot();
    expect(snapshot.responder).toBe("script");
    expect(snapshot.asks.map((ask) => [ask.sequence, ask.questionIds, ask.ruleIds, ask.outcome])).toEqual([
      [1, ["confirm", "second"], ["confirm", "second"], "answered"],
      [2, ["confirm"], ["confirm"], "answered"],
    ]);
    expect(snapshot.counts).toEqual({
      answered: 2, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0,
    });
    expect(snapshot.asks[0]!.questions[0]).toMatchObject({
      id: "confirm", header: "Confirm", question: "Overwrite the existing file?", options: ["yes", "no"],
    });
    expect(snapshot.asks[0]!.answers).toEqual([{ id: "confirm", selected: ["yes"] }, { id: "second", selected: ["no"] }]);
    await expect(active.dispose()).resolves.toBe(true);
  });

  it("turns abort and timeout rules into the host's tool error taxonomy without a fatal", async () => {
    for (const [input, code, outcome] of [
      [script([{ id: "stop", match: { any: true }, abort: true }]), "ASK_ABORTED", "aborted"],
      [script([{ id: "stop", match: { any: true }, timeout: true }]), "ASK_TIMED_OUT", "timed_out"],
      [script([answerRule("other", { questionId: "other" }, ["yes"])], "abort"), "ASK_ABORTED", "aborted"],
      [script([answerRule("other", { questionId: "other" }, ["yes"])], "timeout"), "ASK_TIMED_OUT", "timed_out"],
    ] as const) {
      const active = responder(input);
      try {
        await active.respond({ kind: "user_questions", questions: [question()] });
        throw new Error("Expected the ask to fail");
      } catch (error) {
        expect(error).toMatchObject({ name: "UserQuestionError", code });
        expect(error).not.toBeInstanceOf(BenchmarkInteractionError);
      }
      const snapshot = active.snapshot();
      expect(snapshot.asks[0]!.outcome).toBe(outcome);
      expect(snapshot.asks[0]!.diagnostic).toContain("SCRIPT_");
      expect(snapshot.fatal).toBeUndefined();
    }
  });

  it("classifies unmatched and unusable answers as recorded invalid fatals", async () => {
    for (const [input, expectedCode, diagnostic] of [
      [script([answerRule("other", { questionId: "other" }, ["yes"])]), "BENCHMARK_SCRIPT_UNMATCHED", "SCRIPT_ON_UNMATCHED"],
      [script([answerRule("off-list", { any: true }, ["maybe"])]), "BENCHMARK_SCRIPT_INVALID", "does not offer"],
      [script([answerRule("labels", { any: true }, ["yes", "no"])]), "BENCHMARK_SCRIPT_INVALID", "single-select"],
    ] as const) {
      const active = responder(input);
      const error = await active.respond({ kind: "user_questions", questions: [question()] }).then(
        () => { throw new Error("Expected the ask to fail"); },
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(BenchmarkInteractionError);
      expect((error as BenchmarkInteractionError).code).toBe(expectedCode);
      const snapshot = active.snapshot();
      expect(snapshot.fatal).toEqual({ status: "invalid", diagnostic: expect.stringContaining(diagnostic) });
      expect(snapshot.asks[0]!.answers).toBeNull();
    }
  });

  it("rejects a malformed batch as invalid instead of guessing an answer", async () => {
    const active = responder(script([answerRule("any", { any: true }, ["yes"])]));
    for (const questions of [
      [],
      [question(), question()],
      [question({ id: "" })],
      [question({ id: "x".repeat(201) })],
      [question({ options: Array.from({ length: 9 }, (_, index) => ({ label: `l${index}` })) })],
      [question({ options: [{ label: "yes" }, { label: "yes" }] })],
    ]) {
      const error = await active.respond({ kind: "user_questions", questions }).then(
        () => { throw new Error("Expected the batch to fail"); },
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(BenchmarkInteractionError);
      expect((error as BenchmarkInteractionError).code).toBe("BENCHMARK_SCRIPT_INVALID");
    }
    const snapshot = active.snapshot();
    expect(snapshot.counts.invalid).toBe(6);
    expect(snapshot.fatal?.status).toBe("invalid");
  });

  it("records malformed batches as bounded schema-safe invalid evidence", async () => {
    const longPrefix = "a".repeat(200);
    const batches: Array<[string, BenchmarkInteractionQuestion[], string[]]> = [
      ["zero-question batch", [], ["invalid-empty-batch"]],
      ["empty question id", [question({ id: "" })], ["invalid-question-1"]],
      ["missing question id", [question({ id: undefined as never })], ["invalid-question-1"]],
      ["duplicate question ids", [question({ id: "dup" }), question({ id: "dup" })], ["dup", "invalid-question-2"]],
      [
        "more than sixteen questions",
        Array.from({ length: 17 }, (_, index) => question({ id: `q${index}` })),
        Array.from({ length: 16 }, (_, index) => `q${index}`),
      ],
      [
        "over-long ids clipping to duplicate ids",
        [question({ id: `${longPrefix}x` }), question({ id: `${longPrefix}y` })],
        [longPrefix, "invalid-question-2"],
      ],
    ];
    for (const [label, questions, expectedIds] of batches) {
      const active = responder(script([answerRule("any", { any: true }, ["yes"])]));
      const error = await active.respond({ kind: "user_questions", questions }).then(
        () => { throw new Error("Expected the batch to fail"); },
        (cause: unknown) => cause,
      );
      expect(error, label).toBeInstanceOf(BenchmarkInteractionError);
      expect((error as BenchmarkInteractionError).code, label).toBe("BENCHMARK_SCRIPT_INVALID");
      const snapshot = active.snapshot();
      expect(snapshot.counts.invalid, label).toBe(1);
      expect(snapshot.fatal, label).toMatchObject({ status: "invalid", diagnostic: expect.stringContaining("SCRIPT_INVALID") });
      const ask = snapshot.asks[0]!;
      expect(ask.outcome, label).toBe("invalid");
      expect(ask.answers, label).toBeNull();
      expect(ask.questionIds, label).toEqual(expectedIds);
      expect(new Set(ask.questionIds).size, label).toBe(ask.questionIds.length);
      expect(ask.questions.map((entry) => entry.id), label).toEqual(ask.questionIds);
      expect(ask.questions.every((entry) => entry.id.length >= 1 && entry.id.length <= 200), label).toBe(true);
      expect(ask.ruleIds, label).toHaveLength(ask.questionIds.length);
      expect(ask.ruleIds.every((ruleId) => ruleId === null), label).toBe(true);
      expect(ask.diagnostic, label).toContain("SCRIPT_INVALID");
      expect(ask.diagnostic, label).toContain("evidence normalized for schema safety");
    }
  });

  it("marks clipped option lists on a malformed nine-option batch as truncated evidence", async () => {
    const allOptions = Array.from({ length: 9 }, (_, index) => ({ label: `l${index}` }));
    const eightOptions = allOptions.slice(0, 8);
    // The exact eight-option boundary is still valid and not marked truncated.
    const valid = responder(script([answerRule("any", { any: true }, ["l0"])]));
    await valid.respond({ kind: "user_questions", questions: [question({ options: eightOptions })] });
    const validAsk = valid.snapshot().asks[0]!;
    expect(validAsk.outcome).toBe("answered");
    expect(validAsk.questions[0]).toMatchObject({
      options: ["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"],
      truncated: false,
    });

    for (const channel of ["script", "simulator"] as const) {
      let transportCalls = 0;
      const active = channel === "script"
        ? responder(script([answerRule("any", { any: true }, ["l0"])]))
        : createBenchmarkInteractionResponder(simulatorRequest() as never, {
          simulatorTransport: async () => { transportCalls += 1; throw new Error("a malformed batch must not spawn a simulator"); },
        });
      const error = await active.respond({
        kind: "user_questions",
        questions: [question({ options: allOptions })],
      }).then(
        () => { throw new Error(`Expected the ${channel} batch to fail`); },
        (cause: unknown) => cause,
      );
      expect(error, channel).toBeInstanceOf(BenchmarkInteractionError);
      expect((error as BenchmarkInteractionError).code, channel).toBe(
        channel === "script" ? "BENCHMARK_SCRIPT_INVALID" : "BENCHMARK_SIMULATOR_INVALID",
      );
      expect(transportCalls, channel).toBe(0);
      const snapshot = active.snapshot();
      expect(snapshot.counts.invalid, channel).toBe(1);
      expect(snapshot.fatal, channel).toMatchObject({ status: "invalid" });
      const ask = snapshot.asks[0]!;
      expect(ask.outcome, channel).toBe("invalid");
      expect(ask.answers, channel).toBeNull();
      expect(ask.questions[0], channel).toMatchObject({
        id: "confirm",
        options: ["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"],
        truncated: true,
      });
      expect(ask.questions[0]!.options, channel).toHaveLength(8);
      expect(ask.ruleIds, channel).toEqual(channel === "script" ? [null] : []);
      expect(ask.diagnostic, channel).toContain("more than 8 options");
      await active.dispose();
    }
  });

  it("records cancellation for an aborted signal or a disposed responder without a fatal", async () => {
    const active = responder(script([answerRule("any", { any: true }, ["yes"])]));
    const controller = new AbortController();
    controller.abort();
    await expect(active.respond({ kind: "user_questions", questions: [question()], signal: controller.signal }))
      .rejects.toMatchObject({ code: "BENCHMARK_INTERACTION_CANCELLED" });
    await active.dispose();
    await expect(active.respond({ kind: "user_questions", questions: [question()] }))
      .rejects.toMatchObject({ code: "BENCHMARK_INTERACTION_CANCELLED" });
    const snapshot = active.snapshot();
    expect(snapshot.counts.cancelled).toBe(2);
    expect(snapshot.asks.map((ask) => ask.outcome)).toEqual(["cancelled", "cancelled"]);
    expect(snapshot.fatal).toBeUndefined();
  });

  it("bounds recorded asks, questions and answers without breaking the strict schema", async () => {
    const active = responder(script([
      { id: "custom", match: { any: true }, answer: { custom: "x".repeat(4_096) } },
    ]));
    const oversized = question({
      // The batch validator rejects an over-long id or option label, so the
      // recording bounds are exercised with a valid batch whose text/header
      // exceed the evidence caps.
      id: "q".repeat(200),
      question: "Q".repeat(600),
      header: "H".repeat(250),
      options: Array.from({ length: 8 }, (_, index) => ({ label: `${index}-${"L".repeat(180)}` })),
      multiSelect: true,
    });
    for (let index = 0; index < 70; index++) {
      await active.respond({ kind: "user_questions", questions: [index === 0 ? oversized : question()] });
    }
    const snapshot = active.snapshot();
    expect(snapshot.asks).toHaveLength(64);
    expect(snapshot.droppedAsks).toBe(6);
    expect(snapshot.counts.answered).toBe(70);
    const recorded = snapshot.asks[0]!.questions[0]!;
    expect(recorded.id).toHaveLength(200);
    expect(recorded.question).toHaveLength(500);
    expect(recorded.header).toHaveLength(200);
    expect(recorded.options).toHaveLength(8);
    expect(recorded.options.every((label) => label.length <= 200)).toBe(true);
    expect(recorded.truncated).toBe(true);
  });

  it("validates the responder request before any host could boot", () => {
    expect(failureOf(() => createBenchmarkInteractionResponder({
      responder: "script", workspace, context: { caseId: "case-1", turns: ["t"] },
    } as never)).code).toBe("BENCHMARK_SCRIPT_INVALID");
    expect(failureOf(() => createBenchmarkInteractionResponder({
      ...scriptRequest(script([answerRule("any", { any: true }, ["yes"])])),
      simulator: { ...simulatorConfig },
    } as never)).code).toBe("BENCHMARK_SCRIPT_INVALID");
    expect(failureOf(() => createBenchmarkInteractionResponder(simulatorRequest({
      simulator: undefined,
    }) as never)).code).toBe("BENCHMARK_SIMULATOR_INVALID");
    expect(failureOf(() => createBenchmarkInteractionResponder(simulatorRequest({
      script: foldInteractionScript(script([answerRule("any", { any: true }, ["yes"])])),
    }) as never)).code).toBe("BENCHMARK_SIMULATOR_INVALID");
    expect(failureOf(() => createBenchmarkInteractionResponder(simulatorRequest({ responder: "other" }) as never)).code)
      .toBe("BENCHMARK_SIMULATOR_INVALID");
  });

  it("validates every simulator request field before spawning", () => {
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["empty provider", { simulator: { ...simulatorConfig, provider: "" } }],
      ["long provider", { simulator: { ...simulatorConfig, provider: "p".repeat(4_097) } }],
      ["empty model", { simulator: { ...simulatorConfig, model: "" } }],
      ["too many plugins", { simulator: { ...simulatorConfig, plugins: Array.from({ length: 33 }, () => ({ module: "m", config: {} })) } }],
      ["plugin without module", { simulator: { ...simulatorConfig, plugins: [{ module: "", config: {} }] } }],
      ["duplicate env", { simulator: { ...simulatorConfig, env: ["A", "A"] } }],
      ["bad env name", { simulator: { ...simulatorConfig, env: ["1BAD"] } }],
      ["timeout below floor", { simulator: { ...simulatorConfig, timeoutMs: 999 } }],
      ["timeout above cap", { simulator: { ...simulatorConfig, timeoutMs: 600_001 } }],
      ["fractional timeout", { simulator: { ...simulatorConfig, timeoutMs: 1.5 } }],
      ["role without directory", { simulator: { ...simulatorConfig, roleId: "sim-user" } }],
      ["role id invalid", {
        simulator: { ...simulatorConfig, roleId: "bad role" }, simulatorRolesDirectory: "/tmp/roles",
      }],
      ["relative roles directory", {
        simulator: { ...simulatorConfig, roleId: "sim-user" }, simulatorRolesDirectory: "roles",
      }],
      ["preset without directory", {
        simulator: { ...simulatorConfig, preset: presetRef("sim-preset") },
      }],
      ["bad preset digest", {
        simulator: { ...simulatorConfig, preset: { ...presetRef("sim-preset"), digest: "nope" } },
        simulatorPresetsDirectory: "/tmp/presets",
      }],
      ["empty workspace", { workspace: "" }],
      ["relative module root", { moduleRoot: "runtime" }],
      ["empty case id", { context: { caseId: "", turns: ["t"] } }],
      ["no turns", { context: { caseId: "case-1", turns: [] } }],
    ];
    for (const [label, overrides] of invalid) {
      const error = failureOf(() => createBenchmarkInteractionResponder(
        simulatorRequest(overrides) as never,
      ));
      expect(error.code, label).toBe("BENCHMARK_SIMULATOR_INVALID");
      expect(error.message, label).toContain("SIMULATOR_INVALID");
    }
    expect(failureOf(() => createBenchmarkInteractionResponder(
      simulatorRequest(),
      { deadlineAt: Number.NaN },
    )).code).toBe("BENCHMARK_SIMULATOR_INVALID");
  });
});

describe("simulator responder", () => {
  function create(
    request: ReturnType<typeof simulatorRequest>,
    transport: BenchmarkSimulatorTransport,
    options: { deadlineAt?: number } = {},
  ): BenchmarkInteractionResponder {
    return createBenchmarkInteractionResponder(request as never, { simulatorTransport: transport, ...options });
  }

  it("records a completed answer with role and preset verification, usage and identity", async () => {
    const requests: BenchmarkSimulatorRequest[] = [];
    const active = create(rolefulSimulatorRequest(), async (request) => {
      requests.push(request);
      return completedResponse(request.questions, {
        activation: roleActivation,
        presetActivation: presetActivation("sim-preset", { digest: PRESET_A_DIGEST }),
        outputDigest: "d".repeat(64),
      });
    });
    const result = await active.respond({ kind: "user_questions", questions: [question()] });
    expect(result).toEqual({ answers: [{ id: "confirm", selected: ["yes"] }] });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      protocolVersion: 1, workspace, moduleRoot: "/tmp/dsh-runtime",
      roleId: "sim-user", rolesDirectory: "/tmp/simulator-roles",
      preset: { id: "sim-preset", digest: PRESET_A_DIGEST },
      presetsDirectory: "/tmp/simulator-presets",
      context: { caseId: "case-1", turns: ["Complete the task."] },
    });
    expect(requests[0]!.plugins).toEqual([]);
    const snapshot = active.snapshot();
    expect(snapshot.asks[0]).toMatchObject({
      sequence: 1, responder: "simulator", outcome: "answered", ruleIds: [], answers: [{ id: "confirm", selected: ["yes"] }],
      simulator: {
        roleId: "sim-user", presetId: "sim-preset", roleVerified: true, presetVerified: true,
        inputTruncated: false, terminationConfirmed: true,
        usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
        activation: roleActivation,
        presetActivation: { id: "sim-preset", digest: PRESET_A_DIGEST },
      },
    });
    expect(active.identity).toEqual({
      responder: "simulator",
      simulator: { provider: "example-provider", model: "model-name", timeoutMs: 5_000, role: "sim-user", preset: "sim-preset" },
    });
    await expect(active.dispose()).resolves.toBe(true);
  });

  it("hands the simulator prior answered batches and bounds their history", async () => {
    const requests: BenchmarkSimulatorRequest[] = [];
    const active = create(simulatorRequest(), async (request) => {
      requests.push(request);
      return completedResponse(request.questions);
    });
    for (let index = 0; index < 10; index++) {
      await active.respond({ kind: "user_questions", questions: [question({ id: `q${index}` })] });
    }
    expect(requests).toHaveLength(10);
    expect(requests[0]!.context.prior).toEqual([]);
    expect(requests[9]!.context.prior).toHaveLength(8);
    expect(requests[9]!.context.prior.at(-1)).toEqual({
      questionIds: ["q8"], answers: [{ id: "q8", selected: ["yes"] }],
    });
    const snapshot = active.snapshot();
    expect(snapshot.asks.at(-1)!.simulator?.inputTruncated).toBe(true);
  });

  it("classifies every simulator fault as an unscored invalid or infra fatal", async () => {
    const cases: Array<[string, BenchmarkSimulatorTransport, string, "BENCHMARK_SIMULATOR_INVALID" | "BENCHMARK_SIMULATOR_TIMEOUT" | "BENCHMARK_SIMULATOR_INFRA", "invalid" | "infra_error"]> = [
      ["missing activation", async (request) => completedResponse(request.questions), "did not verify the requested role activation", "BENCHMARK_SIMULATOR_INVALID", "invalid"],
      ["different role", async (request) => completedResponse(request.questions, {
        activation: { ...roleActivation, roleId: "other" },
        presetActivation: presetActivation("sim-preset", { digest: PRESET_A_DIGEST }),
      }), "different role or preset", "BENCHMARK_SIMULATOR_INVALID", "invalid"],
      ["missing preset activation", async (request) => completedResponse(request.questions, { activation: roleActivation }), "did not verify the requested preset composition", "BENCHMARK_SIMULATOR_INVALID", "invalid"],
      ["stale preset digest", async (request) => completedResponse(request.questions, {
        activation: roleActivation,
        presetActivation: presetActivation("sim-preset", { digest: "e".repeat(64) }),
      }), "different role or preset", "BENCHMARK_SIMULATOR_INVALID", "invalid"],
      ["invalid answer", async (request) => completedResponse(request.questions, {
        activation: roleActivation,
        presetActivation: presetActivation("sim-preset", { digest: PRESET_A_DIGEST }),
        answers: [{ id: "confirm", selected: ["maybe"] }],
      }), "does not offer", "BENCHMARK_SIMULATOR_INVALID", "invalid"],
      ["unconfirmed termination", async (request) => completedResponse(request.questions, {
        activation: roleActivation,
        presetActivation: presetActivation("sim-preset", { digest: PRESET_A_DIGEST }),
        terminationConfirmed: false,
      }), "termination could not be confirmed", "BENCHMARK_SIMULATOR_INFRA", "infra_error"],
      ["timeout", async () => ({ protocolVersion: 1, status: "timeout", durationMs: 1, terminationConfirmed: true }), "SIMULATOR_TIMEOUT", "BENCHMARK_SIMULATOR_TIMEOUT", "infra_error"],
      ["infra", async () => ({ protocolVersion: 1, status: "infra_error", durationMs: 1, terminationConfirmed: true, diagnostic: "SIMULATOR_INFRA: fixture" }), "SIMULATOR_INFRA", "BENCHMARK_SIMULATOR_INFRA", "infra_error"],
      ["invalid status", async () => ({ protocolVersion: 1, status: "invalid", durationMs: 1, terminationConfirmed: true, diagnostic: "SIMULATOR_INVALID: fixture" }), "SIMULATOR_INVALID", "BENCHMARK_SIMULATOR_INVALID", "invalid"],
      ["transport throw", async () => { throw new Error("fixture transport failure"); }, "transport failed", "BENCHMARK_SIMULATOR_INFRA", "infra_error"],
    ];
    for (const [label, transport, diagnostic, code, fatal] of cases) {
      const active = create(rolefulSimulatorRequest(), transport);
      const error = await active.respond({ kind: "user_questions", questions: [question()] }).then(
        () => { throw new Error("Expected the ask to fail"); },
        (cause: unknown) => cause,
      );
      expect(error, label).toBeInstanceOf(BenchmarkInteractionError);
      expect((error as BenchmarkInteractionError).code, label).toBe(code);
      const snapshot = active.snapshot();
      expect(snapshot.fatal?.status, label).toBe(fatal);
      expect(snapshot.fatal?.diagnostic, label).toContain(diagnostic);
      expect(snapshot.counts.invalid + snapshot.counts.infraError, label).toBe(1);
    }
  });

  it("records a malformed batch as schema-safe invalid evidence without spawning a child", async () => {
    let transportCalls = 0;
    const active = create(simulatorRequest(), async (request) => {
      transportCalls += 1;
      return completedResponse(request.questions);
    });
    const batches: Array<[string, BenchmarkInteractionQuestion[], string[]]> = [
      ["zero-question batch", [], ["invalid-empty-batch"]],
      ["empty question id", [question({ id: "" })], ["invalid-question-1"]],
      ["duplicate question ids", [question({ id: "dup" }), question({ id: "dup" })], ["dup", "invalid-question-2"]],
      [
        "seventeen questions",
        Array.from({ length: 17 }, (_, index) => question({ id: `q${index}` })),
        Array.from({ length: 16 }, (_, index) => `q${index}`),
      ],
      [
        "over-long ids clipping to duplicate ids",
        [question({ id: `${"b".repeat(200)}x` }), question({ id: `${"b".repeat(200)}y` })],
        ["b".repeat(200), "invalid-question-2"],
      ],
    ];
    for (const [label, questions, expectedIds] of batches) {
      const error = await active.respond({ kind: "user_questions", questions }).then(
        () => { throw new Error("Expected the batch to fail"); },
        (cause: unknown) => cause,
      );
      expect(error, label).toBeInstanceOf(BenchmarkInteractionError);
      expect((error as BenchmarkInteractionError).code, label).toBe("BENCHMARK_SIMULATOR_INVALID");
    }
    expect(transportCalls).toBe(0);
    const snapshot = active.snapshot();
    expect(snapshot.counts.invalid).toBe(batches.length);
    expect(snapshot.fatal).toMatchObject({ status: "invalid", diagnostic: expect.stringContaining("SIMULATOR_INVALID") });
    expect(snapshot.asks.map((ask) => ask.questionIds)).toEqual(batches.map(([, , expected]) => expected));
    for (const [index, ask] of snapshot.asks.entries()) {
      expect(ask.outcome, `ask ${index + 1}`).toBe("invalid");
      expect(ask.answers, `ask ${index + 1}`).toBeNull();
      expect(ask.ruleIds, `ask ${index + 1}`).toEqual([]);
      expect(ask.questions.map((entry) => entry.id), `ask ${index + 1}`).toEqual(ask.questionIds);
      expect(ask.diagnostic, `ask ${index + 1}`).toContain("evidence normalized for schema safety");
    }
  });

  it("distinguishes a cancelled simulator ask from a simulator deadline", async () => {
    const active = create(simulatorRequest(), async (request, options) => {
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) return resolve();
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { protocolVersion: 1, status: "timeout", durationMs: 1, terminationConfirmed: true, diagnostic: "cancelled" };
    });
    const controller = new AbortController();
    const pending = active.respond({ kind: "user_questions", questions: [question()], signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "BENCHMARK_INTERACTION_CANCELLED" });
    expect(active.snapshot().fatal).toBeUndefined();
    expect(active.snapshot().asks[0]!.outcome).toBe("cancelled");

    const timedOut = create(simulatorRequest(), async () => ({
      protocolVersion: 1, status: "timeout", durationMs: 1, terminationConfirmed: true,
    }));
    await expect(timedOut.respond({ kind: "user_questions", questions: [question()] }))
      .rejects.toMatchObject({ code: "BENCHMARK_SIMULATOR_TIMEOUT" });
    expect(timedOut.snapshot().fatal?.status).toBe("infra_error");
  });

  it("clamps each ask to half the remaining trial budget and refuses to spawn without it", async () => {
    const requests: BenchmarkSimulatorRequest[] = [];
    const active = create(simulatorRequest(), async (request) => {
      requests.push(request);
      return completedResponse(request.questions);
    }, { deadlineAt: Date.now() + 60_000 });
    await active.respond({ kind: "user_questions", questions: [question()] });
    expect(requests[0]!.timeoutMs).toBe(5_000);

    const starvedRequests: BenchmarkSimulatorRequest[] = [];
    const starved = create(simulatorRequest(), async (request) => {
      starvedRequests.push(request);
      return completedResponse(request.questions);
    }, { deadlineAt: Date.now() + 3_000 });
    await expect(starved.respond({ kind: "user_questions", questions: [question()] }))
      .rejects.toMatchObject({ code: "BENCHMARK_SIMULATOR_INFRA" });
    expect(starvedRequests).toHaveLength(0);
    expect(starved.snapshot().fatal?.diagnostic).toContain("insufficient remaining budget");
  });

  it("aborts an in-flight simulator on dispose and reports the confirmation", async () => {
    let started!: () => void;
    const begun = new Promise<void>((resolve) => { started = resolve; });
    const active = create(simulatorRequest(), async (request, options) => {
      started();
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) return resolve();
        options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { protocolVersion: 1, status: "timeout", durationMs: 1, terminationConfirmed: true };
    });
    const pending = active.respond({ kind: "user_questions", questions: [question()] });
    await begun;
    await expect(active.dispose()).resolves.toBe(true);
    await expect(pending).rejects.toMatchObject({ code: "BENCHMARK_INTERACTION_CANCELLED" });
    await expect(active.respond({ kind: "user_questions", questions: [question()] }))
      .rejects.toMatchObject({ code: "BENCHMARK_INTERACTION_CANCELLED" });
    expect(active.snapshot().counts.cancelled).toBe(2);
  });

});

describe("simulator protocol", () => {
  it("strictly parses exactly one answer document and normalizes request order", () => {
    const questions = [question({ id: "first" }), question({ id: "second" })];
    const answers = [
      { id: "second", selected: ["no"] },
      { id: "first", selected: ["yes"] },
    ];
    const raw = JSON.stringify({ answers });
    const parsed = parseSimulatorAnswers(raw, questions);
    expect(parsed).toMatchObject({
      ok: true,
      answers: [{ id: "first", selected: ["yes"] }, { id: "second", selected: ["no"] }],
      outputDigest: createHash("sha256").update(raw).digest("hex"),
    });
    expect(parseSimulatorAnswers(`\`\`\`json\n${raw}\n\`\`\``, questions).ok).toBe(true);
    const customOnly = parseSimulatorAnswers(JSON.stringify({
      answers: [{ id: "first", selected: [], custom: "free text" }, { id: "second", selected: ["no"] }],
    }), questions);
    expect(customOnly).toMatchObject({
      ok: true,
      answers: [{ id: "first", selected: [], custom: "free text" }, { id: "second", selected: ["no"] }],
    });
  });

  it("rejects every malformed simulator answer document", () => {
    const questions = [question({ id: "first" }), question({ id: "second" })];
    const valid = [{ id: "first", selected: ["yes"] }, { id: "second", selected: ["no"] }];
    const invalid: Array<[string, string]> = [
      ["prose only", "I would rather not answer."],
      ["prose around a fence", `Sure!\n\`\`\`json\n${JSON.stringify({ answers: valid })}\n\`\`\``],
      ["two fences", `\`\`\`json\n${JSON.stringify({ answers: valid })}\n\`\`\`\n\`\`\`json\n${JSON.stringify({ answers: valid })}\n\`\`\``],
      ["unclosed fence", `\`\`\`json\n${JSON.stringify({ answers: valid })}`],
      ["top-level array", JSON.stringify(valid)],
      ["extra key", JSON.stringify({ answers: valid, note: "x" })],
      ["missing answers", JSON.stringify({})],
      ["answer count", JSON.stringify({ answers: [valid[0]] })],
      ["unknown id", JSON.stringify({ answers: [{ id: "other", selected: ["yes"] }, valid[1]] })],
      ["duplicate id", JSON.stringify({ answers: [valid[0], valid[0]] })],
      ["non-object answer", JSON.stringify({ answers: [1, valid[1]] })],
      ["extra answer key", JSON.stringify({ answers: [{ ...valid[0], note: "x" }, valid[1]] })],
      ["selected not array", JSON.stringify({ answers: [{ id: "first", selected: "yes" }, valid[1]] })],
      ["nine labels", JSON.stringify({ answers: [
        { id: "first", selected: Array.from({ length: 9 }, () => "yes") }, valid[1],
      ] })],
      ["offered label", JSON.stringify({ answers: [{ id: "first", selected: ["maybe"] }, valid[1]] })],
      ["two labels single-select", JSON.stringify({ answers: [{ id: "first", selected: ["yes", "no"] }, valid[1]] })],
      ["duplicate label", JSON.stringify({ answers: [{ id: "first", selected: ["yes", "yes"] }, valid[1]] })],
      ["blank custom", JSON.stringify({ answers: [{ id: "first", selected: [], custom: "   " }, valid[1]] })],
      ["oversized custom", JSON.stringify({ answers: [{ id: "first", selected: [], custom: "x".repeat(4_097) }, valid[1]] })],
      ["oversized document", "x".repeat(262_145)],
    ];
    for (const [label, text] of invalid) {
      const parsed = parseSimulatorAnswers(text, questions);
      expect(parsed, label).toMatchObject({ ok: false });
    }
  });

  it("re-validates the child envelope and refuses any status/answer contradiction", () => {
    const questions = [question()];
    const valid = {
      protocolVersion: 1,
      status: "completed",
      answers: [{ id: "confirm", selected: ["yes"] }],
      usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
      durationMs: 1,
      terminationConfirmed: true,
      outputDigest: "a".repeat(64),
      inputTruncated: false,
      activation: roleActivation,
      presetActivation: presetActivation("sim-preset", { digest: PRESET_A_DIGEST }),
    };
    expect(parseSimulatorResponse(valid, questions)).toMatchObject({ status: "completed", answers: [{ id: "confirm", selected: ["yes"] }] });
    const invalid: Array<[string, unknown]> = [
      ["not an object", []],
      ["wrong protocol", { ...valid, protocolVersion: 2 }],
      ["unknown status", { ...valid, status: "done" }],
      ["negative duration", { ...valid, durationMs: -1 }],
      ["missing termination", { ...valid, terminationConfirmed: undefined }],
      ["oversized diagnostic", { ...valid, status: "invalid", answers: undefined, diagnostic: "x".repeat(65_537) }],
      ["short output digest", { ...valid, outputDigest: "abc" }],
      ["non-boolean truncation", { ...valid, inputTruncated: "yes" }],
      ["unknown usage source", { ...valid, usage: { ...valid.usage, source: "estimated" } }],
      ["negative usage", { ...valid, usage: { ...valid.usage, inputTokens: -1 } }],
      ["fractional usage", { ...valid, usage: { ...valid.usage, outputTokens: 1.5 } }],
      ["bad activation", { ...valid, activation: { ...roleActivation, promptDigest: "nope" } }],
      ["bad preset activation", { ...valid, presetActivation: { ...valid.presetActivation, digest: "nope" } }],
      ["completed without answers", { ...valid, answers: undefined }],
      ["non-completed with answers", { ...valid, status: "invalid" }],
      ["completed with unoffered label", { ...valid, answers: [{ id: "confirm", selected: ["maybe"] }] }],
      ["completed with extra questions", { ...valid, answers: [{ id: "confirm", selected: ["yes"] }, { id: "other", selected: ["yes"] }] }],
    ];
    for (const [label, value] of invalid) {
      expect(parseSimulatorResponse(value, questions), label).toBeUndefined();
    }
    for (const status of ["invalid", "infra_error", "timeout"] as const) {
      expect(parseSimulatorResponse({ ...valid, status, answers: undefined, diagnostic: "fixture" }, questions))
        .toMatchObject({ status });
    }
  });

  it("builds one bounded instruction that keeps the fixed protocol sections", () => {
    const request: BenchmarkSimulatorRequest = {
      protocolVersion: 1,
      workspace,
      provider: "example-provider",
      model: "model-name",
      plugins: [],
      env: [],
      timeoutMs: 5_000,
      questions: [question({ id: "confirm", multiSelect: true })],
      context: {
        caseId: "case-42",
        turns: ["Do the task.", "Now confirm."],
        prior: [{ questionIds: ["earlier"], answers: [{ id: "earlier", selected: ["yes"] }] }],
      },
    };
    const instruction = buildSimulatorInstruction(request);
    expect(instruction).toContain("Case: case-42");
    expect(instruction).toContain('"id":"confirm"');
    expect(instruction).toContain('"multiSelect":true');
    expect(instruction).toContain("Previous questions and answers");
    expect(instruction).toContain("Do the task.\n---\nNow confirm.");
    expect(instruction).toContain("exactly one answer item per question id");
    expect(instruction).toContain("omit `custom` entirely");
    expect(instruction).toContain("never send an empty `custom` string");
    expect(instruction).not.toContain('"custom":"..."');
    const longRequest = {
      ...request,
      context: { ...request.context, turns: Array.from({ length: 20 }, () => "T".repeat(5_000)) },
    };
    const parts = buildSimulatorInstructionParts(longRequest);
    expect(parts.truncated).toBe(true);
    expect(Buffer.byteLength(parts.text, "utf8")).toBeLessThanOrEqual(65_536);
    expect(parts.text).toContain('Questions: [');
    expect(parts.text).toContain("Rules: exactly one answer item");
  });

  it("summarizes a loaded interaction condition without leaking paths", () => {
    const loaded = {
      cases: [{ id: "one", interaction: { script: script([answerRule("a", { any: true }, ["yes"])]) } }],
      interaction: {
        responder: "script",
        script: script([answerRule("a", { any: true }, ["yes"])]),
        scriptDigest: "a".repeat(64),
      },
      suite: { interaction: { responder: "script" } },
    } as unknown as Pick<LoadedBenchmarkSuite, "cases" | "interaction" | "suite">;
    expect(describeBenchmarkInteraction(loaded)).toEqual({
      responder: "script",
      scriptDigest: "a".repeat(64),
      casesWithScript: 1,
      rules: 1,
      onUnmatched: "error",
      simulator: null,
    });
    const simulator = {
      cases: [],
      interaction: {
        responder: "simulator",
        scriptDigest: undefined,
        simulator: {
          provider: "example-provider", model: "model-name", timeoutMs: 5_000,
          plugins: [{ module: "example-plugin", config: {} }], env: ["EXAMPLE_KEY"],
          role: { id: "sim-user", reference: "./roles/sim-user", source: "directory", directory: "/private/roles/sim-user", digest: "b".repeat(64) },
          preset: { id: "sim-preset", source: "suite", digest: PRESET_A_DIGEST },
        },
      },
      suite: { interaction: { responder: "simulator", simulator: { plugins: [], env: [] } } },
    } as unknown as Pick<LoadedBenchmarkSuite, "cases" | "interaction" | "suite">;
    const summary = describeBenchmarkInteraction(simulator);
    expect(summary).toEqual({
      responder: "simulator",
      scriptDigest: null,
      casesWithScript: 0,
      rules: 0,
      onUnmatched: null,
      simulator: {
        provider: "example-provider", model: "model-name", timeoutMs: 5_000,
        role: { id: "sim-user", digest: "b".repeat(64) },
        preset: { id: "sim-preset", source: "suite", digest: PRESET_A_DIGEST },
        inheritsHostPlugins: true, inheritsHostEnv: true,
      },
    });
    expect(JSON.stringify(summary)).not.toContain("/private");
    expect(() => describeBenchmarkInteraction({ cases: [], suite: {} } as never)).toThrow("configures no interaction");
  });
});

describe.skipIf(process.platform === "win32")("simulator child transport", () => {
  const worker = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

  function transportRequest(overrides: Partial<BenchmarkSimulatorRequest> = {}): BenchmarkSimulatorRequest {
    return {
      protocolVersion: 1,
      workspace: "/tmp/never-used-as-child-cwd",
      provider: "example-provider",
      model: "model-name",
      plugins: [],
      env: [],
      timeoutMs: 5_000,
      questions: [question()],
      context: { caseId: "case-1", turns: ["Complete the task."], prior: [] },
      ...overrides,
    };
  }

  it("spawns a real child, validates its result and confirms termination", async () => {
    const response = await runBenchmarkSimulator(transportRequest(), { workerPath: worker("simulator-worker.ts") });
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.answers).toEqual([{ id: "confirm", selected: [], custom: "case-1:yes" }]);
    expect(response.usage).toEqual({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" });
    expect(response.outputDigest).toBe("a".repeat(64));
    expect(response.terminationConfirmed).toBe(true);
  });

  it("rejects an unusable child result, an unsuccessful exit and a symlinked result file", async () => {
    const invalid = await runBenchmarkSimulator(transportRequest(), { workerPath: worker("simulator-worker-invalid.ts") });
    expect(invalid.status).toBe("infra_error");
    expect(invalid.diagnostic).toContain("missing or unreadable");
    expect(invalid.terminationConfirmed).toBe(true);

    const exited = await runBenchmarkSimulator(transportRequest(), { workerPath: worker("simulator-worker-exit.ts") });
    expect(exited.status).toBe("infra_error");
    expect(exited.diagnostic).toContain("exited unsuccessfully");
    expect(exited.terminationConfirmed).toBe(true);

    const linked = await runBenchmarkSimulator(transportRequest(), { workerPath: worker("simulator-worker-symlink.ts") });
    expect(linked.status).toBe("infra_error");
    expect(linked.diagnostic).toContain("missing or unreadable");
  });

  it("removes a simulator control directory containing read-only leftovers", async () => {
    const response = await runBenchmarkSimulator(transportRequest(), {
      workerPath: worker("simulator-worker-readonly.ts"),
    });
    expect(response.status, response.diagnostic).toBe("completed");
    expect(response.answers).toEqual([{ id: "confirm", selected: [], custom: "case-1:yes" }]);
    expect(response.terminationConfirmed).toBe(true);
  });

  it("keeps the existing infra_error classification when simulator cleanup cannot complete", async () => {
    const markerRoot = await mkdtemp(join(tmpdir(), "bench-simulator-cleanup-marker-"));
    const marker = join(markerRoot, "root.txt");
    try {
      const response = await runBenchmarkSimulator(transportRequest({
        context: { caseId: "case-1", turns: [marker], prior: [] },
      }), { workerPath: worker("simulator-worker-deep.ts") });
      expect(response.status).toBe("infra_error");
      expect(response.diagnostic).toBe("The simulator control directory could not be removed.");
      expect(response.terminationConfirmed).toBe(true);
      const root = await readFile(marker, "utf8");
      expect(existsSync(root)).toBe(true);
      await removeBenchmarkTree(root, { maxDepth: 256 });
      expect(existsSync(root)).toBe(false);
    } finally {
      await rm(markerRoot, { recursive: true, force: true });
    }
  });

  it("kills a hanging child at its deadline and confirms the direct-child termination", async () => {
    const started = Date.now();
    const response = await runBenchmarkSimulator(
      transportRequest({ timeoutMs: 1 }),
      { workerPath: worker("simulator-worker-hang.ts") },
    );
    expect(response.status).toBe("timeout");
    expect(response.diagnostic).toContain("deadline");
    expect(response.terminationConfirmed).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
  }, 30_000);

  it("cancels before spawning and aborts an in-flight child", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const cancelled = await runBenchmarkSimulator(transportRequest(), {
      workerPath: worker("simulator-worker-hang.ts"), signal: preAborted.signal,
    });
    expect(cancelled.status).toBe("timeout");
    expect(cancelled.diagnostic).toContain("cancelled before it started");

    const controller = new AbortController();
    const pending = runBenchmarkSimulator(transportRequest({ timeoutMs: 60_000 }), {
      workerPath: worker("simulator-worker-hang.ts"), signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    const aborted = await pending;
    expect(aborted.status).toBe("timeout");
    expect(aborted.diagnostic).toContain("cancelled");
    expect(aborted.terminationConfirmed).toBe(true);
  }, 30_000);

  it("never spawns a child when the signal aborts during the asynchronous setup window", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-simulator-abort-"));
    const marker = join(root, "spawned.json");
    process.env.BENCH_SIMULATOR_START_MARKER = marker;
    try {
      const controller = new AbortController();
      const started = Date.now();
      const pending = runBenchmarkSimulator(transportRequest({
        timeoutMs: 5_000,
        env: ["BENCH_SIMULATOR_START_MARKER"],
      }), { workerPath: worker("simulator-worker-marker.ts"), signal: controller.signal });
      // The first await has already started the asynchronous setup; aborting
      // synchronously lands after the pre-abort check and before spawn.
      controller.abort();
      const response = await pending;
      expect(response.status).toBe("timeout");
      expect(response.diagnostic).toContain("cancelled before it started");
      expect(response.terminationConfirmed).toBe(true);
      expect(existsSync(marker)).toBe(false);
      // The startup allowance alone is 10 s; a spawned child would wait for it.
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      delete process.env.BENCH_SIMULATOR_START_MARKER;
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("redacts an allowed environment value that the child echoed back", async () => {
    process.env.BENCH_SIMULATOR_TRANSPORT_LEAK = "transport-secret-value";
    try {
      const response = await runBenchmarkSimulator(transportRequest({
        env: ["BENCH_SIMULATOR_TRANSPORT_LEAK"],
      }), { workerPath: worker("simulator-worker-leak.ts") });
      expect(response.status).toBe("invalid");
      expect(response.diagnostic).toContain("explicitly allowed environment value");
      expect(JSON.stringify(response)).not.toContain("transport-secret-value");
    } finally {
      delete process.env.BENCH_SIMULATOR_TRANSPORT_LEAK;
    }
  });

  it("refuses to spawn when the payload itself contains an allowed value", async () => {
    process.env.BENCH_SIMULATOR_TRANSPORT_LEAK = "transport-secret-value";
    try {
      const response = await runBenchmarkSimulator(transportRequest({
        env: ["BENCH_SIMULATOR_TRANSPORT_LEAK"],
        context: { caseId: "case-1", turns: ["transport-secret-value"], prior: [] },
      }), { workerPath: worker("simulator-worker.ts") });
      expect(response.status).toBe("invalid");
      expect(response.diagnostic).toContain("payload contained an explicitly allowed environment value");
      expect(JSON.stringify(response)).not.toContain("transport-secret-value");
    } finally {
      delete process.env.BENCH_SIMULATOR_TRANSPORT_LEAK;
    }
  });

  it("validates transport inputs before creating a child", async () => {
    const cases: Array<[string, Partial<BenchmarkSimulatorRequest>, string]> = [
      ["invalid timeout", { timeoutMs: 0 }, "timeout is invalid"],
      ["role without directory", { roleId: "sim-user" }, "must pair a role id"],
      ["roles directory without role", { rolesDirectory: "/tmp/roles" }, "must pair a role id"],
      ["invalid role id", { roleId: "bad role", rolesDirectory: "/tmp/roles" }, "role id is invalid"],
      ["relative roles directory", { roleId: "sim-user", rolesDirectory: "roles" }, "absolute path"],
      ["preset without directory", { preset: presetRef("sim-preset") }, "must pair a preset reference"],
      ["presets directory without preset", { presetsDirectory: "/tmp/presets" }, "must pair a preset reference"],
      ["invalid preset", { preset: { ...presetRef("sim-preset"), digest: "nope" }, presetsDirectory: "/tmp/presets" }, "preset reference is invalid"],
      ["relative presets directory", { preset: presetRef("sim-preset"), presetsDirectory: "presets" }, "absolute path"],
    ];
    for (const [label, overrides, diagnostic] of cases) {
      const response = await runBenchmarkSimulator(transportRequest(overrides), {
        workerPath: worker("simulator-worker.ts"),
      });
      expect(response.status, label).toBe("invalid");
      expect(response.diagnostic, label).toContain(diagnostic);
    }
  });

  it("isolates concurrent child requests from each other", async () => {
    const responses = await Promise.all(["alpha", "beta"].map((caseId) => runBenchmarkSimulator(
      transportRequest({ context: { caseId, turns: ["Complete the task."], prior: [] } }),
      { workerPath: worker("simulator-worker.ts") },
    )));
    expect(responses.map((response) => response.answers?.[0]?.custom)).toEqual(["alpha:yes", "beta:yes"]);
    expect(responses.every((response) => response.terminationConfirmed)).toBe(true);
  });
});
