import { z } from "zod";
import { compositeRoleDigest } from "./digest.ts";
import { benchmarkObservationsSchema } from "./observations.ts";
import type { JsonValue } from "./json-schema.ts";
import type {
  BenchmarkAssertionEvidence,
  BenchmarkGrade,
  BenchmarkObservations,
  BenchmarkRunRecord,
  BenchmarkTrial,
  BenchmarkUsage,
  BenchmarkWorkerResult,
} from "./types.ts";
import { safeBenchmarkRelativePath } from "./workspace.ts";
import { BENCHMARK_PRESET_ID_PATTERN } from "./preset.ts";
import { BENCHMARK_ROLE_ID_PATTERN, isBenchmarkRoleId } from "./role-id.ts";

const recordName = z.string().min(1).max(128);
const quantity = z.number().finite().nonnegative();
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const roleIdSchema = z.string().regex(BENCHMARK_ROLE_ID_PATTERN).refine(isBenchmarkRoleId);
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
const usageSchema = z.object({
  inputTokens: quantity.int().nullable(), outputTokens: quantity.int().nullable(), costUsd: quantity.nullable(),
  source: z.enum(["host", "unavailable"]),
}).strict();
const safePath = z.string().max(4096).refine(safeBenchmarkRelativePath);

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
    role: z.object({ id: roleIdSchema, digest }).strict().nullable(),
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

const workspaceSchema = z.object({
  fixtureDigest: digest, resultDigest: digest, artifactDirectory: safePath,
  changes: z.array(z.object({
    path: safePath, kind: z.enum(["added", "modified", "deleted"]),
    beforeDigest: digest.nullable(), afterDigest: digest.nullable(),
    beforeText: z.string().max(16_384).nullable(), afterText: z.string().max(16_384).nullable(),
    beforeExecutable: z.boolean().nullable(), afterExecutable: z.boolean().nullable(), contentOmitted: z.boolean(),
  }).strict()).max(2_000),
}).strict();

const turnSchema = z.object({
  index: z.number().int().min(0).max(19),
  output: z.string().max(1_048_576),
  chars: z.number().int().nonnegative(),
  truncated: z.boolean(),
}).strict();

