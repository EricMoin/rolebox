/**
 * Checkpoint / resume protocol over per-trial SQLite commits.
 *
 * Every compatibility check runs before any mutation; the saved SQLite state is
 * authoritative and `run.json` is only the final snapshot. Resume never creates
 * new trial ids, never reuses unconfirmed or mismatched trials and replaces
 * rerun rows in place.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { lstat, readFile, readdir } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalJson } from "./digest.ts";
import { resolveDshRuntime } from "./hosts/dsh-runtime.ts";
import { collectBudgetEntries, evaluateBenchmarkBudget } from "./budget.ts";
import { snapshotBenchmarkFiles } from "./workspace.ts";
import { readBenchmarkRunState } from "./store.ts";
import { removeBenchmarkTree } from "./cleanup.ts";
import { benchmarkSuiteTargets } from "./spec.ts";
import type { BenchmarkTrialJob } from "./schedule.ts";
import type { BenchmarkRunContract } from "./run-contract.ts";
import type {
  BenchmarkBudgetDimension,
  BenchmarkRunBudgetRecord,
  BenchmarkRunRecord,
  BenchmarkTrial,
  LoadedBenchmarkSuite,
} from "./types.ts";

export class BenchmarkResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BenchmarkResumeError";
  }
}

/** Read the raw resume state (stored status preserved, SQLite authoritative). */
export function readResumeState(directory: string): ReturnType<typeof readBenchmarkRunState> {
  return readBenchmarkRunState(directory);
}

const runIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const planByteLimit = 64 * 1024 * 1024;
const roleByteLimit = 16 * 1024 * 1024;
const roleFileLimit = 2_048;

/**
 * Resolve the run directory to resume: an existing directory or any argument
 * containing a path separator is treated as a path; otherwise a bare valid run
 * id is resolved under the configured output directory.
 */
