import { compositeRoleDigest, sha256Hex } from "../../../src/benchmark/digest.ts";
import type { BenchmarkObservations } from "../../../src/benchmark/observations.ts";
import type {
  BenchmarkAssertionEvidence,
  BenchmarkCandidateRecord,
  BenchmarkJudgeEvidence,
  BenchmarkRunRecord,
  BenchmarkScheduleMode,
  BenchmarkTrial,
  BenchmarkWorkerResult,
} from "../../../src/benchmark/types.ts";

/** Fixed digest placeholders shared by the benchmark record fixtures. */
export const SUITE_DIGEST = "a".repeat(64);
export const ROLE_DIGEST = "b".repeat(64);
export const ROLE_DIGEST_B = "c".repeat(64);
export const PROMPT_DIGEST = "d".repeat(64);

export function role(id: string, digest = ROLE_DIGEST): { id: string; digest: string } {
  return { id, digest };
}

/** A completed v2 worker result whose final driven turn carries `output`. */
export function completedResult(overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
  const output = overrides.output ?? "expected";
  const turns = overrides.turns ?? [{ index: 0, output, chars: output.length, truncated: false }];
  return {
    protocolVersion: 2,
    status: "completed",
    output: turns.at(-1)?.output ?? "",
    turns,
    stopReason: "turns_complete",
    activation: { roleId: "example-role", provider: "example-provider", model: "model-name", promptDigest: PROMPT_DIGEST },
    runtime: { dshVersion: "0.2.1-example", roleboxVersion: "2.0.0" },
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 10,
    terminationConfirmed: true,
    ...overrides,
  };
}

function commonObservationSections(): Omit<BenchmarkObservations, "version" | "graphs" | "sessions" | "fileEvents" | "trace"> {
  return {
    turns: { count: 1, completed: 1 },
    tools: { total: 0, errors: 0, byName: {} },
    team: {
      reported: false, teams: 0, members: 0, peerSessions: 0, events: 0,
      peerMessages: 0, turns: 0, deliveries: 0, errors: 0,
    },
    loops: [],
    memory: { available: false, total: 0, byScope: {} },
    functions: { active: [], sessions: 0, states: {} },
    hooks: {},
    subagents: { sessions: 0, graphNodes: 0, teamMembers: 0 },
    skills: { loaded: [] },
    references: { loaded: [] },
  };
}

/** A complete current-schema observation tree with empty graph and trace sections by default. */
export function observations(overrides: Partial<BenchmarkObservations> = {}): BenchmarkObservations {
  return {
    version: 3,
    ...commonObservationSections(),
    graphs: [],
    sessions: [],
    fileEvents: [],
    trace: {
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false },
      sessions: { total: 0, stored: 0 },
      fileEvents: { total: 0, stored: 0 },
    },
    ...overrides,
  };
}

export function trial(
  caseId: string,
  repetition: number,
  passed: boolean,
  overrides: Partial<BenchmarkTrial> = {},
): BenchmarkTrial {
  return {
    id: `${caseId}-${repetition}`,
    caseId,
    repetition,
    result: completedResult({ output: passed ? "expected" : "other", durationMs: 10 + repetition * 10 }),
    grade: { verdict: passed ? "pass" : "fail", assertions: [{ kind: "equals", passed }] },
    ...overrides,
  };
}

export interface RunRecordOptions {
  roles?: Array<{ id: string; digest: string }>;
  primaryRoleId?: string;
  roleDigest?: string;
  completedAt?: string | undefined;
  trials?: BenchmarkTrial[];
}

/** A complete scored v2 run record. */
export function runRecord(
  trials: BenchmarkTrial[],
  overrides: Partial<BenchmarkRunRecord> & RunRecordOptions = {},
): BenchmarkRunRecord {
  const roles = overrides.roles ?? [role("example-role")];
  const record: BenchmarkRunRecord = {
    schemaVersion: 2,
    id: "run-1",
    suiteId: "example",
    suiteDigest: SUITE_DIGEST,
    primaryRoleId: overrides.primaryRoleId ?? roles[0]!.id,
    roles,
    roleDigest: overrides.roleDigest ?? compositeRoleDigest(roles),
    startedAt: "2026-10-22T00:00:00.000Z",
    completedAt: "2026-10-22T00:00:01.000Z",
    status: "completed",
    isolation: "trusted-process",
    plannedTrials: 4,
    caseIds: ["one", "two"],
    repetitions: 2,
    trials,
    ...overrides,
  };
  if (overrides.completedAt === undefined && "completedAt" in overrides) delete record.completedAt;
  return record;
}

/** Recompute the composite role digest after a role list change. */
export function withRoles(
  record: BenchmarkRunRecord,
  roles: Array<{ id: string; digest: string }>,
  primaryRoleId = record.primaryRoleId,
): BenchmarkRunRecord {
  return { ...record, roles, primaryRoleId, roleDigest: compositeRoleDigest(roles) };
}


/** Deterministic per-role digest fixture; the same role id always hashes alike. */
export function roleDigestFor(id: string): string {
  return sha256Hex(`fixture-role:${id}`);
}

export interface MatrixCandidateFixture {
  id: string;
  primaryRoleId?: string;
  teammates?: string[];
  provider?: string;
  model?: string;
  targetPreset?: { id: string; source: "suite" | "installed"; digest: string };
}

