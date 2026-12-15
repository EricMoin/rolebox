import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gradeBenchmarkResult, gradeBenchmarkTrial, type BenchmarkGradingOptions } from "./grading.ts";
import { buildJudgeWorkspaceSummary, legacyWorkspaceSummary } from "./judge-evidence.ts";
import { effectiveInteractionScript } from "./interaction.ts";
import { materializeBenchmarkPresets } from "./preset.ts";
import type { BenchmarkJudgeTransport } from "./judge.ts";
import { runBenchmarkWorker } from "./process.ts";
import { removeBenchmarkTree } from "./cleanup.ts";
import type { BenchmarkTrialJob } from "./schedule.ts";
import { materializeBenchmarkRoleSnapshots, materializeBenchmarkRoles } from "./snapshot.ts";
import { benchmarkSuiteTargets } from "./spec.ts";
import { BenchmarkStore, readBenchmarkRunState } from "./store.ts";
import {
  describeBenchmarkWorkspace,
  describePartialBenchmarkWorkspace,
  materializeBenchmarkFiles,
  snapshotBenchmarkFiles,
  snapshotBenchmarkFilesPartial,
  snapshotContainsSecretValue,
  strongerPartialReason,
  writeBenchmarkWorkspaceArtifacts,
  type PartialCaptureReason,
} from "./workspace.ts";
import { deriveBenchmarkRunContract, type BenchmarkCandidateContext } from "./run-contract.ts";
import {
  BenchmarkResumeError,
  assertResumeDirectoryLocation,
  prepareBenchmarkResume,
  resolveResumeDirectory,
  type BenchmarkResumePreparation,
} from "./resume.ts";
import { collectBudgetEntries, evaluateBenchmarkBudget, evaluateRecordedBudget, initialBudgetRecord } from "./budget.ts";
import { effectiveStallTimeoutMs, normalizeProgressEvidence, redactProgressSnapshot } from "./progress.ts";
import { zeroUsage } from "./usage.ts";
import type {
  BenchmarkBudgetDimension,
  BenchmarkCase,
  BenchmarkFileSnapshot,
  BenchmarkGrade,
  BenchmarkInterruptionReason,
  BenchmarkProgressEvent,
  BenchmarkProgressSnapshot,
  BenchmarkResumeStats,
  BenchmarkRunRecord,
  BenchmarkTrial,
  BenchmarkUsage,
  BenchmarkWorkspaceCapture,
  BenchmarkWorkspaceEvidence,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
  LoadedBenchmarkSuite,
} from "./types.ts";

export interface BenchmarkRunOptions {
  outputDirectory: string;
  signal?: AbortSignal;
  onTrial?: (trial: BenchmarkTrial) => void;
  execute?: (
    request: BenchmarkWorkerRequest,
    options: {
      signal?: AbortSignal;
      onProgress?: (update: { snapshot?: BenchmarkProgressSnapshot; stalled: boolean }) => void;
      stallTimeoutMs?: number;
    },
  ) => Promise<BenchmarkWorkerResult>;
  /** Test seam: canned judge responses. */
  judgeTransport?: BenchmarkJudgeTransport;
  /** Test seams; omitted by production callers. */
  createStore?: (directory: string) => BenchmarkStore;
  createTrialRoot?: () => Promise<string>;
  removeTrialRoot?: (root: string) => Promise<void>;
  gradeTrial?: typeof gradeBenchmarkTrial;
  /** Resume an existing run directory (or resolved id path); validates before mutating. */
  resumeDirectory?: string;
  /** Live progress callback; emitted for every accepted snapshot and stall transition. */
  onProgress?: (event: BenchmarkProgressEvent) => void;
  /** Clock seam for wall-budget elapsed time. */
  now?: () => number;
}

type StopCause =
  | { kind: "external" }
  | { kind: "budget"; dimension: BenchmarkBudgetDimension; reason: "limit_reached" | "usage_unknown" }
  | { kind: "unconfirmed" }
  | { kind: "invariant" };

function interruptionReasonFor(cause: StopCause | undefined): BenchmarkInterruptionReason {
  if (cause?.kind === "external") return "user_cancelled";
  if (cause?.kind === "budget") return cause.reason === "limit_reached" ? "budget_exceeded" : "budget_unknown";
  return "run_aborted";
}

function interrupted(
  status: "cancelled" | "infra_error",
  diagnostic: string,
  options: {
    terminationConfirmed?: boolean;
    interruptionReason?: BenchmarkInterruptionReason;
    usage?: BenchmarkUsage;
  } = {},
): BenchmarkWorkerResult {
  return {
    protocolVersion: 2,
    status,
    output: "",
    turns: [],
    stopReason: "not_started",
    ...(status === "cancelled" && options.interruptionReason !== undefined
      ? { interruptionReason: options.interruptionReason }
      : {}),
    usage: options.usage ?? { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 0,
    terminationConfirmed: options.terminationConfirmed ?? true,
    diagnostic,
  };
}

/**
 * The saved record must satisfy `report.ts`: a non-completed episode that drove
 * a turn records `turn_failed`, and one that never started records
 * `not_started`. Worker envelopes already enforce this; results rewritten by the
 * runner (unconfirmed termination, observed abort) can carry the original
 * `completed` stop reason, so normalize here as the last line of defense.
 */
function normalizeIncomplete(result: BenchmarkWorkerResult): BenchmarkWorkerResult {
  if (result.status === "completed") return result;
  const stopReason = result.turns.length > 0 ? "turn_failed" : "not_started";
  if (result.stopReason === stopReason && result.finalReply === undefined) return result;
  const { finalReply: _finalReply, ...rest } = result;
  return { ...rest, stopReason };
}

/** Append a runner-owned diagnostic without discarding the worker's own one. */
function withDiagnostic(result: BenchmarkWorkerResult, diagnostic: string): BenchmarkWorkerResult {
  return {
    ...result,
    diagnostic: result.diagnostic === undefined ? diagnostic : `${result.diagnostic} ${diagnostic}`,
  };
}

async function canonicalOutput(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(await canonicalOutput(dirname(path)), basename(path));
  }
}