export function resolveResumeDirectory(argument: string, outputDirectory: string): string {
  let isDirectory = false;
  try {
    isDirectory = existsSync(argument) && statSync(argument).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (isDirectory || argument === "." || argument === ".." || /[\\/]/.test(argument)) {
    return resolve(argument);
  }
  if (runIdPattern.test(argument)) return join(outputDirectory, argument);
  throw new BenchmarkResumeError(`Benchmark run to resume was not found: ${argument}`);
}

async function canonicalPath(path: string): Promise<string> {
  try {
    const { realpath } = await import("node:fs/promises");
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** Reject a run directory that itself equals or contains a role/fixture source. */
export async function assertResumeDirectoryLocation(loaded: LoadedBenchmarkSuite, directory: string): Promise<void> {
  const runDirectory = await canonicalPath(directory);
  const sources = [
    ...benchmarkSuiteTargets(loaded).flatMap((target) => target.roleDirectories),
    ...(loaded.judge?.roles.map((role) => role.directory) ?? []),
    ...(loaded.interaction?.simulator?.role !== undefined ? [loaded.interaction.simulator.role.directory] : []),
    ...loaded.cases.flatMap((item) => item.workspace
      ? [item.workspace.fixture, ...(item.workspace.checks ? [item.workspace.checks] : [])]
        .map((source) => resolve(loaded.directory, source))
      : []),
  ];
  for (const source of sources) {
    const sourcePath = await canonicalPath(source);
    const rel = relative(runDirectory, sourcePath);
    if (rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
      throw new BenchmarkResumeError("Benchmark run directory must not contain role or fixture directories");
    }
  }
}

async function verifyRoleSet(
  root: string,
  roles: ReadonlyArray<{
    roleId: string;
    files: ReadonlyMap<string, Buffer>;
    executableFiles: ReadonlySet<string>;
  }>,
): Promise<boolean> {
  for (const role of roles) {
    const roleRoot = join(root, role.roleId);
    const found = new Map<string, { content: Buffer; executable: boolean }>();
    let bytes = 0;
    let failed = false;
    const walk = async (path: string, name: string, depth: number): Promise<void> => {
      if (depth > 64 || failed) { failed = true; return; }
      let info;
      try { info = await lstat(path); } catch { failed = true; return; }
      if (info.isSymbolicLink()) { failed = true; return; }
      if (info.isDirectory()) {
        let children: string[];
        try { children = (await readdir(path)).sort(); } catch { failed = true; return; }
        for (const child of children) await walk(join(path, child), name ? `${name}/${child}` : child, depth + 1);
        return;
      }
      if (!info.isFile() || !name) { failed = true; return; }
      if (found.size >= roleFileLimit || bytes + info.size > roleByteLimit) { failed = true; return; }
      try {
        const content = await readFile(path);
        bytes += content.length;
        found.set(name, { content, executable: Boolean(info.mode & 0o111) });
      } catch { failed = true; }
    };
    await walk(roleRoot, "", 0);
    if (failed || found.size !== role.files.size) return false;
    for (const [name, content] of role.files) {
      const actual = found.get(name);
      if (!actual) return false;
      if (!actual.content.equals(Buffer.from(content))) return false;
      if (actual.executable !== role.executableFiles.has(name)) return false;
    }
  }
  return true;
}

async function verifySharedScope(
  directory: string,
  contract: BenchmarkRunContract,
): Promise<boolean> {
  if (!await verifyRoleSet(join(directory, "snapshot", "roles"), contract.snapshot.roles)) return false;
  if (contract.judgeRoleSnapshots !== undefined) {
    if (!await verifyRoleSet(join(directory, "snapshot", "judge-roles"), contract.judgeRoleSnapshots)) return false;
  }
  if (contract.simulatorRoleSnapshots !== undefined) {
    if (!await verifyRoleSet(join(directory, "snapshot", "simulator-roles"), contract.simulatorRoleSnapshots)) return false;
  }
  for (const preset of contract.selectedPresets) {
    try {
      const content = await readFile(join(directory, "snapshot", "presets", `${preset.id}.json`), "utf8");
      if (content !== `${canonicalJson(preset.definition)}\n`) return false;
    } catch {
      return false;
    }
  }
  for (const [caseIndex, item] of contract.cases.entries()) {
    if (!item.workspace) continue;
    const input = contract.workspaces?.[item.id];
    if (!input) return false;
    const directories = contract.workspaceDirectories[item.id];
    if (!directories) return false;
    const prefix = `fixtures/${String(caseIndex).padStart(6, "0")}`;
    try {
      const fixture = await snapshotBenchmarkFiles(join(directory, prefix, "workspace"));
      if (fixture.digest !== input.fixture.digest) return false;
      if (input.checks) {
        const checks = await snapshotBenchmarkFiles(join(directory, prefix, "checks"));
        if (checks.digest !== input.checks.digest) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function validateTrialKeys(
  trials: readonly BenchmarkTrial[],
  jobs: readonly BenchmarkTrialJob[],
): boolean {
  const byId = new Map(jobs.map((job) => [job.trialId, job]));
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const trial of trials) {
    const job = byId.get(trial.id);
    if (!job) return false;
    const key = JSON.stringify([trial.candidateId ?? "", trial.caseId, trial.repetition]);
    if (ids.has(trial.id) || keys.has(key)) return false;
    if ((job.candidateId ?? "") !== (trial.candidateId ?? "") || job.caseId !== trial.caseId || job.repetition !== trial.repetition) {
      return false;
    }
    ids.add(trial.id);
    keys.add(key);
  }
  return true;
}

function currentPackageVersion(): string {
  try {
    const info = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof info.version === "string" ? info.version : "unknown";
  } catch {
    return "unknown";
  }
}

function currentDshVersion(loaded: LoadedBenchmarkSuite): string | undefined {
  try {
    return resolveDshRuntime(loaded.suite.host.moduleRoot, loaded.cases.some((item) => !!item.workspace)).version;
  } catch {
    return undefined;
  }
}

function readPlanFile(directory: string): unknown | undefined {
  const path = join(directory, "plan.json");
  try {
    const info = statSync(path);
    if (!info.isFile() || info.size > planByteLimit) return undefined;
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function differingTopLevelKeys(left: unknown, right: unknown): string[] {
  if (left === null || typeof left !== "object" || Array.isArray(left)
    || right === null || typeof right !== "object" || Array.isArray(right)) return [];
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
  return [...keys].filter((key) => canonicalJson(leftRecord[key] ?? null) !== canonicalJson(rightRecord[key] ?? null)).sort();
}

export interface BenchmarkResumePreparation {
  directory: string;
  record: BenchmarkRunRecord;
  reusedTrials: BenchmarkTrial[];
  rerunJobIds: Set<string>;
  storedRowIds: Set<string>;
  budgetBlocked?: {
    dimension: BenchmarkBudgetDimension;
    reason: "limit_reached" | "usage_unknown";
    interruptionReason: "budget_exceeded" | "budget_unknown";
  };
  reusedTrialsCount: number;
  /** Stored run was already completed and every planned trial is reusable. */
  completedReusable: boolean;
  /**
   * Completed reusable run whose run.json snapshot is present and consistent
   * with the authoritative SQLite record; resuming can leave the directory
   * byte-identical. When false on a completed reusable run the runner rewrites
   * run.json from SQLite without executing or mutating trials.
   */
  unchanged: boolean;
}

export interface PrepareResumeInput {
  loaded: LoadedBenchmarkSuite;
  contract: BenchmarkRunContract;
  state: {
    record: BenchmarkRunRecord;
    storedStatus: "running" | "completed" | "incomplete";
    runJsonPresent: boolean;
    runJsonConsistent: boolean;
  };
  directory: string;
}

/**
 * Validate compatibility and compute the resume plan. Mutates only the
 * filesystem cleanup of stale artifacts of rerun jobs; the caller persists the
 * returned record before executing anything.
 */
export async function prepareBenchmarkResume(input: PrepareResumeInput): Promise<BenchmarkResumePreparation> {
  const { loaded, contract, state, directory } = input;
  const record = state.record;
  if (record.schemaVersion !== 2 || record.isolation !== "trusted-process") {
    throw new BenchmarkResumeError("Unsupported benchmark result schema");
  }
  if (record.suiteId !== loaded.suite.id || record.suiteDigest !== loaded.digest) {
    throw new BenchmarkResumeError("Benchmark resume requires the same suite digest; the suite changed.");
  }
  // Derived identity equality (exact field-by-field comparison, first differing path only).
  const expected = contract.recordFields as unknown as Record<string, unknown>;
  const actual = record as unknown as Record<string, unknown>;
  const identityFields = [
    "schemaVersion", "suiteId", "suiteDigest", "primaryRoleId", "roles", "roleDigest", "isolation",
    "plannedTrials", "caseIds", "repetitions", "targetPreset", "candidates", "schedule",
    "caseJudgeAssertions", "judge", "gradersDigest", "interaction",
  ];
  for (const field of identityFields) {
    if (canonicalJson(actual[field] ?? null) !== canonicalJson(expected[field] ?? null)) {
      throw new BenchmarkResumeError(
        `Benchmark resume requires the same roles, presets, judge, interaction or grader configuration. (field: ${field})`,
      );
    }
  }
  const storedTrials = record.trials;
  if (storedTrials.length > 0) {
    const storedPlan = readPlanFile(directory);
    if (storedPlan === undefined || canonicalJson(storedPlan) !== canonicalJson(contract.plan)) {
      const keys = storedPlan === undefined ? [] : differingTopLevelKeys(storedPlan, contract.plan);
      throw new BenchmarkResumeError(
        `Benchmark resume requires the same plan; plan.json differs from the current suite.${keys.length > 0 ? ` (differing top-level keys: ${keys.join(", ")})` : ""}`,
      );
    }
    if (!await verifySharedScope(directory, contract)) {
      throw new BenchmarkResumeError("Benchmark resume requires the same snapshots and fixtures; saved run inputs are missing or modified.");
    }
  } else {
    // Zero-trial crash: a missing/corrupt plan.json is rebuilt by setup, but a
    // valid plan that disagrees with the derived plan is a hard rejection.
    const storedPlan = readPlanFile(directory);
    if (storedPlan !== undefined && canonicalJson(storedPlan) !== canonicalJson(contract.plan)) {
      const keys = differingTopLevelKeys(storedPlan, contract.plan);
      throw new BenchmarkResumeError(
        `Benchmark resume requires the same plan; plan.json differs from the current suite.${keys.length > 0 ? ` (differing top-level keys: ${keys.join(", ")})` : ""}`,
      );
    }
  }
  // Runtime drift: recorded pairs must agree with each other and the current runtime.
  const runtimePairs = new Map<string, { dshVersion: string; roleboxVersion: string }>();
  for (const trial of storedTrials) {
    const runtime = trial.result.runtime;
    if (runtime === undefined) continue;
    runtimePairs.set(JSON.stringify([runtime.dshVersion, runtime.roleboxVersion]), runtime);
  }
  if (runtimePairs.size > 1) {
    throw new BenchmarkResumeError("Benchmark resume requires consistent recorded runtime versions.");
  }
  if (runtimePairs.size === 1) {
    const recorded = [...runtimePairs.values()][0]!;
    const dshVersion = currentDshVersion(loaded);
    const roleboxVersion = currentPackageVersion();
    if (dshVersion === undefined || recorded.dshVersion !== dshVersion || recorded.roleboxVersion !== roleboxVersion) {
      throw new BenchmarkResumeError("Benchmark resume requires the same dsh and rolebox runtime versions.");
    }
  }
  // Budget equality (presence and limits).
  const suiteBudget = loaded.suite.run.budget;
  const storedBudget = record.budget;
  if ((suiteBudget === undefined) !== (storedBudget === undefined)) {
    throw new BenchmarkResumeError("Benchmark resume requires the same run budget configuration.");
  }
  if (suiteBudget !== undefined && storedBudget !== undefined
    && canonicalJson(storedBudget.limits) !== canonicalJson(suiteBudget)) {
    throw new BenchmarkResumeError("Benchmark resume requires the same run budget configuration.");
  }
  // Unconfirmed termination can never be resumed.
  if (storedTrials.some((trial) =>
    trial.result.terminationConfirmed === false || trial.grade.terminationConfirmed === false)) {
    throw new BenchmarkResumeError("Benchmark resume cannot continue a run with unconfirmed worker termination; inspect the saved run.");
  }
  if (!validateTrialKeys(storedTrials, contract.plannedJobs)) {
    throw new BenchmarkResumeError("Benchmark resume found trials that do not match the saved plan.");
  }
  // Classify every stored trial: reuse vs rerun.
  const storedById = new Map(storedTrials.map((trial) => [trial.id, trial]));
  const reusedTrials: BenchmarkTrial[] = [];
  const rerunStored = new Set<string>();
  for (const trial of storedTrials) {
    if (classifyResumeTrial(trial) === "reuse") reusedTrials.push(trial);
    else rerunStored.add(trial.id);
  }
  const reusedIds = new Set(reusedTrials.map((trial) => trial.id));
  // Recompute the budget from reused trials only plus the persisted wall time.
  let nextBudget: BenchmarkRunBudgetRecord | undefined;
  let budgetBlocked: BenchmarkResumePreparation["budgetBlocked"];
  if (suiteBudget !== undefined && storedBudget !== undefined) {
    const evaluation = evaluateBenchmarkBudget({
      limits: suiteBudget,
      entries: collectBudgetEntries(reusedTrials),
      elapsedMs: storedBudget.elapsedMs,
      trials: {
        planned: contract.plannedJobs.length,
        recorded: reusedTrials.length,
        started: reusedTrials.length,
        unstarted: 0,
        cancelled: reusedTrials.filter((trial) => trial.result.status === "cancelled").length,
        reused: reusedTrials.length,
      },
      mode: "full",
    });
    nextBudget = evaluation;
    if (evaluation.status !== "within" && evaluation.trigger !== undefined) {
      budgetBlocked = {
        dimension: evaluation.trigger.dimension,
        reason: evaluation.trigger.reason,
        interruptionReason: evaluation.trigger.reason === "limit_reached" ? "budget_exceeded" : "budget_unknown",
      };
    }
  }
  const rerunJobIds = new Set(contract.plannedJobs
    .filter((job) => !reusedIds.has(job.trialId))
    .map((job) => job.trialId));
  const completedReusable = state.storedStatus === "completed"
    && storedTrials.length === contract.plannedJobs.length
    && reusedTrials.length === contract.plannedJobs.length;
  const unchanged = completedReusable && state.runJsonPresent && state.runJsonConsistent;
  if (!completedReusable) {
    // Remove leftover staging directories and stale artifacts of every job that
    // will be rerun or settled budget-cancelled (never mix old/new evidence).
    const artifactsRoot = join(directory, "artifacts");
    let entries: string[] = [];
    try { entries = await readdir(artifactsRoot); } catch { entries = []; }
    for (const entry of entries) {
      if (entry.startsWith(".staging-") || rerunJobIds.has(entry)) {
        try { await removeBenchmarkTree(join(artifactsRoot, entry)); }
        catch { throw new BenchmarkResumeError("Benchmark resume could not remove stale trial artifacts."); }
      }
    }
  }
  const nextRecord: BenchmarkRunRecord = {
    ...record,
    status: "running",
    ...(record.completedAt !== undefined ? { completedAt: undefined } : {}),
    trials: reusedTrials,
    ...(suiteBudget !== undefined && nextBudget !== undefined ? { budget: nextBudget } : {}),
  };
  if (nextRecord.completedAt === undefined) delete nextRecord.completedAt;
  if (suiteBudget === undefined) delete nextRecord.budget;
  return {
    directory,
    record: nextRecord,
    reusedTrials,
    rerunJobIds,
    storedRowIds: new Set(storedById.keys()),
    ...(budgetBlocked !== undefined ? { budgetBlocked } : {}),
    reusedTrialsCount: reusedTrials.length,
    completedReusable,
    unchanged,
  };
}

export type ResumeTrialAction = "reuse" | "rerun" | "reject";

/**
 * Exact reuse/rerun policy:
 * - confirmed scored completed trials and recorded task failures/timeouts are reused;
 * - unscored completed trials, infra_error/invalid and cancelled trials are rerun;
 * - unconfirmed termination is rejected before mutation.
 */
export function classifyResumeTrial(trial: BenchmarkTrial): ResumeTrialAction {
  if (trial.result.terminationConfirmed === false || trial.grade.terminationConfirmed === false) return "reject";
  const { result, grade } = trial;
  if (result.status === "completed") {
    return grade.verdict === "pass" || grade.verdict === "fail" ? "reuse" : "rerun";
  }
  if (result.status === "task_failure" || result.status === "task_timeout") {
    return grade.verdict === "fail" ? "reuse" : "rerun";
  }
  if (result.status === "infra_error" || result.status === "invalid") return "rerun";
  if (result.status === "cancelled") return "rerun";
  return "rerun";
}
