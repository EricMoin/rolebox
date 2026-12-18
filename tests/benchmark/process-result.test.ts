/**
 * Unit tests for the staged benchmark worker-result parser.
 *
 * Each stage is exercised directly over the full legal boundary (lengths,
 * safe numbers, nullability, digest shape, turn budget) and over its illegal
 * branches; assembly additionally pins key order, conditional fields,
 * undefined failure semantics and getter-observable short-circuiting.
 */
import { describe, expect, it } from "vitest";
import { createBenchmarkInteractionResponder } from "../../src/benchmark/interaction.ts";
import {
  parseWorkerActivation,
  parseWorkerEnvelope,
  parseWorkerFinalReply,
  parseWorkerInteractions,
  parseWorkerPresetActivation,
  parseWorkerResult,
  parseWorkerRuntime,
  parseWorkerUsage,
} from "../../src/benchmark/process-result.ts";
import type {
  BenchmarkPresetActivation,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "../../src/benchmark/types.ts";
import { observations } from "./fixtures/records.ts";
import { presetActivation } from "./fixtures/presets.ts";

const MAX_TURN = 1_048_576;
const MAX_TOTAL_TURNS = 7 * 1_048_576;
const MAX_OUTPUT = 4_194_304;
const MAX_DIAGNOSTIC = 65_536;
const DIGEST = "0123456789abcdef".repeat(4);

const REQUEST: BenchmarkWorkerRequest = {
  protocolVersion: 2,
  workspace: "/workspace",
  rolesDirectory: "/workspace/roles",
  roleId: "role-a",
  provider: "provider-a",
  model: "model-a",
  host: { plugins: [], env: [] },
  turns: ["task"],
  timeoutMs: 1_000,
};

function turn(index: number, output = "worker output") {
  return { index, output, chars: output.length, truncated: false };
}

function validEnvelope(): Record<string, unknown> {
  return {
    protocolVersion: 2,
    status: "task_failure",
    output: "worker output",
    turns: [turn(0)],
    stopReason: "turn_failed",
    durationMs: 12,
    terminationConfirmed: true,
    extra: "ignored",
  };
}

function validUsage(): Record<string, unknown> {
  return { inputTokens: 2, outputTokens: 3, costUsd: 0.25, source: "host" };
}

function validActivation(): Record<string, unknown> {
  return {
    roleId: REQUEST.roleId,
    provider: REQUEST.provider,
    model: REQUEST.model,
    promptDigest: DIGEST,
    extra: "ignored",
  };
}

function validRuntime(): Record<string, unknown> {
  return { dshVersion: "0.2.1", roleboxVersion: "2.6.0", extra: "ignored" };
}

function validResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const output = typeof overrides.output === "string" ? overrides.output : "result";
  return {
    protocolVersion: 2,
    status: "completed",
    output,
    turns: [turn(0, output)],
    stopReason: "turns_complete",
    durationMs: 12,
    terminationConfirmed: true,
    usage: validUsage(),
    activation: validActivation(),
    runtime: validRuntime(),
    ...overrides,
  };
}

function parsed(value: Record<string, unknown>): BenchmarkWorkerResult {
  const result = parseWorkerResult(value, REQUEST);
  if (result === undefined) throw new Error("expected a parsed worker result");
  return result;
}

function throwingGetter(name: string): () => never {
  return () => {
    throw new Error(`unexpected read of ${name}`);
  };
}

describe("parseWorkerEnvelope", () => {
  it("accepts protocol 2 with every status and preserves the exact fields", () => {
    const legal: Array<{ status: string; turns: unknown[]; output: string; stopReason: string }> = [
      { status: "completed", turns: [turn(0, "out")], output: "out", stopReason: "turns_complete" },
      { status: "completed", turns: [turn(0, "out")], output: "out", stopReason: "stop_when" },
      { status: "task_failure", turns: [turn(0, "out")], output: "out", stopReason: "turn_failed" },
      { status: "task_timeout", turns: [turn(0, "out")], output: "out", stopReason: "turn_failed" },
      { status: "infra_error", turns: [], output: "", stopReason: "not_started" },
      { status: "invalid", turns: [], output: "", stopReason: "not_started" },
      { status: "cancelled", turns: [], output: "", stopReason: "not_started" },
    ];
    for (const entry of legal) {
      const envelope = parseWorkerEnvelope({
        protocolVersion: 2,
        status: entry.status,
        output: entry.output,
        turns: entry.turns,
        stopReason: entry.stopReason,
        durationMs: 0,
        terminationConfirmed: false,
        diagnostic: "",
      });
      expect(envelope).toEqual({
        status: entry.status,
        output: entry.output,
        turns: entry.turns,
        stopReason: entry.stopReason,
        durationMs: 0,
        terminationConfirmed: false,
        diagnostic: "",
      });
      expect(Object.keys(envelope!)).toEqual([
        "status", "output", "turns", "stopReason", "durationMs", "terminationConfirmed", "diagnostic",
      ]);
    }
  });

  it("rejects non-records and wrong protocol/status/turns/stop-reason/output/duration/termination/diagnostic values", () => {
    for (const value of [undefined, null, "x", 1, [], () => {}, new String("x")]) {
      expect(parseWorkerEnvelope(value)).toBeUndefined();
    }
    const invalid: Array<[string, unknown]> = [
      ["protocolVersion 1", { ...validEnvelope(), protocolVersion: 1 }],
      ["protocolVersion string", { ...validEnvelope(), protocolVersion: "2" }],
      ["status missing", { ...validEnvelope(), status: undefined }],
      ["status unknown", { ...validEnvelope(), status: "complete" }],
      ["status case", { ...validEnvelope(), status: "COMPLETED" }],
      ["output number", { ...validEnvelope(), output: 4 }],
      ["output oversized", { ...validEnvelope(), output: "x".repeat(MAX_OUTPUT + 1) }],
      ["turns missing on completed", { ...validEnvelope(), status: "completed", stopReason: "turns_complete", turns: undefined }],
      ["turns not array", { ...validEnvelope(), turns: "one" }],
      ["turns over 20", { ...validEnvelope(), turns: Array.from({ length: 21 }, (_, index) => turn(index, "x")) }],
      ["turns empty on completed", { ...validEnvelope(), status: "completed", stopReason: "turns_complete", turns: [], output: "" }],
      ["turn index gap", { ...validEnvelope(), turns: [{ ...turn(0), index: 1 }] }],
      ["turn output type", { ...validEnvelope(), turns: [{ ...turn(0), output: 4 }] }],
      ["turn chars wrong", { ...validEnvelope(), turns: [{ ...turn(0), chars: 1 }] }],
      ["turn chars non-integer", { ...validEnvelope(), turns: [{ ...turn(0), chars: 1.5 }] }],
      ["turn truncated non-boolean", { ...validEnvelope(), turns: [{ ...turn(0), truncated: "no" }] }],
      ["turn output oversized", { ...validEnvelope(), turns: [turn(0, "x".repeat(MAX_TURN + 1))], output: "x".repeat(MAX_TURN + 1) }],
      ["turn budget exceeded", { ...validEnvelope(), turns: Array.from({ length: 8 }, (_, index) => turn(index, "x".repeat(MAX_TURN))), output: "x".repeat(MAX_TURN) }],
      ["output mismatch", { ...validEnvelope(), output: "different" }],
      ["nonempty output without turns", { ...validEnvelope(), status: "infra_error", stopReason: "not_started", turns: [], output: "leftover" }],
      ["stopReason missing", { ...validEnvelope(), stopReason: undefined }],
      ["stopReason unknown", { ...validEnvelope(), stopReason: "done" }],
      ["completed with turn_failed", { ...validEnvelope(), status: "completed", stopReason: "turn_failed" }],
      ["completed with not_started", { ...validEnvelope(), status: "completed", stopReason: "not_started" }],
      ["failed with turns_complete", { ...validEnvelope(), status: "task_failure", stopReason: "turns_complete" }],
      ["duration NaN", { ...validEnvelope(), durationMs: Number.NaN }],
      ["duration Infinity", { ...validEnvelope(), durationMs: Number.POSITIVE_INFINITY }],
      ["duration negative", { ...validEnvelope(), durationMs: -1 }],
      ["duration string", { ...validEnvelope(), durationMs: "12" }],
      ["termination string", { ...validEnvelope(), terminationConfirmed: "true" }],
      ["diagnostic null", { ...validEnvelope(), diagnostic: null }],
      ["diagnostic number", { ...validEnvelope(), diagnostic: 1 }],
      ["diagnostic oversized", { ...validEnvelope(), diagnostic: "d".repeat(MAX_DIAGNOSTIC + 1) }],
    ];
    for (const [label, value] of invalid) {
      expect(parseWorkerEnvelope(value), label).toBeUndefined();
    }
  });

  it("accepts the exact turn/output/diagnostic boundaries and the full finite duration range", () => {
    const atMax = parseWorkerEnvelope({
      ...validEnvelope(),
      output: "x".repeat(MAX_TURN),
      turns: [turn(0, "x".repeat(MAX_TURN))],
      diagnostic: "d".repeat(MAX_DIAGNOSTIC),
      durationMs: Number.MAX_VALUE,
    });
    expect(atMax?.output.length).toBe(MAX_TURN);
    expect(atMax?.turns[0]!.chars).toBe(MAX_TURN);
    expect(atMax?.diagnostic?.length).toBe(MAX_DIAGNOSTIC);
    expect(atMax?.durationMs).toBe(Number.MAX_VALUE);
    expect(parseWorkerEnvelope({ ...validEnvelope(), durationMs: -0 })?.durationMs).toBe(-0);
    expect(parseWorkerEnvelope({ ...validEnvelope(), status: "infra_error", stopReason: "not_started", output: "", turns: [] }))
      .toMatchObject({ output: "", turns: [], stopReason: "not_started" });
    const withoutDiagnostic = parseWorkerEnvelope({ ...validEnvelope(), diagnostic: undefined });
    expect(withoutDiagnostic).toBeDefined();
    expect("diagnostic" in withoutDiagnostic!).toBe(true);
    expect(withoutDiagnostic!.diagnostic).toBeUndefined();
  });

  it("treats the total turn budget as the remaining capacity after earlier turns", () => {
    const turns = Array.from({ length: 7 }, (_, index) => turn(index, "x".repeat(MAX_TURN)));
    expect(parseWorkerEnvelope({
      ...validEnvelope(), turns, output: "x".repeat(MAX_TURN),
    })).toBeDefined();
    const over = [...turns, turn(7, "x")];
    expect(parseWorkerEnvelope({ ...validEnvelope(), turns: over, output: "x" })).toBeUndefined();
    expect(MAX_TOTAL_TURNS).toBe(7 * MAX_TURN);
  });

  it("short-circuits in field order so later getters are never touched", () => {
    const protocolFail = Object.defineProperties({ protocolVersion: 1 }, {
      status: { get: throwingGetter("status"), enumerable: true },
    });
    expect(parseWorkerEnvelope(protocolFail)).toBeUndefined();

    const statusFail = Object.defineProperties({ protocolVersion: 2, status: "bogus" }, {
      output: { get: throwingGetter("output"), enumerable: true },
    });
    expect(parseWorkerEnvelope(statusFail)).toBeUndefined();

    const outputFail = Object.defineProperties({
      protocolVersion: 2, status: "completed", output: "x".repeat(MAX_OUTPUT + 1),
    }, {
      turns: { get: throwingGetter("turns"), enumerable: true },
    });
    expect(parseWorkerEnvelope(outputFail)).toBeUndefined();

    expect(parseWorkerEnvelope({
      protocolVersion: 2, status: "completed", output: "ok", turns: [{ ...turn(0), chars: 0 }], stopReason: "turns_complete",
    })).toBeUndefined();

    const durationFail = Object.defineProperties({
      protocolVersion: 2, status: "completed", output: "ok", turns: [turn(0)], stopReason: "turns_complete", durationMs: Number.NaN,
    }, {
      terminationConfirmed: { get: throwingGetter("terminationConfirmed"), enumerable: true },
    });
    expect(parseWorkerEnvelope(durationFail)).toBeUndefined();

    const terminationFail = Object.defineProperties({
      protocolVersion: 2, status: "completed", output: "ok", turns: [turn(0)], stopReason: "turns_complete", durationMs: 1,
      terminationConfirmed: "yes",
    }, {
      diagnostic: { get: throwingGetter("diagnostic"), enumerable: true },
    });
    expect(parseWorkerEnvelope(terminationFail)).toBeUndefined();
  });
});