const resultSchema = z.object({
  protocolVersion: z.literal(2),
  status: z.enum(["completed", "task_failure", "task_timeout", "infra_error", "invalid", "cancelled"]),
  output: z.string().max(4_194_304),
  turns: z.array(turnSchema).max(20),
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

const runSchema = z.object({
  schemaVersion: z.literal(2),
  id: recordName,
  suiteId: recordName,
  suiteDigest: digest,
  primaryRoleId: recordName,
  roles: z.array(z.object({ id: recordName, digest }).strict()).min(1).max(17),
  roleDigest: digest,
  startedAt: z.string().datetime(),
  completedAt: z.string().datetime().optional(),
  status: z.enum(["running", "completed", "incomplete"]),
  isolation: z.literal("trusted-process"),
  plannedTrials: z.number().int().min(1).max(20_000),
  caseIds: z.array(recordName).min(1).max(1_000),
  repetitions: z.number().int().min(1).max(20),
  targetPreset: presetRefSchema.optional(),
  judge: z.object({
    provider: z.string().min(1).max(4_096),
    model: z.string().min(1).max(4_096),
    timeoutMs: z.number().int().min(1_000).max(600_000),
    role: roleIdSchema.nullable().optional(),
    roles: z.array(z.object({ id: roleIdSchema, digest }).strict()).min(1).max(16).optional(),
    preset: presetIdSchema.nullable().optional(),
    presets: z.array(presetRefSchema).min(1).max(16).optional(),
  }).strict().optional(),
  gradersDigest: digest.optional(),
  interaction: interactionRecordSchema.optional(),
  trials: z.array(z.object({
    id: recordName,
    caseId: recordName,
    repetition: z.number().int().nonnegative(),
    result: resultSchema,
    grade: gradeSchema,
    workspace: workspaceSchema.optional(),
  }).strict()).max(20_000),
}).strict();

type ParsedBenchmarkRun = z.infer<typeof runSchema>;
type ParsedBenchmarkTrial = ParsedBenchmarkRun["trials"][number];

function validateRunPlan(run: ParsedBenchmarkRun): void {
  const caseIds = new Set(run.caseIds);
  if (caseIds.size !== run.caseIds.length || run.plannedTrials !== run.caseIds.length * run.repetitions) {
    throw new Error("Benchmark result has an inconsistent trial plan");
  }
  const roleIds = run.roles.map((role) => role.id);
  if (new Set(roleIds).size !== roleIds.length) throw new Error("Benchmark result has duplicate role ids");
  if (roleIds.some((id, index) => index > 0 && roleIds[index - 1]! > id)) {
    throw new Error("Benchmark result roles must be sorted by id");
  }
  if (compositeRoleDigest(run.roles) !== run.roleDigest) {
    throw new Error("Benchmark result role digest does not match its roles");
  }
  if (!roleIds.includes(run.primaryRoleId)) {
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

function validateObservationCrossChecks(observations: BenchmarkObservations, run: ParsedBenchmarkRun): void {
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
  const roleIds = new Set(run.roles.map((role) => role.id));
  for (const hook of Object.values(observations.hooks)) {
    if (!roleIds.has(hook.roleId)) throw new Error("Benchmark hook observations reference an unknown role");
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

function validateAssertionEvidence(trial: ParsedBenchmarkTrial, run: ParsedBenchmarkRun): void {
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
  if (trial.result.status !== "completed" || !trial.result.terminationConfirmed) {
    throw new Error("Benchmark workspace evidence requires confirmed task completion");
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

function validateTrialPresetEvidence(trial: ParsedBenchmarkTrial, run: ParsedBenchmarkRun): void {
  const activation = trial.result.presetActivation;
  if (activation === undefined) return;
  if (run.targetPreset === undefined) {
    throw new Error("Benchmark preset activation requires a target preset configuration");
  }
  if (activation.id !== run.targetPreset.id) {
    throw new Error("Benchmark preset activation does not name the selected target preset");
  }
  if (activation.digest !== run.targetPreset.digest || activation.source !== run.targetPreset.source) {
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
}

function validateResultClaims(trial: ParsedBenchmarkTrial, run: ParsedBenchmarkRun): void {
  const result = trial.result;
  if (result.status === "completed") {
    if (!result.activation) throw new Error("Benchmark result claims completion without activation evidence");
    if (result.activation.roleId !== run.primaryRoleId) throw new Error("Benchmark activation does not name the primary role");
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
  if (result.observations) validateObservationCrossChecks(result.observations, run);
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

function validateTrials(run: ParsedBenchmarkRun): void {
  const caseIds = new Set(run.caseIds);
  const trialIds = new Set<string>();
  const trialKeys = new Set<string>();
  for (const trial of run.trials) {
    const key = JSON.stringify([trial.caseId, trial.repetition]);
    if (!caseIds.has(trial.caseId) || trial.repetition >= run.repetitions || trialIds.has(trial.id) || trialKeys.has(key)) {
      throw new Error("Benchmark result has duplicate or unplanned trials");
    }
    trialIds.add(trial.id);
    trialKeys.add(key);
    validateAssertionEvidence(trial, run);
    validateWorkspaceEvidence(trial);
    validateTrialPresetEvidence(trial, run);
    validateInteractionEvidence(trial, run);
    validateTurns(trial);
    validateResultClaims(trial, run);
    validateGradeConsistency(trial);
  }
}

function validateRunCompletion(run: ParsedBenchmarkRun): void {
  if (run.status === "completed" && (run.trials.length !== run.plannedTrials
    || run.trials.some((trial) => trial.grade.verdict === "unscored" || trial.grade.terminationConfirmed === false || !trial.result.terminationConfirmed)
    || !run.completedAt)) {
    throw new Error("Benchmark result claims completion without complete scored observations");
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
  validateRunCompletion(run);
  return run as BenchmarkRunRecord;
}

export interface BenchmarkCaseSummary {
  caseId: string;
  plannedTrials: number;
  trials: number;
  passed: number;
  failed: number;
  unscored: number;
  successRate: number | null;
}

export interface BenchmarkUsageSummary {
  observed: number | null;
  knownTrials: number;
  unknownTrials: number;
  complete: boolean;
}

export interface BenchmarkRunSummary {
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
  statuses: Record<BenchmarkWorkerResult["status"], number>;
  cases: BenchmarkCaseSummary[];
  usage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  judgeUsage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  interactionUsage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
}

type UsageKey = "inputTokens" | "outputTokens" | "costUsd";

function usableUsage(usage: BenchmarkUsage | undefined, key: UsageKey): usage is BenchmarkUsage & Record<UsageKey, number> {
  return !!usage && usage.source === "host" && typeof usage[key] === "number" && Number.isFinite(usage[key]) && usage[key]! >= 0;
}

function usageSummary(run: BenchmarkRunRecord, key: UsageKey): BenchmarkUsageSummary {
  const known = run.trials.map((trial) => trial.result.usage).filter((usage) => usableUsage(usage, key));
  const unknownTrials = Math.max(run.plannedTrials, run.trials.length) - known.length;
  return {
    observed: known.length ? known.reduce((sum, usage) => sum + usage[key], 0) : null,
    knownTrials: known.length,
    unknownTrials,
    complete: run.status === "completed" && unknownTrials === 0,
  };
}

function judgeUsageSummary(run: BenchmarkRunRecord, key: UsageKey): BenchmarkUsageSummary {
  const evidence = run.trials.flatMap((trial) => trial.grade.assertions.flatMap((assertion) => assertion.judge ? [assertion.judge] : []));
  const known = evidence.map((entry) => entry.usage).filter((usage) => usableUsage(usage, key));
  const unknownTrials = evidence.length - known.length;
  return {
    observed: known.length ? known.reduce((sum, usage) => sum + usage[key], 0) : null,
    knownTrials: known.length,
    unknownTrials,
    complete: run.status === "completed" && evidence.length > 0 && unknownTrials === 0,
  };
}

/**
 * Simulator usage is reported separately from the target and the judge: an
 * independent answer channel must never change the target's score or deltas.
 * Every simulator ask is one entry; an ask without usable host usage stays in
 * the denominator as unknown so a partial total is never marked complete.
 */
function interactionUsageSummary(run: BenchmarkRunRecord, key: UsageKey): BenchmarkUsageSummary {
  const usage = run.trials.flatMap((trial) => {
    const evidence = trial.result.interactions;
    if (evidence?.responder !== "simulator") return [];
    const detailed = evidence.asks.map((ask) => ask.simulator?.usage);
    // Asks omitted by the evidence cap have no simulator detail, so their
    // usage is unknown but they still count as entries in the denominator.
    const dropped = Array.from(
      { length: evidence.droppedAsks },
      () => undefined as BenchmarkUsage | undefined,
    );
    return [...detailed, ...dropped];
  });
  const known = usage.filter((entry) => usableUsage(entry, key));
  const unknownTrials = usage.length - known.length;
  return {
    observed: known.length ? known.reduce((sum, entry) => sum + entry[key], 0) : null,
    knownTrials: known.length,
    unknownTrials,
    complete: run.status === "completed" && usage.length > 0 && unknownTrials === 0,
  };
}

function verdict(trial: BenchmarkTrial): "pass" | "fail" | "unscored" {
  if (trial.grade.error || trial.grade.terminationConfirmed === false) return "unscored";
  if (trial.result.status === "task_timeout" || trial.result.status === "task_failure") return "fail";
  if (trial.result.status !== "completed" || !trial.result.terminationConfirmed) return "unscored";
  return trial.grade.verdict;
}

export function summarizeBenchmarkRun(run: BenchmarkRunRecord): BenchmarkRunSummary {
  const statuses: BenchmarkRunSummary["statuses"] = {
    completed: 0, task_failure: 0, task_timeout: 0, infra_error: 0, invalid: 0, cancelled: 0,
  };
  const byCase = new Map<string, BenchmarkCaseSummary>(run.caseIds.map((caseId) => [caseId, {
    caseId, plannedTrials: run.repetitions, trials: 0, passed: 0, failed: 0, unscored: 0, successRate: null,
  }]));
  for (const trial of run.trials) {
    statuses[trial.result.status] += 1;
    const item = byCase.get(trial.caseId);
    if (!item) throw new Error("Benchmark run contains a trial outside its case plan");
    item.trials += 1;
    const grade = verdict(trial);
    if (grade === "pass") item.passed += 1;
    else if (grade === "fail") item.failed += 1;
    else item.unscored += 1;
    byCase.set(trial.caseId, item);
  }
  const cases = [...byCase.values()];
  for (const item of cases) item.successRate = item.passed + item.failed ? item.passed / (item.passed + item.failed) : null;
  const scoredCases = cases.filter((item) => item.successRate !== null);
  const observedCaseSuccessRate = scoredCases.length
    ? scoredCases.reduce((sum, item) => sum + item.successRate!, 0) / scoredCases.length : null;
  const passedTrials = cases.reduce((sum, item) => sum + item.passed, 0);
  const failedTrials = cases.reduce((sum, item) => sum + item.failed, 0);
  const validTrials = passedTrials + failedTrials;
  const missingTrials = Math.max(0, run.plannedTrials - run.trials.length);
  const complete = run.status === "completed" && run.plannedTrials > 0 && validTrials === run.plannedTrials
    && run.trials.length === run.plannedTrials && cases.every((item) => item.trials === item.plannedTrials)
    && run.trials.every((trial) => trial.result.terminationConfirmed && trial.grade.terminationConfirmed !== false);
  return {
    plannedTrials: run.plannedTrials,
    recordedTrials: run.trials.length,
    validTrials,
    passedTrials,
    failedTrials,
    unscoredTrials: run.trials.length - validTrials,
    missingTrials,
    coverage: run.plannedTrials > 0 ? Math.min(1, validTrials / run.plannedTrials) : 0,
    successRate: complete ? observedCaseSuccessRate : null,
    observedCaseSuccessRate,
    statuses,
    cases,
    usage: {
      inputTokens: usageSummary(run, "inputTokens"),
      outputTokens: usageSummary(run, "outputTokens"),
      costUsd: usageSummary(run, "costUsd"),
    },
    judgeUsage: {
      inputTokens: judgeUsageSummary(run, "inputTokens"),
      outputTokens: judgeUsageSummary(run, "outputTokens"),
      costUsd: judgeUsageSummary(run, "costUsd"),
    },
    interactionUsage: {
      inputTokens: interactionUsageSummary(run, "inputTokens"),
      outputTokens: interactionUsageSummary(run, "outputTokens"),
      costUsd: interactionUsageSummary(run, "costUsd"),
    },
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function percent(value: number | null): string {
  return value === null ? "Unknown" : `${(value * 100).toFixed(1)}%`;
}

function renderUsage(summary: BenchmarkUsageSummary): string {
  if (summary.observed === null) return `Unknown (${summary.unknownTrials} entries without observations)`;
  return `${summary.observed.toLocaleString("en-US", { maximumFractionDigits: 6 })}${summary.complete ? "" : " observed (partial)"}; ${summary.knownTrials} known, ${summary.unknownTrials} unknown`;
}

function renderJudge(evidence: NonNullable<BenchmarkAssertionEvidence["judge"]>): string {
  const activation = evidence.activation;
  const preset = evidence.preset;
  return `<p>Judge: ${escapeHtml(evidence.verdict)}; score ${evidence.score.toFixed(3)}${evidence.inputTruncated ? "; input truncated" : ""}${activation ? `; role ${escapeHtml(activation.roleId)}` : ""}${preset ? `; preset ${escapeHtml(preset.id)}` : ""}</p>
${activation ? `<p>Judge activation: role ${escapeHtml(activation.roleId)}; route ${escapeHtml(activation.provider)}/${escapeHtml(activation.model)}; prompt ${escapeHtml(activation.promptDigest)}; role digest ${escapeHtml(activation.roleDigest)}</p>` : ""}
${preset ? `<p>Judge preset: ${escapeHtml(preset.id)} (${escapeHtml(preset.source)}); digest ${escapeHtml(preset.digest)}; ${preset.moduleCount} active modules (${escapeHtml(preset.modulesDigest)}); prompt verified: ${preset.promptVerified ? "yes" : "no"}</p>` : ""}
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
  return `<h3>Workspace changes</h3><p>Artifacts: <code>${escapeHtml(workspace.artifactDirectory)}</code></p><p>Fixture ${escapeHtml(workspace.fixtureDigest)}; result ${escapeHtml(workspace.resultDigest)}</p>${workspace.changes.length
    ? workspace.changes.map(change => `<details><summary>${escapeHtml(change.path)} · ${escapeHtml(change.kind)}</summary><p>Executable: ${change.beforeExecutable ?? "absent"} → ${change.afterExecutable ?? "absent"}</p>${change.contentOmitted ? "<p>Binary or oversized content omitted from this preview; inspect the saved files.</p>" : ""}<h4>Before</h4><pre>${escapeHtml(change.beforeText ?? "(no text preview)")}</pre><h4>After</h4><pre>${escapeHtml(change.afterText ?? "(no text preview)")}</pre></details>`).join("")
    : "<p>No file changes.</p>"}`;
}

function renderToolNames(byName: Record<string, number>): string {
  const entries = Object.entries(byName).sort((left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  const top = entries.slice(0, 10);
  return top.length ? top.map(([name, count]) => `${escapeHtml(name)} (${count})`).join(", ") + (entries.length > top.length ? `, +${entries.length - top.length} more` : "") : "none";
}

function renderObservations(observations: BenchmarkObservations | undefined): string {
  if (!observations) return "";
  const graphRows = observations.graphs.map((graph) => `<li><code>${escapeHtml(graph.id)}</code>: ${escapeHtml(graph.phase)}; attempts ${graph.attempts}; loops ${graph.loops}; nodes ${graph.nodes.map(node => `${escapeHtml(node.id)}=${escapeHtml(node.status)}${node.outcome ? `(${escapeHtml(node.outcome)})` : ""}`).join(", ") || "none"}</li>`).join("");
  const loopRows = observations.loops.map((loop) => `<li><code>${escapeHtml(loop.agent)}</code>: ${escapeHtml(loop.phase)}; rounds ${loop.rounds}/${loop.total}; failed ${loop.failed ? "yes" : "no"}</li>`).join("");
  const functionRows = Object.entries(observations.functions.states).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, state]) => `<li><code>${escapeHtml(name)}</code>: ${escapeHtml(state.phase)}; turn ${state.turn}; evidence ${state.evidence.map(escapeHtml).join(", ") || "none"}; tools ${state.tools.map(escapeHtml).join(", ") || "none"}</li>`).join("");
  const hookRows = Object.entries(observations.hooks).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, hook]) => `<li><code>${escapeHtml(name)}</code> (${escapeHtml(hook.roleId)}): ${hook.invocations} calls, ${hook.failures} failures; events ${hook.events.map(escapeHtml).join(", ")}</li>`).join("");
  const team = observations.team;
  return `<h3>Observations</h3>
<dl><dt>Turns</dt><dd>${observations.turns.count} started; ${observations.turns.completed} completed</dd>
<dt>Tools</dt><dd>${observations.tools.total} calls; ${observations.tools.errors} errors; ${renderToolNames(observations.tools.byName)}</dd>
<dt>Team</dt><dd>${team.reported ? `reported; ${team.teams} teams; ${team.members} members; ${team.peerSessions} peer sessions; ${team.events} events; ${team.peerMessages} peer messages; ${team.turns} turns; ${team.deliveries} deliveries; ${team.errors} errors` : "not reported"}</dd>
<dt>Memory</dt><dd>${observations.memory.available ? `${observations.memory.total} entries` : "unavailable"}</dd>
<dt>Subagents</dt><dd>${observations.subagents.sessions} sessions; ${observations.subagents.graphNodes} graph nodes; ${observations.subagents.teamMembers} team members</dd>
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

export function renderBenchmarkHtml(run: BenchmarkRunRecord): string {
  const summary = summarizeBenchmarkRun(run);
  const caseRows = summary.cases.map((item) => `<tr><td>${escapeHtml(item.caseId)}</td><td>${item.trials}</td><td>${item.passed}</td><td>${item.failed}</td><td>${item.unscored}</td><td>${percent(item.successRate)}</td></tr>`).join("\n");
  const roleList = run.roles.map((role) => `<li><code>${escapeHtml(role.id)}</code>${role.id === run.primaryRoleId ? " (primary)" : ""}: ${escapeHtml(role.digest)}</li>`).join("");
  const trials = run.trials.map((trial) => `<details><summary>${escapeHtml(trial.caseId)} · repetition ${trial.repetition + 1} · ${escapeHtml(trial.result.status)} · ${verdict(trial)}</summary>
<p>Termination confirmed: ${trial.result.terminationConfirmed ? "yes" : "no"}; duration: ${trial.result.durationMs} ms; stop reason: ${escapeHtml(trial.result.stopReason)}</p>
${trial.result.runtime ? `<p>Runtime: dsh ${escapeHtml(trial.result.runtime.dshVersion)}; rolebox ${escapeHtml(trial.result.runtime.roleboxVersion)}</p>` : "<p>Runtime versions: unknown</p>"}
${trial.result.presetActivation ? `<p>Preset: ${escapeHtml(trial.result.presetActivation.id)} (${escapeHtml(trial.result.presetActivation.source)}); digest ${escapeHtml(trial.result.presetActivation.digest)}; ${trial.result.presetActivation.moduleCount} active modules (${escapeHtml(trial.result.presetActivation.modulesDigest)}); prompt verified: ${trial.result.presetActivation.promptVerified ? "yes" : "no"}</p>` : ""}
${trial.result.diagnostic ? `<p>${escapeHtml(trial.result.diagnostic)}</p>` : ""}
${renderTurns(trial)}<pre>${escapeHtml(trial.result.output)}</pre>${renderGrade(trial.grade)}${renderInteractions(trial)}${renderObservations(trial.result.observations)}${renderWorkspace(trial)}</details>`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${escapeHtml(run.suiteId)} benchmark</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:1100px;margin:3rem auto;padding:0 1.5rem;color:#182030;background:#fafbfc}h1,h2{line-height:1.2}h3,h4{margin:.5rem 0}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #ccd2dc}dt{font-weight:600}dd{margin:0 0 .75rem}details{border:1px solid #ccd2dc;border-radius:6px;padding:.75rem;margin:.75rem 0}summary{cursor:pointer}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f0f2f5;padding:1rem}code{overflow-wrap:anywhere}</style></head><body>
<h1>${escapeHtml(run.suiteId)}</h1><p>Run <code>${escapeHtml(run.id)}</code> · ${escapeHtml(run.status)} · trusted process isolation</p>
<p>Started ${escapeHtml(run.startedAt)}${run.completedAt ? `; completed ${escapeHtml(run.completedAt)}` : ""}. Local plugins and tools execute with the current user's operating-system permissions.</p>
<dl><dt>Primary role</dt><dd>${escapeHtml(run.primaryRoleId)}</dd><dt>Roles</dt><dd><ul>${roleList}</ul></dd>
<dt>Task success (equal weight per case)</dt><dd>${percent(summary.successRate)}</dd><dt>Observed case success</dt><dd>${percent(summary.observedCaseSuccessRate)}${summary.successRate === null ? " — incomplete observations; not an overall result" : ""}</dd>
<dt>Coverage</dt><dd>${summary.validTrials}/${summary.plannedTrials} scored (${percent(summary.coverage)}); ${summary.unscoredTrials} unscored; ${summary.missingTrials} missing</dd>
<dt>Execution states</dt><dd>${Object.entries(summary.statuses).map(([status, count]) => `${status}: ${count}`).join("; ")}</dd>
<dt>Input tokens</dt><dd>${renderUsage(summary.usage.inputTokens)}</dd><dt>Output tokens</dt><dd>${renderUsage(summary.usage.outputTokens)}</dd><dt>Cost (USD)</dt><dd>${renderUsage(summary.usage.costUsd)}</dd>
<dt>Judge input tokens</dt><dd>${renderUsage(summary.judgeUsage.inputTokens)}</dd><dt>Judge output tokens</dt><dd>${renderUsage(summary.judgeUsage.outputTokens)}</dd><dt>Judge cost (USD)</dt><dd>${renderUsage(summary.judgeUsage.costUsd)}</dd>
${run.interaction ? `<dt>Interaction</dt><dd>${escapeHtml(run.interaction.responder)}${run.interaction.scriptDigest ? `; script digest <code>${escapeHtml(run.interaction.scriptDigest)}</code>` : ""}${run.interaction.simulator ? `; simulator ${escapeHtml(run.interaction.simulator.provider)}/${escapeHtml(run.interaction.simulator.model)}; timeout ${run.interaction.simulator.timeoutMs} ms${run.interaction.simulator.role ? `; role ${escapeHtml(run.interaction.simulator.role.id)} (${escapeHtml(run.interaction.simulator.role.digest)})` : ""}${run.interaction.simulator.preset ? `; preset ${escapeHtml(run.interaction.simulator.preset.id)} (${escapeHtml(run.interaction.simulator.preset.source)}, ${escapeHtml(run.interaction.simulator.preset.digest)})` : ""}` : ""}</dd>
<dt>Simulator input tokens</dt><dd>${renderUsage(summary.interactionUsage.inputTokens)}</dd><dt>Simulator output tokens</dt><dd>${renderUsage(summary.interactionUsage.outputTokens)}</dd><dt>Simulator cost (USD)</dt><dd>${renderUsage(summary.interactionUsage.costUsd)}</dd>` : ""}
<dt>Suite digest</dt><dd><code>${escapeHtml(run.suiteDigest)}</code></dd><dt>Role digest</dt><dd><code>${escapeHtml(run.roleDigest)}</code></dd>
${run.targetPreset ? `<dt>Target preset</dt><dd>${escapeHtml(run.targetPreset.id)} (${escapeHtml(run.targetPreset.source)}); <code>${escapeHtml(run.targetPreset.digest)}</code></dd>` : ""}
${run.judge ? `<dt>Judge</dt><dd>${escapeHtml(run.judge.provider)}/${escapeHtml(run.judge.model)}; timeout ${run.judge.timeoutMs} ms${run.judge.roles ? `; default role ${escapeHtml(run.judge.role ?? "none")}; roles ${run.judge.roles.map((role) => `${escapeHtml(role.id)} (${escapeHtml(role.digest)})`).join(", ")}` : ""}${run.judge.presets ? `; default preset ${escapeHtml(run.judge.preset ?? "none")}; presets ${run.judge.presets.map((preset) => `${escapeHtml(preset.id)} (${escapeHtml(preset.source)}, ${escapeHtml(preset.digest)})`).join(", ")}` : ""}</dd>` : ""}
${run.gradersDigest ? `<dt>Graders digest</dt><dd><code>${escapeHtml(run.gradersDigest)}</code></dd>` : ""}</dl>
<h2>Cases</h2><table><thead><tr><th>Case</th><th>Trials</th><th>Passed</th><th>Failed</th><th>Unscored</th><th>Observed success</th></tr></thead><tbody>${caseRows}</tbody></table>
<h2>Trial evidence</h2>${trials}</body></html>`;
}
