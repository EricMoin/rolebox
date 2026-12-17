import type { JsonScalar, JsonSchemaDocument, JsonValue } from "./json-schema.ts";
import type { BenchmarkObservations } from "./observations.ts";
import type { BenchmarkObservedCondition } from "./observed.ts";

export type { BenchmarkObservations } from "./observations.ts";
export type { BenchmarkObservedCondition } from "./observed.ts";
export type { JsonScalar, JsonSchemaDocument, JsonValue } from "./json-schema.ts";

/** v2 assertion union. All assertions must pass for a `pass` verdict. */
export type BenchmarkAssertion =
  | { kind: "equals"; value: string; turn?: number }
  | { kind: "contains"; value: string; turn?: number }
  | { kind: "regex"; pattern: string; flags?: string; turn?: number }
  | { kind: "json_schema"; schema: JsonSchemaDocument; turn?: number }
  | { kind: "observed"; selector: string; equals?: JsonScalar; gte?: number; lte?: number; contains?: string; where?: BenchmarkObservedCondition[] }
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
  /**
   * Additive capture metadata; absent in legacy v2 records (treated as the
   * complete completed-trial contract). New runners emit it on every capture.
   */
  capture?: BenchmarkWorkspaceCapture;
}

/** Additive bounded workspace capture metadata. */
export interface BenchmarkWorkspaceCapture {
  /** complete = every workspace entry was read and saved; partial = bounded subset or the trial did not complete. */
  completeness: "complete" | "partial";
  /** Result status at capture time. */
  trialStatus: BenchmarkWorkerResult["status"];
  /** Captured regular files written under artifactDirectory. */
  files: number;
  /** Captured bytes. */
  bytes: number;
  /** Skipped entries; null when a traversal limit stopped enumeration before the count was known. */
  omittedFiles: number | null;
  /** Known bytes of skipped regular files; null when unknown. */
  omittedBytes: number | null;
  /** Present iff completeness === "partial"; primary cause in fixed priority order. */
  reason?: "bounds" | "unreadable" | "unsafe_entry" | "symlink" | "secret_redacted" | "trial_incomplete";
  /** Bounded sample (<= 64) of skipped workspace-relative paths. */
  omittedPaths?: string[];
}

/**
 * Case-level judge workspace evidence selection and summary budget. Absent
 * keeps the legacy path-sorted changed-file summary at 16,384 characters.
 */
export interface BenchmarkJudgeEvidenceConfig {
  /** Workspace-relative files placed first in the judge workspace summary, in declared order. */
  includePaths?: string[];
  /** Total character budget for the judge workspace summary (1024..65536; default 16384). */
  summaryMaxChars?: number;
}