export async function assertBenchmarkOutputDirectory(roleDirectory: string, output: string): Promise<string> {
  const outputDirectory = await canonicalOutput(resolve(output));
  const fromRole = relative(await realpath(roleDirectory), outputDirectory);
  if (fromRole === "" || (!isAbsolute(fromRole) && fromRole !== ".." && !fromRole.startsWith(`..${sep}`))) {
    throw new Error("Benchmark results must be stored outside role directories");
  }
  return outputDirectory;
}

export async function assertBenchmarkInputsOutputDirectory(loaded: LoadedBenchmarkSuite, output: string): Promise<string> {
  let directory = await canonicalOutput(resolve(output));
  const roleDirectories = [...new Set([
    ...benchmarkSuiteTargets(loaded).flatMap((target) => target.roleDirectories),
    ...(loaded.judge?.roles.map((role) => role.directory) ?? []),
    ...(loaded.interaction?.simulator?.role !== undefined ? [loaded.interaction.simulator.role.directory] : []),
  ])];
  for (const roleDirectory of roleDirectories) {
    directory = await assertBenchmarkOutputDirectory(roleDirectory, directory);
  }
  for (const item of loaded.cases) {
    if (!item.workspace) continue;
    for (const source of [item.workspace.fixture, item.workspace.checks]) {
      if (!source) continue;
      try { await assertBenchmarkOutputDirectory(resolve(loaded.directory, source), directory); }
      catch { throw new Error("Benchmark results must be stored outside fixture and check directories"); }
    }
  }
  return directory;
}

function redactGrade(grade: BenchmarkGrade, values: readonly string[]): BenchmarkGrade {
  const serialized = JSON.stringify(grade);
  const leaked = values.filter(value => serialized.includes(value) || serialized.includes(JSON.stringify(value).slice(1, -1)));
  if (!leaked.length) return grade;
  return {
    verdict: "unscored", assertions: [], terminationConfirmed: grade.terminationConfirmed !== false,
    error: "Grading evidence contained an explicitly allowed environment value; its output was discarded.",
  };
}

function completeCapture(snapshot: BenchmarkFileSnapshot): BenchmarkWorkspaceCapture {
  let bytes = 0;
  for (const file of snapshot.files) bytes += Buffer.from(file.content, "base64").length;
  return {
    completeness: "complete",
    trialStatus: "completed",
    files: snapshot.files.length,
    bytes,
    omittedFiles: 0,
    omittedBytes: 0,
  };
}

