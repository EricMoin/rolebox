/**
 * Unit tests for the staged benchmark worker-result parser.
 *
 * Each stage is exercised directly over the full legal boundary (lengths,
 * finite/safe numbers, nullability, digest shape) and over its illegal branches;
 * assembly additionally pins key order, conditional fields, undefined failure
 * semantics and getter-observable short-circuiting.
 */
import { describe, expect, it } from "vitest";
import {
  parseWorkerActivation,
  parseWorkerEnvelope,
  parseWorkerResult,
  parseWorkerRuntime,
  parseWorkerUsage,
} from "../../src/benchmark/process-result.ts";
import type {
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "../../src/benchmark/types.ts";

const MAX_OUTPUT = 4_194_304;
const MAX_DIAGNOSTIC = 65_536;
const DIGEST = "0123456789abcdef".repeat(4);

const REQUEST: BenchmarkWorkerRequest = {
  protocolVersion: 1,
  workspace: "/workspace",
  rolesDirectory: "/workspace/roles",
  roleId: "role-a",
  provider: "provider-a",
  model: "model-a",
  host: { plugins: [], env: [] },
  prompt: "task",
  timeoutMs: 1_000,
};

function validEnvelope(): Record<string, unknown> {
  return {
    protocolVersion: 1,
    status: "task_failure",
    output: "worker output",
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
  return {
    protocolVersion: 1,
    status: "completed",
    output: "result",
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
  it("accepts protocol 1 with every status and preserves the exact fields", () => {
    for (const status of ["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]) {
      const envelope = parseWorkerEnvelope({
        protocolVersion: 1,
        status,
        output: "out",
        durationMs: 0,
        terminationConfirmed: false,
        diagnostic: "",
      });
      expect(envelope).toEqual({
        status,
        output: "out",
        durationMs: 0,
        terminationConfirmed: false,
        diagnostic: "",
      });
      expect(Object.keys(envelope!)).toEqual([
        "status", "output", "durationMs", "terminationConfirmed", "diagnostic",
      ]);
    }
  });

  it("rejects non-records and wrong protocol/status/output/duration/termination/diagnostic values", () => {
    for (const value of [undefined, null, "x", 1, [], () => {}, new String("x")]) {
      expect(parseWorkerEnvelope(value)).toBeUndefined();
    }
    const invalid: Array<[string, unknown]> = [
      ["protocolVersion 2", { ...validEnvelope(), protocolVersion: 2 }],
      ["protocolVersion string", { ...validEnvelope(), protocolVersion: "1" }],
      ["status missing", { ...validEnvelope(), status: undefined }],
      ["status unknown", { ...validEnvelope(), status: "complete" }],
      ["status case", { ...validEnvelope(), status: "COMPLETED" }],
      ["output number", { ...validEnvelope(), output: 4 }],
      ["output oversized", { ...validEnvelope(), output: "x".repeat(MAX_OUTPUT + 1) }],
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

  it("accepts the exact output/diagnostic boundaries and the full finite duration range", () => {
    const atMax = parseWorkerEnvelope({
      ...validEnvelope(),
      output: "x".repeat(MAX_OUTPUT),
      diagnostic: "d".repeat(MAX_DIAGNOSTIC),
      durationMs: Number.MAX_VALUE,
    });
    expect(atMax?.output.length).toBe(MAX_OUTPUT);
    expect(atMax?.diagnostic?.length).toBe(MAX_DIAGNOSTIC);
    expect(atMax?.durationMs).toBe(Number.MAX_VALUE);
    expect(parseWorkerEnvelope({ ...validEnvelope(), durationMs: -0 })?.durationMs).toBe(-0);
    const withoutDiagnostic = parseWorkerEnvelope({ ...validEnvelope(), diagnostic: undefined });
    expect(withoutDiagnostic).toBeDefined();
    expect("diagnostic" in withoutDiagnostic!).toBe(true);
    expect(withoutDiagnostic!.diagnostic).toBeUndefined();
  });

  it("short-circuits in field order so later getters are never touched", () => {
    const protocolFail = Object.defineProperties({ protocolVersion: 2 }, {
      status: { get: throwingGetter("status"), enumerable: true },
    });
    expect(parseWorkerEnvelope(protocolFail)).toBeUndefined();

    const statusFail = Object.defineProperties({ protocolVersion: 1, status: "bogus" }, {
      output: { get: throwingGetter("output"), enumerable: true },
    });
    expect(parseWorkerEnvelope(statusFail)).toBeUndefined();

    const outputFail = Object.defineProperties({
      protocolVersion: 1, status: "completed", output: "x".repeat(MAX_OUTPUT + 1),
    }, {
      durationMs: { get: throwingGetter("durationMs"), enumerable: true },
    });
    expect(parseWorkerEnvelope(outputFail)).toBeUndefined();

    const durationFail = Object.defineProperties({
      protocolVersion: 1, status: "completed", output: "ok", durationMs: Number.NaN,
    }, {
      terminationConfirmed: { get: throwingGetter("terminationConfirmed"), enumerable: true },
    });
    expect(parseWorkerEnvelope(durationFail)).toBeUndefined();

    const terminationFail = Object.defineProperties({
      protocolVersion: 1, status: "completed", output: "ok", durationMs: 1,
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

describe("parseWorkerResult assembly", () => {
  it("assembles the full result with the exact root and usage key order", () => {
    const input = validResult({ diagnostic: "" });
    const result = parsed(input);
    expect(Object.keys(result)).toEqual([
      "protocolVersion",
      "status",
      "output",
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
      protocolVersion: 1,
      status: "completed",
      output: "result",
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
    expect(result.usage).not.toBe(input.usage);
    expect(result.activation).not.toBe(input.activation);
    expect(result.runtime).not.toBe(input.runtime);
    expect(result.diagnostic).toBe("");
    expect(JSON.stringify(result).startsWith('{"protocolVersion":1,"status":"completed","output":"result"'))
      .toBe(true);
  });

  it("omits absent activation/runtime/diagnostic and ignores unknown fields", () => {
    const result = parsed(validResult({
      status: "task_failure",
      activation: undefined,
      runtime: undefined,
      diagnostic: undefined,
      unknown: "ignored",
    }));
    expect(Object.keys(result)).toEqual([
      "protocolVersion",
      "status",
      "output",
      "durationMs",
      "terminationConfirmed",
      "usage",
    ]);
    expect("activation" in result).toBe(false);
    expect("runtime" in result).toBe(false);
    expect("diagnostic" in result).toBe(false);
    expect("unknown" in result).toBe(false);
  });

  it("accepts all non-completed statuses without activation and completed only with one", () => {
    for (const status of ["task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]) {
      const result = parsed(validResult({ status, activation: undefined }));
      expect(result.status).toBe(status);
      expect(result.activation).toBeUndefined();
    }
    expect(parseWorkerResult(validResult({ status: "completed", activation: undefined }), REQUEST))
      .toBeUndefined();
    expect(parsed(validResult({ status: "completed" })).activation).toEqual({
      roleId: "role-a", provider: "provider-a", model: "model-a", promptDigest: DIGEST,
    });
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
    ["protocol version", validResult({ protocolVersion: 2 })],
    ["unknown status", validResult({ status: "done" })],
    ["bad output", validResult({ output: 1 })],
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
      { ...validResult({ protocolVersion: 2 }), usage: undefined },
      {
        usage: { get: throwingGetter("usage"), enumerable: true },
        activation: { get: throwingGetter("activation"), enumerable: true },
        runtime: { get: throwingGetter("runtime"), enumerable: true },
      },
    );
    expect(parseWorkerResult(envelopeFail, REQUEST)).toBeUndefined();

    const usageFail = Object.defineProperties(
      { ...validResult({ usage: { ...validUsage(), inputTokens: -1 } }), activation: undefined },
      {
        activation: { get: throwingGetter("activation"), enumerable: true },
        runtime: { get: throwingGetter("runtime"), enumerable: true },
      },
    );
    expect(parseWorkerResult(usageFail, REQUEST)).toBeUndefined();

    const activationFail = Object.defineProperties(
      { ...validResult({ activation: { ...validActivation(), provider: "other" } }), runtime: undefined },
      { runtime: { get: throwingGetter("runtime"), enumerable: true } },
    );
    expect(parseWorkerResult(activationFail, REQUEST)).toBeUndefined();

    const completedFail = Object.defineProperties(
      { ...validResult({ status: "completed", activation: undefined }), runtime: undefined },
      { runtime: { get: throwingGetter("runtime"), enumerable: true } },
    );
    expect(parseWorkerResult(completedFail, REQUEST)).toBeUndefined();
  });

  it("allows runtime and activation to be independently omitted on a non-completed status", () => {
    const withoutRuntime = parsed(validResult({ runtime: undefined }));
    expect(withoutRuntime.runtime).toBeUndefined();
    const withoutActivation = parsed(validResult({ status: "invalid", activation: undefined }));
    expect(withoutActivation.activation).toBeUndefined();
    expect(withoutActivation.runtime).toEqual({ dshVersion: "0.2.1", roleboxVersion: "2.6.0" });
  });
});