export interface BenchmarkCase {
  id: string;
  prompt: string;
  /** Ordered follow-up turns after the first prompt. Absent means no follow-ups. */
  turns?: string[];
  stopWhen?: { contains?: string; regex?: string };
  assertions: BenchmarkAssertion[];
  /** Case-level workspace/judge evidence selection; requires a workspace fixture. */
  judgeEvidence?: BenchmarkJudgeEvidenceConfig;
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

export type BenchmarkJudgeRoleSource = "declared" | "directory" | "git";

/** Git role source reference accepted at every role position in a suite. */
export interface BenchmarkGitRoleRef {
  /** https/ssh URL, git@host:path, file:// URL, or suite-relative/absolute local path. */
  source: string;
  /** Role directory name under `roles/<roleId>` in the source repository. */
  roleId: string;
  /** Branch, tag, full 40/64-hex commit, or omitted for the default branch. */
  ref?: string;
  /** Exact full lowercase 40/64-hex commit; mutually exclusive with ref. */
  commit?: string;
}

/** Authored role reference: legacy string path/id or a git role reference object. */
export type BenchmarkRoleReference = string | BenchmarkGitRoleRef;

/** Provenance of a role materialized from a git role source. */
export interface BenchmarkRoleOrigin {
  kind: "git";
  source: string;
  roleId: string;
  ref: string | null;
  commit: string;
  /** fileTreeDigest of the raw role tree before model rewriting. */
  sourceDigest: string;
  modelRewrites: { route: string; files: number; lines: number };
}

export interface BenchmarkRoleRecordEntry {
  id: string;
  digest: string;
  origin?: BenchmarkRoleOrigin;
}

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

/** Suite-level preset selection: target candidate presets, judge preset set, simulator. */
export interface BenchmarkPresetSelection {
  target?: string;
  /** Candidate id -> selected preset id; matrix suites only, sorted keys. */
  candidates?: Record<string, string>;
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
  /** Authored reference: "./roles/x", "roles/x", a declared role id, or git:<source>#<id>. */
  reference: string;
  source: BenchmarkJudgeRoleSource;
  /** Absolute role directory. Never serialized into plan/record/report. */
  directory: string;
  /** Snapshot digest captured at suite load. */
  digest: string;
  /** Present only for roles materialized from a git role source. */
  origin?: BenchmarkRoleOrigin;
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
  /** Authored reference: "./roles/x", "roles/x", a declared role id, or git:<source>#<id>. */
  reference: string;
  source: BenchmarkJudgeRoleSource;
  /** Absolute role directory. Never serialized into plan/record/report. */
  directory: string;
  /** Snapshot digest captured at suite load. */
  digest: string;
  /** Present only for roles materialized from a git role source. */
  origin?: BenchmarkRoleOrigin;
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
    role: BenchmarkRoleRecordEntry | null;
    preset: { id: string; source: BenchmarkPresetSource; digest: string } | null;
  } | null;
}

/** Single-target role condition in a suite. */
export interface BenchmarkSuiteTargetConfig {
  host: "dsh";
  role: BenchmarkRoleReference;
  teammates: BenchmarkRoleReference[];
  provider: string;
  model: string;
  /** Selected DSH agent preset id. */
  preset?: string;
}

/** One candidate in a multi-candidate matrix suite. */
export interface BenchmarkCandidateConfig {
  id: string;
  role: BenchmarkRoleReference;
  teammates: BenchmarkRoleReference[];
  provider: string;
  model: string;
  preset?: string;
}

export type BenchmarkScheduleMode = "interleaved" | "sequential" | "random";

/** Deterministic trial ordering rule for a matrix suite. */
export interface BenchmarkScheduleConfig {
  mode: BenchmarkScheduleMode;
  seed?: number;
}

