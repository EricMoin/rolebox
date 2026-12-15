import type {
  BenchmarkPresetActivation,
  BenchmarkTurnOutput,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "./types.ts";
import { parseBenchmarkObservations } from "./observations.ts";
import { BENCHMARK_PRESET_ID_PATTERN } from "./preset.ts";

const workerStatuses = new Set(["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]);
const stopReasons = new Set(["turns_complete", "stop_when", "turn_failed", "not_started"]);
const MAX_TURN_OUTPUT = 1_048_576;
const MAX_TOTAL_TURNS = 7 * 1_048_576;
const MAX_OUTPUT = 4_194_304;
const MAX_DIAGNOSTIC = 65_536;

export interface ParsedWorkerEnvelope {
  readonly status: BenchmarkWorkerResult["status"];
  readonly output: string;
  readonly turns: BenchmarkTurnOutput[];
  readonly stopReason: BenchmarkWorkerResult["stopReason"];
  readonly durationMs: number;
  readonly terminationConfirmed: boolean;
  readonly diagnostic: string | undefined;
}

export interface ParsedWorkerUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly costUsd: number | null;
  readonly source: "host" | "unavailable";
}

export type ActivationReading =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly activation: NonNullable<BenchmarkWorkerResult["activation"]> }
  | undefined;

export type PresetActivationReading =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly activation: BenchmarkPresetActivation }
  | undefined;

export type RuntimeReading =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly runtime: NonNullable<BenchmarkWorkerResult["runtime"]> }
  | undefined;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validCount(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function parseTurns(value: unknown, status: BenchmarkWorkerResult["status"]): BenchmarkTurnOutput[] | undefined {
  if (value === undefined) return status === "completed" ? undefined : [];
  if (!Array.isArray(value) || value.length > 20) return undefined;
  const turns: BenchmarkTurnOutput[] = [];
  let total = 0;
  for (const [index, item] of value.entries()) {
    if (!isObject(item)) return undefined;
    if (item.index !== index || typeof item.output !== "string" || typeof item.chars !== "number"
      || !Number.isSafeInteger(item.chars) || item.chars < 0 || typeof item.truncated !== "boolean") return undefined;
    if (item.output.length > MAX_TURN_OUTPUT || item.chars !== item.output.length) return undefined;
    total += item.output.length;
    if (total > MAX_TOTAL_TURNS) return undefined;
    turns.push({ index, output: item.output, chars: item.chars, truncated: item.truncated });
  }
  return turns;
}

export function parseWorkerEnvelope(value: unknown): ParsedWorkerEnvelope | undefined {
  if (!isObject(value) || value.protocolVersion !== 2 || typeof value.status !== "string"
    || !workerStatuses.has(value.status) || typeof value.output !== "string" || value.output.length > MAX_OUTPUT
    || typeof value.stopReason !== "string" || !stopReasons.has(value.stopReason)
    || typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) || value.durationMs < 0
    || typeof value.terminationConfirmed !== "boolean"
    || (value.diagnostic !== undefined && (typeof value.diagnostic !== "string" || value.diagnostic.length > MAX_DIAGNOSTIC))) return;
  const status = value.status as BenchmarkWorkerResult["status"];
  const turns = parseTurns(value.turns, status);
  if (!turns) return undefined;
  if (turns.length > 0 && value.output !== turns.at(-1)!.output) return undefined;
  if (turns.length === 0 && value.output !== "") return undefined;
  if (status === "completed" && (turns.length === 0 || value.stopReason === "turn_failed" || value.stopReason === "not_started")) return undefined;
  if (status !== "completed" && value.stopReason === "turns_complete") return undefined;
  return {
    status,
    output: value.output as string,
    turns,
    stopReason: value.stopReason as BenchmarkWorkerResult["stopReason"],
    durationMs: value.durationMs as number,
    terminationConfirmed: value.terminationConfirmed as boolean,
    diagnostic: value.diagnostic as string | undefined,
  };
}

export function parseWorkerUsage(value: unknown): ParsedWorkerUsage | undefined {
  if (!isObject(value) || !validCount(value.inputTokens) || !validCount(value.outputTokens) ||
    (value.costUsd !== null && (typeof value.costUsd !== "number" || !Number.isFinite(value.costUsd) || value.costUsd < 0)) ||
    (value.source !== "host" && value.source !== "unavailable")) return;
  const usage = value;
  if (usage.source === "unavailable" &&
    (usage.inputTokens !== null || usage.outputTokens !== null || usage.costUsd !== null)) return;
  return {
    inputTokens: usage.inputTokens as number | null,
    outputTokens: usage.outputTokens as number | null,
    costUsd: usage.costUsd as number | null,
    source: usage.source as "host" | "unavailable",
  };
}