describe("parseWorkerUsage", () => {
  it("accepts null and bounded counts for a host report, preserving key order", () => {
    for (const usage of [
      { inputTokens: null, outputTokens: null, costUsd: null, source: "host" },
      { inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER, costUsd: 0, source: "host" },
      { inputTokens: 5, outputTokens: null, costUsd: 1.5, source: "host" },
    ]) {
      const parsedUsage = parseWorkerUsage(usage);
      expect(parsedUsage).toEqual(usage);
      expect(Object.keys(parsedUsage!)).toEqual(["inputTokens", "outputTokens", "costUsd", "source"]);
    }
  });

  it("accepts the all-null unavailable report and rejects any value beside it", () => {
    expect(parseWorkerUsage({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
    })).toEqual({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
    });
    for (const field of ["inputTokens", "outputTokens", "costUsd"]) {
      expect(parseWorkerUsage({
        inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
        [field]: 0,
      })).toBeUndefined();
    }
  });

  it.each([
    ["non-record", null],
    ["array", []],
    ["missing input", { outputTokens: null, costUsd: null, source: "host" }],
    ["input negative", { inputTokens: -1, outputTokens: null, costUsd: null, source: "host" }],
    ["input fraction", { inputTokens: 1.5, outputTokens: null, costUsd: null, source: "host" }],
    ["input undefined", { inputTokens: undefined, outputTokens: null, costUsd: null, source: "host" }],
    ["input string", { inputTokens: "2", outputTokens: null, costUsd: null, source: "host" }],
    ["output negative", { inputTokens: null, outputTokens: -1, costUsd: null, source: "host" }],
    ["output infinite", { inputTokens: null, outputTokens: Number.POSITIVE_INFINITY, costUsd: null, source: "host" }],
    ["cost negative", { inputTokens: null, outputTokens: null, costUsd: -0.01, source: "host" }],
    ["cost NaN", { inputTokens: null, outputTokens: null, costUsd: Number.NaN, source: "host" }],
    ["cost infinity", { inputTokens: null, outputTokens: null, costUsd: Number.POSITIVE_INFINITY, source: "host" }],
    ["cost undefined", { inputTokens: null, outputTokens: null, costUsd: undefined, source: "host" }],
    ["source missing", { inputTokens: null, outputTokens: null, costUsd: null }],
    ["source unknown", { inputTokens: null, outputTokens: null, costUsd: null, source: "worker" }],
  ])("rejects %s", (_label, value) => {
    expect(parseWorkerUsage(value)).toBeUndefined();
  });

  it("short-circuits before reading later usage getters", () => {
    const inputFail = Object.defineProperties({ inputTokens: -1 }, {
      outputTokens: { get: throwingGetter("outputTokens"), enumerable: true },
    });
    expect(parseWorkerUsage(inputFail)).toBeUndefined();
    const outputFail = Object.defineProperties({ inputTokens: null, outputTokens: 1.25 }, {
      costUsd: { get: throwingGetter("costUsd"), enumerable: true },
    });
    expect(parseWorkerUsage(outputFail)).toBeUndefined();
    const costFail = Object.defineProperties({
      inputTokens: null, outputTokens: null, costUsd: Number.NaN,
    }, {
      source: { get: throwingGetter("source"), enumerable: true },
    });
    expect(parseWorkerUsage(costFail)).toBeUndefined();
    const sourceFail = Object.defineProperties({
      inputTokens: null, outputTokens: null, costUsd: null, source: "invalid",
    }, {});
    expect(parseWorkerUsage(sourceFail)).toBeUndefined();
  });
});