export interface BenchmarkSuite {
  schemaVersion: 2;
  id: string;
  /** Single-target condition; mutually exclusive with `candidates`. */
  target?: BenchmarkSuiteTargetConfig;
  /** Matrix candidates; mutually exclusive with `target`. */
  candidates?: BenchmarkCandidateConfig[];
  /** Matrix scheduling rule; only valid with `candidates`. */
  schedule?: BenchmarkScheduleConfig;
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
    /** Optional default judge role: a suite path, declared role id or git role reference. */
    role?: BenchmarkRoleReference;
    /** Optional additional selectable judge roles (paths, declared ids or git refs). */
    roles?: BenchmarkRoleReference[];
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
       * Suite-relative role directory, a role id already declared by
       * `judge.role`/`judge.roles`, or a git role reference; never the target
       * role or a teammate.
       */
      role?: BenchmarkRoleReference;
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
    /** Optional explicit run-level resource ceiling; absent keeps the suite unchanged. */
    budget?: BenchmarkBudgetLimits;
    /** Optional stall observation threshold; absent keeps the suite unchanged. */
    stallTimeoutMs?: number;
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
    finalReply?: { output: string; source: BenchmarkAsyncWakeSource; turn: number; truncated?: boolean };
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

/** One resolved candidate of a matrix suite. */
export interface LoadedBenchmarkCandidate {
  id: string;
  /** Authored role reference; never serialized. */
  role: BenchmarkRoleReference;
  /** Primary role directory. Never serialized. */
  roleDirectory: string;
  /** Primary first, then teammates. */
  roleDirectories: string[];
  primaryRoleId: string;
  provider: string;
  model: string;
  /** Selected candidate preset id, when configured. */
  preset?: string;
  /** Git role origins keyed by role id; absent when no role uses a git source. */
  roleOrigins?: Record<string, BenchmarkRoleOrigin>;
}

/** Matrix-aware view of the target(s) of a loaded suite. */
export interface BenchmarkSuiteTarget {
  /** Undefined for a single-target suite. */
  candidateId?: string;
  primaryRoleId: string;
  roleDirectory: string;
  roleDirectories: string[];
  provider: string;
  model: string;
  preset?: string;
  /** Git role origins keyed by role id; absent when no role uses a git source. */
  roleOrigins?: Record<string, BenchmarkRoleOrigin>;
}

export interface LoadedBenchmarkSuite {
  suite: BenchmarkSuite;
  directory: string;
  /** Matrix candidates sorted by id; absent for a single-target suite. */
  candidates?: LoadedBenchmarkCandidate[];
  /** Effective matrix schedule; only present when `candidates` is present. */
  schedule?: BenchmarkScheduleConfig;
  /** Primary role directory (single-target compatibility view for matrix suites). */
  roleDirectory: string;
  /** Primary first, then teammates (single-target compatibility view for matrix suites). */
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
  /**
   * Git role origins across every role position, sorted by role id; absent for
   * suites without git role references. Feeds the suite digest `roleSources`
   * entry and validate/doctor output.
   */
  roleOrigins?: Record<string, BenchmarkRoleOrigin>;
  digest: string;
  upgradedFromV1: boolean;
}

export interface BenchmarkUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  source: "host" | "unavailable";
  /** Additive call coverage; emitted by new workers/judges/simulators, absent in legacy v2 records. */
  coverage?: BenchmarkUsageCoverage;
}

export type BenchmarkUsageCoverageStatus = "complete" | "partial" | "unknown" | "none";

export interface BenchmarkUsageCoverage {
  /** Model calls started as observed by this source. */
  started: number;
  /** Calls whose usage arrived with valid complete counts. */
  accounted: number;
  /** Derived status; parser rejects a mismatch with started/accounted. */
  status: BenchmarkUsageCoverageStatus;
}

export type BenchmarkInterruptionReason =
  | "user_cancelled"
  | "budget_exceeded"
  | "budget_unknown"
  | "run_aborted";

export type BenchmarkProgressPhase = "boot" | "activate" | "drive" | "settle" | "teardown";

/** One bounded atomic worker progress snapshot (never includes prompts/tool args/paths). */
export interface BenchmarkProgressSnapshot {
  version: 1;
  sequence: number;
  phase: BenchmarkProgressPhase;
  elapsedMs: number;
  heartbeatAt: number;
  lastActivityAt: number;
  turns: {
    started: number;
    completed: number;
    outputs: Array<{ index: number; output: string; truncated: boolean }>;
    truncated: boolean;
  };
  currentTurn?: { index: number; output: string; truncated: boolean };
  usage: BenchmarkUsage;
  activity?: {
    graphs: { total: number; active: number };
    nodes: { total: number; active: number };
    loops: { total: number; active: number };
    teams: { total: number; active: number };
    agents: { total: number; active: number };
  };
}

/** Parent-observed progress summary stored on the trial result; never carries output text. */
export interface BenchmarkProgressEvidence {
  snapshots: number;
  last?: {
    phase: BenchmarkProgressPhase;
    elapsedMs: number;
    heartbeatAt: string;
    lastActivityAt: string;
    turns: { started: number; completed: number };
    activity?: BenchmarkProgressSnapshot["activity"];
    usage: BenchmarkUsage;
  };
  stalled: boolean;
  stallTimeoutMs: number;
}