/** Build a valid frozen matrix candidate entry from its authored fixture. */
export function matrixCandidateRecord(fixture: MatrixCandidateFixture): BenchmarkCandidateRecord {
  const primaryRoleId = fixture.primaryRoleId ?? `role-${fixture.id}`;
  const teammateIds = fixture.teammates ?? [];
  const roleIds = [...new Set([primaryRoleId, ...teammateIds])].sort();
  const roles = roleIds.map((id) => ({ id, digest: roleDigestFor(id) }));
  return {
    id: fixture.id,
    primaryRoleId,
    provider: fixture.provider ?? "example-provider",
    model: fixture.model ?? "model-name",
    roles,
    roleDigest: compositeRoleDigest(roles),
    ...(fixture.targetPreset ? { targetPreset: fixture.targetPreset } : {}),
  };
}

/** One llm_judge assertion evidence entry; skipped entries carry no judge evidence. */
export function judgeAssertion(
  score: number,
  options: {
    verdict?: "pass" | "fail";
    passed?: boolean;
    skipped?: boolean;
    judge?: boolean;
    reason?: string;
    evidence?: string[];
    target?: BenchmarkJudgeEvidence["target"];
  } = {},
): BenchmarkAssertionEvidence {
  if (options.skipped) return { kind: "llm_judge", passed: false, skipped: true, detail: "Skipped fixture judge assertion." };
  const verdict = options.verdict ?? (score >= 0.5 ? "pass" : "fail");
  const passed = options.passed ?? verdict === "pass";
  if (options.judge === false) {
    return { kind: "llm_judge", passed, ...(passed ? {} : { detail: "Fixture judge produced no evidence." }) };
  }
  return {
    kind: "llm_judge",
    passed,
    ...(passed ? {} : { detail: "The LLM judge did not pass the rubric." }),
    judge: {
      verdict,
      score,
      reason: options.reason ?? "Fixture judge reason.",
      evidence: options.evidence ?? [],
      outputDigest: "e".repeat(64),
      inputTruncated: false,
      ...(options.target ? { target: options.target } : {}),
    },
  };
}

export interface MatrixRunOptions {
  id?: string;
  candidates?: MatrixCandidateFixture[];
  caseIds?: string[];
  repetitions?: number;
  scheduleMode?: BenchmarkScheduleMode;
  scheduleSeed?: number;
  status?: BenchmarkRunRecord["status"];
  judge?: BenchmarkRunRecord["judge"];
  caseJudgeAssertions?: Record<string, number>;
  suiteId?: string;
  suiteDigest?: string;
  trial?: (value: BenchmarkTrial, context: { candidate: BenchmarkCandidateRecord; caseId: string; repetition: number; index: number }) => void;
}

/** A complete matrix v2 run record with candidate-specific trials and schedule. */
export function matrixRunRecord(options: MatrixRunOptions = {}): BenchmarkRunRecord {
  const candidates = (options.candidates ?? [{ id: "alpha" }, { id: "beta" }])
    .map(matrixCandidateRecord)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const caseIds = options.caseIds ?? ["one", "two"];
  const repetitions = options.repetitions ?? 1;
  const plannedTrials = caseIds.length * repetitions * candidates.length;
  const union = new Map<string, string>();
  for (const candidate of candidates) for (const entry of candidate.roles) union.set(entry.id, entry.digest);
  const roles = [...union.entries()].map(([id, digest]) => ({ id, digest }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const trials: BenchmarkTrial[] = [];
  let index = 0;
  for (const candidate of candidates) {
    for (const caseId of caseIds) {
      for (let repetition = 0; repetition < repetitions; repetition++) {
        const value: BenchmarkTrial = {
          id: String(index).padStart(6, "0"),
          candidateId: candidate.id,
          caseId,
          repetition,
          result: completedResult({
            output: "expected",
            activation: {
              roleId: candidate.primaryRoleId,
              provider: candidate.provider,
              model: candidate.model,
              promptDigest: PROMPT_DIGEST,
            },
          }),
          grade: { verdict: "pass", assertions: [{ kind: "equals", passed: true }] },
        };
        options.trial?.(value, { candidate, caseId, repetition, index });
        trials.push(value);
        index++;
      }
    }
  }
  return {
    schemaVersion: 2,
    id: options.id ?? "matrix-run",
    suiteId: options.suiteId ?? "example",
    suiteDigest: options.suiteDigest ?? SUITE_DIGEST,
    roles,
    roleDigest: compositeRoleDigest(roles),
    startedAt: "2026-10-22T00:00:00.000Z",
    completedAt: "2026-10-22T00:00:01.000Z",
    status: options.status ?? "completed",
    isolation: "trusted-process",
    plannedTrials,
    caseIds,
    repetitions,
    candidates,
    schedule: {
      mode: options.scheduleMode ?? "sequential",
      ...(options.scheduleSeed !== undefined ? { seed: options.scheduleSeed } : {}),
      trialCount: plannedTrials,
    },
    ...(options.judge ? { judge: options.judge } : {}),
    ...(options.caseJudgeAssertions ? { caseJudgeAssertions: options.caseJudgeAssertions } : {}),
    trials,
  };
}