export function parseWorkerActivation(
  value: unknown,
  request: BenchmarkWorkerRequest,
): ActivationReading {
  if (value === undefined) return { kind: "absent" };
  if (!isObject(value) || value.roleId !== request.roleId ||
    value.provider !== request.provider || value.model !== request.model ||
    typeof value.roleId !== "string" || value.roleId.length > 128 || !value.roleId ||
    typeof value.provider !== "string" || value.provider.length > 4_096 || !value.provider ||
    typeof value.model !== "string" || value.model.length > 4_096 || !value.model ||
    typeof value.promptDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.promptDigest)) return;
  const activation = value;
  return {
    kind: "present",
    activation: {
      roleId: request.roleId,
      provider: request.provider,
      model: request.model,
      promptDigest: (activation as Record<string, string>).promptDigest,
    },
  };
}

/**
 * Validate preset composition evidence. A result that omits it although a
 * preset was requested is retained and left to grading, which reports an
 * unscored trial with a precise error; a malformed envelope is a protocol
 * failure.
 */
export function parseWorkerPresetActivation(value: unknown): PresetActivationReading {
  if (value === undefined) return { kind: "absent" };
  if (!isObject(value)) return;
  if (typeof value.id !== "string" || !BENCHMARK_PRESET_ID_PATTERN.test(value.id)) return;
  if (value.source !== "suite" && value.source !== "installed") return;
  if (typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)) return;
  if (typeof value.modulesDigest !== "string" || !/^[a-f0-9]{64}$/.test(value.modulesDigest)) return;
  if (typeof value.moduleCount !== "number" || !Number.isSafeInteger(value.moduleCount) || value.moduleCount < 0) return;
  if (typeof value.promptVerified !== "boolean") return;
  return {
    kind: "present",
    activation: {
      id: value.id,
      source: value.source,
      digest: value.digest,
      modulesDigest: value.modulesDigest,
      moduleCount: value.moduleCount,
      promptVerified: value.promptVerified,
    },
  };
}

export function parseWorkerRuntime(value: unknown): RuntimeReading {
  if (value === undefined) return { kind: "absent" };
  if (!isObject(value) || typeof value.dshVersion !== "string" ||
    !value.dshVersion || value.dshVersion.length > 128 || typeof value.roleboxVersion !== "string" ||
    !value.roleboxVersion || value.roleboxVersion.length > 128) return;
  const runtime = value;
  return {
    kind: "present",
    runtime: {
      dshVersion: (runtime as Record<string, string>).dshVersion,
      roleboxVersion: (runtime as Record<string, string>).roleboxVersion,
    },
  };
}

export function parseWorkerResult(
  value: unknown,
  request: BenchmarkWorkerRequest,
): BenchmarkWorkerResult | undefined {
  const envelope = parseWorkerEnvelope(value);
  if (!envelope) return undefined;
  const record = value as Record<string, unknown>;
  const usage = parseWorkerUsage(record.usage);
  if (!usage) return undefined;
  const activation = parseWorkerActivation(record.activation, request);
  if (activation === undefined) return undefined;
  if (envelope.status === "completed" && activation.kind === "absent") return undefined;
  const presetActivation = parseWorkerPresetActivation(record.presetActivation);
  if (presetActivation === undefined) return undefined;
  const runtime = parseWorkerRuntime(record.runtime);
  if (runtime === undefined) return undefined;
  let observations: BenchmarkWorkerResult["observations"];
  if (record.observations !== undefined) {
    observations = parseBenchmarkObservations(record.observations);
    if (!observations) return undefined;
  }
  return {
    protocolVersion: 2,
    status: envelope.status,
    output: envelope.output,
    turns: envelope.turns,
    stopReason: envelope.stopReason,
    durationMs: envelope.durationMs,
    terminationConfirmed: envelope.terminationConfirmed,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      source: usage.source as "host" | "unavailable",
    },
    ...(activation.kind === "present" ? { activation: activation.activation } : {}),
    ...(presetActivation.kind === "present" ? { presetActivation: presetActivation.activation } : {}),
    ...(runtime.kind === "present" ? { runtime: runtime.runtime } : {}),
    ...(observations ? { observations } : {}),
    ...(envelope.diagnostic === undefined ? {} : { diagnostic: envelope.diagnostic }),
  };
}