/** Runner-level live progress event (fed to the CLI progress line). */
export interface BenchmarkProgressEvent {
  trialId: string;
  candidateId?: string;
  caseId: string;
  repetition: number;
  elapsedMs: number;
  stalled: boolean;
  snapshot?: BenchmarkProgressSnapshot;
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

/** Host inbox source kinds that denote asynchronous orchestration work waking the primary session. */
export type BenchmarkAsyncWakeSource = "rolebox" | "subagent-settled" | "agent-message" | "team-message";

export interface BenchmarkFinalReply {
  /** Final assistant text of the last completed async wake turn after the driven episode. */
  output: string;
  chars: number;
  truncated: boolean;
  /** Host inbox source kind that started the wake turn (bounded enum; never message text). */
  source: BenchmarkAsyncWakeSource;
  /** Host turn number that produced the reply. */
  turn: number;
}

export interface BenchmarkWorkerResult {
  protocolVersion: 2;
  status: "completed" | "task_failure" | "task_timeout" | "infra_error" | "invalid" | "cancelled";
  /** Parent-owned reason a synthetic cancelled result was produced; worker-written values are ignored. */
  interruptionReason?: BenchmarkInterruptionReason;
  /** Final driven turn output; empty when no turn completed. */
  output: string;
  /** Driven turns that completed, in order. */
  turns: BenchmarkTurnOutput[];
  stopReason: BenchmarkStopReason;
  /**
   * Post-episode async wake final assistant reply; present only when a completed
   * trial with driven turns produced a usable wake reply. Grading selects it by
   * default when no explicit `turn` is requested.
   */
  finalReply?: BenchmarkFinalReply;
  activation?: BenchmarkActivation;
  /** Present only when a target agent preset was requested and composed. */
  presetActivation?: BenchmarkPresetActivation;
  runtime?: { dshVersion: string; roleboxVersion: string };
  usage: BenchmarkUsage;
  observations?: BenchmarkObservations;
  /** Ask evidence; present only when the trial had an interaction responder. */
  interactions?: BenchmarkInteractionEvidence;
  /** Parent-observed progress summary; attached after the worker outcome, never by the worker. */
  progress?: BenchmarkProgressEvidence;
  durationMs: number;
  terminationConfirmed: boolean;
  diagnostic?: string;
}

/** Target role identity supplied to the LLM judge; no prompt text or paths. */
export interface BenchmarkTargetIdentity {
  roleId: string;
  displayName?: string;
  roleDigest: string;
  preset?: { id: string; source: BenchmarkPresetSource; digest: string };
}

/** Bounded metadata describing the workspace summary sent to the judge. */
export interface BenchmarkJudgeWorkspaceSummary {
  budgetChars: number;
  includePaths: string[];
  includedPaths: string[];
  missingPaths: string[];
  includedCount: number;
  omittedCount: number;
  truncated: boolean;
  redacted: boolean;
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
  /** Target role identity the judge graded against; absent for offline callers. */
  target?: BenchmarkTargetIdentity;
  /** Metadata for the workspace summary included in the judge request. */
  workspace?: BenchmarkJudgeWorkspaceSummary;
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
  /** Present iff the run record is a matrix record. */
  candidateId?: string;
  caseId: string;
  repetition: number;
  result: BenchmarkWorkerResult;
  grade: BenchmarkGrade;
  workspace?: BenchmarkWorkspaceEvidence;
}

/** Frozen candidate condition stored in a matrix run record. */
export interface BenchmarkCandidateRecord {
  id: string;
  primaryRoleId: string;
  provider: string;
  model: string;
  roles: BenchmarkRoleRecordEntry[];
  roleDigest: string;
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
}

/** Effective matrix schedule stored in a matrix run record. */
export interface BenchmarkRunScheduleRecord {
  mode: BenchmarkScheduleMode;
  seed?: number;
  trialCount: number;
}

export interface BenchmarkRunRecord {
  schemaVersion: 2;
  id: string;
  suiteId: string;
  suiteDigest: string;
  /** Single-target only; required iff `candidates` is absent. */
  primaryRoleId?: string;
  roles: BenchmarkRoleRecordEntry[];
  roleDigest: string;
  startedAt: string;
  completedAt?: string;
  status: "running" | "completed" | "incomplete";
  isolation: "trusted-process";
  plannedTrials: number;
  caseIds: string[];
  repetitions: number;
  /** Present only for a single-target suite that selected a target agent preset. */
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
  /** Matrix candidates sorted by id; absent for single-target records. */
  candidates?: BenchmarkCandidateRecord[];
  /** Matrix schedule; present iff `candidates` is present. */
  schedule?: BenchmarkRunScheduleRecord;
  /**
   * Declared `llm_judge` assertion count per case (1..4); present iff at least
   * one case declares judge assertions. Old records omit the field.
   */
  caseJudgeAssertions?: Record<string, number>;
  judge?: {
    provider: string;
    model: string;
    timeoutMs: number;
    /** Present only when the suite configures judge roles. */
    role?: string | null;
    /** Sorted by id; present only when the suite configures judge roles. */
    roles?: BenchmarkRoleRecordEntry[];
    /** Default judge preset id; present only when judge presets are selected. */
    preset?: string | null;
    /** Sorted by id; present only when judge presets are selected. */
    presets?: Array<{ id: string; source: BenchmarkPresetSource; digest: string }>;
  };
  gradersDigest?: string;
  /** Interaction condition; present only when the suite configures one. */
  interaction?: BenchmarkInteractionRecord;
  /** Run-level budget state; present only when the suite authors `run.budget`. */
  budget?: BenchmarkRunBudgetRecord;
  trials: BenchmarkTrial[];
}

export type BenchmarkBudgetDimension = "wallMs" | "inputTokens" | "outputTokens" | "costUsd";
export type BenchmarkBudgetStatus = "within" | "exceeded" | "unknown";

export interface BenchmarkBudgetLimits {
  wallMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface BenchmarkUsageTotals {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
}

export interface BenchmarkBudgetDimensionCoverage {
  /** complete = every counted entry is complete/known for the dimension; partial = some lower bounds; unknown = at least one entry lacks a usable value/coverage. */
  status: "complete" | "partial" | "unknown";
  knownEntries: number;
  completeEntries: number;
  partialEntries: number;
  unknownEntries: number;
}

export interface BenchmarkRunBudgetRecord {
  limits: BenchmarkBudgetLimits;
  status: BenchmarkBudgetStatus;
  /** Present iff status !== "within"; sticky for the run once triggered. */
  trigger?: {
    dimension: BenchmarkBudgetDimension;
    reason: "limit_reached" | "usage_unknown";
    trialId?: string;
  };
  /** Active run wall time counted across attempts, ms. */
  elapsedMs: number;
  /** Known observed totals from recorded trials only (in-flight not included). */
  observed: {
    target: BenchmarkUsageTotals;
    judge: BenchmarkUsageTotals;
    simulator: BenchmarkUsageTotals;
    total: BenchmarkUsageTotals;
  };
  /** Per usage dimension (wall time is measured directly, no coverage entry). */
  coverage: {
    inputTokens: BenchmarkBudgetDimensionCoverage;
    outputTokens: BenchmarkBudgetDimensionCoverage;
    costUsd: BenchmarkBudgetDimensionCoverage;
  };
  trials: {
    planned: number;
    recorded: number;
    started: number;
    unstarted: number;
    cancelled: number;
    reused?: number;
  };
}

/** Fixed reasons a judge-score observation is unknown or incomplete. */
export type BenchmarkJudgeScoreReason =
  | "task_failed"
  | "trial_unscored"
  | "judge_not_run"
  | "partial_judge_evidence";

/** Continuous judge-score aggregation for a run, candidate or case scope. */
export interface BenchmarkJudgeScoreSummary {
  weighting: "equal-per-case";
  provenance: "recorded" | "derived";
  eligible: boolean;
  /** Planned judge-eligible trials in scope. */
  trials: number;
  recordedTrials: number;
  scoredTrials: number;
  completeTrials: number;
  /** Planned trials without a scored judge observation (planned - scored). */
  unknownTrials: number;
  /** Planned judge-eligible trials without a record (planned - recorded). */
  missingTrials: number;
  /** Scored trials that are not complete (scored - complete). */
  partialTrials: number;
  declaredAssertions: number | null;
  scoredAssertions: number;
  assertionCoverage: number | null;
  observedScore: number | null;
  score: number | null;
  complete: boolean;
  unknownReasons: Partial<Record<BenchmarkJudgeScoreReason, number>>;
}

export interface BenchmarkCaseSummary {
  caseId: string;
  plannedTrials: number;
  trials: number;
  passed: number;
  failed: number;
  unscored: number;
  successRate: number | null;
  judgeScore: BenchmarkJudgeScoreSummary;
}

export interface BenchmarkUsageCoverageSummary {
  /** Entries whose call coverage is complete or confirmed zero-call. */
  completeEntries: number;
  /** Entries whose observed totals are lower bounds (coverage partial). */
  partialEntries: number;
  /** Entries started/unavailable with no usable observation (including dropped simulator asks). */
  unknownEntries: number;
  /** Expected entries with no usage record at all (planned target trials without a row). */
  missingEntries: number;
  /** Sum of started calls across entries that report coverage; null when none report it. */
  startedCalls: number | null;
  /** Sum of accounted calls across entries that report coverage; null when none report it. */
  accountedCalls: number | null;
}

export interface BenchmarkUsageSummary {
  observed: number | null;
  knownTrials: number;
  unknownTrials: number;
  complete: boolean;
  /** Present only when at least one entry in scope carries usage coverage. */
  coverage?: BenchmarkUsageCoverageSummary;
}

/** One judge assertion's bounded score detail; never carries prompt/rubric text. */
export interface BenchmarkJudgeAssertionScore {
  /** 0-based index among the case's declared llm_judge assertions. */
  assertionIndex: number;
  kind: "llm_judge";
  status: "scored" | "skipped" | "unavailable" | "not_run";
  score: number | null;
  passed: boolean;
  counted: boolean;
  reason?: BenchmarkJudgeScoreReason | "skipped" | "judge_unavailable" | "not_run" | "trial_unscored";
}

/** One trial's derived continuous judge-score detail. */
export interface BenchmarkJudgeTrialScore {
  trialId: string;
  candidateId?: string;
  caseId: string;
  declaredAssertions: number | null;
  validAssertions: number;
  coverage: number | null;
  score: number | null;
  complete: boolean;
  counted: boolean;
  reason?: BenchmarkJudgeScoreReason;
  assertions: BenchmarkJudgeAssertionScore[];
}

/** Per-candidate summary of a matrix run. */
export interface BenchmarkCandidateSummary {
  candidateId: string;
  primaryRoleId: string;
  provider: string;
  model: string;
  roleDigest: string;
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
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
  judgeScore: BenchmarkJudgeScoreSummary;
  candidates?: BenchmarkCandidateSummary[];
  usage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  judgeUsage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  interactionUsage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageSummary>;
  /** Present iff the run record carries a budget block. */
  budget?: BenchmarkRunBudgetRecord;
}

export interface BenchmarkResumeStats {
  directory: string;
  reusedTrials: number;
  rerunTrials: number;
  unstartedTrials: number;
  budgetBlocked?: { dimension: BenchmarkBudgetDimension; reason: "limit_reached" | "usage_unknown" };
}

/** Explicit historical comparison options; every flag defaults off. */
export interface BenchmarkCompareOptions {
  allowCrossRole?: boolean;
  baselineCandidate?: string;
  candidateCandidate?: string;
}

/** Condition metadata carried by every historical comparison. */
export interface BenchmarkConditionMetadata {
  samePrimaryRole: boolean;
  crossRole: boolean;
  allowCrossRole: boolean;
  baselinePrimaryRoleId: string;
  candidatePrimaryRoleId: string;
  baselineCandidateId?: string;
  candidateCandidateId?: string;
  candidateAlignment: "single-target" | "same-candidate" | "cross-candidate" | "mixed";
}

export type BenchmarkComparisonChange = "improved" | "regressed" | "unchanged" | "not_compared";

export interface BenchmarkCaseComparison {
  caseId: string;
  baseline: BenchmarkCaseSummary | null;
  candidate: BenchmarkCaseSummary | null;
  successRateDelta: number | null;
  change: BenchmarkComparisonChange;
  judgeScoreDelta: number | null;
  judgeScoreChange: BenchmarkComparisonChange;
  judgeScoreReason?: string;
}

export interface BenchmarkComparisonSide {
  runId: string;
  recordDigest: string;
  suiteId: string;
  suiteDigest: string;
  candidateId?: string;
  primaryRoleId: string;
  roles: BenchmarkRoleRecordEntry[];
  roleDigest: string;
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
  judge?: {
    provider: string;
    model: string;
    timeoutMs: number;
    role?: string | null;
    roles?: BenchmarkRoleRecordEntry[];
    preset?: string | null;
    presets?: Array<{ id: string; source: BenchmarkPresetSource; digest: string }>;
  };
  interaction?: BenchmarkInteractionRecord;
  startedAt: string;
  status: BenchmarkRunRecord["status"];
  summary: BenchmarkRunSummary;
}

export interface BenchmarkUsageComparison {
  baseline: BenchmarkUsageSummary;
  candidate: BenchmarkUsageSummary;
  delta: number | null;
}

export interface BenchmarkDurationSummary {
  observedTrials: number;
  complete: boolean;
  meanMs: number | null;
  medianMs: number | null;
  minMs: number | null;
  maxMs: number | null;
}

export interface BenchmarkComparison {
  schemaVersion: 2;
  mode: "historical";
  comparable: boolean;
  compatibility: { status: "comparable" | "incompatible" | "unverified"; reasons: string[] };
  complete: boolean;
  crossRole: boolean;
  condition: BenchmarkConditionMetadata;
  baseline: BenchmarkComparisonSide;
  candidate: BenchmarkComparisonSide;
  successRateDelta: number | null;
  judgeScoreDelta: number | null;
  judgeScoreReason?: string;
  cases: BenchmarkCaseComparison[];
  usage: Record<"inputTokens" | "outputTokens" | "costUsd", BenchmarkUsageComparison>;
  duration: {
    baseline: BenchmarkDurationSummary;
    candidate: BenchmarkDurationSummary;
    meanMsDelta: number | null;
    medianMsDelta: number | null;
  };
  warnings: string[];
}

/** Descriptive candidate-to-candidate comparison inside one matrix run. */
export interface BenchmarkCandidateComparison {
  schemaVersion: 2;
  mode: "candidate";
  runId: string;
  baselineCandidateId: string;
  candidateCandidateId: string;
  crossRole: boolean;
  baselinePrimaryRoleId: string;
  candidatePrimaryRoleId: string;
  baseline: BenchmarkCandidateSummary;
  candidate: BenchmarkCandidateSummary;
  successRateDelta: number | null;
  judgeScoreDelta: number | null;
  judgeScoreReason?: string;
  cases: BenchmarkCaseComparison[];
  warnings: string[];
}

export interface BenchmarkMatrixComparisonCandidate {
  candidateId?: string;
  primaryRoleId: string;
  roles: BenchmarkRoleRecordEntry[];
  roleDigest: string;
  provider?: string;
  model?: string;
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
  summary: BenchmarkRunSummary;
}

export interface BenchmarkMatrixComparisonSide {
  runId: string;
  recordDigest: string;
  suiteId: string;
  suiteDigest: string;
  singleTarget: boolean;
  candidates: BenchmarkMatrixComparisonCandidate[];
}

/** Historical comparison aligned candidate-by-candidate across two matrix runs. */
export interface BenchmarkMatrixComparison {
  schemaVersion: 2;
  mode: "historical-matrix";
  comparable: boolean;
  complete: boolean;
  compatibility: { status: "comparable" | "incompatible" | "unverified"; reasons: string[] };
  baseline: BenchmarkMatrixComparisonSide;
  candidate: BenchmarkMatrixComparisonSide;
  comparisons: BenchmarkComparison[];
  unaligned: { baselineOnly: string[]; candidateOnly: string[] };
  warnings: string[];
}
