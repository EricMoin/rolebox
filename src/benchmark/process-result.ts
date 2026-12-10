import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "./types.ts";

const workerStatuses = new Set(["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]);

export interface ParsedWorkerEnvelope {
  readonly status: BenchmarkWorkerResult["status"];
  readonly output: string;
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

export function parseWorkerEnvelope(value: unknown): ParsedWorkerEnvelope | undefined {
  if (!isObject(value) || value.protocolVersion !== 1 || typeof value.status !== "string" ||
    !workerStatuses.has(value.status) || typeof value.output !== "string" || value.output.length > 4_194_304 ||
    typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) || value.durationMs < 0 ||
    typeof value.terminationConfirmed !== "boolean" ||
    (value.diagnostic !== undefined && (typeof value.diagnostic !== "string" || value.diagnostic.length > 65_536))) return;
  return {
    status: value.status as BenchmarkWorkerResult["status"],
    output: value.output as string,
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
  const runtime = parseWorkerRuntime(record.runtime);
  if (runtime === undefined) return undefined;
  return {
    protocolVersion: 1,
    status: envelope.status,
    output: envelope.output,
    durationMs: envelope.durationMs,
    terminationConfirmed: envelope.terminationConfirmed,
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      source: usage.source as "host" | "unavailable",
    },
    ...(activation.kind === "present" ? { activation: activation.activation } : {}),
    ...(runtime.kind === "present" ? { runtime: runtime.runtime } : {}),
    ...(envelope.diagnostic === undefined ? {} : { diagnostic: envelope.diagnostic }),
  };
}