export async function runBenchmark(
  loaded: LoadedBenchmarkSuite,
  options: BenchmarkRunOptions,
): Promise<{ record: BenchmarkRunRecord; directory: string; resume?: BenchmarkResumeStats }> {
  const clock = options.now ?? (() => Date.now());
  const segmentStart = clock();
  const resumeRequested = options.resumeDirectory !== undefined;
  let resumeDirectory: string | undefined;
  let resumeState: ReturnType<typeof readBenchmarkRunState> | undefined;
  let outputDirectory: string;
  if (resumeRequested) {
    resumeDirectory = resolveResumeDirectory(options.resumeDirectory!, options.outputDirectory);
    await assertBenchmarkInputsOutputDirectory(loaded, dirname(resumeDirectory));
    await assertResumeDirectoryLocation(loaded, resumeDirectory);
    resumeState = readBenchmarkRunState(resumeDirectory);
    if (basename(resumeDirectory) !== resumeState.record.id) {
      throw new BenchmarkResumeError("Saved run directory does not match its run id.");
    }
    outputDirectory = dirname(resumeDirectory);
  } else {
    outputDirectory = await assertBenchmarkInputsOutputDirectory(loaded, options.outputDirectory);
  }
  const contract = await deriveBenchmarkRunContract(loaded);
  const { suite, cases, workspaces, selectedPresets, interaction, secretValues, plannedJobs: contractJobs } = contract;
  let record: BenchmarkRunRecord;
  let directory: string;
  let preparation: BenchmarkResumePreparation | undefined;
  if (resumeRequested) {
    preparation = await prepareBenchmarkResume({
      loaded,
      contract,
      state: resumeState!,
      directory: resumeDirectory!,
    });
    if (preparation.completedReusable) {
      const planned = contractJobs.length;
      if (!preparation.unchanged) {
        // Completed run whose run.json is missing, corrupt or stale: rewrite the
        // snapshot from the authoritative SQLite record without executing
        // trials, changing trial rows or advancing the budget clock.
        const repairStore = (options.createStore ?? ((path: string) => new BenchmarkStore(path)))(resumeDirectory!);
        try { repairStore.finish(resumeState!.record); }
        finally { try { repairStore.close(); } catch { /* Best-effort teardown. */ } }
      }
      return {
        record: resumeState!.record,
        directory: resumeDirectory!,
        resume: {
          directory: resumeDirectory!,
          reusedTrials: planned,
          rerunTrials: 0,
          unstartedTrials: 0,
        },
      };
    }
    record = preparation.record;
    directory = preparation.directory;
  } else {
    const initialBudget = suite.run.budget !== undefined
      ? initialBudgetRecord(suite.run.budget, contractJobs.length)
      : undefined;
    record = {
      ...contract.recordFields,
      id: randomUUID(),
      startedAt: new Date(clock()).toISOString(),
      status: "running",
      ...(initialBudget !== undefined ? { budget: initialBudget } : {}),
      trials: [],
    };
    directory = join(outputDirectory, record.id);
  }
  const budgetBaseElapsedMs = resumeRequested ? (resumeState!.record.budget?.elapsedMs ?? 0) : 0;
  const currentElapsed = (): number => budgetBaseElapsedMs + Math.max(0, clock() - segmentStart);
  const resumedZeroTrials = resumeRequested && resumeState!.record.trials.length === 0;
  const reusedTrialsCount = preparation?.reusedTrialsCount ?? 0;
  const reusedJobIds = new Set(preparation?.reusedTrials.map((trial) => trial.id) ?? []);
  const existingTrialIds = new Set(preparation?.storedRowIds ?? []);
  const store = (options.createStore ?? ((path: string) => new BenchmarkStore(path)))(directory);
  const execute = options.execute ?? runBenchmarkWorker;
  const gradeTrial = options.gradeTrial ?? gradeBenchmarkTrial;
  const createTrialRoot = options.createTrialRoot ?? (() => mkdtemp(join(tmpdir(), "rolebox-bench-trial-")));
  const removeTrialRoot = options.removeTrialRoot ?? ((root: string) => removeBenchmarkTree(root));
  const controller = new AbortController();
  let abortEpoch = 0;
  let stopCause: StopCause | undefined;
  /**
   * Abort the run at most once. Every abort source (external signal, budget
   * trigger, a worker whose termination cannot be confirmed, a grader that
   * cannot confirm its own teardown) shares the epoch so a trial can tell "I
   * triggered this" from "a sibling or the caller aborted while I was running".
   */
  const abortRun = (cause: StopCause): void => {
    if (controller.signal.aborted) return;
    stopCause = cause;
    abortEpoch += 1;
    controller.abort();
  };
  const externalAbort = (): void => abortRun({ kind: "external" });
  options.signal?.addEventListener("abort", externalAbort, { once: true });
  if (options.signal?.aborted) abortRun({ kind: "external" });
  const caseById = new Map(cases.map((item) => [item.id, item]));
  interface RunnerJob {
    plan: BenchmarkTrialJob;
    item: BenchmarkCase;
    context: BenchmarkCandidateContext;
  }
  const jobs: RunnerJob[] = contractJobs.map((plan) => {
    const item = caseById.get(plan.caseId);
    if (!item) throw new Error("Benchmark plan references an unknown case");
    const context = contract.contexts.get(plan.candidateId);
    if (!context) throw new Error("Benchmark plan references an unknown candidate");
    return { plan, item, context };
  });
  let cursor = 0;
  let recordCreated = false;
  let storeDegraded = false;
  let invariantFailed = false;
  let setupFailed = false;
  const unpersisted: BenchmarkTrial[] = [];
  const launchedTrialIds = new Set<string>();
  const unstartedTrialIds = new Set<string>();
  const inFlight = new Map<string, BenchmarkUsage>();
  const jobStartTimes = new Map<string, number>();
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  const trialId = (index: number): string => String(index).padStart(6, "0");

  function persistBudget(): void {
    if (!recordCreated || record.budget === undefined) return;
    try { store.updateRun(record); }
    catch { storeDegraded = true; }
  }

  function budgetTrials(): NonNullable<BenchmarkRunRecord["budget"]>["trials"] {
    const planned = jobs.length;
    const recorded = record.trials.length;
    const unstarted = unstartedTrialIds.size;
    const cancelled = record.trials.filter((trial) => trial.result.status === "cancelled").length;
    const started = Math.min(recorded, launchedTrialIds.size + (resumeRequested ? reusedTrialsCount : 0));
    return {
      planned,
      recorded,
      started,
      unstarted,
      cancelled,
      ...(resumeRequested ? { reused: reusedTrialsCount } : {}),
    };
  }

  /**
   * Re-evaluate the persisted budget from recorded trials and elapsed time only.
   * The block must always stay report-valid: a token/cost limit is only saved as
   * `exceeded` once recorded usage proves it, and a sticky trigger survives only
   * while the recorded evidence can still support it.
   */
  function refreshBudget(triggerTrialId?: string): void {
    const current = record.budget;
    if (current === undefined) return;
    const next = evaluateRecordedBudget({
      limits: current.limits,
      entries: collectBudgetEntries(record.trials),
      elapsedMs: currentElapsed(),
      trials: budgetTrials(),
      ...(current.trigger !== undefined ? { previousTrigger: current.trigger } : {}),
      ...(triggerTrialId !== undefined ? { triggerTrialId } : {}),
    });
    record.budget = next;
    persistBudget();
    if (current.status === "within" && next.status !== "within" && next.trigger !== undefined
      && !controller.signal.aborted) {
      abortRun({ kind: "budget", dimension: next.trigger.dimension, reason: next.trigger.reason });
    }
  }

  /**
   * Continuous exceeded check (wall timer, incremental snapshots, job claim). A
   * stop decided from in-flight lower bounds is not written to the saved budget
   * yet: it is persisted at the triggering settlement/finalize when recorded
   * evidence can prove it (or as `unknown` when coverage is incomplete). Wall
   * time is provable from elapsed alone and persists at the trigger.
   */
  function checkBudgetStop(triggerTrialId?: string): void {
    const current = record.budget;
    if (current === undefined || current.status !== "within" || controller.signal.aborted) return;
    const next = evaluateBenchmarkBudget({
      limits: current.limits,
      entries: collectBudgetEntries(record.trials),
      inFlight: [...inFlight.values()],
      elapsedMs: currentElapsed(),
      trials: budgetTrials(),
      mode: "exceeded-only",
      ...(triggerTrialId !== undefined ? { triggerTrialId } : {}),
    });
    const trigger = next.trigger;
    if (trigger === undefined) return;
    if (trigger.dimension === "wallMs") {
      record.budget = next;
      persistBudget();
    }
    abortRun({ kind: "budget", dimension: trigger.dimension, reason: trigger.reason });
  }

  function armWallTimer(): void {
    if (budgetTimer !== undefined) {
      clearTimeout(budgetTimer);
      budgetTimer = undefined;
    }
    const budget = record.budget;
    const wallMs = budget?.limits.wallMs;
    if (wallMs === undefined || budget?.status !== "within" || controller.signal.aborted) return;
    const remaining = wallMs - currentElapsed();
    const delay = Math.max(0, Math.min(remaining, 2_147_483_647));
    budgetTimer = setTimeout(() => {
      budgetTimer = undefined;
      if (!record.budget || record.budget.status !== "within") return;
      checkBudgetStop();
      if (record.budget.status === "within" && !controller.signal.aborted) armWallTimer();
    }, delay);
  }

  function handleProgress(job: RunnerJob, update: { snapshot?: BenchmarkProgressSnapshot; stalled: boolean }): void {
    const snapshot = update.snapshot === undefined
      ? undefined
      : redactProgressSnapshot(update.snapshot, secretValues);
    if (snapshot !== undefined) inFlight.set(job.plan.trialId, snapshot.usage);
    const startedAt = jobStartTimes.get(job.plan.trialId);
    const event: BenchmarkProgressEvent = {
      trialId: job.plan.trialId,
      ...(job.plan.candidateId !== undefined ? { candidateId: job.plan.candidateId } : {}),
      caseId: job.plan.caseId,
      repetition: job.plan.repetition,
      elapsedMs: Math.max(0, clock() - (startedAt ?? clock())),
      stalled: update.stalled,
      ...(snapshot !== undefined ? { snapshot } : {}),
    };
    try { options.onProgress?.(event); } catch { /* observer isolation */ }
    if (record.budget !== undefined && record.budget.status === "within" && !controller.signal.aborted) {
      checkBudgetStop(job.plan.trialId);
    }
  }

  function unstartedDiagnostic(): string {
    const cause = stopCause;
    if (cause?.kind === "budget") {
      return cause.reason === "limit_reached"
        ? `Run budget exceeded (${cause.dimension}); trial was not started.`
        : `Run budget could not be verified (${cause.dimension} usage unknown); trial was not started.`;
    }
    return "Benchmark run cancelled before trial start";
  }

  function settleUnstarted(job: RunnerJob): void {
    settle(job, interrupted("cancelled", unstartedDiagnostic(), {
      interruptionReason: interruptionReasonFor(stopCause),
      usage: zeroUsage(),
    }), undefined, undefined, { launched: false });
  }

  function settle(
    job: RunnerJob,
    result: BenchmarkWorkerResult,
    grade?: BenchmarkGrade,
    evidence?: BenchmarkWorkspaceEvidence,
    metadata: { launched?: boolean } = {},
  ): void {
    // The report schema requires a threshold in 1,000..3,600,000 ms; the worker
    // result keeps the effective observation value, including sub-second suite
    // timeouts, so normalize only the persisted/report projection.
    const reported = result.progress === undefined
      ? result
      : { ...result, progress: normalizeProgressEvidence(result.progress) };
    const normalized = normalizeIncomplete(reported);
    const trial: BenchmarkTrial = {
      id: job.plan.trialId,
      ...(job.plan.candidateId !== undefined ? { candidateId: job.plan.candidateId } : {}),
      caseId: job.item.id,
      repetition: job.plan.repetition,
      result: normalized,
      grade: grade ?? gradeBenchmarkResult(job.item, result),
      ...(evidence ? { workspace: evidence } : {}),
    };
    // The memory record comes first: a failed store write must never lose the
    // trial from the returned record or from the final run.json snapshot.
    record.trials.push(trial);
    if (metadata.launched === true) launchedTrialIds.add(trial.id);
    if (metadata.launched === false && normalized.status === "cancelled") unstartedTrialIds.add(trial.id);
    inFlight.delete(trial.id);
    if (recordCreated) {
      try {
        if (existingTrialIds.has(trial.id)) store.replaceTrial(record.id, trial);
        else store.recordTrial(record.id, trial);
        existingTrialIds.add(trial.id);
      } catch { storeDegraded = true; unpersisted.push(trial); }
    }
    refreshBudget(trial.id);
    // Observation callback: isolated from records, scores and sibling trials.
    try { options.onTrial?.(trial); }
    catch { /* The caller must observe its own callback failures. */ }
  }

  /** Materialize the trial-local workspace, candidate roles and presets. */
  async function prepareTrial(job: RunnerJob, root: string): Promise<void> {
    const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
    if (input) await materializeBenchmarkFiles(input.fixture, join(root, "workspace"));
    else await mkdir(join(root, "workspace"), { mode: 0o700 });
    await materializeBenchmarkRoles(job.context.snapshot, join(root, "roles"));
    if (selectedPresets.length > 0) await materializeBenchmarkPresets(selectedPresets, join(root, "presets"));
  }

  /** The interaction condition for one trial, with the effective case script. */
  function interactionFor(job: RunnerJob, root: string): BenchmarkWorkerRequest["interaction"] {
    if (interaction === undefined) return undefined;
    const simulator = interaction.simulator;
    const script = effectiveInteractionScript(interaction, job.item.interaction?.script);
    return {
      responder: interaction.responder,
      workspace: join(root, "workspace"),
      ...(suite.host.moduleRoot !== undefined ? { moduleRoot: suite.host.moduleRoot } : {}),
      ...(script !== undefined ? { script } : {}),
      ...(simulator !== undefined
        ? {
          simulator: {
            provider: simulator.provider,
            model: simulator.model,
            plugins: simulator.plugins,
            env: simulator.env,
            timeoutMs: simulator.timeoutMs,
            ...(simulator.role !== undefined ? { roleId: simulator.role.id } : {}),
            ...(simulator.preset !== undefined ? { preset: simulator.preset } : {}),
          },
        }
        : {}),
      ...(contract.simulatorRoleSnapshots !== undefined
        ? { simulatorRolesDirectory: join(directory, "snapshot", "simulator-roles") }
        : {}),
      ...(simulator?.preset !== undefined
        ? { simulatorPresetsDirectory: join(directory, "snapshot", "presets") }
        : {}),
      context: { caseId: job.item.id, turns: [job.item.prompt, ...(job.item.turns ?? [])] },
    };
  }

  function requestFor(job: RunnerJob, root: string): BenchmarkWorkerRequest {
    const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
    const interactionRequest = interactionFor(job, root);
    const context = job.context;
    return {
      protocolVersion: 2,
      workspace: join(root, "workspace"),
      rolesDirectory: join(root, "roles"),
      roleId: context.target.primaryRoleId,
      provider: context.target.provider,
      model: context.target.model,
      host: suite.host,
      turns: [job.item.prompt, ...(job.item.turns ?? [])],
      ...(job.item.stopWhen ? { stopWhen: job.item.stopWhen } : {}),
      timeoutMs: suite.run.timeoutMs,
      ...(input ? { workspaceTask: true } : {}),
      ...(context.presetRef !== undefined
        ? { preset: context.presetRef, presetsDirectory: join(root, "presets") }
        : {}),
      ...(interactionRequest !== undefined ? { interaction: interactionRequest } : {}),
    };
  }

  function gradingOptions(
    job: RunnerJob,
    capture?: {
      workspace: BenchmarkFileSnapshot;
      checks?: BenchmarkFileSnapshot;
      workspaceSummary?: string;
      workspaceSummaryEvidence?: BenchmarkGradingOptions["workspaceSummaryEvidence"];
    },
  ): BenchmarkGradingOptions {
    return {
      signal: controller.signal,
      targetRole: job.context.targetRole,
      ...(capture ? {
        workspace: capture.workspace,
        ...(capture.checks ? { checks: capture.checks } : {}),
        ...(capture.workspaceSummary !== undefined ? { workspaceSummary: capture.workspaceSummary } : {}),
        ...(capture.workspaceSummaryEvidence !== undefined
          ? { workspaceSummaryEvidence: capture.workspaceSummaryEvidence }
          : {}),
      } : {}),
      ...(loaded.judge ? { judge: loaded.judge } : {}),
      ...(suite.host.moduleRoot ? { judgeModuleRoot: suite.host.moduleRoot } : {}),
      ...(contract.judgeRoleSnapshots ? { judgeRolesDirectory: join(directory, "snapshot", "judge-roles") } : {}),
      ...(contract.judgePresetRefs.length > 0
        ? { judgePresetsDirectory: join(directory, "snapshot", "presets") }
        : {}),
      ...(job.context.presetRef !== undefined ? { targetPreset: job.context.presetRef } : {}),
      ...(options.judgeTransport ? { judgeTransport: options.judgeTransport } : {}),
    };
  }

  /**
   * Run one worker and classify its outcome. The three safety outcomes are
   * mutually exclusive: an unconfirmed termination (or a rejection with no prior
   * abort) aborts the run, an abort observed during execution only cancels this
   * trial, and a confirmed result keeps the worker's own status.
   */
  async function executeTrial(
    job: RunnerJob,
    root: string,
  ): Promise<{ result: BenchmarkWorkerResult; terminationConfirmed: boolean }> {
    const epochAtStart = abortEpoch;
    let result: BenchmarkWorkerResult;
    let observedAbort: boolean;
    jobStartTimes.set(job.plan.trialId, clock());
    try {
      result = await execute(requestFor(job, root), {
        signal: controller.signal,
        onProgress: (update) => handleProgress(job, update),
        stallTimeoutMs: effectiveStallTimeoutMs(suite.run),
      });
      observedAbort = abortEpoch !== epochAtStart;
    } catch {
      observedAbort = abortEpoch !== epochAtStart;
      // With no prior abort this trial is the trigger: its worker may still be
      // running, so the whole run must stop instead of trusting later trials.
      if (!observedAbort) abortRun({ kind: "unconfirmed" });
      return {
        result: interrupted(
          observedAbort ? "cancelled" : "infra_error",
          observedAbort
            ? "Benchmark run cancelled during trial execution"
            : "Benchmark worker failed; inspect the host capability check",
          {
            terminationConfirmed: false,
            ...(observedAbort ? { interruptionReason: interruptionReasonFor(stopCause) } : {}),
          },
        ),
        terminationConfirmed: false,
      };
    }
    if (result.terminationConfirmed === false) {
      // Termination cannot be confirmed: this trial is the trigger and keeps its
      // temporary directory for inspection.
      abortRun({ kind: "unconfirmed" });
      return {
        result: { ...result, status: "infra_error", diagnostic: "Worker termination could not be confirmed" },
        terminationConfirmed: false,
      };
    }
    if (result.status === "cancelled") {
      result = { ...result, interruptionReason: interruptionReasonFor(stopCause) };
    }
    if (observedAbort
      && (result.status === "completed" || result.status === "task_failure" || result.status === "task_timeout")) {
      // A started sibling: its episode finished, but a run abort makes the
      // observation uncounted evidence.
      return {
        result: {
          ...result,
          status: "cancelled",
          diagnostic: "Benchmark trial observed a run abort",
          interruptionReason: interruptionReasonFor(stopCause),
        },
        terminationConfirmed: true,
      };
    }
    return { result, terminationConfirmed: true };
  }

  /** Bounded partial capture for non-completed or failed-completed trials. */
  async function capturePartialWorkspace(
    job: RunnerJob,
    root: string,
    trialStatus: BenchmarkWorkerResult["status"],
    forcedReason?: PartialCaptureReason,
    defaultReason: PartialCaptureReason = "trial_incomplete",
  ): Promise<BenchmarkWorkspaceEvidence | undefined> {
    const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
    if (!input) return undefined;
    try {
      const partial = await snapshotBenchmarkFilesPartial(join(root, "workspace"), {
        omitRoleboxState: true,
        secretValues,
      });
      const reason = strongerPartialReason(partial.capture.reason, forcedReason ?? defaultReason) ?? defaultReason;
      const capture: BenchmarkWorkspaceCapture = {
        completeness: "partial",
        trialStatus,
        files: partial.capture.files,
        bytes: partial.capture.bytes,
        omittedFiles: partial.capture.omittedFiles,
        omittedBytes: partial.capture.omittedBytes,
        reason,
        ...(partial.capture.omittedPaths !== undefined ? { omittedPaths: partial.capture.omittedPaths } : {}),
      };
      const artifactDirectory = `artifacts/${job.plan.trialId}/workspace`;
      const evidence = describePartialBenchmarkWorkspace(input.fixture, partial.snapshot, artifactDirectory, capture);
      await writeBenchmarkWorkspaceArtifacts(directory, job.plan.trialId, partial.snapshot);
      return evidence;
    } catch {
      return undefined;
    }
  }

  async function runJob(job: RunnerJob, index: number): Promise<void> {
    if (reusedJobIds.has(job.plan.trialId)) return;
    if (record.trials.some((trial) => trial.id === trialId(index))) return;
    if (record.budget !== undefined && record.budget.status === "within" && !controller.signal.aborted) {
      checkBudgetStop();
    }
    if (controller.signal.aborted) {
      settleUnstarted(job);
      return;
    }
    let root: string | undefined;
    let result: BenchmarkWorkerResult | undefined;
    let grade: BenchmarkGrade | undefined;
    let evidence: BenchmarkWorkspaceEvidence | undefined;
    let terminationConfirmed = true;
    let cleanupFailed = false;
    let prepared = false;
    let launched = false;
    try {
      try {
        root = await createTrialRoot();
      } catch {
        result = interrupted("infra_error", "Trial workspace could not be created.");
      }
      if (!result) {
        try {
          await prepareTrial(job, root!);
          prepared = true;
        } catch {
          result = interrupted("infra_error", "Trial workspace could not be prepared.");
        }
      }
      if (!result && controller.signal.aborted) {
        result = interrupted("cancelled", unstartedDiagnostic(), {
          interruptionReason: interruptionReasonFor(stopCause),
          usage: zeroUsage(),
        });
      }
      if (!result) {
        // Conservative: the worker may already be running, so the temporary
        // directory is retained unless termination is confirmed afterwards.
        terminationConfirmed = false;
        launched = true;
        const executed = await executeTrial(job, root!);
        terminationConfirmed = executed.terminationConfirmed;
        result = executed.result;
      }
      if (result.status === "completed" && terminationConfirmed) {
        const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
        if (input) {
          let finalWorkspace: BenchmarkFileSnapshot | undefined;
          let snapshotFailed = false;
          try {
            finalWorkspace = await snapshotBenchmarkFiles(join(root!, "workspace"), { omitRoleboxState: true });
          } catch {
            snapshotFailed = true;
          }
          if (snapshotFailed) {
            evidence = await capturePartialWorkspace(job, root!, "completed", undefined, "bounds");
            grade = {
              verdict: "unscored", assertions: [], terminationConfirmed: true,
              error: "Workspace evidence could not be captured within supported file limits.",
            };
          } else if (finalWorkspace && snapshotContainsSecretValue(finalWorkspace, secretValues)) {
            evidence = await capturePartialWorkspace(job, root!, "completed", "secret_redacted");
            grade = {
              verdict: "unscored", assertions: [], terminationConfirmed: true,
              error: "Workspace evidence contained an explicitly allowed environment value; secret files were omitted from saved artifacts.",
            };
            finalWorkspace = undefined;
          } else if (finalWorkspace) {
            try {
              const artifactDirectory = `artifacts/${job.plan.trialId}/workspace`;
              const capture = completeCapture(finalWorkspace);
              await writeBenchmarkWorkspaceArtifacts(directory, job.plan.trialId, finalWorkspace);
              evidence = {
                ...describeBenchmarkWorkspace(input.fixture, finalWorkspace, artifactDirectory),
                capture,
              };
            } catch {
              finalWorkspace = undefined;
              grade = {
                verdict: "unscored", assertions: [], terminationConfirmed: true,
                error: "Workspace evidence could not be captured within supported file limits.",
              };
            }
          }
          if (finalWorkspace && !grade) {
            const summary: ReturnType<typeof buildJudgeWorkspaceSummary> | undefined = evidence === undefined
              ? undefined
              : job.item.judgeEvidence !== undefined
                ? buildJudgeWorkspaceSummary({
                  config: job.item.judgeEvidence,
                  workspace: finalWorkspace,
                  evidence,
                  redactValues: secretValues,
                })
                : { summary: legacyWorkspaceSummary(evidence) };
            try {
              grade = redactGrade(await gradeTrial(job.item, result, gradingOptions(job, {
                workspace: finalWorkspace,
                ...(input.checks ? { checks: input.checks } : {}),
                ...(summary?.summary !== undefined ? { workspaceSummary: summary.summary } : {}),
                ...(summary?.evidence !== undefined ? { workspaceSummaryEvidence: summary.evidence } : {}),
              })), secretValues);
              if (grade.terminationConfirmed === false) {
                terminationConfirmed = false;
                abortRun({ kind: "unconfirmed" });
              }
            } catch {
              // A thrown grader exception cannot confirm its own teardown. Keep
              // the completed episode and its evidence, retain the trial
              // directory and abort the run instead of trusting later trials.
              terminationConfirmed = false;
              abortRun({ kind: "unconfirmed" });
              grade = {
                verdict: "unscored", assertions: [],
                error: "Grading failed; cleanup could not be verified.", terminationConfirmed: false,
              };
            }
          }
        } else {
          try {
            grade = redactGrade(await gradeTrial(job.item, result, gradingOptions(job)), secretValues);
            if (grade.terminationConfirmed === false) {
              terminationConfirmed = false;
              abortRun({ kind: "unconfirmed" });
            }
          } catch {
            // Same safety rule as the workspace branch: an exception thrown
            // while grading cannot confirm the grader's own teardown.
            terminationConfirmed = false;
            abortRun({ kind: "unconfirmed" });
            grade = {
              verdict: "unscored", assertions: [],
              error: "Grading failed; cleanup could not be verified.", terminationConfirmed: false,
            };
          }
        }
      } else if (result.status !== "completed" && terminationConfirmed && prepared && root !== undefined) {
        // Partial artifacts of timeout/failure/infra/cancelled trials are
        // preserved after confirmed termination; grading never sees them.
        evidence = await capturePartialWorkspace(job, root, result.status, undefined, "trial_incomplete");
      }
    } finally {
      if (root !== undefined && terminationConfirmed) {
        try { await removeTrialRoot(root); }
        catch { cleanupFailed = true; }
      }
    }
    if (result === undefined) {
      // runJob must settle every claimed job; never lose a plan entry.
      invariantFailed = true;
      abortRun({ kind: "invariant" });
      result = interrupted("infra_error", "Benchmark trial could not be settled.", { terminationConfirmed: false });
    }
    if (cleanupFailed) {
      // A leaked trial directory is local evidence, not a run-level abort, and a
      // previously scored episode can no longer be attributed to a clean trial.
      result = withDiagnostic(result, "Trial workspace cleanup failed.");
      if (grade && result.status === "completed" && (grade.verdict === "pass" || grade.verdict === "fail")) {
        grade = { verdict: "unscored", assertions: [], error: "Trial workspace cleanup failed.", terminationConfirmed: true };
      }
    }
    settle(job, result, grade, evidence, { launched });
  }

  async function consume(): Promise<void> {
    for (;;) {
      const index = cursor++;
      const job = jobs[index];
      if (!job) return;
      try {
        await runJob(job, index);
      } catch {
        // runJob is a total function; a failure here is an internal invariant
        // break. Record the claimed job instead of rejecting the whole run.
        invariantFailed = true;
        abortRun({ kind: "invariant" });
        if (!record.trials.some((trial) => trial.id === trialId(index))) {
          settle(job, interrupted("infra_error", "Benchmark trial could not be settled.", { terminationConfirmed: false }), undefined, undefined, { launched: false });
        }
      }
    }
  }

  /** Every planned trial has a record before the run settles. */
  function fillMissingPlanned(): void {
    const recorded = new Set(record.trials.map((trial) => trial.id));
    for (const [index, job] of jobs.entries()) {
      if (recorded.has(trialId(index))) continue;
      // A claimed job without a record is an internal invariant break; an
      // unclaimed job never started, so its termination is trivially confirmed.
      if (index < cursor) {
        settle(job, interrupted("infra_error", "Benchmark trial could not be settled.", { terminationConfirmed: false }), undefined, undefined, { launched: false });
      } else {
        settle(job, interrupted("cancelled", "Benchmark run ended before trial start", {
          interruptionReason: interruptionReasonFor(stopCause),
          usage: zeroUsage(),
        }), undefined, undefined, { launched: false });
      }
    }
  }

  /** Retry per-trial store writes once so SQLite can converge with the record. */
  function retryUnpersisted(): void {
    if (!recordCreated) return;
    for (const trial of [...unpersisted]) {
      try {
        if (existingTrialIds.has(trial.id)) store.replaceTrial(record.id, trial);
        else store.recordTrial(record.id, trial);
        existingTrialIds.add(trial.id);
        unpersisted.splice(unpersisted.indexOf(trial), 1);
      } catch { /* Still degraded; the trial stays in memory and in run.json. */ }
    }
  }

  /**
   * `completed` requires the full planned denominator, confirmed termination, a
   * scored verdict for every trial and a `within` run budget. Local trial
   * failures, budget stops at any point (including settlement/finalize) and any
   * store degradation settle the run as `incomplete` without rejecting it.
   */
  function computeStatus(): "completed" | "incomplete" {
    const ids = new Set(record.trials.map((trial) => trial.id));
    const allPlanned = record.trials.length === jobs.length
      && jobs.every((_job, index) => ids.has(trialId(index)));
    const allScored = record.trials.every((trial) =>
      trial.grade.verdict !== "unscored"
      && trial.grade.terminationConfirmed !== false
      && trial.result.terminationConfirmed);
    const budgetWithin = record.budget === undefined || record.budget.status === "within";
    return !setupFailed && !storeDegraded && !invariantFailed && allPlanned && allScored && budgetWithin
      ? "completed"
      : "incomplete";
  }

  function resumeStats(): BenchmarkResumeStats | undefined {
    if (!resumeRequested || preparation === undefined) return undefined;
    return {
      directory,
      reusedTrials: reusedTrialsCount,
      rerunTrials: jobs.length - reusedTrialsCount,
      unstartedTrials: unstartedTrialIds.size,
      ...(preparation.budgetBlocked !== undefined
        ? {
          budgetBlocked: {
            dimension: preparation.budgetBlocked.dimension,
            reason: preparation.budgetBlocked.reason,
          },
        }
        : {}),
    };
  }

  /**
   * The single settlement path. It fills the planned denominator, persists the
   * final snapshot and resolves the run — or rejects when the store cannot write
   * that snapshot, or when a run-level setup failure must be reported (unless the
   * caller already cancelled the run).
   */
  async function finalize(
    cause?: { error: Error; cancelled: boolean },
  ): Promise<{ record: BenchmarkRunRecord; directory: string; resume?: BenchmarkResumeStats }> {
    if (budgetTimer !== undefined) { clearTimeout(budgetTimer); budgetTimer = undefined; }
    fillMissingPlanned();
    retryUnpersisted();
    record.trials.sort((left, right) => left.id.localeCompare(right.id));
    if (record.budget !== undefined) {
      const current = record.budget;
      record.budget = evaluateRecordedBudget({
        limits: current.limits,
        entries: collectBudgetEntries(record.trials),
        elapsedMs: currentElapsed(),
        trials: budgetTrials(),
        ...(current.trigger !== undefined ? { previousTrigger: current.trigger } : {}),
      });
    }
    record.status = computeStatus();
    record.completedAt ??= new Date(clock()).toISOString();
    try {
      store.finish(record);
    } catch (finishError) {
      if (cause) {
        (cause.error as { cause?: unknown }).cause ??= finishError;
        throw cause.error;
      }
      throw finishError;
    }
    const stats = resumeStats();
    const result = { record, directory, ...(stats !== undefined ? { resume: stats } : {}) };
    if (cause?.cancelled) return result;
    if (cause) throw cause.error;
    return result;
  }

  /**
   * Materialize the shared, read-only run scope that every trial reuses:
   * role/judge-role/preset snapshots, frozen fixture and check copies, and
   * `plan.json`.
   */
  async function materializeSharedScope(): Promise<void> {
    await materializeBenchmarkRoles(contract.snapshot, join(directory, "snapshot", "roles"));
    if (selectedPresets.length > 0) {
      await materializeBenchmarkPresets(selectedPresets, join(directory, "snapshot", "presets"));
    }
    if (contract.judgeRoleSnapshots) {
      await materializeBenchmarkRoleSnapshots(contract.judgeRoleSnapshots, join(directory, "snapshot", "judge-roles"));
    }
    if (contract.simulatorRoleSnapshots) {
      await materializeBenchmarkRoleSnapshots(contract.simulatorRoleSnapshots, join(directory, "snapshot", "simulator-roles"));
    }
    for (const [caseId, { fixtureDirectory, checksDirectory }] of Object.entries(contract.workspaceDirectories)) {
      if (controller.signal.aborted) break;
      const input = workspaces![caseId]!;
      await materializeBenchmarkFiles(input.fixture, join(directory, fixtureDirectory));
      if (input.checks && checksDirectory) await materializeBenchmarkFiles(input.checks, join(directory, checksDirectory));
    }
    await writeFile(join(directory, "plan.json"), `${JSON.stringify(contract.plan, null, 2)}\n`, { mode: 0o600 });
  }

  const setup = async (): Promise<void> => {
    if (!resumeRequested) {
      store.create(record);
      recordCreated = true;
      await materializeSharedScope();
      return;
    }
    if (!resumedZeroTrials) return;
    // Zero-trial crash: ignore/rebuild partial shared scope, keeping only a
    // valid plan.json that already matched the derived plan (checked earlier).
    for (const name of ["snapshot", "fixtures"]) {
      await removeBenchmarkTree(join(directory, name));
    }
    await removeBenchmarkTree(join(directory, "plan.json"));
    await materializeSharedScope();
  };

  try {
    if (resumeRequested) {
      try {
        store.updateRun(record);
        recordCreated = true;
      } catch (error) {
        throw error;
      }
      if (preparation?.budgetBlocked !== undefined) {
        abortRun({
          kind: "budget",
          dimension: preparation.budgetBlocked.dimension,
          reason: preparation.budgetBlocked.reason,
        });
      }
    }
    try {
      await setup();
    } catch (error) {
      setupFailed = true;
      return await finalize({
        error: error instanceof Error ? error : new Error("Benchmark run setup failed."),
        cancelled: controller.signal.aborted,
      });
    }
    armWallTimer();
    const outcomes = await Promise.allSettled(
      Array.from({ length: suite.run.concurrency }, () => consume()),
    );
    if (outcomes.some((outcome) => outcome.status === "rejected")) {
      invariantFailed = true;
      abortRun({ kind: "invariant" });
    }
    return await finalize();
  } finally {
    if (budgetTimer !== undefined) { clearTimeout(budgetTimer); budgetTimer = undefined; }
    options.signal?.removeEventListener("abort", externalAbort);
    try { store.close(); }
    catch { /* Best-effort teardown; it must not mask the run outcome. */ }
  }
}
