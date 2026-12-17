import { z } from "zod";
import { compositeRoleDigest } from "./digest.ts";
import { benchmarkObservationsSchema } from "./observations.ts";
import type { JsonValue } from "./json-schema.ts";
import type {
  BenchmarkAssertionEvidence,
  BenchmarkBudgetDimension,
  BenchmarkCandidateSummary,
  BenchmarkCaseSummary,
  BenchmarkGrade,
  BenchmarkRunBudgetRecord,
  BenchmarkJudgeAssertionScore,
  BenchmarkJudgeScoreReason,
  BenchmarkJudgeScoreSummary,
  BenchmarkJudgeTrialScore,
  BenchmarkObservations,
  BenchmarkRunRecord,
  BenchmarkRunSummary,
  BenchmarkTrial,
  BenchmarkUsage,
  BenchmarkUsageSummary,
  BenchmarkWorkerResult,
} from "./types.ts";
import { compareBenchmarkCandidates } from "./compare.ts";

export type {
  BenchmarkCandidateSummary,
  BenchmarkCaseSummary,
  BenchmarkJudgeAssertionScore,
  BenchmarkJudgeScoreReason,
  BenchmarkJudgeScoreSummary,
  BenchmarkJudgeTrialScore,
  BenchmarkRunSummary,
  BenchmarkUsageSummary,
} from "./types.ts";
import { ROLE_SOURCE_MAX_LENGTH } from "./role-source.ts";
import { safeBenchmarkRelativePath } from "./workspace.ts";
import { BENCHMARK_PRESET_ID_PATTERN } from "./preset.ts";
import { BENCHMARK_ROLE_ID_PATTERN, isBenchmarkRoleId } from "./role-id.ts";
import { classifyUsageEntry, usageCoverageStatus, type UsageKey } from "./usage.ts";
import { benchmarkProgressEvidenceSchema } from "./progress.ts";

const recordName = z.string().min(1).max(128);
const quantity = z.number().finite().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const roleIdSchema = z.string().regex(BENCHMARK_ROLE_ID_PATTERN).refine(isBenchmarkRoleId);
// provider and model are each capped at 4,096 characters by the suite schema;
// their canonical `${provider}/${model}` route (roleRoute) can therefore reach
// 8,193 characters and must stay parseable in plan/record origin fields.
const MAX_ROLE_ROUTE_LENGTH = 4_096 + 1 + 4_096;
const roleModelRewritesSchema = z.object({
  route: z.string().min(1).max(MAX_ROLE_ROUTE_LENGTH),
  files: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
}).strict();
const roleOriginSchema = z.object({
  kind: z.literal("git"),
  // suite sources are capped at 4,096 characters in both declared and
  // canonical form, so a valid origin can never exceed this bound.
  source: z.string().min(1).max(ROLE_SOURCE_MAX_LENGTH),
  roleId: roleIdSchema,
  ref: z.string().min(1).max(200).nullable(),
  commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/),
  sourceDigest: digest,
  modelRewrites: roleModelRewritesSchema,
}).strict();
const roleRecordEntrySchema = z.object({
  id: recordName,
  digest,
  origin: roleOriginSchema.optional(),
}).strict().superRefine((entry, context) => {
  if (entry.origin !== undefined && entry.origin.roleId !== entry.id) {
    context.addIssue({ code: "custom", message: "Role origin roleId must match its role entry id" });
  }
});
const judgeRoleRecordEntrySchema = z.object({
  id: roleIdSchema,
  digest,
  origin: roleOriginSchema.optional(),
}).strict().superRefine((entry, context) => {
  if (entry.origin !== undefined && entry.origin.roleId !== entry.id) {
    context.addIssue({ code: "custom", message: "Role origin roleId must match its role entry id" });
  }
});
const presetIdSchema = z.string().regex(BENCHMARK_PRESET_ID_PATTERN);
const presetSourceSchema = z.enum(["suite", "installed"]);
const presetRefSchema = z.object({
  id: presetIdSchema,
  source: presetSourceSchema,
  digest,
}).strict();
const presetActivationSchema = z.object({
  id: presetIdSchema,
  source: presetSourceSchema,
  digest,
  modulesDigest: digest,
  moduleCount: z.number().int().nonnegative(),
  promptVerified: z.boolean(),
}).strict();
const usageCoverageSchema = z.object({
  started: z.number().int().nonnegative(),
  accounted: z.number().int().nonnegative(),
  status: z.enum(["complete", "partial", "unknown", "none"]),
}).strict();

const usageSchema = z.object({
  inputTokens: quantity.int().nullable(),
  outputTokens: quantity.int().nullable(),
  costUsd: quantity.nullable(),
  source: z.enum(["host", "unavailable"]),
  coverage: usageCoverageSchema.optional(),
}).strict().superRefine((usage, context) => {
  if (usage.coverage === undefined) return;
  const { started, accounted, status } = usage.coverage;
  if (!Number.isSafeInteger(started) || !Number.isSafeInteger(accounted) || accounted > started) {
    context.addIssue({ code: "custom", message: "Usage coverage counts are inconsistent" });
    return;
  }
  if (status !== usageCoverageStatus(started, accounted)) {
    context.addIssue({ code: "custom", message: "Usage coverage status does not match its call counts" });
    return;
  }
  if (usage.source === "unavailable" && (accounted !== 0 || (status !== "unknown" && status !== "none"))) {
    context.addIssue({ code: "custom", message: "Unavailable usage coverage is inconsistent" });
  }
  if (usage.source === "host" && (accounted < 1 || (status !== "complete" && status !== "partial"))) {
    context.addIssue({ code: "custom", message: "Host usage coverage is inconsistent" });
  }
});
const safePath = z.string().max(4096).refine(safeBenchmarkRelativePath);

const targetIdentitySchema = z.object({
  roleId: roleIdSchema,
  displayName: z.string().min(1).max(200).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value)).optional(),
  roleDigest: digest,
  preset: presetRefSchema.optional(),
}).strict();

const judgeWorkspaceSchema = z.object({
  budgetChars: z.number().int().min(1_024).max(65_536),
  includePaths: z.array(safePath).max(64),
  includedPaths: z.array(safePath).max(64),
  missingPaths: z.array(safePath).max(64),
  includedCount: z.number().int().nonnegative(),
  omittedCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  redacted: z.boolean(),
}).strict();

const interactionResponderSchema = z.enum(["script", "simulator"]);
const interactionAskSchema = z.object({
  sequence: z.number().int().min(1),
  questionIds: z.array(z.string().min(1).max(200)).min(1).max(16),
  questions: z.array(z.object({
    id: z.string().min(1).max(200),
    header: z.string().max(200).nullable(),
    question: z.string().max(500),
    multiSelect: z.boolean(),
    options: z.array(z.string().max(200)).max(8),
    truncated: z.boolean(),
  }).strict()).max(16),
  ruleIds: z.array(z.string().min(1).max(100).nullable()).max(16),
  responder: interactionResponderSchema,
  outcome: z.enum(["answered", "aborted", "timed_out", "cancelled", "unmatched", "invalid", "infra_error"]),
  answers: z.array(z.object({
    id: z.string().min(1).max(200),
    selected: z.array(z.string().min(1).max(200)).max(8),
    custom: z.string().max(4_096).optional(),
  }).strict()).max(16).nullable(),
  durationMs: quantity,
  diagnostic: z.string().max(4_096).optional(),
  simulator: z.object({
    roleId: roleIdSchema.nullable(),
    presetId: presetIdSchema.nullable(),
    roleVerified: z.boolean(),
    presetVerified: z.boolean(),
    inputTruncated: z.boolean(),
    usage: usageSchema.optional(),
    activation: z.object({
      roleId: roleIdSchema,
      provider: z.string().min(1).max(4_096),
      model: z.string().min(1).max(4_096),
      promptDigest: digest,
    }).strict().optional(),
    presetActivation: presetActivationSchema.optional(),
    terminationConfirmed: z.boolean(),
  }).strict().optional(),
}).strict();

const interactionEvidenceSchema = z.object({
  responder: interactionResponderSchema,
  asks: z.array(interactionAskSchema).max(64),
  droppedAsks: z.number().int().nonnegative(),
  counts: z.object({
    answered: quantity.int(), aborted: quantity.int(), timedOut: quantity.int(), cancelled: quantity.int(),
    unmatched: quantity.int(), invalid: quantity.int(), infraError: quantity.int(),
  }).strict(),
  fatal: z.object({
    status: z.enum(["invalid", "infra_error"]),
    diagnostic: z.string().min(1).max(4_096),
  }).strict().optional(),
}).strict();

const interactionRecordSchema = z.object({
  responder: interactionResponderSchema,
  scriptDigest: digest.nullable(),
  simulator: z.object({
    provider: z.string().min(1).max(4_096),
    model: z.string().min(1).max(4_096),
    timeoutMs: z.number().int().min(1_000).max(600_000),
    role: judgeRoleRecordEntrySchema.nullable(),
    preset: presetRefSchema.nullable(),
  }).strict().nullable(),
}).strict();

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() => z.union([
  z.string(), z.number().finite(), z.boolean(), z.null(),
  z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema),
]));

const boundedJson = (limit: number) => jsonValueSchema.refine(
  (value) => {
    try { return JSON.stringify(value).length <= limit; }
    catch { return false; }
  },
  `JSON evidence exceeds ${limit} bytes`,
);

const judgeEvidenceSchema = z.object({
  verdict: z.enum(["pass", "fail"]),
  score: z.number().min(0).max(1),
  reason: z.string().min(1).max(4_000),
  evidence: z.array(z.string().max(500)).max(8),
  usage: usageSchema.optional(),
  outputDigest: digest,
  inputTruncated: z.boolean(),
  activation: z.object({
    roleId: roleIdSchema,
    roleDigest: digest,
    provider: z.string().min(1).max(4_096),
    model: z.string().min(1).max(4_096),
    promptDigest: digest,
  }).strict().optional(),
  preset: presetActivationSchema.optional(),
  target: targetIdentitySchema.optional(),
  workspace: judgeWorkspaceSchema.optional(),
}).strict();

const assertionResultSchema = z.object({
  kind: z.enum([
    "equals", "contains", "regex", "json_schema", "observed", "llm_judge",
    "file_exists", "file_equals", "file_contains", "command",
  ]),
  passed: z.boolean(),
  skipped: z.boolean().optional(),
  path: safePath.optional(),
  detail: z.string().max(4_096).optional(),
  command: z.object({
    status: z.enum(["completed", "timeout", "error", "cancelled"]),
    exitCode: z.number().int().min(0).max(255).nullable(),
    stdout: z.string().max(16_384),
    stderr: z.string().max(16_384),
    durationMs: quantity,
    terminationConfirmed: z.boolean(),
    truncated: z.boolean(),
  }).strict().optional(),
  observed: z.object({
    selector: z.string().min(1).max(200),
    actual: boundedJson(4_096),
    truncated: z.boolean(),
  }).strict().optional(),
  judge: judgeEvidenceSchema.optional(),
}).strict();

