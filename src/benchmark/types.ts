import type { JsonScalar, JsonSchemaDocument, JsonValue } from "./json-schema.ts";
import type { BenchmarkObservations } from "./observations.ts";

export type { BenchmarkObservations } from "./observations.ts";
export type { JsonScalar, JsonSchemaDocument, JsonValue } from "./json-schema.ts";

/** v2 assertion union. All assertions must pass for a `pass` verdict. */
export type BenchmarkAssertion =
  | { kind: "equals"; value: string; turn?: number }
  | { kind: "contains"; value: string; turn?: number }
  | { kind: "regex"; pattern: string; flags?: string; turn?: number }
  | { kind: "json_schema"; schema: JsonSchemaDocument; turn?: number }
  | { kind: "observed"; selector: string; equals?: JsonScalar; gte?: number; lte?: number; contains?: string }
  | { kind: "llm_judge"; rubric: string; minScore: number; includeWorkspace: boolean; turn?: number; role?: string; preset?: string }
  | { kind: "file_exists"; path: string }
  | { kind: "file_equals"; path: string; value: string }
  | { kind: "file_contains"; path: string; value: string }
  | { kind: "command"; argv: string[]; timeoutMs: number; expectedExitCode: number };

export type BenchmarkAssertionKind = BenchmarkAssertion["kind"];

export interface BenchmarkFileSnapshot {
  digest: string;
  files: Array<{ path: string; content: string; executable: boolean }>;
}

export interface BenchmarkWorkspaceInput {
  fixture: BenchmarkFileSnapshot;
  checks?: BenchmarkFileSnapshot;
}

export interface BenchmarkWorkspaceEvidence {
  fixtureDigest: string;
  resultDigest: string;
  artifactDirectory: string;
  changes: Array<{
    path: string;
    kind: "added" | "modified" | "deleted";
    beforeDigest: string | null;
    afterDigest: string | null;
    beforeText: string | null;
    afterText: string | null;
    beforeExecutable: boolean | null;
    afterExecutable: boolean | null;
    contentOmitted: boolean;
  }>;
}

export interface BenchmarkCase {
  id: string;
  prompt: string;
  /** Ordered follow-up turns after the first prompt. Absent means no follow-ups. */
  turns?: string[];
  stopWhen?: { contains?: string; regex?: string };
  assertions: BenchmarkAssertion[];
  workspace?: { fixture: string; checks?: string };
  /**
   * Case-level interaction script; a full replacement of the suite default,
   * never a merge. Only a script responder accepts a case override.
   */
  interaction?: { script: BenchmarkInteractionScriptInput };
}

export interface BenchmarkHostPlugin {
  module: string;
  config: Record<string, unknown>;
  sourceDigest?: string;
}

export type BenchmarkJudgeRoleSource = "declared" | "directory";

/** Where a frozen agent preset definition came from. */
export type BenchmarkPresetSource = "suite" | "installed";

/** A self-contained DSH agent preset definition, frozen at suite load. */
export interface BenchmarkPresetDefinition {
  id: string;
  name?: string;
  description?: string;
  order?: number;
  /** Loader entry rows; JSON-compatible, evaluated by the child at mount. */
  plugins: unknown[];
}

/** A frozen preset declaration plus its provenance and verification inputs. */
export interface BenchmarkPreset {
  id: string;
  source: BenchmarkPresetSource;
  definition: BenchmarkPresetDefinition;
  /** `sha256(canonicalJson(definition))`. */
  digest: string;
  /** Sorted unique plugin modules the definition requires to be active. */
  requiredModules: string[];
  /** Optional literal the preset must add to the real system prompt. */
  promptContains?: string;
  /** Absolute declaration/patch files for run-start re-verification. Never serialized. */
  files: Array<{ path: string; role: "declaration" | "patch" }>;
}

/** Serializable preset reference used in requests, plan and records. */
export interface BenchmarkPresetRef {
  id: string;
  source: BenchmarkPresetSource;
  digest: string;
  promptContains?: string;
}

/** Suite-level preset selection: target preset, judge preset set, simulator. */
export interface BenchmarkPresetSelection {
  target?: string;
  judge: { default?: string; selected: string[] };
  /** Preset the interaction simulator composes; absent when unconfigured. */
  simulator?: string;
}