describe("parseWorkerActivation", () => {
  it("returns an absent reading only for undefined", () => {
    expect(parseWorkerActivation(undefined, REQUEST)).toEqual({ kind: "absent" });
    expect(Object.keys(parseWorkerActivation(undefined, REQUEST)!)).toEqual(["kind"]);
    for (const value of [null, [], "activation", 1]) {
      expect(parseWorkerActivation(value, REQUEST)).toBeUndefined();
    }
  });

  it("returns the request-bound activation with fixed key order and ignores extras", () => {
    const reading = parseWorkerActivation(validActivation(), REQUEST);
    expect(reading).toEqual({
      kind: "present",
      activation: {
        roleId: REQUEST.roleId,
        provider: REQUEST.provider,
        model: REQUEST.model,
        promptDigest: DIGEST,
      },
    });
    expect(Object.keys(reading!)).toEqual(["kind", "activation"]);
    expect(Object.keys(reading!.kind === "present" ? reading!.activation : {})).toEqual([
      "roleId", "provider", "model", "promptDigest",
    ]);
    expect(reading!.kind === "present" ? reading!.activation : undefined).not.toBe(validActivation());
  });

  it("rejects every equality, type, emptiness, length and digest-shape failure", () => {
    const mutate = (fields: Record<string, unknown>) => parseWorkerActivation(
      { ...validActivation(), ...fields },
      REQUEST,
    );
    for (const [label, value] of [
      ["role mismatch", mutate({ roleId: "role-b" })],
      ["role case mismatch", mutate({ roleId: "Role-A" })],
      ["provider mismatch", mutate({ provider: "provider-b" })],
      ["model mismatch", mutate({ model: "model-b" })],
      ["role non-string", mutate({ roleId: 7 })],
      ["role empty", parseWorkerActivation({ ...validActivation(), roleId: "" }, { ...REQUEST, roleId: "" })],
      ["role 129", parseWorkerActivation(
        { ...validActivation(), roleId: "r".repeat(129) },
        { ...REQUEST, roleId: "r".repeat(129) },
      )],
      ["provider empty", parseWorkerActivation({ ...validActivation(), provider: "" }, { ...REQUEST, provider: "" })],
      ["provider 4097", parseWorkerActivation(
        { ...validActivation(), provider: "p".repeat(4_097) },
        { ...REQUEST, provider: "p".repeat(4_097) },
      )],
      ["model empty", parseWorkerActivation({ ...validActivation(), model: "" }, { ...REQUEST, model: "" })],
      ["model 4097", parseWorkerActivation(
        { ...validActivation(), model: "m".repeat(4_097) },
        { ...REQUEST, model: "m".repeat(4_097) },
      )],
      ["digest short", mutate({ promptDigest: "a".repeat(63) })],
      ["digest long", mutate({ promptDigest: "a".repeat(65) })],
      ["digest uppercase", mutate({ promptDigest: "A".repeat(64) })],
      ["digest nonhex", mutate({ promptDigest: "g".repeat(64) })],
      ["digest non-string", mutate({ promptDigest: 7 })],
      ["digest missing", mutate({ promptDigest: undefined })],
    ] as const) {
      expect(value, label).toBeUndefined();
    }
  });

  it("accepts every legal length boundary and all-zero digest", () => {
    const role = "r".repeat(128);
    const provider = "p".repeat(4_096);
    const model = "m".repeat(4_096);
    const reading = parseWorkerActivation({
      roleId: role, provider, model, promptDigest: "0".repeat(64),
    }, { ...REQUEST, roleId: role, provider, model });
    expect(reading?.kind).toBe("present");
  });

  it("checks equality before types and ignores later getters after a short-circuit", () => {
    const roleMismatch = Object.defineProperties({ roleId: "other" }, {
      provider: { get: throwingGetter("provider"), enumerable: true },
    });
    expect(parseWorkerActivation(roleMismatch, REQUEST)).toBeUndefined();

    const providerMismatch = Object.defineProperties({
      roleId: REQUEST.roleId, provider: "other",
    }, {
      model: { get: throwingGetter("model"), enumerable: true },
    });
    expect(parseWorkerActivation(providerMismatch, REQUEST)).toBeUndefined();

    const modelMismatch = Object.defineProperties({
      roleId: REQUEST.roleId, provider: REQUEST.provider, model: "other",
    }, {
      promptDigest: { get: throwingGetter("promptDigest"), enumerable: true },
    });
    expect(parseWorkerActivation(modelMismatch, REQUEST)).toBeUndefined();

    const emptyRole = Object.defineProperties({
      roleId: "", provider: REQUEST.provider, model: REQUEST.model,
    }, {
      promptDigest: { get: throwingGetter("promptDigest"), enumerable: true },
    });
    expect(parseWorkerActivation(emptyRole, { ...REQUEST, roleId: "" })).toBeUndefined();

    const emptyProvider = Object.defineProperties({
      roleId: REQUEST.roleId, provider: "", model: REQUEST.model,
    }, {
      promptDigest: { get: throwingGetter("promptDigest"), enumerable: true },
    });
    expect(parseWorkerActivation(emptyProvider, { ...REQUEST, provider: "" })).toBeUndefined();
  });
});

describe("parseWorkerRuntime", () => {
  it("returns an absent reading only for undefined", () => {
    expect(parseWorkerRuntime(undefined)).toEqual({ kind: "absent" });
    for (const value of [null, [], "runtime", 1]) {
      expect(parseWorkerRuntime(value)).toBeUndefined();
    }
  });

  it("returns the two version strings in fixed key order", () => {
    const reading = parseWorkerRuntime(validRuntime());
    expect(reading).toEqual({
      kind: "present",
      runtime: { dshVersion: "0.2.1", roleboxVersion: "2.6.0" },
    });
    expect(Object.keys(reading!)).toEqual(["kind", "runtime"]);
    expect(Object.keys(reading!.kind === "present" ? reading!.runtime : {})).toEqual([
      "dshVersion", "roleboxVersion",
    ]);
  });

  it.each([
    ["non-record", null],
    ["array", []],
    ["dsh missing", { roleboxVersion: "2.6.0" }],
    ["dsh empty", { dshVersion: "", roleboxVersion: "2.6.0" }],
    ["dsh non-string", { dshVersion: 1, roleboxVersion: "2.6.0" }],
    ["dsh too long", { dshVersion: "d".repeat(129), roleboxVersion: "2.6.0" }],
    ["rolebox missing", { dshVersion: "0.2.1" }],
    ["rolebox empty", { dshVersion: "0.2.1", roleboxVersion: "" }],
    ["rolebox non-string", { dshVersion: "0.2.1", roleboxVersion: 2 }],
    ["rolebox too long", { dshVersion: "0.2.1", roleboxVersion: "r".repeat(129) }],
  ])("rejects %s", (_label, value) => {
    expect(parseWorkerRuntime(value)).toBeUndefined();
  });

  it("accepts the 128-character boundary", () => {
    expect(parseWorkerRuntime({
      dshVersion: "d".repeat(128), roleboxVersion: "r".repeat(128),
    })).toEqual({
      kind: "present",
      runtime: { dshVersion: "d".repeat(128), roleboxVersion: "r".repeat(128) },
    });
  });

  it("does not read roleboxVersion after an invalid dshVersion", () => {
    const invalid = Object.defineProperties({ dshVersion: "" }, {
      roleboxVersion: { get: throwingGetter("roleboxVersion"), enumerable: true },
    });
    expect(parseWorkerRuntime(invalid)).toBeUndefined();
  });
});

describe("parseWorkerFinalReply", () => {
  function finalReply(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { output: "wake final", chars: 10, truncated: false, source: "rolebox", turn: 1, ...overrides };
  }
  const completedTurns = [turn(0, "driven")];

  it("parses absent and every legal completed final reply shape", () => {
    expect(parseWorkerFinalReply(undefined, "completed", completedTurns)).toEqual({ kind: "absent" });
    for (const source of ["rolebox", "subagent-settled", "agent-message", "team-message"] as const) {
      expect(parseWorkerFinalReply(finalReply({ source }), "completed", completedTurns)).toEqual({
        kind: "present",
        reply: { output: "wake final", chars: 10, truncated: false, source, turn: 1 },
      });
    }
    expect(parseWorkerFinalReply(finalReply({ turn: 0, truncated: true }), "completed", completedTurns))
      .toEqual({ kind: "present", reply: { output: "wake final", chars: 10, truncated: true, source: "rolebox", turn: 0 } });
  });

  it("rejects non-objects and incomplete or extra keys", () => {
    for (const value of [null, [], "text", 1, true]) {
      expect(parseWorkerFinalReply(value, "completed", completedTurns), JSON.stringify(value)).toBeUndefined();
    }
    for (const key of ["output", "chars", "truncated", "source", "turn"]) {
      const missing = finalReply();
      delete missing[key];
      expect(parseWorkerFinalReply(missing, "completed", completedTurns), `missing ${key}`).toBeUndefined();
    }
    expect(parseWorkerFinalReply(finalReply({ extra: 1 }), "completed", completedTurns)).toBeUndefined();
  });

  it("rejects final replies on non-completed statuses or without driven turns", () => {
    for (const status of ["task_failure", "task_timeout", "infra_error", "invalid", "cancelled"] as const) {
      expect(parseWorkerFinalReply(finalReply(), status, completedTurns), status).toBeUndefined();
    }
    expect(parseWorkerFinalReply(finalReply(), "completed", [])).toBeUndefined();
  });

  it.each([
    ["empty output", finalReply({ output: "", chars: 0 })],
    ["oversized output", finalReply({ output: "x".repeat(MAX_TURN + 1), chars: MAX_TURN + 1 })],
    ["chars mismatch", finalReply({ chars: 9 })],
    ["chars non-integer", finalReply({ chars: 10.5 })],
    ["chars string", finalReply({ chars: "10" })],
    ["truncated non-boolean", finalReply({ truncated: "no" })],
    ["unknown source", finalReply({ source: "user" })],
    ["negative turn", finalReply({ turn: -1 })],
    ["fractional turn", finalReply({ turn: 1.5 })],
    ["unsafe turn", finalReply({ turn: Number.MAX_SAFE_INTEGER + 1 })],
    ["non-string output", finalReply({ output: 1, chars: 1 })],
  ] as const)("rejects %s", (_label, value) => {
    expect(parseWorkerFinalReply(value, "completed", completedTurns)).toBeUndefined();
  });
});