const workspaceCaptureSchema = z.object({
  completeness: z.enum(["complete", "partial"]),
  trialStatus: z.enum(["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  omittedFiles: z.number().int().nonnegative().nullable(),
  omittedBytes: z.number().int().nonnegative().nullable(),
  reason: z.enum(["bounds", "unreadable", "unsafe_entry", "symlink", "secret_redacted", "trial_incomplete"]).optional(),
  omittedPaths: z.array(safePath).max(64)
    .refine((paths) => new Set(paths).size === paths.length, "omittedPaths must be unique").optional(),
}).strict();

const workspaceSchema = z.object({
  fixtureDigest: digest, resultDigest: digest, artifactDirectory: safePath,
  changes: z.array(z.object({
    path: safePath, kind: z.enum(["added", "modified", "deleted"]),
    beforeDigest: digest.nullable(), afterDigest: digest.nullable(),
    beforeText: z.string().max(16_384).nullable(), afterText: z.string().max(16_384).nullable(),
    beforeExecutable: z.boolean().nullable(), afterExecutable: z.boolean().nullable(), contentOmitted: z.boolean(),
  }).strict()).max(2_000),
  capture: workspaceCaptureSchema.optional(),
}).strict();

const turnSchema = z.object({
  index: z.number().int().min(0).max(19),
  output: z.string().max(1_048_576),
  chars: z.number().int().nonnegative(),
  truncated: z.boolean(),
}).strict();

const finalReplySchema = z.object({
  output: z.string().min(1).max(1_048_576),
  chars: z.number().int().nonnegative(),
  truncated: z.boolean(),
  source: z.enum(["rolebox", "subagent-settled", "agent-message", "team-message"]),
  turn: z.number().int().min(0),
}).strict();

const resultSchema = z.object({
  protocolVersion: z.literal(2),
  status: z.enum(["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]),
  output: z.string().max(4_194_304),
  turns: z.array(turnSchema).max(20),
  finalReply: finalReplySchema.optional(),
  stopReason: z.enum(["turns_complete", "stop_when", "turn_failed", "not_started"]),
  activation: z.object({
    roleId: recordName,
    provider: z.string().min(1).max(4_096),
    model: z.string().min(1).max(4_096),
    promptDigest: digest,
  }).strict().optional(),
  presetActivation: presetActivationSchema.optional(),
  runtime: z.object({ dshVersion: recordName, roleboxVersion: recordName }).strict().optional(),
  usage: usageSchema,
  observations: benchmarkObservationsSchema.optional(),
  interactions: interactionEvidenceSchema.optional(),
  interruptionReason: z.enum(["user_cancelled", "budget_exceeded", "budget_unknown", "run_aborted"]).optional(),
  progress: benchmarkProgressEvidenceSchema.optional(),
  durationMs: quantity,
  terminationConfirmed: z.boolean(),
  diagnostic: z.string().max(65_536).optional(),
}).strict();

const gradeSchema = z.object({
  verdict: z.enum(["pass", "fail", "unscored"]),
  assertions: z.array(assertionResultSchema).max(64),
  error: z.string().min(1).max(4_096).optional(),
  terminationConfirmed: z.boolean().optional(),
}).strict();

const candidateIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const scheduleRecordSchema = z.object({
  mode: z.enum(["interleaved", "sequential", "random"]),
  seed: z.number().int().min(0).max(4_294_967_295).optional(),
  trialCount: z.number().int().min(1).max(20_000),
}).strict();
const candidateRecordSchema = z.object({
  id: candidateIdSchema,
  primaryRoleId: recordName,
  provider: z.string().min(1).max(4_096),
  model: z.string().min(1).max(4_096),
  roles: z.array(roleRecordEntrySchema).min(1).max(17),
  roleDigest: digest,
  targetPreset: presetRefSchema.optional(),
}).strict();

const budgetLimitsSchema = z.object({
  wallMs: z.number().int().min(100).max(2_147_483_647).optional(),
  inputTokens: z.number().int().min(1).max(1_000_000_000_000).optional(),
  outputTokens: z.number().int().min(1).max(1_000_000_000_000).optional(),
  costUsd: z.number().finite().positive().max(1_000_000_000).optional(),
}).strict().refine((value) => Object.keys(value).length > 0, "run.budget requires at least one limit");

const usageTotalsSchema = z.object({
  inputTokens: z.number().int().nonnegative().nullable(),
  outputTokens: z.number().int().nonnegative().nullable(),
  costUsd: z.number().finite().nonnegative().nullable(),
}).strict();

const dimensionCoverageSchema = z.object({
  status: z.enum(["complete", "partial", "unknown"]),
  knownEntries: z.number().int().nonnegative(),
  completeEntries: z.number().int().nonnegative(),
  partialEntries: z.number().int().nonnegative(),
  unknownEntries: z.number().int().nonnegative(),
}).strict();

const budgetRecordSchema = z.object({
  limits: budgetLimitsSchema,
  status: z.enum(["within", "exceeded", "unknown"]),
  trigger: z.object({
    dimension: z.enum(["wallMs", "inputTokens", "outputTokens", "costUsd"]),
    reason: z.enum(["limit_reached", "usage_unknown"]),
    trialId: recordName.optional(),
  }).strict().optional(),
  elapsedMs: z.number().int().nonnegative(),
  observed: z.object({
    target: usageTotalsSchema,
    judge: usageTotalsSchema,
    simulator: usageTotalsSchema,
    total: usageTotalsSchema,
  }).strict(),
  coverage: z.object({
    inputTokens: dimensionCoverageSchema,
    outputTokens: dimensionCoverageSchema,
    costUsd: dimensionCoverageSchema,
  }).strict(),
  trials: z.object({
    planned: z.number().int().min(1).max(20_000),
    recorded: z.number().int().min(0).max(20_000),
    started: z.number().int().min(0).max(20_000),
    unstarted: z.number().int().min(0).max(20_000),
    cancelled: z.number().int().min(0).max(20_000),
    reused: z.number().int().min(0).max(20_000).optional(),
  }).strict(),
}).strict();

const runSchema = z.object({
  schemaVersion: z.literal(2),
  id: recordName,
  suiteId: recordName,
  suiteDigest: digest,
  primaryRoleId: recordName.optional(),
  roles: z.array(roleRecordEntrySchema).min(1).max(136),
  roleDigest: digest,
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
  status: z.enum(["running", "completed", "incomplete"]),
  isolation: z.literal("trusted-process"),
  plannedTrials: z.number().int().min(1).max(20_000),
  caseIds: z.array(recordName).min(1).max(1_000),
  repetitions: z.number().int().min(1).max(20),
  targetPreset: presetRefSchema.optional(),
  candidates: z.array(candidateRecordSchema).min(1).max(8).optional(),
  schedule: scheduleRecordSchema.optional(),
  caseJudgeAssertions: z.record(recordName, z.number().int().min(1).max(4)).optional(),
  judge: z.object({
    provider: z.string().min(1).max(4_096),
    model: z.string().min(1).max(4_096),
    timeoutMs: z.number().int().min(1_000).max(600_000),
    role: roleIdSchema.nullable().optional(),
    roles: z.array(judgeRoleRecordEntrySchema).min(1).max(16).optional(),
    preset: presetIdSchema.nullable().optional(),
    presets: z.array(presetRefSchema).min(1).max(16).optional(),
  }).strict().optional(),
  gradersDigest: digest.optional(),
  interaction: interactionRecordSchema.optional(),
  budget: budgetRecordSchema.optional(),
  trials: z.array(z.object({
    id: recordName,
    candidateId: candidateIdSchema.optional(),
    caseId: recordName,
    repetition: z.number().int().nonnegative(),
    result: resultSchema,
    grade: gradeSchema,
    workspace: workspaceSchema.optional(),
  }).strict()).max(20_000),
}).strict();

type ParsedBenchmarkRun = z.infer<typeof runSchema>;
type ParsedBenchmarkTrial = ParsedBenchmarkRun["trials"][number];

interface TrialScope {
  primaryRoleId: string;
  roles: Array<{ id: string; digest: string }>;
  targetPreset?: { id: string; source: "suite" | "installed"; digest: string };
}

function trialScope(run: ParsedBenchmarkRun, trial: ParsedBenchmarkTrial): TrialScope {
  if (run.candidates !== undefined) {
    if (trial.candidateId === undefined) throw new Error("Benchmark matrix trials require a candidate id");
    const candidate = run.candidates.find((item) => item.id === trial.candidateId);
    if (!candidate) throw new Error("Benchmark trial names an unknown candidate");
    return {
      primaryRoleId: candidate.primaryRoleId,
      roles: candidate.roles,
      ...(candidate.targetPreset ? { targetPreset: candidate.targetPreset } : {}),
    };
  }
  if (trial.candidateId !== undefined) throw new Error("Benchmark trial must not name a candidate without candidates");
  if (run.primaryRoleId === undefined) throw new Error("Benchmark result requires a primary role");
  return {
    primaryRoleId: run.primaryRoleId,
    roles: run.roles,
    ...(run.targetPreset ? { targetPreset: run.targetPreset } : {}),
  };
}

function validateRunPlan(run: ParsedBenchmarkRun): void {
  const caseIds = new Set(run.caseIds);
  const matrix = run.candidates !== undefined;
  if (matrix) {
    if (run.primaryRoleId !== undefined) {
      throw new Error("Benchmark result must not combine candidates with a primary role");
    }
    if (run.targetPreset !== undefined) {
      throw new Error("Benchmark result candidates must not declare a target preset");
    }
  } else {
    if (run.primaryRoleId === undefined) throw new Error("Benchmark result requires a primary role");
    if (run.schedule !== undefined) throw new Error("Benchmark result schedule requires candidates");
  }
  if (caseIds.size !== run.caseIds.length
    || run.plannedTrials !== run.caseIds.length * run.repetitions * (run.candidates?.length ?? 1)) {
    throw new Error("Benchmark result has an inconsistent trial plan");
  }
  if (run.candidates !== undefined) {
    const candidateIds = run.candidates.map((candidate) => candidate.id);
    if (new Set(candidateIds).size !== candidateIds.length) {
      throw new Error("Benchmark result candidate ids must be unique");
    }
    if (candidateIds.some((id, index) => index > 0 && candidateIds[index - 1]! > id)) {
      throw new Error("Benchmark result candidates must be sorted by id");
    }
    const union = new Map<string, string>();
    for (const candidate of run.candidates) {
      const candidateRoleIds = candidate.roles.map((role) => role.id);
      if (new Set(candidateRoleIds).size !== candidateRoleIds.length) {
        throw new Error("Benchmark result candidate roles must be unique");
      }
      if (candidateRoleIds.some((id, index) => index > 0 && candidateRoleIds[index - 1]! > id)) {
        throw new Error("Benchmark result candidate roles must be sorted by id");
      }
      if (compositeRoleDigest(candidate.roles) !== candidate.roleDigest) {
        throw new Error("Benchmark result candidate role digest does not match its roles");
      }
      if (!candidateRoleIds.includes(candidate.primaryRoleId)) {
        throw new Error("Benchmark result candidate primary role is not part of its roles");
      }
      for (const role of candidate.roles) {
        const existing = union.get(role.id);
        if (existing !== undefined && existing !== role.digest) {
          throw new Error("Benchmark result candidate role digests disagree");
        }
        union.set(role.id, role.digest);
      }
    }
    const unionRoles = [...union.entries()]
      .map(([id, roleDigest]) => ({ id, digest: roleDigest }))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    if (unionRoles.length !== run.roles.length
      || unionRoles.some((role, index) => role.id !== run.roles[index]!.id || role.digest !== run.roles[index]!.digest)) {
      throw new Error("Benchmark result roles do not match its candidates");
    }
    if (run.schedule === undefined) throw new Error("Benchmark result candidates require a schedule");
    if (run.schedule.mode === "random" && run.schedule.seed === undefined) {
      throw new Error("Benchmark result random schedule requires a seed");
    }
    if (run.schedule.mode !== "random" && run.schedule.seed !== undefined) {
      throw new Error("Benchmark result schedule seed is only valid for random mode");
    }
    if (run.schedule.trialCount !== run.plannedTrials) {
      throw new Error("Benchmark result schedule trial count does not match its plan");
    }
  }
  if (run.caseJudgeAssertions !== undefined) {
    if (Object.keys(run.caseJudgeAssertions).length === 0) {
      throw new Error("Benchmark case judge assertion counts must not be empty");
    }
    for (const [caseId] of Object.entries(run.caseJudgeAssertions)) {
      if (!caseIds.has(caseId)) throw new Error("Benchmark case judge assertion counts reference an unknown case");
    }
  }
  const roleIds = run.roles.map((role) => role.id);
  if (new Set(roleIds).size !== roleIds.length) throw new Error("Benchmark result has duplicate role ids");
  if (roleIds.some((id, index) => index > 0 && roleIds[index - 1]! > id)) {
    throw new Error("Benchmark result roles must be sorted by id");
  }
  if (compositeRoleDigest(run.roles) !== run.roleDigest) {
    throw new Error("Benchmark result role digest does not match its roles");
  }
  if (run.primaryRoleId !== undefined && !roleIds.includes(run.primaryRoleId)) {
    throw new Error("Benchmark result primary role is not part of its roles");
  }
  if (run.judge) {
    const judgeRoles = run.judge.roles;
    if (judgeRoles === undefined) {
      if (run.judge.role !== undefined) {
        throw new Error("Benchmark judge default role requires its judge roles");
      }
    } else {
      if (run.judge.role === undefined) {
        throw new Error("Benchmark judge roles require a default role or an explicit null");
      }
      const judgeRoleIds = judgeRoles.map((role) => role.id);
      if (new Set(judgeRoleIds).size !== judgeRoleIds.length) {
        throw new Error("Benchmark judge role ids must be unique");
      }
      if (judgeRoleIds.some((id, index) => index > 0 && judgeRoleIds[index - 1]! > id)) {
        throw new Error("Benchmark judge roles must be sorted by id");
      }
      if (run.judge.role !== null && !judgeRoleIds.includes(run.judge.role)) {
        throw new Error("Benchmark judge default role is not part of its judge roles");
      }
    }
    const judgePresets = run.judge.presets;
    if (judgePresets === undefined) {
      if (run.judge.preset !== undefined) {
        throw new Error("Benchmark judge default preset requires its judge presets");
      }
    } else {
      if (run.judge.preset === undefined) {
        throw new Error("Benchmark judge presets require a default preset or an explicit null");
      }
      const judgePresetIds = judgePresets.map((preset) => preset.id);
      if (new Set(judgePresetIds).size !== judgePresetIds.length) {
        throw new Error("Benchmark judge preset ids must be unique");
      }
      if (judgePresetIds.some((id, index) => index > 0 && judgePresetIds[index - 1]! > id)) {
        throw new Error("Benchmark judge presets must be sorted by id");
      }
      if (run.judge.preset !== null && !judgePresetIds.includes(run.judge.preset)) {
        throw new Error("Benchmark judge default preset is not part of its judge presets");
      }
    }
  }
  validateInteractionCondition(run);
}

function validateInteractionCondition(run: ParsedBenchmarkRun): void {
  const interaction = run.interaction;
  if (!interaction) return;
  if (interaction.responder === "script") {
    if (interaction.scriptDigest === null) throw new Error("Benchmark script interaction requires a script digest");
    if (interaction.simulator !== null) throw new Error("Benchmark script interaction must not configure a simulator");
    return;
  }
  if (interaction.scriptDigest !== null) throw new Error("Benchmark simulator interaction must not carry a script digest");
  if (interaction.simulator === null) throw new Error("Benchmark simulator interaction requires a simulator configuration");
}

const interactionCountKeys = ["answered", "aborted", "timedOut", "cancelled", "unmatched", "invalid", "infraError"] as const;

function countInteractionOutcomes(
  asks: ReadonlyArray<{ outcome: string }>,
): Record<(typeof interactionCountKeys)[number], number> {
  const counts = { answered: 0, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
  for (const ask of asks) {
    if (ask.outcome === "answered") counts.answered += 1;
    else if (ask.outcome === "aborted") counts.aborted += 1;
    else if (ask.outcome === "timed_out") counts.timedOut += 1;
    else if (ask.outcome === "cancelled") counts.cancelled += 1;
    else if (ask.outcome === "unmatched") counts.unmatched += 1;
    else if (ask.outcome === "invalid") counts.invalid += 1;
    else if (ask.outcome === "infra_error") counts.infraError += 1;
  }
  return counts;
}

function validateInteractionEvidence(trial: ParsedBenchmarkTrial, run: ParsedBenchmarkRun): void {
  const evidence = trial.result.interactions;
  const condition = run.interaction;
  if (evidence === undefined) {
    // A completed episode that ran a responder must serialize its evidence;
    // an incomplete trial may legitimately have none.
    if (condition !== undefined && trial.result.status === "completed") {
      throw new Error("Benchmark completed trial requires interaction evidence");
    }
    return;
  }
  if (condition === undefined) throw new Error("Benchmark interaction evidence requires an interaction configuration");
  if (evidence.responder !== condition.responder) {
    throw new Error("Benchmark interaction evidence does not name the configured responder");
  }
  const total = interactionCountKeys.reduce((sum, key) => sum + evidence.counts[key], 0);
  if (total !== evidence.asks.length + evidence.droppedAsks) {
    throw new Error("Benchmark interaction counts do not cover the recorded asks");
  }
  const detailed = countInteractionOutcomes(evidence.asks);
  for (const key of interactionCountKeys) {
    if (detailed[key] > evidence.counts[key]) {
      throw new Error("Benchmark interaction counts are smaller than the recorded details");
    }
  }
  for (const [index, ask] of evidence.asks.entries()) {
    if (ask.sequence !== index + 1) throw new Error("Benchmark interaction asks are not in sequence order");
    if (ask.responder !== evidence.responder) {
      throw new Error("Benchmark interaction ask does not name the response responder");
    }
    if (ask.questions.length !== ask.questionIds.length
      || ask.questions.some((question, position) => question.id !== ask.questionIds[position])) {
      throw new Error("Benchmark interaction question evidence does not match its ids");
    }
    if (evidence.responder === "script") {
      if (ask.ruleIds.length !== ask.questionIds.length) {
        throw new Error("Benchmark script ask must record one rule id per question");
      }
    } else if (ask.ruleIds.length !== 0) {
      throw new Error("Benchmark simulator ask must not record rule ids");
    }
    if (ask.outcome === "answered") {
      if (ask.answers === null || ask.answers.length !== ask.questionIds.length
        || ask.answers.some((answer, position) => answer.id !== ask.questionIds[position])) {
        throw new Error("Benchmark interaction answers do not cover the recorded questions");
      }
    } else if (ask.answers !== null) {
      throw new Error("Benchmark interaction answers are only valid for an answered ask");
    }
    const detail = ask.simulator;
    if (detail !== undefined) {
      if (evidence.responder !== "simulator" || condition.simulator === null) {
        throw new Error("Benchmark simulator ask evidence requires a simulator condition");
      }
      if (detail.roleId !== (condition.simulator.role?.id ?? null)
        || detail.presetId !== (condition.simulator.preset?.id ?? null)) {
        throw new Error("Benchmark simulator ask evidence names a different role or preset");
      }
      if (detail.roleVerified && (detail.roleId === null || detail.activation === undefined
        || detail.activation.roleId !== detail.roleId)) {
        throw new Error("Benchmark simulator role verification is inconsistent");
      }
      if (detail.presetVerified) {
        const preset = condition.simulator.preset;
        if (!preset || detail.presetId === null || detail.presetActivation === undefined
          || detail.presetActivation.id !== preset.id
          || detail.presetActivation.digest !== preset.digest
          || detail.presetActivation.source !== preset.source) {
          throw new Error("Benchmark simulator preset verification is inconsistent");
        }
      }
    }
  }
  if (evidence.fatal !== undefined && evidence.fatal.status !== trial.result.status) {
    throw new Error("Benchmark interaction fatal status does not match the trial status");
  }
  const observed = trial.result.observations?.interactions;
  if (observed !== undefined) {
    if (observed.responder !== evidence.responder) {
      throw new Error("Benchmark interaction observations name a different responder");
    }
    if (observed.asks !== evidence.asks.length + evidence.droppedAsks) {
      throw new Error("Benchmark interaction observations do not cover the recorded asks");
    }
    for (const key of interactionCountKeys) {
      if (observed[key] !== evidence.counts[key]) {
        throw new Error("Benchmark interaction observations do not match the recorded counts");
      }
    }
  }
}

function validateObservationCrossChecks(observations: BenchmarkObservations, run: ParsedBenchmarkRun, scope: TrialScope): void {
  if (!observations.team.reported
    && [observations.team.teams, observations.team.members, observations.team.peerSessions,
      observations.team.events, observations.team.peerMessages, observations.team.turns,
      observations.team.deliveries, observations.team.errors].some((value) => value !== 0)) {
    throw new Error("Benchmark team observations are inconsistent with their reported flag");
  }
  for (const name of observations.functions.active) {
    if (!Object.hasOwn(observations.functions.states, name)) {
      throw new Error("Benchmark function observations list an active function without state");
    }
  }
  const roleIds = new Set(scope.roles.map((role) => role.id));
  for (const hook of Object.values(observations.hooks)) {
    if (!roleIds.has(hook.roleId)) throw new Error("Benchmark hook observations reference an unknown role");
  }
  if (observations.trace.sessions.stored !== observations.sessions.length
    || observations.trace.fileEvents.stored !== observations.fileEvents.length) {
    throw new Error("Benchmark trace observation stored counts do not match their arrays");
  }
  if (observations.trace.sessions.total < observations.trace.sessions.stored
    || observations.trace.fileEvents.total < observations.trace.fileEvents.stored) {
    throw new Error("Benchmark trace observation totals are smaller than the stored counts");
  }
  const interactions = observations.interactions;
  if (interactions === undefined) return;
  if (!run.interaction) throw new Error("Benchmark interaction observations require an interaction configuration");
  if (interactions.responder !== run.interaction.responder) {
    throw new Error("Benchmark interaction observations do not name the configured responder");
  }
  const total = interactionCountKeys.reduce((sum, key) => sum + interactions[key], 0);
  if (total !== interactions.asks) throw new Error("Benchmark interaction observations are not internally consistent");
  if (interactions.simulator !== undefined) {
    if (interactions.responder !== "simulator") {
      throw new Error("Benchmark simulator observations require a simulator responder");
    }
    if (interactions.simulator.roleVerified && interactions.simulator.role === null) {
      throw new Error("Benchmark simulator observations verify a role without an id");
    }
    if (interactions.simulator.presetVerified && interactions.simulator.preset === null) {
      throw new Error("Benchmark simulator observations verify a preset without an id");
    }
  }
}

function validateAssertionEvidence(trial: ParsedBenchmarkTrial, run: ParsedBenchmarkRun, scope: TrialScope): void {
  const { grade } = trial;
  const kindOf = (assertion: ParsedBenchmarkTrial["grade"]["assertions"][number]) => assertion.kind;
  const fileKinds = new Set(["file_exists", "file_equals", "file_contains"]);
  if (grade.assertions.some((assertion) => (fileKinds.has(kindOf(assertion)) || assertion.kind === "command") && !trial.workspace)) {
    throw new Error("Benchmark workspace assertions require captured workspace evidence");
  }
  for (const assertion of grade.assertions) {
    const kind = kindOf(assertion);
    const isFile = fileKinds.has(kind);
    if (isFile && assertion.path === undefined) throw new Error("Benchmark file assertion evidence is missing its path");
    if (!isFile && assertion.path !== undefined) throw new Error("Benchmark assertion evidence has an unexpected path");
    if ((kind === "command") !== (assertion.command !== undefined)) throw new Error("Benchmark assertion evidence does not match its command kind");
    if ((kind === "observed") !== (assertion.observed !== undefined)) throw new Error("Benchmark assertion evidence does not match its observed kind");
    if ((kind === "llm_judge") !== (assertion.judge !== undefined) && assertion.judge !== undefined) {
      throw new Error("Benchmark judge evidence must belong to an llm_judge assertion");
    }
    if (assertion.skipped !== undefined) {
      if (kind !== "llm_judge" || grade.verdict === "pass" || assertion.passed || !assertion.skipped) {
        throw new Error("Benchmark skipped evidence is only allowed on non-passing judge assertions");
      }
    }
    if (assertion.judge !== undefined && !run.judge) {
      throw new Error("Benchmark judge evidence requires a judge configuration");
    }
    const activation = assertion.judge?.activation;
    if (activation !== undefined) {
      const judgeRoles = run.judge?.roles;
      if (!judgeRoles) throw new Error("Benchmark judge activation requires a judge role configuration");
      const role = judgeRoles.find((candidate) => candidate.id === activation.roleId);
      if (!role) throw new Error("Benchmark judge activation references an unknown judge role");
      if (role.digest !== activation.roleDigest) {
        throw new Error("Benchmark judge activation digest does not match its judge role");
      }
    }
    const judgePreset = assertion.judge?.preset;
    if (judgePreset !== undefined) {
      const judgePresets = run.judge?.presets;
      if (!judgePresets) throw new Error("Benchmark judge preset evidence requires a judge preset configuration");
      const declared = judgePresets.find((candidate) => candidate.id === judgePreset.id);
      if (!declared || declared.digest !== judgePreset.digest || declared.source !== judgePreset.source) {
        throw new Error("Benchmark judge preset evidence does not match its judge preset");
      }
    }
    const target = assertion.judge?.target;
    if (target !== undefined) {
      if (target.roleId !== scope.primaryRoleId) {
        throw new Error("Benchmark judge target does not name the primary role");
      }
      const role = scope.roles.find((candidate) => candidate.id === target.roleId);
      if (!role || role.digest !== target.roleDigest) {
        throw new Error("Benchmark judge target role digest does not match its role");
      }
      if (target.preset !== undefined) {
        if (scope.targetPreset === undefined) {
          throw new Error("Benchmark judge target preset requires a target preset configuration");
        }
        if (target.preset.id !== scope.targetPreset.id
          || target.preset.source !== scope.targetPreset.source
          || target.preset.digest !== scope.targetPreset.digest) {
          throw new Error("Benchmark judge target preset does not match the selected target preset");
        }
      }
    }
    const judgeWorkspace = assertion.judge?.workspace;
    if (judgeWorkspace !== undefined) {
      const selected = new Set(judgeWorkspace.includePaths);
      if (selected.size !== judgeWorkspace.includePaths.length) {
        throw new Error("Benchmark judge workspace evidence has duplicate selected paths");
      }
      if (judgeWorkspace.missingPaths.some((path) => !selected.has(path))) {
        throw new Error("Benchmark judge workspace missing paths must be selected paths");
      }
    }
    if (assertion.observed !== undefined && !trial.result.observations) {
      throw new Error("Benchmark observed evidence requires observations");
    }
    const command = assertion.command;
    if (command && ((command.status !== "completed" && assertion.passed)
      || (command.status === "completed" && command.exitCode === null)
      || (["error", "cancelled"].includes(command.status) && !grade.error)
      || (!command.terminationConfirmed && grade.terminationConfirmed !== false))) {
      throw new Error("Benchmark command grading evidence is inconsistent");
    }
  }
  if (grade.verdict === "pass" && grade.assertions.some((assertion) => !assertion.passed || assertion.skipped)) {
    throw new Error("Benchmark pass verdict requires every assertion to pass");
  }
}

function validateWorkspaceEvidence(trial: ParsedBenchmarkTrial): void {
  const workspace = trial.workspace;
  if (!workspace) return;
  const capture = workspace.capture;
  if (capture === undefined) {
    if (trial.result.status !== "completed" || !trial.result.terminationConfirmed) {
      throw new Error("Benchmark workspace evidence requires confirmed task completion");
    }
  } else {
    if (!trial.result.terminationConfirmed) {
      throw new Error("Benchmark workspace capture requires confirmed termination");
    }
    if (capture.trialStatus !== trial.result.status) {
      throw new Error("Benchmark workspace capture status does not match the trial result");
    }
    if (capture.completeness === "complete") {
      if (trial.result.status !== "completed" || capture.reason !== undefined
        || capture.omittedFiles !== 0 || capture.omittedBytes !== 0) {
        throw new Error("Benchmark complete workspace capture must describe a complete trial workspace");
      }
    } else {
      if (capture.reason === undefined) throw new Error("Benchmark partial workspace capture requires a reason");
      if (trial.result.status === "completed"
        && (trial.grade.verdict !== "unscored" || trial.grade.error === undefined || trial.grade.assertions.length > 0)) {
        throw new Error("Benchmark partial workspace capture cannot support a scored completed trial");
      }
    }
  }
  if (capture?.completeness === "partial"
    && trial.grade.assertions.some((assertion) => assertion.kind.startsWith("file_") || assertion.kind === "command")) {
    throw new Error("Benchmark partial workspace capture cannot support file or command assertions");
  }
  if (workspace.artifactDirectory !== `artifacts/${trial.id}/workspace`
    || new Set(workspace.changes.map(change => change.path)).size !== workspace.changes.length) {
    throw new Error("Benchmark workspace evidence has invalid identity");
  }
  for (const change of workspace.changes) {
    if ((change.kind === "added") !== (change.beforeDigest === null)
      || (change.kind === "deleted") !== (change.afterDigest === null)
      || (change.beforeDigest === null) !== (change.beforeExecutable === null)
      || (change.afterDigest === null) !== (change.afterExecutable === null)
      || (change.beforeDigest === null && (change.beforeText !== null || change.beforeExecutable !== null))
      || (change.afterDigest === null && (change.afterText !== null || change.afterExecutable !== null))) {
      throw new Error("Benchmark workspace change evidence is inconsistent");
    }
  }
}

function validateTrialPresetEvidence(trial: ParsedBenchmarkTrial, scope: TrialScope): void {
  const activation = trial.result.presetActivation;
  if (activation === undefined) return;
  if (scope.targetPreset === undefined) {
    throw new Error("Benchmark preset activation requires a target preset configuration");
  }
  if (activation.id !== scope.targetPreset.id) {
    throw new Error("Benchmark preset activation does not name the selected target preset");
  }
  if (activation.digest !== scope.targetPreset.digest || activation.source !== scope.targetPreset.source) {
    throw new Error("Benchmark preset activation does not match the selected target preset");
  }
}

function validateTurns(trial: ParsedBenchmarkTrial): void {
  let total = 0;
  for (const [index, turn] of trial.result.turns.entries()) {
    if (turn.index !== index || turn.chars !== turn.output.length) {
      throw new Error("Benchmark turn evidence is inconsistent");
    }
    total += turn.output.length;
    if (total > 7 * 1_048_576) throw new Error("Benchmark turn evidence exceeds its budget");
  }
  const last = trial.result.turns.at(-1);
  if ((last?.output ?? "") !== trial.result.output) throw new Error("Benchmark output does not match the final driven turn");
  const finalReply = trial.result.finalReply;
  if (finalReply !== undefined) {
    if (trial.result.status !== "completed" || trial.result.turns.length === 0) {
      throw new Error("Benchmark final reply requires a completed driven episode");
    }
    if (finalReply.chars !== finalReply.output.length || finalReply.output.length === 0) {
      throw new Error("Benchmark final reply evidence is inconsistent");
    }
  }
}

function validateResultClaims(trial: ParsedBenchmarkTrial, run: ParsedBenchmarkRun, scope: TrialScope): void {
  const result = trial.result;
  if (result.status === "completed") {
    if (!result.activation) throw new Error("Benchmark result claims completion without activation evidence");
    if (result.activation.roleId !== scope.primaryRoleId) throw new Error("Benchmark activation does not name the primary role");
    if (result.turns.length === 0) throw new Error("Benchmark completion requires at least one driven turn");
    if (!["turns_complete", "stop_when"].includes(result.stopReason)) {
      throw new Error("Benchmark completion has an inconsistent stop reason");
    }
  } else if (result.turns.length > 0 && result.stopReason !== "turn_failed") {
    throw new Error("Benchmark incomplete episodes that started a turn must record a turn failure");
  } else if (result.turns.length === 0 && result.stopReason !== "not_started") {
    throw new Error("Benchmark episodes without a driven turn must record not_started");
  }
  const usage = result.usage;
  if (usage.source === "unavailable" && [usage.inputTokens, usage.outputTokens, usage.costUsd].some((value) => value !== null)) {
    throw new Error("Benchmark result has inconsistent usage provenance");
  }
  if (result.interruptionReason !== undefined && result.status !== "cancelled") {
    throw new Error("Benchmark interruption reason is only valid for cancelled results");
  }
  if (result.progress !== undefined && !result.terminationConfirmed) {
    throw new Error("Benchmark progress evidence requires confirmed termination");
  }
  if (result.observations) validateObservationCrossChecks(result.observations, run, scope);
}

function validateGradeConsistency(trial: ParsedBenchmarkTrial): void {
  const { result, grade } = trial;
  if (grade.error !== undefined || grade.terminationConfirmed === false) {
    if (!grade.error || grade.verdict !== "unscored") throw new Error("Benchmark grading errors must remain unscored");
  } else if (result.status === "completed" && result.terminationConfirmed) {
    if (!grade.assertions.length || grade.verdict !== (grade.assertions.every((assertion) => assertion.passed && !assertion.skipped) ? "pass" : "fail")) {
      throw new Error("Benchmark result has an inconsistent assertion grade");
    }
  } else if (grade.assertions.length || grade.verdict !== (["task_timeout", "task_failure"].includes(result.status) ? "fail" : "unscored")) {
    throw new Error("Benchmark result has a grade inconsistent with execution status");
  }
}

function validateCaseJudgeAssertions(run: ParsedBenchmarkRun, trial: ParsedBenchmarkTrial): void {
  if (run.caseJudgeAssertions === undefined) return;
  const declared = run.caseJudgeAssertions[trial.caseId] ?? 0;
  const judgeEntries = trial.grade.assertions.filter((assertion) => assertion.kind === "llm_judge");
  if (judgeEntries.length > declared) {
    throw new Error("Benchmark trial contains more judge assertions than its case declares");
  }
  if (judgeEntries.length < declared && trial.grade.assertions.length > 0) {
    throw new Error("Benchmark trial judge assertion evidence does not match its declared count");
  }
  if (trial.grade.verdict === "pass" && declared > 0) {
    if (judgeEntries.length !== declared
      || judgeEntries.some((entry) => !entry.judge || entry.skipped || !entry.passed)) {
      throw new Error("Benchmark passing trial requires every declared judge assertion to pass");
    }
  }
}

function validateTrials(run: ParsedBenchmarkRun): void {
  const caseIds = new Set(run.caseIds);
  const trialIds = new Set<string>();
  const trialKeys = new Set<string>();
  for (const trial of run.trials) {
    const key = JSON.stringify([trial.candidateId ?? "", trial.caseId, trial.repetition]);
    if (!caseIds.has(trial.caseId) || trial.repetition >= run.repetitions || trialIds.has(trial.id) || trialKeys.has(key)) {
      throw new Error("Benchmark result has duplicate or unplanned trials");
    }
    const scope = trialScope(run, trial);
    trialIds.add(trial.id);
    trialKeys.add(key);
    validateAssertionEvidence(trial, run, scope);
    validateWorkspaceEvidence(trial);
    validateTrialPresetEvidence(trial, scope);
    validateInteractionEvidence(trial, run);
    validateTurns(trial);
    validateResultClaims(trial, run, scope);
    validateGradeConsistency(trial);
    validateCaseJudgeAssertions(run, trial);
  }
}

function validateRunCompletion(run: ParsedBenchmarkRun): void {
  if (run.status === "completed" && (run.trials.length !== run.plannedTrials
    || run.trials.some((trial) => trial.grade.verdict === "unscored" || trial.grade.terminationConfirmed === false || !trial.result.terminationConfirmed)
    || !run.completedAt)) {
    throw new Error("Benchmark result claims completion without complete scored observations");
  }
  if (run.status === "completed" && run.budget !== undefined && run.budget.status !== "within") {
    throw new Error("Benchmark completed result requires a within run budget");
  }
}

const budgetUsageDimensions: readonly UsageKey[] = ["inputTokens", "outputTokens", "costUsd"];
const budgetSources = ["target", "judge", "simulator"] as const;

function validateBudgetRecord(run: ParsedBenchmarkRun): void {
  const budget = run.budget;
  if (budget === undefined) return;
  const limits = budget.limits;
  const authored = (dimension: BenchmarkBudgetDimension): boolean => limits[dimension] !== undefined;
  if (budget.status === "within" && budget.trigger !== undefined) {
    throw new Error("Benchmark budget within status must not carry a trigger");
  }
  if (budget.status !== "within" && budget.trigger === undefined) {
    throw new Error("Benchmark budget stop status requires a trigger");
  }
  if (budget.trigger !== undefined) {
    if (!authored(budget.trigger.dimension)) {
      throw new Error("Benchmark budget trigger dimension is not limited");
    }
    if (budget.status === "exceeded" && budget.trigger.reason !== "limit_reached") {
      throw new Error("Benchmark budget exceeded status requires a limit trigger");
    }
    if (budget.status === "unknown" && budget.trigger.reason !== "usage_unknown") {
      throw new Error("Benchmark budget unknown status requires an unknown-usage trigger");
    }
  }
  for (const dimension of budgetUsageDimensions) {
    let total: number | null = null;
    for (const source of budgetSources) {
      const value = budget.observed[source][dimension];
      if (value !== null) total = (total ?? 0) + value;
    }
    if (budget.observed.total[dimension] !== total) {
      throw new Error("Benchmark budget observed totals are inconsistent");
    }
    const coverage = budget.coverage[dimension];
    if (coverage.knownEntries !== coverage.completeEntries + coverage.partialEntries) {
      throw new Error("Benchmark budget coverage counts are inconsistent");
    }
    const expectedStatus = coverage.unknownEntries > 0 ? "unknown" : coverage.partialEntries > 0 ? "partial" : "complete";
    if (coverage.status !== expectedStatus) {
      throw new Error("Benchmark budget coverage status is inconsistent with its counts");
    }
  }
  if (budget.status === "within") {
    if (limits.wallMs !== undefined && budget.elapsedMs >= limits.wallMs) {
      throw new Error("Benchmark budget within status conflicts with its wall limit");
    }
    for (const dimension of budgetUsageDimensions) {
      const limit = limits[dimension];
      if (limit === undefined) continue;
      const coverage = budget.coverage[dimension];
      const entries = coverage.knownEntries + coverage.unknownEntries;
      if (entries === 0) continue;
      const total = budget.observed.total[dimension];
      if (total === null || total >= limit || coverage.status !== "complete") {
        throw new Error("Benchmark budget within status conflicts with its usage limits");
      }
    }
  }
  if (budget.status === "exceeded" && budget.trigger !== undefined) {
    if (budget.trigger.dimension === "wallMs") {
      const limit = limits.wallMs;
      if (limit === undefined || budget.elapsedMs < limit) {
        throw new Error("Benchmark budget exceeded status conflicts with its wall limit");
      }
    } else {
      const dimension = budget.trigger.dimension as UsageKey;
      const limit = limits[dimension];
      const total = budget.observed.total[dimension];
      if (limit === undefined || total === null || total < limit) {
        throw new Error("Benchmark budget exceeded status conflicts with its usage limits");
      }
    }
  }
  if (budget.status === "unknown" && budget.trigger !== undefined) {
    if (budget.trigger.dimension === "wallMs") {
      throw new Error("Benchmark budget unknown status requires a usage dimension");
    }
    if (budget.coverage[budget.trigger.dimension as UsageKey].status === "complete") {
      throw new Error("Benchmark budget unknown status requires incomplete coverage");
    }
  }
  const trials = budget.trials;
  if (trials.recorded > trials.planned || trials.unstarted > trials.recorded
    || trials.cancelled > trials.recorded || trials.started > trials.recorded
    || (trials.reused ?? 0) > trials.recorded) {
    throw new Error("Benchmark budget trial accounting is inconsistent");
  }
}

export function parseBenchmarkRunRecord(value: unknown): BenchmarkRunRecord {
  if (value && typeof value === "object" && (value as Record<string, unknown>).schemaVersion === 1) {
    throw new Error("Run records from schema v1 are not readable; re-run under v2 and recreate baselines");
  }
  const parsed = runSchema.safeParse(value);
  if (!parsed.success) throw new Error("Invalid or unsupported benchmark result schema");
  const run = parsed.data;
  validateRunPlan(run);
  validateTrials(run);
  validateBudgetRecord(run);
  validateRunCompletion(run);
  return run as BenchmarkRunRecord;
}

function summarizeUsageEntries(
  entries: readonly (BenchmarkUsage | undefined)[],
  expected: number,
  usageComplete: boolean,
  key: UsageKey,
  options: { requireEntries: boolean },
): BenchmarkUsageSummary {
  let known = 0;
  let observed: number | null = null;
  let completeEntries = 0;
  let partialEntries = 0;
  let unknownEntries = 0;
  let anyCoverage = false;
  let startedCalls: number | null = null;
  let accountedCalls: number | null = null;
  for (const entry of entries) {
    if (entry?.coverage !== undefined) {
      anyCoverage = true;
      startedCalls = (startedCalls ?? 0) + entry.coverage.started;
      accountedCalls = (accountedCalls ?? 0) + entry.coverage.accounted;
    }
    const classified = classifyUsageEntry(entry, key);
    if (classified.kind === "known") {
      known += 1;
      observed = (observed ?? 0) + classified.value;
      if (classified.covered) completeEntries += 1;
      else partialEntries += 1;
    } else {
      unknownEntries += 1;
    }
  }
  const unknownTrials = Math.max(expected, entries.length) - known;
  return {
    observed,
    knownTrials: known,
    unknownTrials,
    complete: usageComplete && unknownTrials === 0 && partialEntries === 0
      && (!options.requireEntries || entries.length > 0),
    ...(anyCoverage
      ? {
        coverage: {
          completeEntries,
          partialEntries,
          unknownEntries,
          missingEntries: Math.max(0, expected - entries.length),
          startedCalls,
          accountedCalls,
        },
      }
      : {}),
  };
}

function usageSummary(
  trials: readonly BenchmarkTrial[],
  plannedTrials: number,
  usageComplete: boolean,
  key: UsageKey,
): BenchmarkUsageSummary {
  return summarizeUsageEntries(trials.map((trial) => trial.result.usage), plannedTrials, usageComplete, key, { requireEntries: false });
}

function judgeUsageSummary(
  trials: readonly BenchmarkTrial[],
  usageComplete: boolean,
  key: UsageKey,
): BenchmarkUsageSummary {
  const entries = trials.flatMap((trial) => trial.grade.assertions.flatMap((assertion) => assertion.judge ? [assertion.judge.usage] : []));
  return summarizeUsageEntries(entries, entries.length, usageComplete, key, { requireEntries: true });
}

/**
 * Simulator usage is reported separately from the target and the judge: an
 * independent answer channel must never change the target's score or deltas.
 * Every simulator ask is one entry; an ask without usable host usage stays in
 * the denominator as unknown so a partial total is never marked complete.
 */
function interactionUsageSummary(
  trials: readonly BenchmarkTrial[],
  usageComplete: boolean,
  key: UsageKey,
): BenchmarkUsageSummary {
  const entries = trials.flatMap((trial) => {
    const evidence = trial.result.interactions;
    if (evidence?.responder !== "simulator") return [];
    const detailed = evidence.asks.map((ask) => ask.simulator?.usage as BenchmarkUsage | undefined);
    // Asks omitted by the evidence cap have no simulator detail, so their
    // usage is unknown but they still count as entries in the denominator.
    const dropped = Array.from(
      { length: evidence.droppedAsks },
      () => undefined as BenchmarkUsage | undefined,
    );
    return [...detailed, ...dropped];
  });
  return summarizeUsageEntries(entries, entries.length, usageComplete, key, { requireEntries: true });
}

function verdict(trial: BenchmarkTrial): "pass" | "fail" | "unscored" {
  if (trial.grade.error || trial.grade.terminationConfirmed === false) return "unscored";
  if (trial.result.status === "task_timeout" || trial.result.status === "task_failure") return "fail";
  if (trial.result.status !== "completed" || !trial.result.terminationConfirmed) return "unscored";
  return trial.grade.verdict;
}

function judgeAssertionEntries(trial: BenchmarkTrial): BenchmarkAssertionEvidence[] {
  return trial.grade.assertions.filter((assertion) => assertion.kind === "llm_judge");
}

function declaredJudgeCounts(
  run: BenchmarkRunRecord,
  trials: readonly BenchmarkTrial[],
): { counts: Map<string, number | null>; provenance: "recorded" | "derived" } {
  const provenance = run.caseJudgeAssertions === undefined ? "derived" : "recorded";
  const counts = new Map<string, number | null>();
  if (run.caseJudgeAssertions !== undefined) {
    for (const caseId of run.caseIds) {
      counts.set(caseId, run.caseJudgeAssertions[caseId] ?? 0);
    }
    return { counts, provenance };
  }
  // Old v2 records lack declared judge counts: derive N(c) from the maximum
  // number of llm_judge evidence entries in the case's recorded trials. No
  // positive evidence means unknown (null), never zero.
  const maxByCase = new Map<string, number>();
  for (const trial of trials) {
    const count = judgeAssertionEntries(trial).length;
    if (count > (maxByCase.get(trial.caseId) ?? 0)) maxByCase.set(trial.caseId, count);
  }
  for (const caseId of run.caseIds) {
    const max = maxByCase.get(caseId) ?? 0;
    counts.set(caseId, max > 0 ? max : null);
  }
  for (const [caseId, max] of maxByCase) {
    if (!counts.has(caseId)) counts.set(caseId, max > 0 ? max : null);
  }
  return { counts, provenance };
}

interface TrialJudgeState {
  verdict: "pass" | "fail" | "unscored";
  validAssertions: number;
  observedScore: number | null;
  complete: boolean;
  counted: boolean;
  reason?: BenchmarkJudgeScoreReason;
}

function judgeTrialState(trial: BenchmarkTrial, declared: number | null): TrialJudgeState {
  const entries = judgeAssertionEntries(trial);
  const scores = entries.flatMap((entry) => entry.judge ? [entry.judge.score] : []);
  const validAssertions = scores.length;
  const trialVerdict = verdict(trial);
  const counted = trialVerdict === "pass" || trialVerdict === "fail";
  const meanScore = validAssertions > 0
    ? scores.reduce((sum, score) => sum + score, 0) / validAssertions
    : null;
  const observedScore = counted && meanScore !== null ? meanScore : null;
  const complete = counted && declared !== null && declared > 0 && validAssertions === declared;
  let reason: BenchmarkJudgeScoreReason | undefined;
  if (observedScore === null || !complete) {
    if (trialVerdict === "unscored") reason = "trial_unscored";
    else if (trial.result.status === "task_failure" || trial.result.status === "task_timeout") reason = "task_failed";
    else if (counted && validAssertions === 0 && declared !== null && declared > 0) reason = "judge_not_run";
    else if (counted && validAssertions > 0 && declared !== null && validAssertions < declared) reason = "partial_judge_evidence";
  }
  return {
    verdict: trialVerdict,
    validAssertions,
    observedScore,
    complete,
    counted,
    ...(reason !== undefined ? { reason } : {}),
  };
}

function summarizeCaseJudgeScore(
  caseId: string,
  plannedTrials: number,
  trials: readonly BenchmarkTrial[],
  declared: number | null,
  provenance: "recorded" | "derived",
): BenchmarkJudgeScoreSummary {
  if (declared === null || declared === 0) {
    return {
      weighting: "equal-per-case",
      provenance,
      eligible: false,
      trials: 0,
      recordedTrials: 0,
      scoredTrials: 0,
      completeTrials: 0,
      unknownTrials: 0,
      missingTrials: 0,
      partialTrials: 0,
      declaredAssertions: declared === 0 ? 0 : null,
      scoredAssertions: 0,
      assertionCoverage: declared === 0 ? 0 : null,
      observedScore: null,
      score: null,
      complete: false,
      unknownReasons: {},
    };
  }
  const states = trials.map((trial) => ({ trial, state: judgeTrialState(trial, declared) }));
  const scoredStates = states.filter((item) => item.state.observedScore !== null);
  const completeStates = states.filter((item) => item.state.complete);
  const declaredAssertions = declared * plannedTrials;
  const scoredAssertions = states.reduce(
    (sum, item) => sum + (item.state.counted ? item.state.validAssertions : 0),
    0,
  );
  const assertionCoverage = declaredAssertions > 0 ? scoredAssertions / declaredAssertions : 0;
  const observedScore = scoredStates.length > 0
    ? scoredStates.reduce((sum, item) => sum + item.state.observedScore!, 0) / scoredStates.length
    : null;
  const completeCase = plannedTrials > 0
    && states.length === plannedTrials
    && completeStates.length === plannedTrials;
  const score = completeCase
    ? states.reduce((sum, item) => sum + item.state.observedScore!, 0) / states.length
    : null;
  const unknownReasons: Partial<Record<BenchmarkJudgeScoreReason, number>> = {};
  for (const { state } of states) {
    if (state.complete || state.reason === undefined) continue;
    unknownReasons[state.reason] = (unknownReasons[state.reason] ?? 0) + 1;
  }
  return {
    weighting: "equal-per-case",
    provenance,
    eligible: true,
    trials: plannedTrials,
    recordedTrials: states.length,
    scoredTrials: scoredStates.length,
    completeTrials: completeStates.length,
    unknownTrials: Math.max(0, plannedTrials - scoredStates.length),
    missingTrials: Math.max(0, plannedTrials - states.length),
    partialTrials: Math.max(0, scoredStates.length - completeStates.length),
    declaredAssertions,
    scoredAssertions,
    assertionCoverage,
    observedScore,
    score,
    complete: score !== null,
    unknownReasons,
  };
}

function summarizeJudgeScope(
  run: BenchmarkRunRecord,
  trials: readonly BenchmarkTrial[],
  plannedPerCase: number,
  scopeComplete: boolean,
): BenchmarkJudgeScoreSummary {
  const { counts, provenance } = declaredJudgeCounts(run, trials);
  const byCase = new Map<string, BenchmarkTrial[]>();
  for (const trial of trials) {
    const list = byCase.get(trial.caseId);
    if (list) list.push(trial);
    else byCase.set(trial.caseId, [trial]);
  }
  const caseScores = run.caseIds.map((caseId) => summarizeCaseJudgeScore(
    caseId,
    plannedPerCase,
    byCase.get(caseId) ?? [],
    counts.get(caseId) ?? null,
    provenance,
  ));
  const eligibleCases = caseScores.filter((item) => item.eligible);
  if (eligibleCases.length === 0) {
    return {
      weighting: "equal-per-case",
      provenance,
      eligible: false,
      trials: 0,
      recordedTrials: 0,
      scoredTrials: 0,
      completeTrials: 0,
      unknownTrials: 0,
      missingTrials: 0,
      partialTrials: 0,
      declaredAssertions: provenance === "recorded" ? 0 : null,
      scoredAssertions: 0,
      assertionCoverage: provenance === "recorded" ? 0 : null,
      observedScore: null,
      score: null,
      complete: false,
      unknownReasons: {},
    };
  }
  let trialsTotal = 0;
  let recordedTotal = 0;
  let scoredTotal = 0;
  let completeTotal = 0;
  let missingTotal = 0;
  let partialTotal = 0;
  let declaredTotal = 0;
  let declaredNull = false;
  let scoredAssertions = 0;
  const unknownReasons: Partial<Record<BenchmarkJudgeScoreReason, number>> = {};
  for (const item of eligibleCases) {
    trialsTotal += item.trials;
    recordedTotal += item.recordedTrials;
    scoredTotal += item.scoredTrials;
    completeTotal += item.completeTrials;
    missingTotal += item.missingTrials;
    partialTotal += item.partialTrials;
    if (item.declaredAssertions === null) declaredNull = true;
    else declaredTotal += item.declaredAssertions;
    scoredAssertions += item.scoredAssertions;
    for (const [reason, count] of Object.entries(item.unknownReasons) as Array<[BenchmarkJudgeScoreReason, number]>) {
      unknownReasons[reason] = (unknownReasons[reason] ?? 0) + count;
    }
  }
  const declaredAssertions = declaredNull ? null : declaredTotal;
  const assertionCoverage = declaredAssertions === null
    ? null
    : declaredAssertions > 0 ? scoredAssertions / declaredAssertions : 0;
  const observedValues = eligibleCases
    .map((item) => item.observedScore)
    .filter((value): value is number => value !== null);
  const observedScore = observedValues.length > 0
    ? observedValues.reduce((sum, value) => sum + value, 0) / observedValues.length
    : null;
  const allCaseScoresComplete = eligibleCases.every((item) => item.score !== null);
  const score = scopeComplete && allCaseScoresComplete
    ? eligibleCases.reduce((sum, item) => sum + item.score!, 0) / eligibleCases.length
    : null;
  return {
    weighting: "equal-per-case",
    provenance,
    eligible: true,
    trials: trialsTotal,
    recordedTrials: recordedTotal,
    scoredTrials: scoredTotal,
    completeTrials: completeTotal,
    unknownTrials: Math.max(0, trialsTotal - scoredTotal),
    missingTrials: missingTotal,
    partialTrials: partialTotal,
    declaredAssertions,
    scoredAssertions,
    assertionCoverage,
    observedScore,
    score,
    complete: score !== null,
    unknownReasons,
  };
}

interface TrialScopeSummary {
  plannedTrials: number;
  recordedTrials: number;
  validTrials: number;
  passedTrials: number;
  failedTrials: number;
  unscoredTrials: number;
  missingTrials: number;
  coverage: number;
  successRate: number | null;
  observedCaseSuccessRate: number | null;
  complete: boolean;
  statuses: Record<BenchmarkWorkerResult["status"], number>;
  cases: BenchmarkCaseSummary[];
  judgeScore: BenchmarkJudgeScoreSummary;
  usage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  judgeUsage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  interactionUsage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
}

function summarizeTrialScope(
  run: BenchmarkRunRecord,
  trials: readonly BenchmarkTrial[],
  options: {
    plannedPerCase: number;
    plannedTrials: number;
    requireCompletedStatus: boolean;
    usageCompleteGate: "status" | "scope";
  },
): TrialScopeSummary {
  const statuses: TrialScopeSummary["statuses"] = {
    completed: 0, task_failure: 0, task_timeout: 0, infra_error: 0, invalid: 0, cancelled: 0,
  };
  const baseCases = run.caseIds.map((caseId) => ({
    caseId, plannedTrials: options.plannedPerCase, trials: 0, passed: 0, failed: 0, unscored: 0,
    successRate: null as number | null,
  }));
  const byCase = new Map(baseCases.map((item) => [item.caseId, item]));
  for (const trial of trials) {
    statuses[trial.result.status] += 1;
    const item = byCase.get(trial.caseId);
    if (!item) throw new Error("Benchmark run contains a trial outside its case plan");
    item.trials += 1;
    const grade = verdict(trial);
    if (grade === "pass") item.passed += 1;
    else if (grade === "fail") item.failed += 1;
    else item.unscored += 1;
  }
  for (const item of baseCases) {
    item.successRate = item.passed + item.failed ? item.passed / (item.passed + item.failed) : null;
  }
  const scoredCases = baseCases.filter((item) => item.successRate !== null);
  const observedCaseSuccessRate = scoredCases.length
    ? scoredCases.reduce((sum, item) => sum + item.successRate!, 0) / scoredCases.length : null;
  const passedTrials = baseCases.reduce((sum, item) => sum + item.passed, 0);
  const failedTrials = baseCases.reduce((sum, item) => sum + item.failed, 0);
  const validTrials = passedTrials + failedTrials;
  const missingTrials = Math.max(0, options.plannedTrials - trials.length);
  const completeScope = options.plannedTrials > 0 && validTrials === options.plannedTrials
    && trials.length === options.plannedTrials
    && baseCases.every((item) => item.trials === item.plannedTrials)
    && trials.every((trial) => trial.result.terminationConfirmed && trial.grade.terminationConfirmed !== false);
  const complete = (!options.requireCompletedStatus || run.status === "completed") && completeScope;
  const { counts, provenance } = declaredJudgeCounts(run, trials);
  const trialsByCase = new Map<string, BenchmarkTrial[]>();
  for (const trial of trials) {
    const list = trialsByCase.get(trial.caseId);
    if (list) list.push(trial);
    else trialsByCase.set(trial.caseId, [trial]);
  }
  const cases: BenchmarkCaseSummary[] = baseCases.map((item) => ({
    ...item,
    judgeScore: summarizeCaseJudgeScore(
      item.caseId,
      options.plannedPerCase,
      trialsByCase.get(item.caseId) ?? [],
      counts.get(item.caseId) ?? null,
      provenance,
    ),
  }));
  const judgeScore = summarizeJudgeScope(run, trials, options.plannedPerCase, complete);
  const usageComplete = options.usageCompleteGate === "status" ? run.status === "completed" : complete;
  return {
    plannedTrials: options.plannedTrials,
    recordedTrials: trials.length,
    validTrials,
    passedTrials,
    failedTrials,
    unscoredTrials: trials.length - validTrials,
    missingTrials,
    coverage: options.plannedTrials > 0 ? Math.min(1, validTrials / options.plannedTrials) : 0,
    successRate: complete ? observedCaseSuccessRate : null,
    observedCaseSuccessRate,
    complete,
    statuses,
    cases,
    judgeScore,
    usage: {
      inputTokens: usageSummary(trials, options.plannedTrials, usageComplete, "inputTokens"),
      outputTokens: usageSummary(trials, options.plannedTrials, usageComplete, "outputTokens"),
      costUsd: usageSummary(trials, options.plannedTrials, usageComplete, "costUsd"),
    },
    judgeUsage: {
      inputTokens: judgeUsageSummary(trials, usageComplete, "inputTokens"),
      outputTokens: judgeUsageSummary(trials, usageComplete, "outputTokens"),
      costUsd: judgeUsageSummary(trials, usageComplete, "costUsd"),
    },
    interactionUsage: {
      inputTokens: interactionUsageSummary(trials, usageComplete, "inputTokens"),
      outputTokens: interactionUsageSummary(trials, usageComplete, "outputTokens"),
      costUsd: interactionUsageSummary(trials, usageComplete, "costUsd"),
    },
  };
}

export function summarizeBenchmarkRun(run: BenchmarkRunRecord): BenchmarkRunSummary {
  const candidateCount = run.candidates?.length ?? 1;
  const whole = summarizeTrialScope(run, run.trials, {
    plannedPerCase: run.repetitions * candidateCount,
    plannedTrials: run.plannedTrials,
    requireCompletedStatus: true,
    usageCompleteGate: "status",
  });
  const candidates: BenchmarkCandidateSummary[] | undefined = run.candidates
    ?.slice()
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((candidate) => {
      const trials = run.trials.filter((trial) => trial.candidateId === candidate.id);
      const plannedTrials = run.caseIds.length * run.repetitions;
      const summary = summarizeTrialScope(run, trials, {
        plannedPerCase: run.repetitions,
        plannedTrials,
        requireCompletedStatus: false,
        usageCompleteGate: "scope",
      });
      return {
        candidateId: candidate.id,
        primaryRoleId: candidate.primaryRoleId,
        provider: candidate.provider,
        model: candidate.model,
        roleDigest: candidate.roleDigest,
        ...(candidate.targetPreset ? { targetPreset: candidate.targetPreset } : {}),
        plannedTrials: summary.plannedTrials,
        recordedTrials: summary.recordedTrials,
        validTrials: summary.validTrials,
        passedTrials: summary.passedTrials,
        failedTrials: summary.failedTrials,
        unscoredTrials: summary.unscoredTrials,
        missingTrials: summary.missingTrials,
        coverage: summary.coverage,
        successRate: summary.successRate,
        observedCaseSuccessRate: summary.observedCaseSuccessRate,
        complete: summary.complete,
        statuses: summary.statuses,
        cases: summary.cases,
        judgeScore: summary.judgeScore,
        usage: summary.usage,
        judgeUsage: summary.judgeUsage,
        interactionUsage: summary.interactionUsage,
      };
  });
  return {
    plannedTrials: whole.plannedTrials,
    recordedTrials: whole.recordedTrials,
    validTrials: whole.validTrials,
    passedTrials: whole.passedTrials,
    failedTrials: whole.failedTrials,
    unscoredTrials: whole.unscoredTrials,
    missingTrials: whole.missingTrials,
    coverage: whole.coverage,
    successRate: whole.successRate,
    observedCaseSuccessRate: whole.observedCaseSuccessRate,
    statuses: whole.statuses,
    cases: whole.cases,
    judgeScore: whole.judgeScore,
    ...(candidates !== undefined ? { candidates } : {}),
    usage: whole.usage,
    judgeUsage: whole.judgeUsage,
    interactionUsage: whole.interactionUsage,
    ...(run.budget !== undefined ? { budget: run.budget } : {}),
  };
}

/**
 * Per-trial and per-assertion continuous judge-score detail. Contains only
 * indices, fixed enums, numbers and booleans; never prompt/rubric/output text.
 */
export function describeBenchmarkJudgeTrials(run: BenchmarkRunRecord): BenchmarkJudgeTrialScore[] {
  const { counts } = declaredJudgeCounts(run, run.trials);
  return run.trials.map((trial) => {
    const declared = counts.get(trial.caseId) ?? null;
    const state = judgeTrialState(trial, declared);
    const entries = judgeAssertionEntries(trial);
    const assertionCount = Math.max(declared ?? 0, entries.length);
    const assertions: BenchmarkJudgeAssertionScore[] = [];
    for (let index = 0; index < assertionCount; index++) {
      const entry = entries[index];
      if (entry === undefined) {
        assertions.push({
          assertionIndex: index,
          kind: "llm_judge",
          status: "not_run",
          score: null,
          passed: false,
          counted: false,
          reason: "not_run",
        });
        continue;
      }
      const valid = entry.judge !== undefined
        && typeof entry.judge.score === "number"
        && Number.isFinite(entry.judge.score);
      const score = valid ? entry.judge!.score : null;
      const status = entry.skipped ? "skipped" : valid ? "scored" : "unavailable";
      const counted = state.counted && valid && score !== null;
      let reason: BenchmarkJudgeAssertionScore["reason"];
      if (status === "skipped") reason = "skipped";
      else if (status === "unavailable") reason = "judge_unavailable";
      if (state.verdict === "unscored" && status === "scored") reason = "trial_unscored";
      assertions.push({
        assertionIndex: index,
        kind: "llm_judge",
        status,
        score,
        passed: entry.passed,
        counted,
        ...(reason !== undefined ? { reason } : {}),
      });
    }
    const validAssertions = state.counted ? state.validAssertions : 0;
    const coverage = declared !== null && declared > 0 ? validAssertions / declared : null;
    return {
      trialId: trial.id,
      ...(trial.candidateId !== undefined ? { candidateId: trial.candidateId } : {}),
      caseId: trial.caseId,
      declaredAssertions: declared,
      validAssertions,
      coverage,
      score: state.observedScore,
      complete: state.complete,
      counted: state.counted,
      ...(state.reason !== undefined ? { reason: state.reason } : {}),
      assertions,
    };
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function percent(value: number | null): string {
  return value === null ? "Unknown" : `${(value * 100).toFixed(1)}%`;
}

function renderUsage(summary: BenchmarkUsageSummary): string {
  const base = summary.observed === null
    ? `Unknown (${summary.unknownTrials} entries without observations)`
    : `${summary.observed.toLocaleString("en-US", { maximumFractionDigits: 6 })}${summary.complete ? "" : " observed (partial)"}; ${summary.knownTrials} known, ${summary.unknownTrials} unknown`;
  if (summary.coverage === undefined) return base;
  const coverage = summary.coverage;
  return `${base}; coverage complete ${coverage.completeEntries} / partial ${coverage.partialEntries} / unknown ${coverage.unknownEntries} / missing ${coverage.missingEntries} (calls accounted/started ${coverage.accountedCalls ?? 0}/${coverage.startedCalls ?? 0})`;
}

function renderBudget(budget: BenchmarkRunBudgetRecord): string {
  const dimensions: BenchmarkBudgetDimension[] = ["wallMs", "inputTokens", "outputTokens", "costUsd"];
  const limits = dimensions
    .filter((dimension) => budget.limits[dimension] !== undefined)
    .map((dimension) => `${dimension} ${budget.limits[dimension]}`)
    .join(", ") || "none";
  const trigger = budget.trigger === undefined
    ? "none"
    : `${budget.trigger.dimension} (${budget.trigger.reason}${budget.trigger.trialId !== undefined ? `, trial ${budget.trigger.trialId}` : ""})`;
  const totals = (value: BenchmarkRunBudgetRecord["observed"]["total"]): string =>
    `in ${value.inputTokens ?? "unknown"}, out ${value.outputTokens ?? "unknown"}, cost ${value.costUsd ?? "unknown"}`;
  const coverage = (value: BenchmarkRunBudgetRecord["coverage"]["inputTokens"]): string =>
    `${value.status} (known ${value.knownEntries}, complete ${value.completeEntries}, partial ${value.partialEntries}, unknown ${value.unknownEntries})`;
  return `<dt>Budget</dt><dd>Status: ${escapeHtml(budget.status)}; limits: ${escapeHtml(limits)}; trigger: ${escapeHtml(trigger)}; elapsed ${budget.elapsedMs} ms; observed target ${escapeHtml(totals(budget.observed.target))}; judge ${escapeHtml(totals(budget.observed.judge))}; simulator ${escapeHtml(totals(budget.observed.simulator))}; total ${escapeHtml(totals(budget.observed.total))}; coverage input ${escapeHtml(coverage(budget.coverage.inputTokens))}, output ${escapeHtml(coverage(budget.coverage.outputTokens))}, cost ${escapeHtml(coverage(budget.coverage.costUsd))}; trials started ${budget.trials.started}, unstarted ${budget.trials.unstarted}, cancelled ${budget.trials.cancelled}, recorded ${budget.trials.recorded}, planned ${budget.trials.planned}${budget.trials.reused !== undefined ? `, reused ${budget.trials.reused}` : ""}.</dd>`;
}

function renderProgress(trial: BenchmarkTrial): string {
  const progress = trial.result.progress;
  if (progress === undefined) return "";
  const last = progress.last;
  const activity = last?.activity;
  return `<p>Progress: last phase ${escapeHtml(last?.phase ?? "none")}; elapsed ${last?.elapsedMs ?? 0} ms; snapshots ${progress.snapshots}; stalled: ${progress.stalled ? "yes" : "no"} (threshold ${progress.stallTimeoutMs} ms); turns ${last?.turns.started ?? 0}/${last?.turns.completed ?? 0}; graphs ${activity?.graphs.active ?? 0}/${activity?.graphs.total ?? 0}; loops ${activity?.loops.active ?? 0}/${activity?.loops.total ?? 0}; teams ${activity?.teams.active ?? 0}/${activity?.teams.total ?? 0}; agents ${activity?.agents.active ?? 0}/${activity?.agents.total ?? 0}.</p>`;
}

function renderJudge(evidence: NonNullable<BenchmarkAssertionEvidence["judge"]>): string {
  const activation = evidence.activation;
  const preset = evidence.preset;
  const target = evidence.target;
  const workspace = evidence.workspace;
  return `<p>Judge: ${escapeHtml(evidence.verdict)}; score ${evidence.score.toFixed(3)}${evidence.inputTruncated ? "; input truncated" : ""}${activation ? `; role ${escapeHtml(activation.roleId)}` : ""}${preset ? `; preset ${escapeHtml(preset.id)}` : ""}</p>
${activation ? `<p>Judge activation: role ${escapeHtml(activation.roleId)}; route ${escapeHtml(activation.provider)}/${escapeHtml(activation.model)}; prompt ${escapeHtml(activation.promptDigest)}; role digest ${escapeHtml(activation.roleDigest)}</p>` : ""}
${preset ? `<p>Judge preset: ${escapeHtml(preset.id)} (${escapeHtml(preset.source)}); digest ${escapeHtml(preset.digest)}; ${preset.moduleCount} active modules (${escapeHtml(preset.modulesDigest)}); prompt verified: ${preset.promptVerified ? "yes" : "no"}</p>` : ""}
${target ? `<p>Judge target: role ${escapeHtml(target.roleId)}${target.displayName ? ` (${escapeHtml(target.displayName)})` : ""}; role digest ${escapeHtml(target.roleDigest)}${target.preset ? `; preset ${escapeHtml(target.preset.id)} (${escapeHtml(target.preset.source)}, ${escapeHtml(target.preset.digest)})` : ""}</p>` : ""}
${workspace ? `<p>Judge workspace evidence: budget ${workspace.budgetChars}; selected ${workspace.includePaths.map(escapeHtml).join(", ") || "none"}; included ${workspace.includedCount}; omitted ${workspace.omittedCount}${workspace.truncated ? "; truncated" : ""}${workspace.redacted ? "; redacted" : ""}; included paths ${workspace.includedPaths.map(escapeHtml).join(", ") || "none"}; missing paths ${workspace.missingPaths.map(escapeHtml).join(", ") || "none"}</p>` : ""}
<p>${escapeHtml(evidence.reason)}</p>
<ul>${evidence.evidence.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul>
${evidence.usage ? `<p>Judge usage: ${evidence.usage.source === "host" ? `${evidence.usage.inputTokens ?? "?"} input / ${evidence.usage.outputTokens ?? "?"} output tokens` : "unavailable"}</p>` : ""}`;
}

function renderObserved(evidence: NonNullable<BenchmarkAssertionEvidence["observed"]>): string {
  return `<p>Observed <code>${escapeHtml(evidence.selector)}</code>${evidence.truncated ? " (truncated)" : ""}</p><pre>${escapeHtml(JSON.stringify(evidence.actual, null, 2) ?? "null")}</pre>`;
}

function renderGrade(grade: BenchmarkGrade): string {
  return `${grade.error ? `<p>Grading error (unscored): ${escapeHtml(grade.error)}</p>` : ""}${grade.assertions.map((assertion) => {
    const command = assertion.command;
    return `<div><p>${escapeHtml(assertion.kind)}${assertion.path ? ` · ${escapeHtml(assertion.path)}` : ""}: ${assertion.skipped ? "skipped" : assertion.passed ? "pass" : "fail"}${assertion.detail ? ` — ${escapeHtml(assertion.detail)}` : ""}</p>${command
      ? `<p>Command: ${escapeHtml(command.status)}; exit code: ${command.exitCode ?? "unavailable"}; ${command.durationMs} ms; cleanup confirmed: ${command.terminationConfirmed ? "yes" : "no"}${command.truncated ? "; output truncated" : ""}</p><pre>${escapeHtml(command.stdout)}</pre><pre>${escapeHtml(command.stderr)}</pre>`
      : ""}${assertion.observed ? renderObserved(assertion.observed) : ""}${assertion.judge ? renderJudge(assertion.judge) : ""}</div>`;
  }).join("")}`;
}

function renderWorkspace(trial: BenchmarkTrial): string {
  const workspace = trial.workspace;
  if (!workspace) return "";
  const capture = workspace.capture;
  const marker = capture?.completeness === "partial"
    ? `<p>Partial workspace capture (trial status: ${escapeHtml(capture.trialStatus)}; reason: ${escapeHtml(capture.reason ?? "unknown")}): ${capture.files} files, ${capture.bytes} bytes saved, ${capture.omittedFiles === null ? "unknown" : capture.omittedFiles} omitted; artifacts: <code>${escapeHtml(workspace.artifactDirectory)}</code></p>`
    : "";
  return `<h3>Workspace changes</h3>${marker}<p>Artifacts: <code>${escapeHtml(workspace.artifactDirectory)}</code></p><p>Fixture ${escapeHtml(workspace.fixtureDigest)}; result ${escapeHtml(workspace.resultDigest)}</p>${workspace.changes.length
    ? workspace.changes.map(change => `<details><summary>${escapeHtml(change.path)} · ${escapeHtml(change.kind)}</summary><p>Executable: ${change.beforeExecutable ?? "absent"} → ${change.afterExecutable ?? "absent"}</p>${change.contentOmitted ? "<p>Binary or oversized content omitted from this preview; inspect the saved files.</p>" : ""}<h4>Before</h4><pre>${escapeHtml(change.beforeText ?? "(no text preview)")}</pre><h4>After</h4><pre>${escapeHtml(change.afterText ?? "(no text preview)")}</pre></details>`).join("")
    : "<p>No file changes.</p>"}`;
}

function renderToolNames(byName: Record<string, number>): string {
  const entries = Object.entries(byName).sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const top = entries.slice(0, 10);
  return top.length ? top.map(([name, count]) => `${escapeHtml(name)} (${count})`).join(", ") + (entries.length > top.length ? `, +${entries.length - top.length} more` : "") : "none";
}

function renderGraphRow(graph: BenchmarkObservations["graphs"][number]): string {
  const nodes = graph.nodes.map(node => `${escapeHtml(node.id)}=${escapeHtml(node.status)}${node.outcome ? `(${escapeHtml(node.outcome)})` : ""}`).join(", ") || "none";
  const agents = graph.nodes.map(node => `${escapeHtml(node.id)}=${escapeHtml(node.agent)}`).join(", ") || "none";
  const edges = graph.edges.map(edge => `${escapeHtml(edge.from)}→${escapeHtml(edge.to)}(${escapeHtml(edge.outcome)})`).join(", ") || "none";
  const loops = graph.loopGroups.map(loop => `${escapeHtml(loop.id)}[${loop.nodes.map(escapeHtml).join(", ") || "none"}; max ${loop.maxTraversals}; traversals ${loop.traversals}; continue ${escapeHtml(loop.continuationOutcome)}; exit ${escapeHtml(loop.exitOutcome)}]`).join(", ") || "none";
  const terminals = graph.terminalOutcomes.map(terminal => `${escapeHtml(terminal.node)}(${escapeHtml(terminal.outcome)})`).join(", ") || "none";
  const topology = `; node agents ${agents}; edges ${edges}; loop groups ${loops}; terminal outcomes ${terminals}${graph.stopReason ? `; stop reason ${escapeHtml(graph.stopReason)}` : ""}`;
  const origin = graph.origin
    ? `; origin ${escapeHtml(graph.origin.session)} (${escapeHtml(graph.origin.relation)})${graph.origin.agent ? ` as ${escapeHtml(graph.origin.agent)}` : ""}`
    : "";
  return `<li><code>${escapeHtml(graph.id)}</code>: ${escapeHtml(graph.phase)}; attempts ${graph.attempts}; loops ${graph.loops}; nodes ${nodes}${topology}${origin}</li>`;
}

function renderObservations(observations: BenchmarkObservations | undefined): string {
  if (!observations) return "";
  const graphRows = observations.graphs.map(renderGraphRow).join("");
  const loopRows = observations.loops.map((loop) => `<li><code>${escapeHtml(loop.agent)}</code>: ${escapeHtml(loop.phase)}; rounds ${loop.rounds}/${loop.total}; failed ${loop.failed ? "yes" : "no"}</li>`).join("");
  const functionRows = Object.entries(observations.functions.states).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, state]) => `<li><code>${escapeHtml(name)}</code>: ${escapeHtml(state.phase)}; turn ${state.turn}; evidence ${state.evidence.map(escapeHtml).join(", ") || "none"}; tools ${state.tools.map(escapeHtml).join(", ") || "none"}</li>`).join("");
  const hookRows = Object.entries(observations.hooks).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, hook]) => `<li><code>${escapeHtml(name)}</code> (${escapeHtml(hook.roleId)}): ${hook.invocations} calls, ${hook.failures} failures; events ${hook.events.map(escapeHtml).join(", ")}</li>`).join("");
  const team = observations.team;
  const trace = `<dt>Trace</dt><dd>Sessions ${observations.sessions.length} stored (${observations.trace.sessions.total} total); File events ${observations.fileEvents.length} stored (${observations.trace.fileEvents.total} total); sources fsObserved=${observations.trace.sources.fsObserved ? "yes" : "no"}, subagentStart=${observations.trace.sources.subagentStart ? "yes" : "no"}, sessionCreated=${observations.trace.sources.sessionCreated ? "yes" : "no"}, graphOrigin=${observations.trace.sources.graphOrigin ? "yes" : "no"}; truncated ${observations.trace.sessions.total > observations.trace.sessions.stored || observations.trace.fileEvents.total > observations.trace.fileEvents.stored ? "yes" : "no"}</dd>`;
  return `<h3>Observations</h3>
<dl><dt>Turns</dt><dd>${observations.turns.count} started; ${observations.turns.completed} completed</dd>
<dt>Tools</dt><dd>${observations.tools.total} calls; ${observations.tools.errors} errors; ${renderToolNames(observations.tools.byName)}</dd>
<dt>Team</dt><dd>${team.reported ? `reported; ${team.teams} teams; ${team.members} members; ${team.peerSessions} peer sessions; ${team.events} events; ${team.peerMessages} peer messages; ${team.turns} turns; ${team.deliveries} deliveries; ${team.errors} errors` : "not reported"}</dd>
<dt>Memory</dt><dd>${observations.memory.available ? `${observations.memory.total} entries` : "unavailable"}</dd>
<dt>Subagents</dt><dd>${observations.subagents.sessions} sessions; ${observations.subagents.graphNodes} graph nodes; ${observations.subagents.teamMembers} team members</dd>
${trace}
<dt>Skills / references</dt><dd>${observations.skills.loaded.map(escapeHtml).join(", ") || "none"} / ${observations.references.loaded.map(escapeHtml).join(", ") || "none"}</dd></dl>
${graphRows ? `<h4>Graphs</h4><ul>${graphRows}</ul>` : ""}
${loopRows ? `<h4>Loops</h4><ul>${loopRows}</ul>` : ""}
${functionRows ? `<h4>Functions</h4><p>Active: ${observations.functions.active.map(escapeHtml).join(", ") || "none"}; ${observations.functions.sessions} sessions with active functions</p><ul>${functionRows}</ul>` : ""}
${hookRows ? `<h4>Hooks</h4><ul>${hookRows}</ul>` : ""}`;
}

function renderInteractions(trial: BenchmarkTrial): string {
  const evidence = trial.result.interactions;
  if (!evidence) return "";
  const counts = evidence.counts;
  const rows = evidence.asks.map((ask) => {
    const answers = ask.answers === null
      ? "none"
      : ask.answers.map((answer) => `${answer.id}: ${answer.selected.join(", ") || "(no label)"}${answer.custom !== undefined ? ` + "${answer.custom}"` : ""}`).join("; ");
    const questions = ask.questions.map((question) => `<li><code>${escapeHtml(question.id)}</code>${question.header ? ` [${escapeHtml(question.header)}]` : ""}: ${escapeHtml(question.question)}${question.truncated ? " (truncated)" : ""}</li>`).join("");
    const simulator = ask.simulator;
    return `<details><summary>Ask ${ask.sequence} · ${escapeHtml(ask.outcome)} · ${escapeHtml(ask.responder)}</summary>
<p>Questions: ${ask.questionIds.map(escapeHtml).join(", ")}; rules: ${ask.ruleIds.map((id) => (id === null ? "none" : escapeHtml(id))).join(", ") || "none"}; ${ask.durationMs} ms</p>
${questions ? `<ul>${questions}</ul>` : ""}
<p>Answers: ${escapeHtml(answers)}</p>
${ask.diagnostic ? `<p>${escapeHtml(ask.diagnostic)}</p>` : ""}
${simulator ? `<p>Simulator: role ${escapeHtml(simulator.roleId ?? "none")} (${simulator.roleVerified ? "verified" : "not verified"}); preset ${escapeHtml(simulator.presetId ?? "none")} (${simulator.presetVerified ? "verified" : "not verified"}); input truncated: ${simulator.inputTruncated ? "yes" : "no"}; termination confirmed: ${simulator.terminationConfirmed ? "yes" : "no"}</p>
${simulator.activation ? `<p>Simulator activation: role ${escapeHtml(simulator.activation.roleId)}; route ${escapeHtml(simulator.activation.provider)}/${escapeHtml(simulator.activation.model)}; prompt ${escapeHtml(simulator.activation.promptDigest)}</p>` : ""}
${simulator.presetActivation ? `<p>Simulator preset: ${escapeHtml(simulator.presetActivation.id)} (${escapeHtml(simulator.presetActivation.source)}); digest ${escapeHtml(simulator.presetActivation.digest)}; prompt verified: ${simulator.presetActivation.promptVerified ? "yes" : "no"}</p>` : ""}
${simulator.usage ? `<p>Simulator usage: ${simulator.usage.source === "host" ? `${simulator.usage.inputTokens ?? "?"} input / ${simulator.usage.outputTokens ?? "?"} output tokens` : "unavailable"}</p>` : ""}` : ""}
</details>`;
  }).join("");
  return `<h3>Interaction evidence</h3>
<p>Responder: ${escapeHtml(evidence.responder)}; asks: ${evidence.asks.length + evidence.droppedAsks} (${counts.answered} answered, ${counts.aborted} aborted, ${counts.timedOut} timed out, ${counts.cancelled} cancelled, ${counts.unmatched} unmatched, ${counts.invalid} invalid, ${counts.infraError} infrastructure errors)${evidence.droppedAsks ? `; ${evidence.droppedAsks} ask detail(s) omitted` : ""}</p>
${evidence.fatal ? `<p>Interaction fatal (${escapeHtml(evidence.fatal.status)}): ${escapeHtml(evidence.fatal.diagnostic)}</p>` : ""}
${rows}`;
}

function renderTurns(trial: BenchmarkTrial): string {
  if (!trial.result.turns.length) return "";
  return `<h3>Driven turns</h3>${trial.result.turns.map((turn) => `<details><summary>Turn ${turn.index + 1}${turn.truncated ? " (truncated)" : ""}</summary><pre>${escapeHtml(turn.output)}</pre></details>`).join("")}`;
}

function renderJudgeScoreValue(value: number | null): string {
  return value === null ? "Unknown" : value.toFixed(3);
}

function renderJudgeScoreSummary(score: BenchmarkJudgeScoreSummary): string {
  const declared = score.declaredAssertions === null ? "unknown" : String(score.declaredAssertions);
  const coverage = score.assertionCoverage === null
    ? "Unknown"
    : `${(score.assertionCoverage * 100).toFixed(1)}%`;
  const reasons = Object.entries(score.unknownReasons)
    .map(([reason, count]) => `${escapeHtml(reason)}: ${count}`)
    .join(", ") || "none";
  return `Observed judge score: ${renderJudgeScoreValue(score.observedScore)}; complete judge score: ${renderJudgeScoreValue(score.score)}; judge-eligible: ${score.eligible ? "yes" : "no"}; weighting: equal weight per case; per-trial mean over valid llm_judge assertions; unknown is never 0; provenance: ${escapeHtml(score.provenance)}${score.provenance === "derived" ? " (legacy record; counts derived from judge evidence)" : ""}; judge assertions: ${score.scoredAssertions}/${declared} (${coverage}); trials: ${score.scoredTrials} scored / ${score.completeTrials} complete / ${score.unknownTrials} unknown / ${score.missingTrials} missing (${score.trials} planned); unknown reasons: ${reasons}`;
}

function percentagePoints(value: number | null): string {
  return value === null ? "Unavailable" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`;
}

function renderCandidateSection(run: BenchmarkRunRecord, summary: BenchmarkRunSummary): string {
  if (!run.candidates || !summary.candidates) return "";
  const list = run.candidates.map((candidate) => {
    const preset = candidate.targetPreset
      ? `${escapeHtml(candidate.targetPreset.id)} (${escapeHtml(candidate.targetPreset.source)}); digest <code>${escapeHtml(candidate.targetPreset.digest)}</code>`
      : "none";
    const roles = candidate.roles.map((role) => `${escapeHtml(role.id)} (${escapeHtml(role.digest)})`).join(", ");
    return `<li><code>${escapeHtml(candidate.id)}</code>: primary role ${escapeHtml(candidate.primaryRoleId)}; route ${escapeHtml(candidate.provider)}/${escapeHtml(candidate.model)}; preset ${preset}; role digest <code>${escapeHtml(candidate.roleDigest)}</code>; roles ${roles}</li>`;
  }).join("");
  const summaryRows = summary.candidates.map((candidate) => `<tr><td>${escapeHtml(candidate.candidateId)}</td><td>${escapeHtml(candidate.primaryRoleId)}</td><td>${candidate.recordedTrials}/${candidate.plannedTrials}</td><td>${candidate.passedTrials}</td><td>${candidate.failedTrials}</td><td>${candidate.unscoredTrials}</td><td>${percent(candidate.successRate)}</td><td>${renderJudgeScoreValue(candidate.judgeScore.observedScore)}</td><td>${renderJudgeScoreValue(candidate.judgeScore.score)}</td><td>${candidate.judgeScore.assertionCoverage === null ? "Unknown" : percent(candidate.judgeScore.assertionCoverage)}</td></tr>`).join("");
  const candidateIds = summary.candidates.map((candidate) => candidate.candidateId).sort();
  const pairs = [];
  for (let left = 0; left < candidateIds.length; left++) {
    for (let right = left + 1; right < candidateIds.length; right++) {
      pairs.push(compareBenchmarkCandidates(run, candidateIds[left]!, candidateIds[right]!));
    }
  }
  const pairRows = pairs.map((comparison) => {
    const judgeDelta = comparison.judgeScoreDelta === null
      ? `Unavailable${comparison.judgeScoreReason ? ` (${escapeHtml(comparison.judgeScoreReason)})` : ""}`
      : comparison.judgeScoreDelta.toFixed(3);
    return `<tr><td>${escapeHtml(comparison.baselineCandidateId)}</td><td>${escapeHtml(comparison.candidateCandidateId)}</td><td>${escapeHtml(comparison.baseline.primaryRoleId)}</td><td>${escapeHtml(comparison.candidate.primaryRoleId)}</td><td>${comparison.crossRole ? "cross-role" : "same-role"}</td><td>${percent(comparison.baseline.successRate)}</td><td>${percent(comparison.candidate.successRate)}</td><td>${percentagePoints(comparison.successRateDelta)}</td><td>${judgeDelta}</td></tr>`;
  }).join("");
  const pairDetails = pairs.map((comparison) => {
    const caseRows = comparison.cases.map((item) => {
      const judgeDelta = item.judgeScoreDelta === null
        ? `Unavailable${item.judgeScoreReason ? ` (${escapeHtml(item.judgeScoreReason)})` : ""}`
        : item.judgeScoreDelta.toFixed(3);
      return `<tr><td>${escapeHtml(item.caseId)}</td><td>${percent(item.baseline?.successRate ?? null)}</td><td>${percent(item.candidate?.successRate ?? null)}</td><td>${percentagePoints(item.successRateDelta)}</td><td>${renderJudgeScoreValue(item.baseline?.judgeScore.observedScore ?? null)}</td><td>${renderJudgeScoreValue(item.candidate?.judgeScore.observedScore ?? null)}</td><td>${judgeDelta}</td></tr>`;
    }).join("");
    const warnings = comparison.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("");
    return `<details><summary>${escapeHtml(comparison.baselineCandidateId)} vs ${escapeHtml(comparison.candidateCandidateId)} case details</summary>${warnings ? `<ul>${warnings}</ul>` : ""}<table><thead><tr><th>Case</th><th>Baseline success</th><th>Candidate success</th><th>Success change</th><th>Baseline judge</th><th>Candidate judge</th><th>Judge change</th></tr></thead><tbody>${caseRows}</tbody></table></details>`;
  }).join("");
  return `<h2>Candidates</h2><p>Descriptive candidate comparisons across declared candidate conditions; no statistical significance tests or confidence intervals are computed.</p><ul>${list}</ul>
<h3>Candidate summaries</h3><table><thead><tr><th>Candidate</th><th>Primary role</th><th>Trials</th><th>Passed</th><th>Failed</th><th>Unscored</th><th>Success rate</th><th>Judge observed</th><th>Judge complete</th><th>Judge coverage</th></tr></thead><tbody>${summaryRows}</tbody></table>
<h3>Candidate-to-candidate comparisons</h3><table><thead><tr><th>Baseline</th><th>Candidate</th><th>Baseline primary</th><th>Candidate primary</th><th>Condition</th><th>Baseline success</th><th>Candidate success</th><th>Success change</th><th>Judge change</th></tr></thead><tbody>${pairRows}</tbody></table>
${pairDetails}`;
}

function renderTrialJudgeDetail(trial: BenchmarkTrial, detail: BenchmarkJudgeTrialScore | undefined): string {
  if (!detail) return "";
  const coverage = detail.coverage === null ? "unknown" : `${(detail.coverage * 100).toFixed(1)}%`;
  const rows = detail.assertions.map((assertion) => `<li>llm_judge #${assertion.assertionIndex + 1}: ${escapeHtml(assertion.status)}; score ${assertion.score === null ? "unknown" : assertion.score.toFixed(3)}; passed: ${assertion.passed ? "yes" : "no"}; counted: ${assertion.counted ? "yes" : "no"}${assertion.reason ? `; reason: ${escapeHtml(assertion.reason)}` : ""}</li>`).join("");
  return `<h3>Judge score</h3><p>Observed judge score: ${renderJudgeScoreValue(detail.score)}; complete: ${detail.complete ? "yes" : "no"}; counted: ${detail.counted ? "yes" : "no"}${detail.reason ? `; reason: ${escapeHtml(detail.reason)}` : ""}; valid assertions: ${detail.validAssertions}/${detail.declaredAssertions ?? "unknown"} (${coverage})</p>${rows ? `<ul>${rows}</ul>` : ""}`;
}

export function renderBenchmarkHtml(run: BenchmarkRunRecord): string {
  const summary = summarizeBenchmarkRun(run);
  const judgeTrials = new Map(describeBenchmarkJudgeTrials(run).map((item) => [item.trialId, item]));
  const caseRows = summary.cases.map((item) => `<tr><td>${escapeHtml(item.caseId)}</td><td>${item.trials}</td><td>${item.passed}</td><td>${item.failed}</td><td>${item.unscored}</td><td>${percent(item.successRate)}</td><td>${renderJudgeScoreValue(item.judgeScore.observedScore)}</td><td>${renderJudgeScoreValue(item.judgeScore.score)}</td><td>${item.judgeScore.assertionCoverage === null ? "Unknown" : percent(item.judgeScore.assertionCoverage)}</td></tr>`).join("\n");
  const roleList = run.roles.map((role) => `<li><code>${escapeHtml(role.id)}</code>${role.id === run.primaryRoleId ? " (primary)" : ""}: ${escapeHtml(role.digest)}</li>`).join("");
  const primaryRow = run.candidates === undefined
    ? `<dt>Primary role</dt><dd>${escapeHtml(run.primaryRoleId ?? "")}</dd>`
    : `<dt>Candidate conditions</dt><dd>${run.candidates.map((candidate) => `<code>${escapeHtml(candidate.id)}</code> (primary role ${escapeHtml(candidate.primaryRoleId)}; route ${escapeHtml(candidate.provider)}/${escapeHtml(candidate.model)})`).join("; ")}</dd>`;
  const trials = run.trials.map((trial) => `<details><summary>${trial.candidateId ? `${escapeHtml(trial.candidateId)} · ` : ""}${escapeHtml(trial.caseId)} · repetition ${trial.repetition + 1} · ${escapeHtml(trial.result.status)} · ${verdict(trial)}</summary>
<p>Termination confirmed: ${trial.result.terminationConfirmed ? "yes" : "no"}; duration: ${trial.result.durationMs} ms; stop reason: ${escapeHtml(trial.result.stopReason)}</p>
${trial.result.runtime ? `<p>Runtime: dsh ${escapeHtml(trial.result.runtime.dshVersion)}; rolebox ${escapeHtml(trial.result.runtime.roleboxVersion)}</p>` : "<p>Runtime versions: unknown</p>"}
${trial.result.presetActivation ? `<p>Preset: ${escapeHtml(trial.result.presetActivation.id)} (${escapeHtml(trial.result.presetActivation.source)}); digest ${escapeHtml(trial.result.presetActivation.digest)}; ${trial.result.presetActivation.moduleCount} active modules (${escapeHtml(trial.result.presetActivation.modulesDigest)}); prompt verified: ${trial.result.presetActivation.promptVerified ? "yes" : "no"}</p>` : ""}
${trial.result.interruptionReason ? `<p>Interruption reason: ${escapeHtml(trial.result.interruptionReason)}</p>` : ""}
${trial.result.diagnostic ? `<p>${escapeHtml(trial.result.diagnostic)}</p>` : ""}
${renderProgress(trial)}
${renderTurns(trial)}${trial.result.finalReply
    ? `<h3>Final reply</h3><p>Async wake source: ${escapeHtml(trial.result.finalReply.source)}; turn ${trial.result.finalReply.turn + 1}${trial.result.finalReply.truncated ? " (truncated)" : ""}</p><pre>${escapeHtml(trial.result.finalReply.output)}</pre>`
    : `<pre>${escapeHtml(trial.result.output)}</pre>`}${renderTrialJudgeDetail(trial, judgeTrials.get(trial.id))}${renderGrade(trial.grade)}${renderInteractions(trial)}${renderObservations(trial.result.observations)}${renderWorkspace(trial)}</details>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(run.suiteId)} benchmark</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:1100px;margin:3rem auto;padding:0 1.5rem;color:#182030;background:#fafbfc}h1,h2{line-height:1.2}h3,h4{margin:.5rem 0}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #ccd2dc}dt{font-weight:600}dd{margin:0 0 .75rem}details{border:1px solid #ccd2dc;border-radius:6px;padding:.75rem;margin:.75rem 0}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f0f2f5;padding:1rem}code{overflow-wrap:anywhere}</style></head><body>
<h1>${escapeHtml(run.suiteId)}</h1><p>Run <code>${escapeHtml(run.id)}</code> · ${escapeHtml(run.status)} · trusted process isolation</p>
<p>Started ${escapeHtml(run.startedAt)}${run.completedAt ? `; completed ${escapeHtml(run.completedAt)}` : ""}. Local plugins and tools execute with the current user's operating-system permissions.</p>
<dl>${primaryRow}<dt>Roles</dt><dd><ul>${roleList}</ul></dd>
<dt>Task success (equal weight per case)</dt><dd>${percent(summary.successRate)}</dd><dt>Observed case success</dt><dd>${percent(summary.observedCaseSuccessRate)}${summary.successRate === null ? " — incomplete observations; not an overall result" : ""}</dd>
<dt>Observed judge score</dt><dd>${renderJudgeScoreValue(summary.judgeScore.observedScore)}</dd><dt>Complete judge score</dt><dd>${renderJudgeScoreValue(summary.judgeScore.score)}${summary.judgeScore.score === null ? " — incomplete or unavailable judge-score coverage; not an overall result" : ""}</dd>
<dt>Judge score coverage</dt><dd>${renderJudgeScoreSummary(summary.judgeScore)}</dd>
<dt>Coverage</dt><dd>${summary.validTrials}/${summary.plannedTrials} scored (${percent(summary.coverage)}); ${summary.unscoredTrials} unscored; ${summary.missingTrials} missing</dd>
<dt>Execution states</dt><dd>${Object.entries(summary.statuses).map(([status, count]) => `${status}: ${count}`).join("; ")}</dd>
<dt>Input tokens</dt><dd>${renderUsage(summary.usage.inputTokens)}</dd><dt>Output tokens</dt><dd>${renderUsage(summary.usage.outputTokens)}</dd><dt>Cost (USD)</dt><dd>${renderUsage(summary.usage.costUsd)}</dd>
${summary.budget !== undefined ? renderBudget(summary.budget) : ""}
<dt>Judge input tokens</dt><dd>${renderUsage(summary.judgeUsage.inputTokens)}</dd><dt>Judge output tokens</dt><dd>${renderUsage(summary.judgeUsage.outputTokens)}</dd><dt>Judge cost (USD)</dt><dd>${renderUsage(summary.judgeUsage.costUsd)}</dd>
${run.interaction ? `<dt>Interaction</dt><dd>${escapeHtml(run.interaction.responder)}${run.interaction.scriptDigest ? `; script digest <code>${escapeHtml(run.interaction.scriptDigest)}</code>` : ""}${run.interaction.simulator ? `; simulator ${escapeHtml(run.interaction.simulator.provider)}/${escapeHtml(run.interaction.simulator.model)}; timeout ${run.interaction.simulator.timeoutMs} ms${run.interaction.simulator.role ? `; role ${escapeHtml(run.interaction.simulator.role.id)} (${escapeHtml(run.interaction.simulator.role.digest)})` : ""}${run.interaction.simulator.preset ? `; preset ${escapeHtml(run.interaction.simulator.preset.id)} (${escapeHtml(run.interaction.simulator.preset.source)}, ${escapeHtml(run.interaction.simulator.preset.digest)})` : ""}` : ""}</dd>
<dt>Simulator input tokens</dt><dd>${renderUsage(summary.interactionUsage.inputTokens)}</dd><dt>Simulator output tokens</dt><dd>${renderUsage(summary.interactionUsage.outputTokens)}</dd><dt>Simulator cost (USD)</dt><dd>${renderUsage(summary.interactionUsage.costUsd)}</dd>` : ""}
<dt>Suite digest</dt><dd><code>${escapeHtml(run.suiteDigest)}</code></dd><dt>Role digest</dt><dd><code>${escapeHtml(run.roleDigest)}</code></dd>
${run.targetPreset ? `<dt>Target preset</dt><dd>${escapeHtml(run.targetPreset.id)} (${escapeHtml(run.targetPreset.source)}); <code>${escapeHtml(run.targetPreset.digest)}</code></dd>` : ""}
${run.judge ? `<dt>Judge</dt><dd>${escapeHtml(run.judge.provider)}/${escapeHtml(run.judge.model)}; timeout ${run.judge.timeoutMs} ms${run.judge.roles ? `; default role ${escapeHtml(run.judge.role ?? "none")}; roles ${run.judge.roles.map((role) => `${escapeHtml(role.id)} (${escapeHtml(role.digest)})`).join(", ")}` : ""}${run.judge.presets ? `; default preset ${escapeHtml(run.judge.preset ?? "none")}; presets ${run.judge.presets.map((preset) => `${escapeHtml(preset.id)} (${escapeHtml(preset.source)}, ${escapeHtml(preset.digest)})`).join(", ")}` : ""}</dd>` : ""}
${run.gradersDigest ? `<dt>Graders digest</dt><dd><code>${escapeHtml(run.gradersDigest)}</code></dd>` : ""}</dl>
${renderCandidateSection(run, summary)}
<h2>Cases</h2><table><thead><tr><th>Case</th><th>Trials</th><th>Passed</th><th>Failed</th><th>Unscored</th><th>Observed success</th><th>Observed judge score</th><th>Complete judge score</th><th>Judge assertion coverage</th></tr></thead><tbody>${caseRows}</tbody></table>
<h2>Trial evidence</h2>${trials}</body></html>`;
}
