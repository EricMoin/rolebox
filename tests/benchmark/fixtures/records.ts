import { compositeRoleDigest } from "../../../src/benchmark/digest.ts";
import type {
  BenchmarkObservations,
  BenchmarkRunRecord,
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

export function observations(overrides: Partial<BenchmarkObservations> = {}): BenchmarkObservations {
  return {
    version: 1,
    turns: { count: 1, completed: 1 },
    tools: { total: 0, errors: 0, byName: {} },
    team: {
      reported: false, teams: 0, members: 0, peerSessions: 0, events: 0,
      peerMessages: 0, turns: 0, deliveries: 0, errors: 0,
    },
    graphs: [],
    loops: [],
    memory: { available: false, total: 0, byScope: {} },
    functions: { active: [], sessions: 0, states: {} },
    hooks: {},
    subagents: { sessions: 0, graphNodes: 0, teamMembers: 0 },
    skills: { loaded: [] },
    references: { loaded: [] },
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