describe("parseWorkerResult assembly", () => {
  it("assembles the full result with the exact root and usage key order", () => {
    const input = validResult({ diagnostic: "" });
    const result = parsed(input);
    expect(Object.keys(result)).toEqual([
      "protocolVersion",
      "status",
      "output",
      "turns",
      "stopReason",
      "durationMs",
      "terminationConfirmed",
      "usage",
      "activation",
      "runtime",
      "diagnostic",
    ]);
    expect(Object.keys(result.usage)).toEqual(["inputTokens", "outputTokens", "costUsd", "source"]);
    expect(Object.keys(result.activation!)).toEqual(["roleId", "provider", "model", "promptDigest"]);
    expect(Object.keys(result.runtime!)).toEqual(["dshVersion", "roleboxVersion"]);
    expect(result).toEqual({
      protocolVersion: 2,
      status: "completed",
      output: "result",
      turns: [{ index: 0, output: "result", chars: 6, truncated: false }],
      stopReason: "turns_complete",
      durationMs: 12,
      terminationConfirmed: true,
      usage: { inputTokens: 2, outputTokens: 3, costUsd: 0.25, source: "host" },
      activation: {
        roleId: "role-a", provider: "provider-a", model: "model-a", promptDigest: DIGEST,
      },
      runtime: { dshVersion: "0.2.1", roleboxVersion: "2.6.0" },
      diagnostic: "",
    });
    expect(result).not.toBe(input);
    expect(result.turns).not.toBe((input as Record<string, unknown>).turns);
    expect(result.usage).not.toBe(input.usage);
    expect(result.activation).not.toBe(input.activation);
    expect(result.runtime).not.toBe(input.runtime);
    expect(result.diagnostic).toBe("");
    expect(JSON.stringify(result).startsWith('{"protocolVersion":2,"status":"completed","output":"result","turns":'))
      .toBe(true);
  });

  it("omits absent activation/runtime/observations/diagnostic and ignores unknown fields", () => {
    const result = parsed(validResult({
      status: "task_failure",
      stopReason: "turn_failed",
      activation: undefined,
      runtime: undefined,
      observations: undefined,
      diagnostic: undefined,
      unknown: "ignored",
    }));
    expect(Object.keys(result)).toEqual([
      "protocolVersion",
      "status",
      "output",
      "turns",
      "stopReason",
      "durationMs",
      "terminationConfirmed",
      "usage",
    ]);
    expect("activation" in result).toBe(false);
    expect("runtime" in result).toBe(false);
    expect("observations" in result).toBe(false);
    expect("diagnostic" in result).toBe(false);
    expect("unknown" in result).toBe(false);
  });

  it("accepts all non-completed statuses without activation and completed only with one", () => {
    for (const status of ["task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]) {
      const result = parsed(validResult({
        status,
        stopReason: status === "infra_error" || status === "invalid" || status === "cancelled" ? "not_started" : "turn_failed",
        turns: status === "infra_error" || status === "invalid" || status === "cancelled" ? [] : [turn(0, "result")],
        output: status === "infra_error" || status === "invalid" || status === "cancelled" ? "" : "result",
        activation: undefined,
      }));
      expect(result.status).toBe(status);
      expect(result.activation).toBeUndefined();
    }
    expect(parseWorkerResult(validResult({ status: "completed", activation: undefined }), REQUEST))
      .toBeUndefined();
    expect(parsed(validResult({ status: "completed" })).activation).toEqual({
      roleId: "role-a", provider: "provider-a", model: "model-a", promptDigest: DIGEST,
    });
  });

  it("carries every driven turn and the episode stop reason", () => {
    const result = parsed(validResult({
      turns: [turn(0, "first"), turn(1, "second")],
      output: "second",
      stopReason: "stop_when",
    }));
    expect(result.turns.map(item => item.output)).toEqual(["first", "second"]);
    expect(result.stopReason).toBe("stop_when");
    expect(result.output).toBe("second");
  });

  it("parses current trace observations through the shared schema and rejects legacy versions and malformed shapes", () => {
    const modern = observations({
      sessions: [{
        session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
        roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
        lineageSource: "primary",
        tools: { total: 2, errors: 1, byName: { read: 1, edit: 1 } },
        files: { reads: 1, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      }],
      fileEvents: [{
        seq: 1, at: 10,
        actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
        tool: "read", op: "read", workspace: true, path: "src/impl.ts", version: `v1:${"a".repeat(16)}`,
        exists: true, result: "ok", readClass: "first", fresh: false, independent: false, final: false,
      }],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 1, stored: 1 },
      },
    });
    const parsedCurrent = parsed(validResult({ observations: modern }));
    expect(parsedCurrent.observations).toEqual(modern);
    expect(parsedCurrent.observations?.version).toBe(3);
    for (const [label, value] of [
      ["version 1 record", { ...observations(), version: 1 }],
      ["version 2 record", { ...observations(), version: 2 }],
      ["unknown version", { ...observations(), version: 4 }],
      ["missing version", { ...observations(), version: undefined }],
      ["old graph shape", { ...observations(), graphs: [{ id: "g", phase: "complete", attempts: 0, loops: 0, nodes: [] }] }],
      ["missing trace section", { ...modern, trace: undefined }],
      ["missing sessions section", { ...modern, sessions: undefined }],
      ["missing fileEvents section", { ...modern, fileEvents: undefined }],
      ["invalid origin relation", { ...modern, graphs: [{
        id: "g", phase: "ready", attempts: 0, loops: 0, nodes: [], edges: [], loopGroups: [], terminalOutcomes: [],
        origin: { session: "primary-session", relation: "sibling" },
      }] }],
      ["too many sessions", { ...modern, sessions: Array.from({ length: 65 }, () => modern.sessions[0]) }],
      ["too many file events", { ...modern, fileEvents: Array.from({ length: 257 }, () => modern.fileEvents[0]) }],
      ["reserved tool key", (() => {
        const value = JSON.parse(JSON.stringify(modern));
        value.sessions[0].tools.byName = JSON.parse('{"__proto__":1}');
        return value;
      })()],
    ] as const) {
      expect(parseWorkerResult(validResult({ observations: value }), REQUEST), label).toBeUndefined();
    }
  });

  it("parses valid observations and rejects an observation outside the bounded schema", () => {
    const valid = parsed(validResult({ observations: observations() }));
    expect(valid.observations).toMatchObject({ version: 3, turns: { count: 1, completed: 1 } });
    expect(parseWorkerResult(validResult({
      observations: { ...observations(), functions: { active: ["missing"], sessions: 1, states: {} } },
    }), REQUEST)).toBeDefined();
    expect(parseWorkerResult(validResult({
      observations: { ...observations(), graphs: Array.from({ length: 33 }, (_, index) => ({
        id: `g${index}`, phase: "complete", attempts: 0, loops: 0,
        nodes: [], edges: [], loopGroups: [], terminalOutcomes: [],
      })) },
    }), REQUEST)).toBeUndefined();
    for (const [label, value] of [
      ["version 1", { version: 1 }],
      ["version 2", { version: 2 }],
      ["version 4", { version: 4 }],
      ["current version missing sections", { version: 3 }],
      ["old graph shape under current version", {
        ...observations(),
        graphs: [{ id: "g", phase: "complete", attempts: 0, loops: 0, nodes: [] }],
      }],
    ] as const) {
      expect(parseWorkerResult(validResult({ observations: value }), REQUEST), label).toBeUndefined();
    }
    const reserved = JSON.parse(JSON.stringify({ ...observations(), tools: { total: 1, errors: 0, byName: { constructor: 1 } } }));
    expect(parseWorkerResult(validResult({ observations: reserved }), REQUEST)).toBeUndefined();
  });

  it("keeps usage nullability/source rules through assembly", () => {
    const unavailable = parsed(validResult({
      usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    }));
    expect(unavailable.usage).toEqual({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
    });
    expect(parseWorkerResult(validResult({
      usage: { inputTokens: 1, outputTokens: null, costUsd: null, source: "unavailable" },
    }), REQUEST)).toBeUndefined();
  });

  it.each([
    ["non-record", null],
    ["array", []],
    ["protocol version 1", validResult({ protocolVersion: 1 })],
    ["unknown status", validResult({ status: "done" })],
    ["bad output", validResult({ output: 1 })],
    ["bad turns", validResult({ turns: [{ index: 0, output: "result", chars: 3, truncated: false }] })],
    ["bad duration", validResult({ durationMs: -1 })],
    ["bad termination", validResult({ terminationConfirmed: 1 })],
    ["bad diagnostic", validResult({ diagnostic: null })],
    ["bad usage", validResult({ usage: { ...validUsage(), costUsd: Number.NaN } })],
    ["bad activation", validResult({ activation: { ...validActivation(), roleId: "other" } })],
    ["missing activation for completed", validResult({ activation: undefined })],
    ["bad runtime", validResult({ runtime: { dshVersion: "", roleboxVersion: "2.6.0" } })],
  ] as const)("returns undefined for %s", (_label, value) => {
    expect(parseWorkerResult(value, REQUEST)).toBeUndefined();
  });

  it("short-circuits across stages in the documented order", () => {
    const envelopeFail = Object.defineProperties(
      { ...validResult({ protocolVersion: 1 }), usage: undefined },
      {
        usage: { get: throwingGetter("usage"), enumerable: true },
        activation: { get: throwingGetter("activation"), enumerable: true },
        runtime: { get: throwingGetter("runtime"), enumerable: true },
        observations: { get: throwingGetter("observations"), enumerable: true },
      },
    );
    expect(parseWorkerResult(envelopeFail, REQUEST)).toBeUndefined();

    const usageFail = Object.defineProperties(
      { ...validResult({ usage: { ...validUsage(), inputTokens: -1 } }), activation: undefined },
      {
        activation: { get: throwingGetter("activation"), enumerable: true },
        runtime: { get: throwingGetter("runtime"), enumerable: true },
        observations: { get: throwingGetter("observations"), enumerable: true },
      },
    );
    expect(parseWorkerResult(usageFail, REQUEST)).toBeUndefined();

    const activationFail = Object.defineProperties(
      { ...validResult({ activation: { ...validActivation(), provider: "other" } }), runtime: undefined },
      {
        runtime: { get: throwingGetter("runtime"), enumerable: true },
        observations: { get: throwingGetter("observations"), enumerable: true },
      },
    );
    expect(parseWorkerResult(activationFail, REQUEST)).toBeUndefined();

    const completedFail = Object.defineProperties(
      { ...validResult({ status: "completed", activation: undefined }), runtime: undefined },
      {
        runtime: { get: throwingGetter("runtime"), enumerable: true },
        observations: { get: throwingGetter("observations"), enumerable: true },
      },
    );
    expect(parseWorkerResult(completedFail, REQUEST)).toBeUndefined();

    const runtimeFail = Object.defineProperties(
      { ...validResult({ runtime: { dshVersion: "", roleboxVersion: "2.6.0" } }) },
      { observations: { get: throwingGetter("observations"), enumerable: true } },
    );
    expect(parseWorkerResult(runtimeFail, REQUEST)).toBeUndefined();

    expect(parseWorkerResult(validResult({ observations: { version: 3 } }), REQUEST)).toBeUndefined();
  });

  it("carries an optional final reply without changing the driven output invariant", () => {
    const value = validResult({
      turns: [turn(0, "driven wait")],
      output: "driven wait",
      finalReply: { output: "wake final", chars: 10, truncated: false, source: "rolebox", turn: 1 },
    });
    const result = parsed(value);
    expect(result.finalReply).toEqual({ output: "wake final", chars: 10, truncated: false, source: "rolebox", turn: 1 });
    expect(result.output).toBe("driven wait");
    expect(result.turns).toEqual([turn(0, "driven wait")]);
    expect(Object.keys(result)).toEqual([
      "protocolVersion", "status", "output", "turns", "stopReason", "durationMs",
      "terminationConfirmed", "usage", "activation", "runtime", "finalReply",
    ]);
    // The last-driven invariant is unchanged: a result whose final reply differs
    // from the last turn is valid, while output mismatch stays a protocol error.
    expect(parseWorkerResult(validResult({
      turns: [turn(0, "result")],
      output: "other",
      finalReply: { output: "wake", chars: 4, truncated: false, source: "rolebox", turn: 1 },
    }), REQUEST)).toBeUndefined();
    // A malformed final reply rejects the whole worker envelope.
    expect(parseWorkerResult(validResult({
      finalReply: { output: "wake", chars: 5, truncated: false, source: "rolebox", turn: 1 },
    }), REQUEST)).toBeUndefined();
    expect(parseWorkerResult(validResult({
      status: "task_failure",
      stopReason: "turn_failed",
      finalReply: { output: "wake", chars: 4, truncated: false, source: "rolebox", turn: 1 },
    }), REQUEST)).toBeUndefined();
    expect(parseWorkerResult(validResult({
      turns: [],
      output: "",
      finalReply: { output: "wake", chars: 4, truncated: false, source: "rolebox", turn: 1 },
    }), REQUEST)).toBeUndefined();
  });

  it("allows runtime and activation to be independently omitted on a non-completed status", () => {
    const withoutRuntime = parsed(validResult({ runtime: undefined }));
    expect(withoutRuntime.runtime).toBeUndefined();
    const withoutActivation = parsed(validResult({ status: "invalid", stopReason: "not_started", turns: [], output: "", activation: undefined }));
    expect(withoutActivation.activation).toBeUndefined();
    expect(withoutActivation.runtime).toEqual({ dshVersion: "0.2.1", roleboxVersion: "2.6.0" });
  });
});

