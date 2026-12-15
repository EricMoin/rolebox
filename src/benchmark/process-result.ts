import type {
  BenchmarkFinalReply,
  BenchmarkInteractionAnswer,
  BenchmarkInteractionAsk,
  BenchmarkInteractionEvidence,
  BenchmarkPresetActivation,
  BenchmarkTurnOutput,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "./types.ts";
import { parseBenchmarkObservations } from "./observations.ts";
import { BENCHMARK_PRESET_ID_PATTERN } from "./preset.ts";
import { parseJudgePresetActivation, parseRoleActivation } from "./judge.ts";
import { parseBenchmarkUsage } from "./usage.ts";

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
  readonly coverage?: import("./types.ts").BenchmarkUsageCoverage;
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

export type InteractionReading =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly evidence: BenchmarkInteractionEvidence }
  | undefined;

const asyncWakeSources = new Set(["rolebox", "subagent-settled", "agent-message", "team-message"]);

/**
 * Validate the optional post-episode final reply. `undefined` is a protocol
 * failure (the whole worker result is rejected); `absent` means the worker
 * reported none. Only a completed episode with driven turns may carry one.
 */
export function parseWorkerFinalReply(
  value: unknown,
  status: BenchmarkWorkerResult["status"],
  turns: readonly BenchmarkTurnOutput[],
): { readonly kind: "absent" } | { readonly kind: "present"; readonly reply: BenchmarkFinalReply } | undefined {
  if (value === undefined) return { kind: "absent" };
  if (!isObject(value)) return undefined;
  if (status !== "completed" || turns.length === 0) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 5 || !["output", "chars", "truncated", "source", "turn"].every((key) => Object.hasOwn(value, key))) {
    return undefined;
  }
  if (typeof value.output !== "string" || value.output.length === 0 || value.output.length > MAX_TURN_OUTPUT) return undefined;
  if (typeof value.chars !== "number" || !Number.isSafeInteger(value.chars) || value.chars !== value.output.length) return undefined;
  if (typeof value.truncated !== "boolean") return undefined;
  if (typeof value.source !== "string" || !asyncWakeSources.has(value.source)) return undefined;
  if (typeof value.turn !== "number" || !Number.isSafeInteger(value.turn) || value.turn < 0) return undefined;
  return {
    kind: "present",
    reply: {
      output: value.output,
      chars: value.chars,
      truncated: value.truncated,
      source: value.source as BenchmarkFinalReply["source"],
      turn: value.turn,
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  return parseBenchmarkUsage(value);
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

const interactionResponders = new Set(["script", "simulator"]);
const interactionOutcomes = new Set([
  "answered", "aborted", "timed_out", "cancelled", "unmatched", "invalid", "infra_error",
]);
const MAX_INTERACTION_ASKS = 64;
const MAX_INTERACTION_QUESTIONS = 16;
const MAX_INTERACTION_LABELS = 8;
const MAX_INTERACTION_LABEL = 200;
const MAX_INTERACTION_TEXT = 500;
const MAX_INTERACTION_CUSTOM = 4_096;
const MAX_INTERACTION_DIAGNOSTIC = 4_096;
const MAX_RULE_ID = 100;

function isBoundedString(value: unknown, maximum: number, minimum = 0): value is string {
  return typeof value === "string" && value.length >= minimum && value.length <= maximum;
}

function parseInteractionAnswer(value: unknown, questionId: string): BenchmarkInteractionAnswer | undefined {
  if (!isObject(value) || value.id !== questionId) return undefined;
  if (!Array.isArray(value.selected) || value.selected.length > MAX_INTERACTION_LABELS) return undefined;
  const selected: string[] = [];
  for (const label of value.selected) {
    if (!isBoundedString(label, MAX_INTERACTION_LABEL, 1)) return undefined;
    selected.push(label);
  }
  if (new Set(selected).size !== selected.length) return undefined;
  if (value.custom !== undefined && !isBoundedString(value.custom, MAX_INTERACTION_CUSTOM)) return undefined;
  return {
    id: questionId,
    selected,
    ...(typeof value.custom === "string" ? { custom: value.custom } : {}),
  };
}

function parseInteractionQuestion(value: unknown): BenchmarkInteractionAsk["questions"][number] | undefined {
  if (!isObject(value)) return undefined;
  if (!isBoundedString(value.id, MAX_INTERACTION_LABEL, 1)) return undefined;
  if (value.header !== null && !isBoundedString(value.header, MAX_INTERACTION_LABEL)) return undefined;
  if (!isBoundedString(value.question, MAX_INTERACTION_TEXT)) return undefined;
  if (typeof value.multiSelect !== "boolean" || typeof value.truncated !== "boolean") return undefined;
  if (!Array.isArray(value.options) || value.options.length > MAX_INTERACTION_LABELS) return undefined;
  if (!value.options.every((label: unknown) => isBoundedString(label, MAX_INTERACTION_LABEL))) return undefined;
  return {
    id: value.id,
    header: value.header,
    question: value.question,
    multiSelect: value.multiSelect,
    options: [...value.options] as string[],
    truncated: value.truncated,
  };
}

function parseInteractionAsk(
  value: unknown,
  responder: BenchmarkInteractionEvidence["responder"],
  sequence: number,
  simulator: BenchmarkWorkerRequest["interaction"],
): BenchmarkInteractionAsk | undefined {
  if (!isObject(value)) return undefined;
  if (value.sequence !== sequence) return undefined;
  if (value.responder !== responder) return undefined;
  if (typeof value.outcome !== "string" || !interactionOutcomes.has(value.outcome)) return undefined;
  if (typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs) || value.durationMs < 0) return undefined;
  if (value.diagnostic !== undefined && !isBoundedString(value.diagnostic, MAX_INTERACTION_DIAGNOSTIC)) return undefined;
  if (!Array.isArray(value.questionIds) || value.questionIds.length === 0 || value.questionIds.length > MAX_INTERACTION_QUESTIONS) return undefined;
  if (!value.questionIds.every((id: unknown) => isBoundedString(id, MAX_INTERACTION_LABEL, 1))) return undefined;
  const questionIds = value.questionIds as string[];
  if (new Set(questionIds).size !== questionIds.length) return undefined;
  if (!Array.isArray(value.questions) || value.questions.length > MAX_INTERACTION_QUESTIONS) return undefined;
  const questions = value.questions.map(parseInteractionQuestion);
  if (questions.some((question) => question === undefined)) return undefined;
  const boundedQuestions = questions as BenchmarkInteractionAsk["questions"];
  if (boundedQuestions.length !== questionIds.length
    || boundedQuestions.some((question, index) => question.id !== questionIds[index])) return undefined;
  if (!Array.isArray(value.ruleIds) || value.ruleIds.length > MAX_INTERACTION_QUESTIONS) return undefined;
  const ruleIds: Array<string | null> = [];
  for (const ruleId of value.ruleIds) {
    if (ruleId !== null && !isBoundedString(ruleId, MAX_RULE_ID, 1)) return undefined;
    ruleIds.push(ruleId);
  }
  if (responder === "script") {
    if (ruleIds.length !== questionIds.length) return undefined;
  } else if (ruleIds.length !== 0) return undefined;
  let answers: BenchmarkInteractionAnswer[] | null = null;
  if (value.outcome === "answered") {
    if (!Array.isArray(value.answers) || value.answers.length !== questionIds.length) return undefined;
    const parsed = value.answers.map((answer: unknown, index: number) => parseInteractionAnswer(answer, questionIds[index]!));
    if (parsed.some((answer) => answer === undefined)) return undefined;
    answers = parsed as BenchmarkInteractionAnswer[];
  } else if (value.answers !== null) return undefined;
  let simulatorDetail: BenchmarkInteractionAsk["simulator"];
  if (value.simulator !== undefined) {
    if (responder !== "simulator" || simulator?.simulator === undefined) return undefined;
    if (!isObject(value.simulator)) return undefined;
    const detail = value.simulator;
    const roleId = detail.roleId === null
      ? null
      : isBoundedString(detail.roleId, 128, 1) ? detail.roleId : undefined;
    if (roleId === undefined) return undefined;
    const presetId = detail.presetId === null
      ? null
      : isBoundedString(detail.presetId, 128, 1) ? detail.presetId : undefined;
    if (presetId === undefined) return undefined;
    if (roleId !== (simulator.simulator.roleId ?? null)) return undefined;
    if (presetId !== (simulator.simulator.preset?.id ?? null)) return undefined;
    if (typeof detail.roleVerified !== "boolean" || typeof detail.presetVerified !== "boolean") return undefined;
    if (typeof detail.inputTruncated !== "boolean" || typeof detail.terminationConfirmed !== "boolean") return undefined;
    if (detail.roleVerified && roleId === null) return undefined;
    if (detail.presetVerified && presetId === null) return undefined;
    const usage = detail.usage === undefined ? undefined : parseWorkerUsage(detail.usage);
    if (detail.usage !== undefined && usage === undefined) return undefined;
    const activation = detail.activation === undefined ? undefined : parseRoleActivation(detail.activation);
    if (detail.activation !== undefined && activation === undefined) return undefined;
    if (detail.roleVerified && (activation === undefined || activation.roleId !== roleId)) return undefined;
    const presetActivation = detail.presetActivation === undefined
      ? undefined : parseJudgePresetActivation(detail.presetActivation);
    if (detail.presetActivation !== undefined && presetActivation === undefined) return undefined;
    if (detail.presetVerified) {
      const configured = simulator.simulator.preset;
      if (!configured || !presetActivation
        || presetActivation.id !== configured.id
        || presetActivation.digest !== configured.digest) return undefined;
    }
    simulatorDetail = {
      roleId,
      presetId,
      roleVerified: detail.roleVerified,
      presetVerified: detail.presetVerified,
      inputTruncated: detail.inputTruncated,
      terminationConfirmed: detail.terminationConfirmed,
      ...(usage ? { usage } : {}),
      ...(activation ? { activation } : {}),
      ...(presetActivation ? { presetActivation } : {}),
    };
  }
  return {
    sequence,
    questionIds,
    questions: boundedQuestions,
    ruleIds,
    responder,
    outcome: value.outcome as BenchmarkInteractionAsk["outcome"],
    answers,
    durationMs: value.durationMs,
    ...(typeof value.diagnostic === "string" ? { diagnostic: value.diagnostic } : {}),
    ...(simulatorDetail ? { simulator: simulatorDetail } : {}),
  };
}

/**
 * Strictly validate bounded ask evidence. `undefined` is a protocol failure
 * (the whole worker result is rejected); `absent` means the worker reported no
 * interaction evidence at all.
 */
export function parseWorkerInteractions(
  value: unknown,
  request: BenchmarkWorkerRequest,
  status?: BenchmarkWorkerResult["status"],
): InteractionReading {
  if (value === undefined) return { kind: "absent" };
  const interaction = request.interaction;
  if (interaction === undefined || !isObject(value)) return undefined;
  const record = value;
  if (typeof record.responder !== "string" || !interactionResponders.has(record.responder)) return undefined;
  const responder = record.responder as BenchmarkInteractionEvidence["responder"];
  if (responder !== interaction.responder) return undefined;
  if (!Array.isArray(record.asks) || record.asks.length > MAX_INTERACTION_ASKS) return undefined;
  if (typeof record.droppedAsks !== "number" || !Number.isSafeInteger(record.droppedAsks) || record.droppedAsks < 0) return undefined;
  const asks: BenchmarkInteractionAsk[] = [];
  for (const [index, ask] of record.asks.entries()) {
    const parsed = parseInteractionAsk(ask, responder, index + 1, interaction);
    if (!parsed) return undefined;
    asks.push(parsed);
  }
  if (!isObject(record.counts)) return undefined;
  const countsRecord = record.counts;
  const countKeys = ["answered", "aborted", "timedOut", "cancelled", "unmatched", "invalid", "infraError"] as const;
  if (Object.keys(countsRecord).length !== countKeys.length) return undefined;
  let total = 0;
  const counts = {} as BenchmarkInteractionEvidence["counts"];
  for (const key of countKeys) {
    const count = countsRecord[key];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return undefined;
    counts[key] = count;
    total += count;
  }
  // A detailed ask cannot appear in `asks` without its own outcome count.
  if (total !== asks.length + record.droppedAsks) return undefined;
  const counted = {
    answered: asks.filter((ask) => ask.outcome === "answered").length,
    aborted: asks.filter((ask) => ask.outcome === "aborted").length,
    timed_out: asks.filter((ask) => ask.outcome === "timed_out").length,
    cancelled: asks.filter((ask) => ask.outcome === "cancelled").length,
    unmatched: asks.filter((ask) => ask.outcome === "unmatched").length,
    invalid: asks.filter((ask) => ask.outcome === "invalid").length,
    infra_error: asks.filter((ask) => ask.outcome === "infra_error").length,
  };
  if (counted.answered > counts.answered || counted.aborted > counts.aborted
    || counted.timed_out > counts.timedOut || counted.cancelled > counts.cancelled
    || counted.unmatched > counts.unmatched || counted.invalid > counts.invalid
    || counted.infra_error > counts.infraError) return undefined;
  let fatal: BenchmarkInteractionEvidence["fatal"];
  if (record.fatal !== undefined) {
    if (!isObject(record.fatal)) return undefined;
    const fatalRecord = record.fatal;
    const fatalStatus = fatalRecord.status;
    if (fatalStatus !== "invalid" && fatalStatus !== "infra_error") return undefined;
    if (!isBoundedString(fatalRecord.diagnostic, MAX_INTERACTION_DIAGNOSTIC, 1)) return undefined;
    if (Object.keys(fatalRecord).length !== 2) return undefined;
    if (status !== undefined && status !== fatalStatus) return undefined;
    fatal = { status: fatalStatus, diagnostic: fatalRecord.diagnostic };
  }
  return {
    kind: "present",
    evidence: {
      responder,
      asks,
      droppedAsks: record.droppedAsks,
      counts,
      ...(fatal ? { fatal } : {}),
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
  const interactions = parseWorkerInteractions(record.interactions, request, envelope.status);
  if (interactions === undefined) return undefined;
  const finalReply = parseWorkerFinalReply(record.finalReply, envelope.status, envelope.turns);
  if (finalReply === undefined) return undefined;
  // A worker-written interruption reason is only meaningful on a cancelled
  // result; the runner sets the authoritative value after parsing.
  let interruptionReason: BenchmarkWorkerResult["interruptionReason"];
  if (envelope.status === "cancelled" && typeof record.interruptionReason === "string"
    && ["user_cancelled", "budget_exceeded", "budget_unknown", "run_aborted"].includes(record.interruptionReason)) {
    interruptionReason = record.interruptionReason as BenchmarkWorkerResult["interruptionReason"];
  }
  // A trial that ran a responder but serialized no evidence cannot be trusted
  // once it claims completion (the record cross-check requires it).
  if (envelope.status === "completed" && request.interaction !== undefined && interactions.kind === "absent") {
    return undefined;
  }
  let observations: BenchmarkWorkerResult["observations"];
  if (record.observations !== undefined) {
    observations = parseBenchmarkObservations(record.observations);
    if (!observations) return undefined;
  }
  // The observation section and the detailed evidence must describe the same
  // responder; a mismatch is a protocol failure, not a degraded observation.
  if (observations?.interactions !== undefined && interactions.kind === "present"
    && observations.interactions.responder !== interactions.evidence.responder) return undefined;
  return {
    protocolVersion: 2,
    status: envelope.status,
    output: envelope.output,
    turns: envelope.turns,
    stopReason: envelope.stopReason,
    durationMs: envelope.durationMs,
    terminationConfirmed: envelope.terminationConfirmed,
    ...(interruptionReason !== undefined ? { interruptionReason } : {}),
    usage: {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      source: usage.source as "host" | "unavailable",
      ...(usage.coverage !== undefined ? { coverage: usage.coverage } : {}),
    },
    ...(activation.kind === "present" ? { activation: activation.activation } : {}),
    ...(presetActivation.kind === "present" ? { presetActivation: presetActivation.activation } : {}),
    ...(runtime.kind === "present" ? { runtime: runtime.runtime } : {}),
    ...(interactions.kind === "present" ? { interactions: interactions.evidence } : {}),
    ...(finalReply.kind === "present" ? { finalReply: finalReply.reply } : {}),
    ...(observations ? { observations } : {}),
    ...(envelope.diagnostic === undefined ? {} : { diagnostic: envelope.diagnostic }),
  };
}