/** Child evidence that the selected preset really composed the agent. */
export interface BenchmarkPresetActivation {
  id: string;
  source: BenchmarkPresetSource;
  digest: string;
  /** `sha256(canonicalJson(sorted active module names))`. */
  modulesDigest: string;
  moduleCount: number;
  promptVerified: boolean;
}

/** Suite-level agent preset declaration sources. */
export interface BenchmarkPresetSuiteConfig {
  /** Suite-local declaration files, relative to the suite directory. */
  local?: Array<{ file: string }>;
  /** Explicit installed declaration files plus optional override patches. */
  installed?: Array<{ declaration: string; patches?: string[] }>;
  /** Preset id -> literal that must appear in the real system prompt. */
  expectPromptContains?: Record<string, string>;
}

export interface BenchmarkJudgeRole {
  /** Role id (directory basename). */
  id: string;
  /** Authored reference: "./roles/x", "roles/x", or a declared role id. */
  reference: string;
  source: BenchmarkJudgeRoleSource;
  /** Absolute role directory. Never serialized into plan/record/report. */
  directory: string;
  /** Snapshot digest captured at suite load. */
  digest: string;
}

export interface BenchmarkJudgeConfig {
  provider: string;
  model: string;
  plugins: BenchmarkHostPlugin[];
  env: string[];
  timeoutMs: number;
  /** Default judge role id, when configured. */
  role?: string;
  /**
   * The judge role set selected by this suite: the default, every explicit
   * `judge.roles` entry, and every role named by a case assertion. Sorted by
   * id; includes the default. The loader always sets it (possibly empty).
   */
  roles: BenchmarkJudgeRole[];
  /** Default judge agent preset id, when configured. */
  preset?: string;
  /**
   * The judge preset set selected by this suite: the default, every explicit
   * `judge.presets` entry, and every preset named by a case assertion or
   * grader sample. Sorted by id. Absent when the suite selects none.
   */
  presets?: BenchmarkPresetRef[];
}

export type BenchmarkInteractionResponderKind = "script" | "simulator";