describe("parseWorkerPresetActivation", () => {
  const PRESET = {
    id: "focused",
    source: "suite",
    digest: "a".repeat(64),
    modulesDigest: "b".repeat(64),
    moduleCount: 2,
    promptVerified: true,
  };

  it("returns an absent reading only for undefined and preserves the exact six keys", () => {
    expect(parseWorkerPresetActivation(undefined)).toEqual({ kind: "absent" });
    const reading = parseWorkerPresetActivation({ ...PRESET, extra: "ignored" });
    expect(reading).toEqual({ kind: "present", activation: PRESET });
    expect(Object.keys((reading as { activation: BenchmarkPresetActivation }).activation))
      .toEqual(["id", "source", "digest", "modulesDigest", "moduleCount", "promptVerified"]);
  });

  it("rejects every malformed envelope instead of downgrading it to absent", () => {
    for (const value of [
      "preset",
      null,
      [],
      { ...PRESET, id: "" },
      { ...PRESET, id: "-focused" },
      { ...PRESET, source: "profile" },
      { ...PRESET, digest: "A".repeat(64) },
      { ...PRESET, digest: "a".repeat(63) },
      { ...PRESET, modulesDigest: "not-a-digest" },
      { ...PRESET, moduleCount: -1 },
      { ...PRESET, moduleCount: 1.5 },
      { ...PRESET, moduleCount: Number.MAX_SAFE_INTEGER + 1 },
      { ...PRESET, promptVerified: "yes" },
      { id: PRESET.id },
    ]) {
      expect(parseWorkerPresetActivation(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("keeps a completed result without the evidence for grading, but rejects a malformed envelope", () => {
    const withPreset = { ...REQUEST, preset: { id: "focused", source: "suite" as const, digest: "a".repeat(64) }, presetsDirectory: "/presets" };
    const retained = parseWorkerResult(validResult({ presetActivation: undefined }), withPreset);
    expect(retained).toBeDefined();
    expect(retained!.presetActivation).toBeUndefined();
    expect(parseWorkerResult(validResult({ presetActivation: { ...PRESET, id: "-bad" } }), withPreset)).toBeUndefined();
  });

  it("assembles preset evidence after activation and before runtime and omits it when absent", () => {
    const result = parsed(validResult({ presetActivation: PRESET }));
    expect(Object.keys(result)).toEqual([
      "protocolVersion", "status", "output", "turns", "stopReason", "durationMs",
      "terminationConfirmed", "usage", "activation", "presetActivation", "runtime",
    ]);
    expect(result.presetActivation).toEqual(PRESET);
    const absent = parsed(validResult({ presetActivation: undefined }));
    expect("presetActivation" in absent).toBe(false);
  });

  it("short-circuits before runtime evidence when preset evidence is malformed", () => {
    const input = validResult({ presetActivation: { ...PRESET, moduleCount: -2 } });
    Object.defineProperty(input, "runtime", { enumerable: true, get: throwingGetter("runtime") });
    expect(parseWorkerResult(input, REQUEST)).toBeUndefined();
  });
});

describe("parseWorkerInteractions", () => {
  const question = {
    id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes", "no"], truncated: false,
  };
  const answer = { id: "confirm", selected: ["yes"] };
  const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
  const scriptRequest: BenchmarkWorkerRequest = {
    ...REQUEST,
    interaction: {
      responder: "script",
      workspace: "/workspace",
      script: {
        onUnmatched: "error",
        rules: [{ id: "r1", match: { questionId: "confirm" }, action: { kind: "answer", selected: ["yes"] } }],
      },
      context: { caseId: "case-1", turns: ["task"] },
    },
  };
  function ask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      sequence: 1, questionIds: ["confirm"], questions: [question], ruleIds: ["r1"],
      responder: "script", outcome: "answered", answers: [answer], durationMs: 1,
      ...overrides,
    };
  }
  function evidence(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { responder: "script", asks: [ask()], droppedAsks: 0, counts: { ...counts }, ...overrides };
  }

  it("accepts a complete script evidence tree and rejects every protocol violation", () => {
    expect(parseWorkerInteractions(evidence(), scriptRequest)).toEqual({
      kind: "present",
      evidence: {
        responder: "script",
        asks: [{
          sequence: 1, questionIds: ["confirm"], questions: [question], ruleIds: ["r1"],
          responder: "script", outcome: "answered", answers: [answer], durationMs: 1,
        }],
        droppedAsks: 0,
        counts,
      },
    });
    expect(parseWorkerInteractions(undefined, scriptRequest)).toEqual({ kind: "absent" });
    // Evidence without a configured responder is a protocol failure, not absent.
    expect(parseWorkerInteractions(evidence(), REQUEST)).toBeUndefined();
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["wrong responder", { responder: "simulator" }],
      ["sequence gap", { asks: [ask({ sequence: 2 })] }],
      ["unknown outcome", { asks: [ask({ outcome: "done" })] }],
      ["question id mismatch", { asks: [ask({ questionIds: ["other"] })] }],
      ["script rule ids missing", { asks: [ask({ ruleIds: [] })] }],
      ["script rule id long", { asks: [ask({ ruleIds: ["r".repeat(101)] })] }],
      ["answers on a non-answered ask", { asks: [ask({ outcome: "aborted", answers: null })] }],
      ["answered without answers", { asks: [ask({ answers: null })] }],
      ["answer count", { asks: [ask({ answers: [] })] }],
      ["answer id", { asks: [ask({ answers: [{ id: "other", selected: ["yes"] }] })] }],
      ["duplicate answer labels", { asks: [ask({ answers: [{ id: "confirm", selected: ["yes", "yes"] }] })] }],
      ["counts sum", { droppedAsks: 1 }],
      ["counts smaller than details", { counts: { ...counts, answered: 0, invalid: 1 } }],
      ["missing count key", { counts: { answered: 1 } }],
      ["negative count", { counts: { ...counts, answered: -1 } }],
      ["unknown fatal status", { fatal: { status: "cancelled", diagnostic: "x" } }],
      ["empty fatal diagnostic", { fatal: { status: "invalid", diagnostic: "" } }],
      ["extra fatal field", { fatal: { status: "invalid", diagnostic: "x", extra: 1 } }],
      ["question missing truncated flag", { asks: [ask({ questions: [{ ...question, truncated: undefined }] })] }],
      ["question option label long", { asks: [ask({ questions: [{ ...question, options: ["y".repeat(201)] }] })] }],
      ["too many questions", { asks: [ask({ questionIds: Array.from({ length: 17 }, (_, index) => `q${index}`) })] }],
      ["duplicate question ids", { asks: [ask({ questionIds: ["confirm", "confirm"] })] }],
    ];
    for (const [label, overrides] of invalid) {
      expect(parseWorkerInteractions(evidence(overrides), scriptRequest), label).toBeUndefined();
    }
    // A recorded fatal must agree with the final trial status.
    const fatal = evidence({ fatal: { status: "invalid", diagnostic: "x" } });
    expect(parseWorkerInteractions(fatal, scriptRequest, "completed")).toBeUndefined();
    expect(parseWorkerInteractions(fatal, scriptRequest, "invalid")).toMatchObject({ kind: "present" });
  });

  it("accepts every schema-safe malformed-batch snapshot the responders record", async () => {
    const inputQuestion = (id: string) => ({
      id, question: "Overwrite the existing file?", header: "Confirm",
      options: [{ label: "yes" }, { label: "no" }],
    });
    const longPrefix = "c".repeat(200);
    const cases: Array<[string, unknown[]]> = [
      ["zero-question batch", []],
      ["empty question id", [inputQuestion("")]],
      ["duplicate question ids", [inputQuestion("dup"), inputQuestion("dup")]],
      ["more than sixteen questions", Array.from({ length: 17 }, (_, index) => inputQuestion(`q${index}`))],
      ["over-long ids clipping to duplicates", [inputQuestion(`${longPrefix}x`), inputQuestion(`${longPrefix}y`)]],
    ];
    for (const [label, questions] of cases) {
      const responder = createBenchmarkInteractionResponder(scriptRequest.interaction!);
      await expect(responder.respond({ kind: "user_questions", questions: questions as never }))
        .rejects.toMatchObject({ code: "BENCHMARK_SCRIPT_INVALID" });
      const snapshot = responder.snapshot();
      const reading = parseWorkerInteractions(snapshot, scriptRequest, "invalid");
      expect(reading, label).toMatchObject({
        kind: "present",
        evidence: {
          responder: "script",
          counts: { invalid: 1 },
          fatal: { status: "invalid" },
          asks: [{ sequence: 1, responder: "script", outcome: "invalid", answers: null }],
        },
      });
      if (!reading || reading.kind !== "present") throw new Error("expected present interaction evidence");
      const ask = reading.evidence.asks[0]!;
      expect(ask.questionIds.length, label).toBeGreaterThanOrEqual(1);
      expect(ask.questionIds.length, label).toBeLessThanOrEqual(16);
      expect(new Set(ask.questionIds).size, label).toBe(ask.questionIds.length);
      expect(ask.questions.map((item) => item.id), label).toEqual(ask.questionIds);
      expect(ask.ruleIds, label).toHaveLength(ask.questionIds.length);
      expect(ask.diagnostic, label).toContain("SCRIPT_INVALID");
      expect(ask.diagnostic, label).toContain("evidence normalized for schema safety");
      const result = parseWorkerResult(validResult({
        status: "invalid", stopReason: "not_started", turns: [], output: "",
        interactions: snapshot,
      }), scriptRequest);
      expect(result, label).toBeDefined();
      expect(result!.status, label).toBe("invalid");
      expect(result!.interactions?.asks[0], label).toMatchObject({
        outcome: "invalid", answers: null, questionIds: ask.questionIds,
        diagnostic: expect.stringContaining("SCRIPT_INVALID"),
      });
      expect(result!.interactions?.fatal, label).toMatchObject({ status: "invalid" });
    }
    // The simulator responder records the same schema-safe shape (no simulator
    // detail, empty rule ids) and never spawns for a malformed batch.
    const simulatorRequest: BenchmarkWorkerRequest = {
      ...REQUEST,
      interaction: {
        responder: "simulator",
        workspace: "/workspace",
        simulator: { provider: "provider-a", model: "model-a", plugins: [], env: [], timeoutMs: 5_000 },
        context: { caseId: "case-1", turns: ["task"] },
      },
    };
    const simulator = createBenchmarkInteractionResponder(simulatorRequest.interaction!, {
      simulatorTransport: async () => { throw new Error("a malformed batch must not spawn a simulator"); },
    });
    await expect(simulator.respond({
      kind: "user_questions",
      questions: [inputQuestion("dup"), inputQuestion("dup")],
    })).rejects.toMatchObject({ code: "BENCHMARK_SIMULATOR_INVALID" });
    const simulatorSnapshot = simulator.snapshot();
    expect(parseWorkerInteractions(simulatorSnapshot, simulatorRequest, "invalid")).toMatchObject({
      kind: "present",
      evidence: {
        responder: "simulator",
        counts: { invalid: 1 },
        fatal: { status: "invalid" },
        asks: [{ outcome: "invalid", answers: null, ruleIds: [], questionIds: ["dup", "invalid-question-2"] }],
      },
    });
    const simulatorResult = parseWorkerResult(validResult({
      status: "invalid", stopReason: "not_started", turns: [], output: "",
      interactions: simulatorSnapshot,
    }), simulatorRequest);
    expect(simulatorResult).toBeDefined();
    expect(simulatorResult!.status).toBe("invalid");
    expect(simulatorResult!.interactions?.asks[0]).toMatchObject({
      outcome: "invalid", answers: null, questionIds: ["dup", "invalid-question-2"], ruleIds: [],
    });
  });

  it("round-trips a malformed nine-option batch with clipped truncated evidence", async () => {
    const eight = ["l0", "l1", "l2", "l3", "l4", "l5", "l6", "l7"];
    const inputQuestion = {
      id: "many", question: "Pick one?", header: "Choice",
      options: Array.from({ length: 9 }, (_, index) => ({ label: `l${index}` })),
    };
    const responder = createBenchmarkInteractionResponder(scriptRequest.interaction!);
    await expect(responder.respond({ kind: "user_questions", questions: [inputQuestion] }))
      .rejects.toMatchObject({ code: "BENCHMARK_SCRIPT_INVALID" });
    const snapshot = responder.snapshot();
    expect(snapshot.asks[0]!.questions[0]).toMatchObject({ id: "many", options: eight, truncated: true });
    const reading = parseWorkerInteractions(snapshot, scriptRequest, "invalid");
    expect(reading).toMatchObject({
      kind: "present",
      evidence: {
        responder: "script",
        counts: { invalid: 1 },
        fatal: { status: "invalid" },
        asks: [{
          sequence: 1, outcome: "invalid", answers: null, ruleIds: [null],
          questions: [{ id: "many", options: eight, truncated: true }],
        }],
      },
    });
    if (!reading || reading.kind !== "present") throw new Error("expected present interaction evidence");
    expect(reading.evidence.asks[0]!.questions[0]).toMatchObject({ options: eight, truncated: true });
    const result = parseWorkerResult(validResult({
      status: "invalid", stopReason: "not_started", turns: [], output: "",
      interactions: snapshot,
    }), scriptRequest);
    expect(result).toBeDefined();
    expect(result!.status).toBe("invalid");
    expect(result!.interactions?.asks[0]!.questions[0]).toMatchObject({ options: eight, truncated: true });
    // The strict parser still rejects hand-built evidence that retains the
    // ninth option; the truncation flag never weakens the option cap.
    const ninth = {
      ...snapshot,
      asks: [{
        ...snapshot.asks[0]!,
        questions: [{ ...snapshot.asks[0]!.questions[0]!, options: [...eight, "l8"] }],
      }],
    };
    expect(parseWorkerInteractions(ninth, scriptRequest, "invalid")).toBeUndefined();

    const simulatorRequest: BenchmarkWorkerRequest = {
      ...REQUEST,
      interaction: {
        responder: "simulator",
        workspace: "/workspace",
        simulator: { provider: "provider-a", model: "model-a", plugins: [], env: [], timeoutMs: 5_000 },
        context: { caseId: "case-1", turns: ["task"] },
      },
    };
    const simulator = createBenchmarkInteractionResponder(simulatorRequest.interaction!, {
      simulatorTransport: async () => { throw new Error("a malformed batch must not spawn a simulator"); },
    });
    await expect(simulator.respond({ kind: "user_questions", questions: [inputQuestion] }))
      .rejects.toMatchObject({ code: "BENCHMARK_SIMULATOR_INVALID" });
    const simulatorSnapshot = simulator.snapshot();
    expect(simulatorSnapshot.asks[0]!.questions[0]).toMatchObject({ options: eight, truncated: true });
    expect(parseWorkerInteractions(simulatorSnapshot, simulatorRequest, "invalid")).toMatchObject({
      kind: "present",
      evidence: {
        responder: "simulator",
        counts: { invalid: 1 },
        fatal: { status: "invalid" },
        asks: [{ outcome: "invalid", answers: null, ruleIds: [], questions: [{ options: eight, truncated: true }] }],
      },
    });
    const simulatorResult = parseWorkerResult(validResult({
      status: "invalid", stopReason: "not_started", turns: [], output: "",
      interactions: simulatorSnapshot,
    }), simulatorRequest);
    expect(simulatorResult?.interactions?.asks[0]!.questions[0]).toMatchObject({ options: eight, truncated: true });
  });

  it("accepts simulator activation evidence only when it matches the configured role and preset", () => {
    const simulatorRequest: BenchmarkWorkerRequest = {
      ...REQUEST,
      interaction: {
        responder: "simulator",
        workspace: "/workspace",
        simulator: {
          provider: "provider-a", model: "model-a", plugins: [], env: [], timeoutMs: 5_000,
          roleId: "sim-user", preset: { id: "sim-preset", source: "suite", digest: "a".repeat(64) },
        },
        simulatorRolesDirectory: "/workspace/simulator-roles",
        simulatorPresetsDirectory: "/workspace/simulator-presets",
        context: { caseId: "case-1", turns: ["task"] },
      },
    };
    const detail = {
      roleId: "sim-user", presetId: "sim-preset", roleVerified: true, presetVerified: true,
      inputTruncated: false, terminationConfirmed: true,
      usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" },
      activation: { roleId: "sim-user", provider: "provider-a", model: "model-a", promptDigest: DIGEST },
      presetActivation: presetActivation("sim-preset", { digest: "a".repeat(64) }),
    };
    const simulatorEvidence = (overrides: Record<string, unknown> = {}) => ({
      responder: "simulator",
      asks: [ask({ responder: "simulator", ruleIds: [], simulator: detail })],
      droppedAsks: 0,
      counts,
      ...overrides,
    });
    expect(parseWorkerInteractions(simulatorEvidence(), simulatorRequest)).toMatchObject({
      kind: "present",
      evidence: { responder: "simulator", asks: [{ simulator: { roleVerified: true, presetVerified: true } }] },
    });
    const invalid: Array<[string, Record<string, unknown>]> = [
      ["rule ids on a simulator ask", { asks: [ask({ responder: "simulator", ruleIds: ["r1"], simulator: detail })] }],
      ["detail without a simulator request", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: detail })] }],
      ["different role id", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, roleId: "other" } })] }],
      ["different preset id", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, presetId: "other" } })] }],
      ["verified role without activation", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, activation: undefined } })] }],
      ["verified role with wrong activation role", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, activation: { ...detail.activation, roleId: "other" } } })] }],
      ["verified preset with the wrong digest", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, presetActivation: presetActivation("sim-preset", { digest: "b".repeat(64) }) } })] }],
      ["verified preset without preset activation", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, presetActivation: undefined } })] }],
      ["verified role without an id", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, roleId: null, roleVerified: true } })] }],
      ["bad simulator usage", { asks: [ask({ responder: "simulator", ruleIds: [], simulator: { ...detail, usage: { ...detail.usage, source: "other" } } })] }],
    ];
    for (const [label, value] of invalid) {
      expect(parseWorkerInteractions(value, simulatorRequest), label).toBeUndefined();
    }
    // Evidence-only flags stay false when nothing was requested.
    const roleless = {
      ...simulatorRequest,
      interaction: {
        ...simulatorRequest.interaction!,
        simulator: { provider: "provider-a", model: "model-a", plugins: [], env: [], timeoutMs: 5_000 },
        simulatorRolesDirectory: undefined,
        simulatorPresetsDirectory: undefined,
      },
    } as BenchmarkWorkerRequest;
    expect(parseWorkerInteractions({
      responder: "simulator",
      asks: [ask({
        responder: "simulator", ruleIds: [],
        simulator: { ...detail, roleId: null, presetId: null, roleVerified: false, presetVerified: false, activation: undefined, presetActivation: undefined },
      })],
      droppedAsks: 0,
      counts,
    }, roleless)).toMatchObject({ kind: "present" });
  });

  it("requires interaction evidence for a completed trial and agrees with observations", () => {
    const completed = validResult({ interactions: evidence() });
    expect(parseWorkerResult(completed, scriptRequest)).toMatchObject({ interactions: { responder: "script" } });
    expect(parseWorkerResult({ ...completed, interactions: undefined }, scriptRequest)).toBeUndefined();
    expect(parseWorkerResult(completed, REQUEST)).toBeUndefined();
    // A fatal status must agree with the final status the envelope reports.
    expect(parseWorkerResult(validResult({
      status: "invalid", stopReason: "turn_failed", output: "", turns: [],
      interactions: evidence({ fatal: { status: "infra_error", diagnostic: "x" } }),
    }), scriptRequest)).toBeUndefined();
    // Observation evidence must describe the same responder.
    const mismatched = validResult({
      interactions: evidence(),
      observations: observations({ interactions: {
        responder: "simulator", asks: 1, answered: 1, aborted: 0, timedOut: 0, cancelled: 0,
        unmatched: 0, invalid: 0, infraError: 0,
      } }),
    });
    expect(parseWorkerResult(mismatched, scriptRequest)).toBeUndefined();
  });
});

