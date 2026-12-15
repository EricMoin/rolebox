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

/** Suite-level preset selection: target preset plus the judge preset set. */
export interface BenchmarkPresetSelection {
  target?: string;
  judge: { default?: string; selected: string[] };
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
  /** Target/judge preset selection resolved at load time. */
  presetSelection?: BenchmarkPresetSelection;
  digest: string;
  upgradedFromV1: boolean;
}

export interface BenchmarkUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  source: "host" | "unavailable";
}

export interface BenchmarkActivation {
  roleId: string;
  provider: string;
  model: string;
  promptDigest: string;
}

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

/** What the judge child can actually verify about its own activation. */
export interface BenchmarkJudgeHostActivation {
  roleId: string;
  provider: string;
  model: string;
  /** sha256 of the verified system prompt (+ system messages). */
  promptDigest: string;
}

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
  trials: BenchmarkTrial[];
}