/** One question as the host service presents it to an answerer. */
export interface BenchmarkInteractionQuestion {
  id: string;
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

export interface BenchmarkInteractionMatch {
  questionId?: string;
  questionContains?: string;
  questionRegex?: string;
  headerContains?: string;
  optionsContainAll?: string[];
  optionsContainAny?: string[];
  batchSize?: number;
  any?: true;
}

export type BenchmarkInteractionAction =
  | { kind: "answer"; selected?: string[]; custom?: string }
  | { kind: "abort" }
  | { kind: "timeout" };

/** Normalized script rule: the authored answer/abort/timeout keys are folded into `action`. */
export interface BenchmarkInteractionRule {
  id: string;
  match: BenchmarkInteractionMatch;
  action: BenchmarkInteractionAction;
}

/** Folded rule: the authored answer/abort/timeout key is one action. */
export interface BenchmarkInteractionScript {
  onUnmatched: "error" | "abort" | "timeout";
  rules: BenchmarkInteractionRule[];
}

/** Authored rule form as it appears in suite.yaml and case JSONL. */
export interface BenchmarkInteractionRuleInput {
  id: string;
  match: BenchmarkInteractionMatch;
  answer?: { selected?: string[]; custom?: string };
  abort?: true;
  timeout?: true;
}

/** Authored script; the loader validates it and the worker folds it. */
export interface BenchmarkInteractionScriptInput {
  onUnmatched: "error" | "abort" | "timeout";
  rules: BenchmarkInteractionRuleInput[];
}

/** A simulator role frozen at suite load (its directory is never serialized). */
export interface BenchmarkSimulatorRole {
  id: string;
  /** Authored reference: "./roles/x", "roles/x", or a declared role id. */
  reference: string;
  source: BenchmarkJudgeRoleSource;
  /** Absolute role directory. Never serialized into plan/record/report. */
  directory: string;
  /** Snapshot digest captured at suite load. */
  digest: string;
}

export interface BenchmarkInteractionSimulatorConfig {
  provider: string;
  model: string;
  plugins: BenchmarkHostPlugin[];
  env: string[];
  timeoutMs: number;
  role?: BenchmarkSimulatorRole;
  preset?: BenchmarkPresetRef;
}

/** Frozen suite-level interaction condition. Present only when configured. */
export interface BenchmarkInteractionConfig {
  responder: BenchmarkInteractionResponderKind;
  /** Suite default script (script responder only), in authored form. */
  script?: BenchmarkInteractionScriptInput;
  /** Simulator condition (simulator responder only). */
  simulator?: BenchmarkInteractionSimulatorConfig;
  /** sha256 over the default script and every case override, sorted by case id. */
  scriptDigest?: string;
}

/** What the trial worker receives; no directories beyond the run snapshots. */
export interface BenchmarkInteractionRequest {
  responder: BenchmarkInteractionResponderKind;
  /**
   * The trial workspace. The simulator transport always boots its child in a
   * private directory instead, so this value never reaches the child host.
   */
  workspace: string;
  /** The same dsh installation anchor the trial host resolved. */
  moduleRoot?: string;
  /** Effective script for this case (case override applied). */
  script?: BenchmarkInteractionScript;
  /** Simulator route/timeout; role and preset identities travel separately. */
  simulator?: {
    provider: string;
    model: string;
    plugins: BenchmarkHostPlugin[];
    env: string[];
    timeoutMs: number;
    roleId?: string;
    preset?: BenchmarkPresetRef;
  };
  /** Absolute materialized simulator-role directory (run snapshot). */
  simulatorRolesDirectory?: string;
  /** Absolute materialized preset directory (run snapshot). */
  simulatorPresetsDirectory?: string;
  /** Scenario context handed to the simulator; never assertions or workspace. */
  context: { caseId: string; turns: string[] };
}

export interface BenchmarkInteractionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export type BenchmarkInteractionAskOutcome =
  | "answered"
  | "aborted"
  | "timed_out"
  | "cancelled"
  | "unmatched"
  | "invalid"
  | "infra_error";

/** Evidence for one ask, bounded by the recording caps. */
export interface BenchmarkInteractionAsk {
  sequence: number;
  questionIds: string[];
  questions: Array<{
    id: string;
    header: string | null;
    question: string;
    multiSelect: boolean;
    options: string[];
    truncated: boolean;
  }>;
  /** Matched rule id per question; null for an unmatched/gated question; [] for a simulator. */
  ruleIds: Array<string | null>;
  responder: BenchmarkInteractionResponderKind;
  outcome: BenchmarkInteractionAskOutcome;
  /** Present only for `answered`; one item per question id, in request order. */
  answers: BenchmarkInteractionAnswer[] | null;
  durationMs: number;
  diagnostic?: string;
  simulator?: {
    roleId: string | null;
    presetId: string | null;
    roleVerified: boolean;
    presetVerified: boolean;
    inputTruncated: boolean;
    usage?: BenchmarkUsage;
    activation?: BenchmarkRoleActivation;
    presetActivation?: BenchmarkPresetActivation;
    terminationConfirmed: boolean;
  };
}

export interface BenchmarkInteractionEvidence {
  responder: BenchmarkInteractionResponderKind;
  /** Detailed asks, in order. At most 64; the rest are counted only. */
  asks: BenchmarkInteractionAsk[];
  droppedAsks: number;
  counts: {
    answered: number;
    aborted: number;
    timedOut: number;
    cancelled: number;
    unmatched: number;
    invalid: number;
    infraError: number;
  };
  fatal?: { status: "invalid" | "infra_error"; diagnostic: string };
}

/** Record-level condition, parent-owned and derived from the loaded suite. */
export interface BenchmarkInteractionRecord {
  responder: BenchmarkInteractionResponderKind;
  scriptDigest: string | null;
  simulator: {
    provider: string;
    model: string;
    timeoutMs: number;
    role: { id: string; digest: string } | null;
    preset: { id: string; source: BenchmarkPresetSource; digest: string } | null;
  } | null;
}

export interface BenchmarkSuite {
  schemaVersion: 2;
  id: string;
  target: {
    host: "dsh";
    role: string;
    teammates: string[];
    provider: string;
    model: string;
    /** Selected DSH agent preset id. */
    preset?: string;
  };
  host: {
    moduleRoot?: string;
    plugins: BenchmarkHostPlugin[];
    env: string[];
  };
  /** Explicit agent preset declaration sources; absent means none. */
  presets?: BenchmarkPresetSuiteConfig;
  judge?: {
    provider: string;
    model: string;
    plugins: BenchmarkHostPlugin[];
    env: string[];
    timeoutMs: number;
    /** Optional default judge role: a suite path or a declared role id. */
    role?: string;
    /** Optional additional selectable judge roles (paths or declared ids). */
    roles?: string[];
    /** Optional default judge agent preset id. */
    preset?: string;
    /** Optional additional selectable judge agent preset ids. */
    presets?: string[];
  };
  /** Optional interaction responder; absent keeps the suite unchanged. */
  interaction?: {
    responder: BenchmarkInteractionResponderKind;
    script?: BenchmarkInteractionScriptInput;
    simulator?: {
      provider: string;
      model: string;
      plugins: BenchmarkHostPlugin[];
      env: string[];
      timeoutMs: number;
      /**
       * Suite-relative role directory or a role id already declared by
       * `judge.role`/`judge.roles`; never the target role or a teammate.
       */
      role?: string;
      /** Declared agent preset id. */
      preset?: string;
    };
  };
  graders?: string;
  dataset: string;
  run: {
    repetitions: number;
    concurrency: number;
    timeoutMs: number;
  };
}

export interface BenchmarkGraderTest {
  id: string;
  assertion: BenchmarkAssertion;
  input: {
    status?: BenchmarkWorkerResult["status"];
    output?: string;
    turns?: Array<{ index: number; output: string }>;
    stopReason?: BenchmarkWorkerResult["stopReason"];
    workspace?: { fixture: string; checks?: string };
    observations?: BenchmarkObservations;
  };
  expect: {
    passed: boolean;
    verdict: BenchmarkGrade["verdict"];
    errorContains?: string;
    judge?:
      | {
        verdict: "pass" | "fail"; score: number; reason: string; evidence: string[];
        usage?: BenchmarkUsage;
        /** Expected observed activation role id. */
        role?: string;
        /** Role id the canned transport claims; defaults to the requested id. */
        activatedRole?: string | null;
        /** Expected observed activation preset id. */
        preset?: string;
        /** Preset id the canned transport claims; defaults to the requested id. */
        activatedPreset?: string | null;
      }
      | { kind: "infra"; diagnostic?: string }
      | { kind: "timeout" };
  };
}

export interface LoadedBenchmarkGraders {
  tests: BenchmarkGraderTest[];
  /** Snapshot inputs keyed by grader test id. */
  workspaces: Record<string, BenchmarkWorkspaceInput>;
  digest: string;
}

export interface LoadedBenchmarkSuite {
  suite: BenchmarkSuite;
  directory: string;
  /** Primary role directory (kept for call sites that only need the primary). */
  roleDirectory: string;
  /** Primary first, then teammates. */
  roleDirectories: string[];
  primaryRoleId: string;
  cases: BenchmarkCase[];
  workspaces?: Record<string, BenchmarkWorkspaceInput>;
  graders?: LoadedBenchmarkGraders;
  judge?: BenchmarkJudgeConfig;
  /** Every declared preset, frozen and validated, sorted by id. */
  presets?: BenchmarkPreset[];
  /** Target/judge/simulator preset selection resolved at load time. */
  presetSelection?: BenchmarkPresetSelection;
  /**
   * Non-fatal diagnostic: selected presets that mount the ask tool while the
   * suite configures no interaction responder. Sorted ids only; never digested.
   */
  presetsMountingAskToolWithoutResponder?: string[];
  /** Frozen interaction condition; absent when the suite configures none. */
  interaction?: BenchmarkInteractionConfig;
  digest: string;
  upgradedFromV1: boolean;
}

export interface BenchmarkUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  source: "host" | "unavailable";
}