describe("benchmark worker usage coverage and interruption metadata", () => {
  it("round-trips additive coverage through the worker usage parser", () => {
    for (const coverage of [
      { started: 1, accounted: 1, status: "complete" },
      { started: 2, accounted: 1, status: "partial" },
      { started: 2, accounted: 0, status: "unknown" },
      { started: 0, accounted: 0, status: "none" },
    ] as const) {
      const usage = coverage.status === "none" || coverage.status === "unknown"
        ? { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" as const, coverage }
        : { inputTokens: 10, outputTokens: 5, costUsd: null, source: "host" as const, coverage };
      expect(parseWorkerUsage(usage)).toEqual(usage);
      expect(parseWorkerResult(validResult({ usage }), REQUEST)?.usage).toEqual(usage);
    }
    // Legacy usage without coverage is still accepted unchanged.
    expect(parseWorkerUsage(validUsage())).toEqual(validUsage());
  });

  it("rejects inconsistent, incomplete or extra coverage objects", () => {
    const invalid: unknown[] = [
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: 2, accounted: 1, status: "complete" } },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: 2, accounted: 3, status: "partial" } },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: 0, accounted: 0, status: "none" } },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "unknown" } },
      { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 1, accounted: 1, status: "complete" } },
      { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 1, accounted: 1, status: "partial" } },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete", extra: true } },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: 1, accounted: 1 } },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: null },
      { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host", coverage: { started: -1, accounted: 0, status: "unknown" } },
    ];
    for (const usage of invalid) {
      expect(parseWorkerUsage(usage), JSON.stringify(usage)).toBeUndefined();
      expect(parseWorkerResult(validResult({ usage }), REQUEST), JSON.stringify(usage)).toBeUndefined();
    }
  });

  it("accepts a cancelled-only interruption reason and ignores unsolicited progress from the worker", () => {
    for (const reason of ["user_cancelled", "budget_exceeded", "budget_unknown", "run_aborted"]) {
      const parsed = parseWorkerResult(validResult({
        status: "cancelled", output: "", turns: [], stopReason: "not_started", interruptionReason: reason,
      }), REQUEST);
      expect(parsed, reason).toBeDefined();
      expect(parsed!.interruptionReason, reason).toBe(reason);
    }
    // A reason on a non-cancelled result is ignored, not copied.
    const completed = parseWorkerResult(validResult({ interruptionReason: "budget_exceeded" }), REQUEST);
    expect(completed).toBeDefined();
    expect(completed!.interruptionReason).toBeUndefined();
    // Unknown reason strings are ignored rather than failing the whole result.
    const cancelled = parseWorkerResult(validResult({
      status: "cancelled", output: "", turns: [], stopReason: "not_started", interruptionReason: "private reason",
    }), REQUEST);
    expect(cancelled).toBeDefined();
    expect(cancelled!.interruptionReason).toBeUndefined();
    // The parent owns progress evidence; a worker-written progress object is ignored.
    const progress = {
      snapshots: 1, stalled: true, stallTimeoutMs: 1_000,
      last: {
        phase: "drive", elapsedMs: 1, heartbeatAt: new Date(0).toISOString(), lastActivityAt: new Date(0).toISOString(),
        turns: { started: 0, completed: 0 }, usage: validUsage(),
      },
    };
    const ignored = parseWorkerResult(validResult({ progress }), REQUEST);
    expect(ignored).toBeDefined();
    expect(ignored!.progress).toBeUndefined();
  });
});

