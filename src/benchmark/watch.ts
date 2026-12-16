import { assertBenchmarkInputsOutputDirectory, runBenchmark } from "./runner.ts";
import { selectedBenchmarkPresets } from "./preset.ts";
import { snapshotBenchmarkTargetRoles } from "./snapshot.ts";
import { BenchmarkRoleSourceInfraError } from "./errors.ts";
import { BenchmarkSpecError, benchmarkSuiteTargets, loadBenchmarkSuite } from "./spec.ts";
import { compareBenchmarkMatrixRuns, compareBenchmarkRuns, type BenchmarkComparison, type BenchmarkMatrixComparison } from "./compare.ts";
import { parseBenchmarkRunRecord } from "./report.ts";
import type { BenchmarkRunRecord, BenchmarkScheduleMode, BenchmarkTrial, LoadedBenchmarkSuite } from "./types.ts";

export interface BenchmarkWatchResult {
  record: BenchmarkRunRecord;
  directory: string;
  current: boolean;
  comparison?: BenchmarkComparison | BenchmarkMatrixComparison;
}

export interface BenchmarkWatchOptions {
  outputDirectory: string;
  signal?: AbortSignal;
  baseline?: BenchmarkRunRecord;
  /** Explicit cross-role comparison opt-in; default false everywhere. */
  allowCrossRole?: boolean;
  onTrial?: (trial: BenchmarkTrial) => void;
  onRun?: (result: BenchmarkWatchResult) => void;
  onDiagnostic?: (message: string) => void;
  pollIntervalMs?: number;
  debounceMs?: number;
  run?: typeof runBenchmark;
}

interface Revision {
  loaded: LoadedBenchmarkSuite;
  roleDigest: string;
  fingerprint: string;
  matrix: boolean;
  candidates?: Array<{ id: string; primaryRoleId: string; roleDigest: string }>;
  schedule?: { mode: BenchmarkScheduleMode; seed?: number };
}

interface ActiveRun {
  revision: Revision;
  controller: AbortController;
  stale: boolean;
  done: Promise<void>;
  outcome?: { kind: "result"; value: Awaited<ReturnType<typeof runBenchmark>> } | { kind: "error" };
}

async function pause(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
}