/**
 * Verified host activation: the role prompt and wire route the child actually
 * ran. Shared by the target trial, the judge and the interaction simulator.
 */
export interface BenchmarkRoleActivation {
  roleId: string;
  provider: string;
  model: string;
  /** sha256 of the verified system prompt (+ system messages). */
  promptDigest: string;
}

export type BenchmarkActivation = BenchmarkRoleActivation;

export interface BenchmarkWorkerRequest {
  protocolVersion: 2;
  workspace: string;
  rolesDirectory: string;
  roleId: string;
  provider: string;
  model: string;
  host: BenchmarkSuite["host"];
  /** 1..20 prompts; `turns[0]` is the case prompt. */
  turns: string[];
  stopWhen?: { contains?: string; regex?: string };
  timeoutMs: number;
  workspaceTask?: boolean;
  /** Selected target preset. Requires `presetsDirectory`. */
  preset?: BenchmarkPresetRef;
  /** Absolute directory holding the materialized preset definition. */
  presetsDirectory?: string;
  /** Interaction condition for this trial; absent keeps the ask tool unmounted. */
  interaction?: BenchmarkInteractionRequest;
}

export interface BenchmarkTurnOutput {
  index: number;
  output: string;
  chars: number;
  truncated: boolean;
}

export type BenchmarkStopReason = "turns_complete" | "stop_when" | "turn_failed" | "not_started";