describe("parseWorkerResult asset-load observation compatibility", () => {
  function assetModern() {
    return observations({
      sessions: [{
        session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
        roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
        lineageSource: "primary",
        tools: { total: 1, errors: 0, byName: { load_reference: 1 } },
        files: { reads: 0, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
        assets: {
          skills: { ok: 0, failed: 0 },
          references: { ok: 1, failed: 0 },
          beforeFirstWrite: 1,
          beforeFirstWriteInTurn: 1,
          beforeFirstGraphDeclare: 0,
        },
      }],
      assetEvents: [{
        seq: 1, at: 10,
        actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
        tool: "load_reference", loader: "role-reference", kind: "reference", name: "guide",
        success: true, turn: 1, step: 0, callSeq: 1, sessionSeq: 2,
        beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
      }],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true, assetEvents: true },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 1, stored: 1 },
        assetEvents: { total: 1, stored: 1 },
      } as never,
    });
  }

  it("round-trips asset telemetry through the worker result parser", () => {
    const modern = assetModern();
    const result = parsed(validResult({ observations: modern }));
    expect(result.observations).toEqual(modern);
    expect(result.observations?.version).toBe(3);
    expect(result.observations?.assetEvents?.[0]).toMatchObject({
      loader: "role-reference", kind: "reference", name: "guide", success: true,
      beforeFirstWrite: true, turn: 1, step: 0, sessionSeq: 2,
    });
    expect(result.observations?.trace.assetEvents).toEqual({ total: 1, stored: 1 });
  });

  it("keeps a frozen minimal legacy tree parseable and rejects malformed asset sections", () => {
    // Minimal v3 tree as emitted by older workers/frozen graders: no asset keys.
    const legacy = observations();
    const parsedLegacy = parsed(validResult({ observations: legacy }));
    expect(parsedLegacy.observations).toEqual(legacy);
    expect("assetEvents" in parsedLegacy.observations!).toBe(false);

    for (const [label, mutate] of [
      ["unknown asset loader", (value: Record<string, any>) => { value.assetEvents[0].loader = "other"; }],
      ["unknown asset error", (value: Record<string, any>) => { value.assetEvents[0].error = "PRIVATE"; }],
      ["extra asset field", (value: Record<string, any>) => { value.assetEvents[0].content = "PRIVATE"; }],
      ["too many asset events", (value: Record<string, any>) => {
        value.assetEvents = Array.from({ length: 257 }, (_, index) => ({ ...value.assetEvents[0], seq: index }));
      }],
      ["asset session bad counts", (value: Record<string, any>) => { value.sessions[0].assets.skills.ok = -1; }],
      ["trace asset totals missing", (value: Record<string, any>) => { delete value.trace.assetEvents.stored; }],
      ["trace asset source non-boolean", (value: Record<string, any>) => { value.trace.sources.assetEvents = 1; }],
      ["missing actor relation", (value: Record<string, any>) => { delete value.assetEvents[0].actor.relation; }],
    ] as Array<[string, (value: Record<string, any>) => void]>) {
      const value = JSON.parse(JSON.stringify(assetModern()));
      mutate(value);
      expect(parseWorkerResult(validResult({ observations: value }), REQUEST), label).toBeUndefined();
    }
  });
});