async function probe(path: string, outputDirectory: string): Promise<Revision> {
  const loaded = await loadBenchmarkSuite(path);
  await assertBenchmarkInputsOutputDirectory(loaded, outputDirectory);
  const targets = benchmarkSuiteTargets(loaded);
  const snapshotResult = await snapshotBenchmarkTargetRoles(targets.map((target) => ({
    primaryDirectory: target.roleDirectory,
    teammateDirectories: target.roleDirectories.slice(1),
  })));
  const snapshot = snapshotResult.union;
  // Judge role contents are not part of the suite digest (role content is
  // identified by per-role digests), so include them explicitly: editing a
  // judge role must trigger a re-run.
  const judgeRoles = loaded.judge?.roles.map((role) => `${role.id}=${role.digest}`).join(",") ?? "";
  // Selected preset content is already part of the suite digest; the explicit
  // suffix documents the coverage and guards it with a regression test.
  const presets = selectedBenchmarkPresets(loaded)
    .map((preset) => `${preset.id}=${preset.digest}@${preset.source}`)
    .join(",");
  // The simulator role is identified by its own digest (it is not part of the
  // suite digest), so editing it must trigger a re-run.
  const simulatorRole = loaded.interaction?.simulator?.role;
  const simulator = simulatorRole === undefined ? "" : `:simulator=${simulatorRole.id}=${simulatorRole.digest}`;
  if (loaded.candidates === undefined) {
    return {
      loaded,
      roleDigest: snapshot.digest,
      fingerprint: `${loaded.digest}:${snapshot.digest}:${snapshot.primary}:${judgeRoles}:${presets}${simulator}`,
      matrix: false,
    };
  }
  const candidates = loaded.candidates
    .map((candidate, index) => ({
      id: candidate.id,
      primaryRoleId: candidate.primaryRoleId,
      roleDigest: snapshotResult.targets[index]!.digest,
    }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  const schedule = loaded.schedule ?? { mode: "interleaved" as const };
  return {
    loaded,
    roleDigest: snapshot.digest,
    matrix: true,
    candidates,
    schedule: {
      mode: schedule.mode,
      ...(schedule.seed !== undefined ? { seed: schedule.seed } : {}),
    },
    fingerprint: `${loaded.digest}:${snapshot.digest}:${candidates.map((candidate) => `${candidate.id}=${candidate.primaryRoleId}=${candidate.roleDigest}`).join(";")}:${judgeRoles}:${presets}${simulator}`,
  };
}

function recordMatchesRevision(record: BenchmarkRunRecord, revision: Revision): boolean {
  if (record.suiteDigest !== revision.loaded.digest || record.roleDigest !== revision.roleDigest) return false;
  if (!revision.matrix) {
    return record.primaryRoleId === revision.loaded.primaryRoleId && record.candidates === undefined;
  }
  if (record.primaryRoleId !== undefined || record.targetPreset !== undefined) return false;
  if (record.candidates === undefined || record.schedule === undefined) return false;
  if (record.candidates.length !== revision.candidates!.length) return false;
  if (!record.candidates.every((candidate, index) => {
    const expected = revision.candidates![index]!;
    return candidate.id === expected.id
      && candidate.primaryRoleId === expected.primaryRoleId
      && candidate.roleDigest === expected.roleDigest;
  })) return false;
  const schedule = revision.schedule!;
  if (record.schedule.mode !== schedule.mode) return false;
  if ((record.schedule.seed ?? undefined) !== (schedule.seed ?? undefined)) return false;
  return true;
}

function invalidDiagnostic(error: unknown): string {
  if (error instanceof BenchmarkRoleSourceInfraError) return `${error.message}; waiting for a valid role source.`;
  if (error instanceof BenchmarkSpecError) return `${error.message}; waiting for a valid save.`;
  if (error instanceof Error && ["Benchmark results must be stored outside role directories", "Benchmark results must be stored outside fixture and check directories"].includes(error.message)) {
    return `${error.message}; waiting for a valid target.`;
  }
  return "Benchmark role snapshot or output location is invalid; waiting for a valid save.";
}

export async function watchBenchmark(path: string, options: BenchmarkWatchOptions): Promise<void> {
  const baseline = options.baseline ? parseBenchmarkRunRecord(structuredClone(options.baseline)) : undefined;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const debounceMs = options.debounceMs ?? 300;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 60_000
    || !Number.isSafeInteger(debounceMs) || debounceMs < 0 || debounceMs > 60_000) {
    throw new Error("Benchmark watch intervals must be finite milliseconds within 1–60000 for polling and 0–60000 for debounce");
  }
  const execute = options.run ?? runBenchmark;
  let active: ActiveRun | undefined;
  let desired: Revision | undefined;
  let lastAttempt: string | undefined;
  let eligibleAt = 0;
  let firstProbe = true;
  let diagnostic: string | undefined;
  const abort = (): void => { active?.controller.abort(); };
  options.signal?.addEventListener("abort", abort, { once: true });

  function finish(attempt: ActiveRun, stopping: boolean): void {
    if (active === attempt) active = undefined;
    if (attempt.outcome?.kind !== "result") {
      throw new Error("Benchmark watch stopped after a run error because worker cleanup could not be verified");
    }
    const value = attempt.outcome.value;
    const unconfirmed = value.record.trials.some((trial) => !trial.result.terminationConfirmed || trial.grade.terminationConfirmed === false);
    const matches = recordMatchesRevision(value.record, attempt.revision);
    const current = !stopping && !unconfirmed && !attempt.stale && !attempt.controller.signal.aborted
      && desired?.fingerprint === attempt.revision.fingerprint && matches;
    let comparison: BenchmarkComparison | BenchmarkMatrixComparison | undefined;
    if (baseline && current) {
      const allowCrossRole = options.allowCrossRole === true;
      comparison = baseline.candidates === undefined && value.record.candidates === undefined
        ? compareBenchmarkRuns(baseline, value.record, { allowCrossRole })
        : compareBenchmarkMatrixRuns(baseline, value.record, { allowCrossRole });
    }
    options.onRun?.({ ...value, current, ...(comparison !== undefined ? { comparison } : {}) });
    if (unconfirmed) {
      throw new Error("Benchmark watch stopped because worker termination could not be confirmed");
    }
    if (attempt.stale || !matches) {
      if (lastAttempt === attempt.revision.fingerprint) lastAttempt = undefined;
      if (!matches) eligibleAt = Date.now() + debounceMs;
    }
  }

  try {
    while (!options.signal?.aborted) {
      let next: Revision | undefined;
      let nextDiagnostic: string | undefined;
      try { next = await probe(path, options.outputDirectory); }
      catch (error) { nextDiagnostic = invalidDiagnostic(error); }
      if (options.signal?.aborted) break;
      if (nextDiagnostic && nextDiagnostic !== diagnostic) options.onDiagnostic?.(nextDiagnostic);
      diagnostic = nextDiagnostic;
      if (next?.fingerprint !== desired?.fingerprint) {
        desired = next;
        eligibleAt = Date.now() + (firstProbe ? 0 : debounceMs);
        if (active) {
          active.stale = true;
          active.controller.abort();
        }
      }
      firstProbe = false;

      if (active?.outcome) finish(active, false);
      if (!options.signal?.aborted && !active && desired && desired.fingerprint !== lastAttempt && Date.now() >= eligibleAt) {
        const attempt: ActiveRun = {
          revision: desired, controller: new AbortController(), stale: false, done: Promise.resolve(),
        };
        active = attempt;
        lastAttempt = desired.fingerprint;
        attempt.done = Promise.resolve().then(() => execute(attempt.revision.loaded, {
          outputDirectory: options.outputDirectory,
          signal: attempt.controller.signal,
          onTrial: options.onTrial,
        })).then(
          (value) => { attempt.outcome = { kind: "result", value }; },
          () => { attempt.outcome = { kind: "error" }; },
        );
      }
      await pause(pollIntervalMs, options.signal);
    }
  } finally {
    options.signal?.removeEventListener("abort", abort);
    if (active) {
      const attempt = active;
      attempt.controller.abort();
      await attempt.done;
      finish(attempt, true);
    }
  }
}