export interface BenchmarkWorkerResult {
  protocolVersion: 2;
  status: "completed" | "task_failure" | "task_timeout" | "infra_error" | "invalid" | "cancelled";
  /** Final driven turn output; empty when no turn completed. */
  output: string;
  /** Driven turns that completed, in order. */
  turns: BenchmarkTurnOutput[];
  stopReason: BenchmarkStopReason;
  activation?: BenchmarkActivation;
  /** Present only when a target agent preset was requested and composed. */
  presetActivation?: BenchmarkPresetActivation;
  runtime?: { dshVersion: string; roleboxVersion: string };
  usage: BenchmarkUsage;
  observations?: BenchmarkObservations;
  /** Ask evidence; present only when the trial had an interaction responder. */
  interactions?: BenchmarkInteractionEvidence;
  durationMs: number;
  terminationConfirmed: boolean;
  diagnostic?: string;
}

export interface BenchmarkCommandEvidence {
  status: "completed" | "timeout" | "error" | "cancelled";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  terminationConfirmed: boolean;
  truncated: boolean;
}

export interface BenchmarkObservedEvidence {
  selector: string;
  actual: JsonValue;
  truncated: boolean;
}

/** What a child can actually verify about its own activation (judge name kept). */
export type BenchmarkJudgeHostActivation = BenchmarkRoleActivation;

/** Evidence: host activation plus the parent-owned role snapshot digest. */
export interface BenchmarkJudgeActivation extends BenchmarkJudgeHostActivation {
  roleDigest: string;
}

export interface BenchmarkJudgeEvidence {
  verdict: "pass" | "fail";
  score: number;
  reason: string;
  evidence: string[];
  usage?: BenchmarkUsage;
  /** sha256 of the raw judge text. */
  outputDigest: string;
  inputTruncated: boolean;
  /** Present only when the judge ran an activated role. */
  activation?: BenchmarkJudgeActivation;
  /** Present only when the judge composed a requested agent preset. */
  preset?: BenchmarkPresetActivation;
}

export interface BenchmarkAssertionEvidence {
  kind: BenchmarkAssertionKind;
  passed: boolean;
  skipped?: boolean;
  path?: string;
  detail?: string;
  command?: BenchmarkCommandEvidence;
  observed?: BenchmarkObservedEvidence;
  judge?: BenchmarkJudgeEvidence;
}

export interface BenchmarkGrade {
  verdict: "pass" | "fail" | "unscored";
  assertions: BenchmarkAssertionEvidence[];
  error?: string;
  terminationConfirmed?: boolean;
}

export interface BenchmarkTrial {
  id: string;
  caseId: string;
  repetition: number;
  result: BenchmarkWorkerResult;
  grade: BenchmarkGrade;
  workspace?: BenchmarkWorkspaceEvidence;
}

export interface BenchmarkRunRecord {
  schemaVersion: 2;
  id: string;
  suiteId: string;
  suiteDigest: string;
  primaryRoleId: string;
  roles: Array<{ id: string; digest: string }>;
  roleDigest: string;
  startedAt: string;
  completedAt?: string;
  status: "running" | "completed" | "incomplete";
  isolation: "trusted-process";
  plannedTrials: number;
  caseIds: string[];
  repetitions: number;
  /** Present only when the suite selected a target agent preset. */
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
  judge?: {
    provider: string;
    model: string;
    timeoutMs: number;
    /** Present only when the suite configures judge roles. */
    role?: string | null;
    /** Sorted by id; present only when the suite configures judge roles. */
    roles?: Array<{ id: string; digest: string }>;
    /** Default judge preset id; present only when judge presets are selected. */
    preset?: string | null;
    /** Sorted by id; present only when judge presets are selected. */
    presets?: Array<{ id: string; source: BenchmarkPresetSource; digest: string }>;
  };
  gradersDigest?: string;
  /** Interaction condition; present only when the suite configures one. */
  interaction?: BenchmarkInteractionRecord;
  trials: BenchmarkTrial[];
}
