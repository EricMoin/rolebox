import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gradeBenchmarkResult, gradeBenchmarkTrial, type BenchmarkGradingOptions } from "./grading.ts";
import { effectiveInteractionScript } from "./interaction.ts";
import {
  assertBenchmarkPresets,
  materializeBenchmarkPresets,
  presetRef,
  selectedBenchmarkPresets,
} from "./preset.ts";
import type { BenchmarkJudgeTransport } from "./judge.ts";
import { runBenchmarkWorker } from "./process.ts";
import {
  materializeBenchmarkRoleSnapshots,
  materializeBenchmarkRoles,
  snapshotBenchmarkJudgeRoles,
  snapshotBenchmarkRoles,
  snapshotBenchmarkRolesByDigest,
  type BenchmarkRoleSnapshot,
} from "./snapshot.ts";
import { BenchmarkStore } from "./store.ts";
import { describeBenchmarkWorkspace, materializeBenchmarkFiles, snapshotBenchmarkFiles } from "./workspace.ts";
import type {
  BenchmarkCase,
  BenchmarkFileSnapshot,
  BenchmarkGrade,
  BenchmarkHostPlugin,
  BenchmarkInteractionRecord,
  BenchmarkInteractionRequest,
  BenchmarkRunRecord,
  BenchmarkTrial,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
  BenchmarkWorkspaceEvidence,
  LoadedBenchmarkSuite,
} from "./types.ts";

/** One planned trial: a case drove once under the suite repetition count. */
interface BenchmarkTrialJob {
  item: BenchmarkCase;
  repetition: number;
}

export interface BenchmarkRunOptions {
  outputDirectory: string;
  signal?: AbortSignal;
  onTrial?: (trial: BenchmarkTrial) => void;
  execute?: (request: BenchmarkWorkerRequest, options: { signal?: AbortSignal }) => Promise<BenchmarkWorkerResult>;
  /** Test seam: canned judge responses. */
  judgeTransport?: BenchmarkJudgeTransport;
  /** Test seams; omitted by production callers. */
  createStore?: (directory: string) => BenchmarkStore;
  createTrialRoot?: () => Promise<string>;
  removeTrialRoot?: (root: string) => Promise<void>;
  gradeTrial?: typeof gradeBenchmarkTrial;
}

function interrupted(
  status: "cancelled" | "infra_error",
  diagnostic: string,
  terminationConfirmed = true,
): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status, output: "", turns: [], stopReason: "not_started",
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 0, terminationConfirmed, diagnostic,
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
  return result.stopReason === stopReason ? result : { ...result, stopReason };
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
    loaded.roleDirectory,
    ...loaded.roleDirectories,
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

function snapshotContainsSecret(snapshot: BenchmarkFileSnapshot, values: readonly string[]): boolean {
  return snapshot.files.some(file => values.some(value => file.path.includes(value) || Buffer.from(file.content, "base64").includes(Buffer.from(value))));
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

function pluginPlan(plugin: BenchmarkHostPlugin): { module: string; sourceDigest?: string; config: unknown } {
  if (plugin.sourceDigest) return { module: `local:${plugin.sourceDigest}`, sourceDigest: plugin.sourceDigest, config: plugin.config };
  return { module: plugin.module, config: plugin.config };
}

function workspaceSummary(evidence: BenchmarkWorkspaceEvidence): string | undefined {
  if (!evidence.changes.length) return undefined;
  return evidence.changes.map((change) => {
    const body = change.afterText ?? change.beforeText;
    return `${change.kind.toUpperCase()} ${change.path}${body ? `\n${body}` : ""}`;
  }).join("\n\n");
}

export async function runBenchmark(
  loaded: LoadedBenchmarkSuite,
  options: BenchmarkRunOptions,
): Promise<{ record: BenchmarkRunRecord; directory: string }> {
  const outputDirectory = await assertBenchmarkInputsOutputDirectory(loaded, options.outputDirectory);
  // Re-verify every selected preset (declaration digest, runtime module
  // resolution) before the run record exists, so a changed or unresolvable
  // preset aborts instead of leaving a half-described run behind.
  await assertBenchmarkPresets(loaded);
  const selectedPresets = selectedBenchmarkPresets(loaded);
  const targetPreset = loaded.presetSelection?.target === undefined
    ? undefined
    : selectedPresets.find((candidate) => candidate.id === loaded.presetSelection!.target);
  const targetPresetRef = targetPreset === undefined ? undefined : presetRef(targetPreset);
  const judgePresetRefs = loaded.judge?.presets ?? [];
  const presetMarkers = Object.fromEntries(selectedPresets
    .filter((preset) => preset.promptContains !== undefined)
    .map((preset) => [preset.id, preset.promptContains!]));
  const snapshot = await snapshotBenchmarkRoles(
    loaded.roleDirectory,
    loaded.roleDirectories.slice(1),
  );
  // Reuse target snapshots for judge roles that are also declared target roles;
  // every other judge role is snapshotted fresh and must match its load digest.
  const knownRoleSnapshots = new Map<string, BenchmarkRoleSnapshot>();
  for (const roleDirectory of loaded.roleDirectories) {
    const targetSnapshot = snapshot.roles.find((role) => role.roleId === basename(roleDirectory));
    if (targetSnapshot) knownRoleSnapshots.set(resolve(roleDirectory), targetSnapshot);
  }
  const judgeRoleSnapshots = loaded.judge?.roles.length
    ? await snapshotBenchmarkJudgeRoles(loaded.judge.roles, knownRoleSnapshots)
    : undefined;
  // The simulator role is re-verified exactly like a judge role: a role edited
  // after the suite was loaded aborts before a run record exists.
  const simulatorRole = loaded.interaction?.simulator?.role;
  const simulatorRoleSnapshots = simulatorRole === undefined
    ? undefined
    : await snapshotBenchmarkRolesByDigest([simulatorRole], knownRoleSnapshots, "Simulator role");
  const interaction = loaded.interaction;
  const interactionRecord: BenchmarkInteractionRecord | undefined = interaction === undefined
    ? undefined
    : {
      responder: interaction.responder,
      scriptDigest: interaction.responder === "script" ? interaction.scriptDigest ?? null : null,
      simulator: interaction.simulator === undefined
        ? null
        : {
          provider: interaction.simulator.provider,
          model: interaction.simulator.model,
          timeoutMs: interaction.simulator.timeoutMs,
          role: interaction.simulator.role === undefined
            ? null
            : { id: interaction.simulator.role.id, digest: interaction.simulator.role.digest },
          preset: interaction.simulator.preset === undefined
            ? null
            : {
              id: interaction.simulator.preset.id,
              source: interaction.simulator.preset.source,
              digest: interaction.simulator.preset.digest,
            },
        },
    };
  const { suite, cases, workspaces } = structuredClone(loaded);
  const secretValues = [...new Set([...suite.host.env, ...(loaded.judge?.env ?? []), ...(interaction?.simulator?.env ?? [])]
    .map(name => process.env[name])
    .filter((value): value is string => !!value))];
  for (const item of cases) {
    if (!item.workspace) continue;
    const input = workspaces?.[item.id];
    if (!input) throw new Error("Workspace cases require frozen fixture inputs");
    if (snapshotContainsSecret(input.fixture, secretValues) || (input.checks && snapshotContainsSecret(input.checks, secretValues))) {
      throw new Error("Workspace inputs contain an explicitly allowed environment value");
    }
  }
  const record: BenchmarkRunRecord = {
    schemaVersion: 2, id: randomUUID(), suiteId: suite.id, suiteDigest: loaded.digest,
    primaryRoleId: loaded.primaryRoleId,
    roles: snapshot.roles.map((role) => ({ id: role.roleId, digest: role.digest })),
    roleDigest: snapshot.digest,
    startedAt: new Date().toISOString(), status: "running", isolation: "trusted-process",
    plannedTrials: cases.length * suite.run.repetitions,
    caseIds: cases.map(item => item.id), repetitions: suite.run.repetitions,
    ...(targetPresetRef !== undefined
      ? { targetPreset: { id: targetPresetRef.id, source: targetPresetRef.source, digest: targetPresetRef.digest } }
      : {}),
    ...(loaded.judge ? {
      judge: {
        provider: loaded.judge.provider,
        model: loaded.judge.model,
        timeoutMs: loaded.judge.timeoutMs,
        ...(judgeRoleSnapshots
          ? { role: loaded.judge.role ?? null, roles: judgeRoleSnapshots.map((role) => ({ id: role.roleId, digest: role.digest })) }
          : {}),
        ...(judgePresetRefs.length > 0
          ? {
            preset: loaded.judge.preset ?? null,
            presets: judgePresetRefs.map(({ id, source, digest }) => ({ id, source, digest })),
          }
          : {}),
      },
    } : {}),
    ...(loaded.graders ? { gradersDigest: loaded.graders.digest } : {}),
    ...(interactionRecord !== undefined ? { interaction: interactionRecord } : {}),
    trials: [],
  };
  const directory = join(outputDirectory, record.id);
  const store = (options.createStore ?? ((path: string) => new BenchmarkStore(path)))(directory);
  const execute = options.execute ?? runBenchmarkWorker;
  const gradeTrial = options.gradeTrial ?? gradeBenchmarkTrial;
  const createTrialRoot = options.createTrialRoot ?? (() => mkdtemp(join(tmpdir(), "rolebox-bench-trial-")));
  const removeTrialRoot = options.removeTrialRoot ?? ((root: string) => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  let abortEpoch = 0;
  /**
   * Abort the run at most once. Every abort source (external signal, a worker
   * whose termination cannot be confirmed, a grader that cannot confirm its own
   * teardown) shares the epoch, so a trial can tell "I triggered this" from "a
   * sibling or the caller aborted while I was running".
   */
  const abortRun = (): void => {
    if (controller.signal.aborted) return;
    abortEpoch += 1;
    controller.abort();
  };
  options.signal?.addEventListener("abort", abortRun, { once: true });
  if (options.signal?.aborted) abortRun();
  const jobs: BenchmarkTrialJob[] = cases.flatMap(item =>
    Array.from({ length: suite.run.repetitions }, (_, repetition) => ({ item, repetition })));
  let cursor = 0;
  let recordCreated = false;
  let storeDegraded = false;
  let invariantFailed = false;
  let setupFailed = false;
  const unpersisted: BenchmarkTrial[] = [];
  const trialId = (index: number): string => String(index).padStart(6, "0");

  function settle(
    job: BenchmarkTrialJob,
    index: number,
    result: BenchmarkWorkerResult,
    grade?: BenchmarkGrade,
    evidence?: BenchmarkWorkspaceEvidence,
  ): void {
    const trial: BenchmarkTrial = {
      id: trialId(index),
      caseId: job.item.id,
      repetition: job.repetition,
      result: normalizeIncomplete(result),
      grade: grade ?? gradeBenchmarkResult(job.item, result),
      ...(evidence ? { workspace: evidence } : {}),
    };
    // The memory record comes first: a failed store write must never lose the
    // trial from the returned record or from the final run.json snapshot.
    record.trials.push(trial);
    if (recordCreated) {
      try { store.recordTrial(record.id, trial); }
      catch { storeDegraded = true; unpersisted.push(trial); }
    }
    // Observation callback: isolated from records, scores and sibling trials.
    try { options.onTrial?.(trial); }
    catch { /* The caller must observe its own callback failures. */ }
  }

  /** Materialize the trial-local workspace, roles and presets. */
  async function prepareTrial(job: BenchmarkTrialJob, root: string): Promise<void> {
    const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
    if (input) await materializeBenchmarkFiles(input.fixture, join(root, "workspace"));
    else await mkdir(join(root, "workspace"), { mode: 0o700 });
    await materializeBenchmarkRoles(snapshot, join(root, "roles"));
    if (selectedPresets.length > 0) await materializeBenchmarkPresets(selectedPresets, join(root, "presets"));
  }

  /** The interaction condition for one trial, with the effective case script. */
  function interactionFor(job: BenchmarkTrialJob, root: string): BenchmarkInteractionRequest | undefined {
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
      ...(simulatorRoleSnapshots !== undefined
        ? { simulatorRolesDirectory: join(directory, "snapshot", "simulator-roles") }
        : {}),
      ...(simulator?.preset !== undefined
        ? { simulatorPresetsDirectory: join(directory, "snapshot", "presets") }
        : {}),
      context: { caseId: job.item.id, turns: [job.item.prompt, ...(job.item.turns ?? [])] },
    };
  }

  function requestFor(job: BenchmarkTrialJob, root: string): BenchmarkWorkerRequest {
    const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
    const interactionRequest = interactionFor(job, root);
    return {
      protocolVersion: 2,
      workspace: join(root, "workspace"),
      rolesDirectory: join(root, "roles"),
      roleId: snapshot.primary,
      provider: suite.target.provider,
      model: suite.target.model,
      host: suite.host,
      turns: [job.item.prompt, ...(job.item.turns ?? [])],
      ...(job.item.stopWhen ? { stopWhen: job.item.stopWhen } : {}),
      timeoutMs: suite.run.timeoutMs,
      ...(input ? { workspaceTask: true } : {}),
      ...(targetPresetRef !== undefined
        ? { preset: targetPresetRef, presetsDirectory: join(root, "presets") }
        : {}),
      ...(interactionRequest !== undefined ? { interaction: interactionRequest } : {}),
    };
  }

  function gradingOptions(
    job: BenchmarkTrialJob,
    capture?: {
      workspace: BenchmarkFileSnapshot;
      checks?: BenchmarkFileSnapshot;
      workspaceSummary?: string;
    },
  ): BenchmarkGradingOptions {
    return {
      signal: controller.signal,
      ...(capture ? {
        workspace: capture.workspace,
        ...(capture.checks ? { checks: capture.checks } : {}),
        ...(capture.workspaceSummary !== undefined ? { workspaceSummary: capture.workspaceSummary } : {}),
      } : {}),
      ...(loaded.judge ? { judge: loaded.judge } : {}),
      ...(suite.host.moduleRoot ? { judgeModuleRoot: suite.host.moduleRoot } : {}),
      ...(judgeRoleSnapshots ? { judgeRolesDirectory: join(directory, "snapshot", "judge-roles") } : {}),
      ...(judgePresetRefs.length > 0
        ? { judgePresetsDirectory: join(directory, "snapshot", "presets") }
        : {}),
      ...(targetPresetRef !== undefined ? { targetPreset: targetPresetRef } : {}),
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
    job: BenchmarkTrialJob,
    root: string,
  ): Promise<{ result: BenchmarkWorkerResult; terminationConfirmed: boolean }> {
    const epochAtStart = abortEpoch;
    let result: BenchmarkWorkerResult;
    let observedAbort: boolean;
    try {
      result = await execute(requestFor(job, root), { signal: controller.signal });
      observedAbort = abortEpoch !== epochAtStart;
    } catch {
      observedAbort = abortEpoch !== epochAtStart;
      // With no prior abort this trial is the trigger: its worker may still be
      // running, so the whole run must stop instead of trusting later trials.
      if (!observedAbort) abortRun();
      return {
        result: interrupted(
          observedAbort ? "cancelled" : "infra_error",
          observedAbort
            ? "Benchmark run cancelled during trial execution"
            : "Benchmark worker failed; inspect the host capability check",
          false,
        ),
        terminationConfirmed: false,
      };
    }
    if (result.terminationConfirmed === false) {
      // Termination cannot be confirmed: this trial is the trigger and keeps its
      // temporary directory for inspection.
      abortRun();
      return {
        result: { ...result, status: "infra_error", diagnostic: "Worker termination could not be confirmed" },
        terminationConfirmed: false,
      };
    }
    if (observedAbort
      && (result.status === "completed" || result.status === "task_failure" || result.status === "task_timeout")) {
      // A started sibling: its episode finished, but a run abort makes the
      // observation uncounted evidence.
      return {
        result: { ...result, status: "cancelled", diagnostic: "Benchmark trial observed a run abort" },
        terminationConfirmed: true,
      };
    }
    return { result, terminationConfirmed: true };
  }

  async function runJob(job: BenchmarkTrialJob, index: number): Promise<void> {
    if (controller.signal.aborted) {
      settle(job, index, interrupted("cancelled", "Benchmark run cancelled before trial start"));
      return;
    }
    let root: string | undefined;
    let result: BenchmarkWorkerResult | undefined;
    let grade: BenchmarkGrade | undefined;
    let evidence: BenchmarkWorkspaceEvidence | undefined;
    let terminationConfirmed = true;
    let cleanupFailed = false;
    try {
      try {
        root = await createTrialRoot();
      } catch {
        result = interrupted("infra_error", "Trial workspace could not be created.");
      }
      if (!result) {
        try {
          await prepareTrial(job, root!);
        } catch {
          result = interrupted("infra_error", "Trial workspace could not be prepared.");
        }
      }
      if (!result && controller.signal.aborted) {
        result = interrupted("cancelled", "Benchmark run cancelled before trial start");
      }
      if (!result) {
        // Conservative: the worker may already be running, so the temporary
        // directory is retained unless termination is confirmed afterwards.
        terminationConfirmed = false;
        const executed = await executeTrial(job, root!);
        terminationConfirmed = executed.terminationConfirmed;
        result = executed.result;
      }
      if (result.status === "completed" && terminationConfirmed) {
        const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
        if (input) {
          let finalWorkspace: BenchmarkFileSnapshot | undefined;
          try {
            finalWorkspace = await snapshotBenchmarkFiles(join(root!, "workspace"), { omitRoleboxState: true });
            if (snapshotContainsSecret(finalWorkspace, secretValues)) {
              grade = {
                verdict: "unscored", assertions: [], terminationConfirmed: true,
                error: "Workspace evidence contained an explicitly allowed environment value; artifacts were not saved.",
              };
            } else {
              const artifactDirectory = `artifacts/${trialId(index)}/workspace`;
              const captured = describeBenchmarkWorkspace(input.fixture, finalWorkspace, artifactDirectory);
              await materializeBenchmarkFiles(finalWorkspace, join(directory, artifactDirectory));
              evidence = captured;
            }
          } catch {
            grade = {
              verdict: "unscored", assertions: [], terminationConfirmed: true,
              error: "Workspace evidence could not be captured within supported file limits.",
            };
          }
          if (finalWorkspace && !grade) {
            const summary = evidence ? workspaceSummary(evidence) : undefined;
            try {
              grade = redactGrade(await gradeTrial(job.item, result, gradingOptions(job, {
                workspace: finalWorkspace,
                ...(input.checks ? { checks: input.checks } : {}),
                ...(summary !== undefined ? { workspaceSummary: summary } : {}),
              })), secretValues);
              if (grade.terminationConfirmed === false) {
                terminationConfirmed = false;
                abortRun();
              }
            } catch {
              // A thrown grader exception cannot confirm its own teardown. Keep
              // the completed episode and its evidence, retain the trial
              // directory and abort the run instead of trusting later trials.
              terminationConfirmed = false;
              abortRun();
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
              abortRun();
            }
          } catch {
            // Same safety rule as the workspace branch: an exception thrown
            // while grading cannot confirm the grader's own teardown.
            terminationConfirmed = false;
            abortRun();
            grade = {
              verdict: "unscored", assertions: [],
              error: "Grading failed; cleanup could not be verified.", terminationConfirmed: false,
            };
          }
        }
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
      abortRun();
      result = interrupted("infra_error", "Benchmark trial could not be settled.", false);
    }
    if (cleanupFailed) {
      // A leaked trial directory is local evidence, not a run-level abort, and a
      // previously scored episode can no longer be attributed to a clean trial.
      result = withDiagnostic(result, "Trial workspace cleanup failed.");
      if (grade && result.status === "completed" && (grade.verdict === "pass" || grade.verdict === "fail")) {
        grade = { verdict: "unscored", assertions: [], error: "Trial workspace cleanup failed.", terminationConfirmed: true };
      }
    }
    settle(job, index, result, grade, evidence);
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
        abortRun();
        if (!record.trials.some(trial => trial.id === trialId(index))) {
          settle(job, index, interrupted("infra_error", "Benchmark trial could not be settled.", false));
        }
      }
    }
  }

  /** Every planned trial has a record before the run settles. */
  function fillMissingPlanned(): void {
    const recorded = new Set(record.trials.map(trial => trial.id));
    for (const [index, job] of jobs.entries()) {
      if (recorded.has(trialId(index))) continue;
      // A claimed job without a record is an internal invariant break; an
      // unclaimed job never started, so its termination is trivially confirmed.
      settle(job, index, index < cursor
        ? interrupted("infra_error", "Benchmark trial could not be settled.", false)
        : interrupted("cancelled", "Benchmark run ended before trial start"));
    }
  }

  /** Retry per-trial store writes once so SQLite can converge with the record. */
  function retryUnpersisted(): void {
    if (!recordCreated) return;
    for (const trial of [...unpersisted]) {
      try {
        store.recordTrial(record.id, trial);
        unpersisted.splice(unpersisted.indexOf(trial), 1);
      } catch { /* Still degraded; the trial stays in memory and in run.json. */ }
    }
  }

  /**
   * `completed` requires the full planned denominator, confirmed termination and
   * a scored verdict for every trial. Local trial failures and any store
   * degradation settle the run as `incomplete` without rejecting it.
   */
  function computeStatus(): "completed" | "incomplete" {
    const ids = new Set(record.trials.map(trial => trial.id));
    const allPlanned = record.trials.length === jobs.length
      && jobs.every((_job, index) => ids.has(trialId(index)));
    const allScored = record.trials.every(trial =>
      trial.grade.verdict !== "unscored"
      && trial.grade.terminationConfirmed !== false
      && trial.result.terminationConfirmed);
    return !setupFailed && !storeDegraded && !invariantFailed && allPlanned && allScored
      ? "completed"
      : "incomplete";
  }

  /**
   * The single settlement path. It fills the planned denominator, persists the
   * final snapshot and resolves the run — or rejects when the store cannot write
   * that snapshot, or when a run-level setup failure must be reported (unless the
   * caller already cancelled the run).
   */
  async function finalize(
    cause?: { error: Error; cancelled: boolean },
  ): Promise<{ record: BenchmarkRunRecord; directory: string }> {
    fillMissingPlanned();
    retryUnpersisted();
    record.trials.sort((left, right) => left.id.localeCompare(right.id));
    record.status = computeStatus();
    record.completedAt ??= new Date().toISOString();
    try {
      store.finish(record);
    } catch (finishError) {
      if (cause) {
        (cause.error as { cause?: unknown }).cause ??= finishError;
        throw cause.error;
      }
      throw finishError;
    }
    if (cause?.cancelled) return { record, directory };
    if (cause) throw cause.error;
    return { record, directory };
  }

  /**
   * Persist the run record and materialize the shared, read-only run scope that
   * every trial reuses: role/judge-role/preset snapshots, frozen fixture and
   * check copies, and `plan.json`.
   */
  const setup = async (): Promise<void> => {
    store.create(record);
    recordCreated = true;
    await materializeBenchmarkRoles(snapshot, join(directory, "snapshot", "roles"));
    if (selectedPresets.length > 0) {
      await materializeBenchmarkPresets(selectedPresets, join(directory, "snapshot", "presets"));
    }
    if (judgeRoleSnapshots) {
      await materializeBenchmarkRoleSnapshots(judgeRoleSnapshots, join(directory, "snapshot", "judge-roles"));
    }
    if (simulatorRoleSnapshots) {
      await materializeBenchmarkRoleSnapshots(simulatorRoleSnapshots, join(directory, "snapshot", "simulator-roles"));
    }
    const workspaceDirectories: Record<string, { fixtureDirectory: string; checksDirectory?: string }> = Object.create(null);
    for (const [caseIndex, item] of cases.entries()) {
      const input = item.workspace ? workspaces?.[item.id] : undefined;
      if (!input) continue;
      const prefix = `fixtures/${String(caseIndex).padStart(6, "0")}`;
      const fixtureDirectory = `${prefix}/workspace`;
      const checksDirectory = input.checks ? `${prefix}/checks` : undefined;
      workspaceDirectories[item.id] = { fixtureDirectory, ...(checksDirectory ? { checksDirectory } : {}) };
    }
    for (const [caseId, { fixtureDirectory, checksDirectory }] of Object.entries(workspaceDirectories)) {
      if (controller.signal.aborted) break;
      const input = workspaces![caseId]!;
      await materializeBenchmarkFiles(input.fixture, join(directory, fixtureDirectory));
      if (input.checks && checksDirectory) await materializeBenchmarkFiles(input.checks, join(directory, checksDirectory));
    }
    const plan = {
      schemaVersion: 2,
      suiteId: suite.id,
      suiteDigest: loaded.digest,
      primaryRoleId: loaded.primaryRoleId,
      roles: record.roles,
      roleDigest: snapshot.digest,
      target: {
        host: suite.target.host,
        provider: suite.target.provider,
        model: suite.target.model,
        ...(targetPresetRef !== undefined
          ? { preset: { id: targetPresetRef.id, source: targetPresetRef.source, digest: targetPresetRef.digest } }
          : {}),
      },
      ...(selectedPresets.length > 0
        ? {
          presets: {
            selected: selectedPresets.map((preset) => ({
              id: preset.id,
              source: preset.source,
              digest: preset.digest,
              modules: preset.requiredModules,
            })),
            ...(Object.keys(presetMarkers).length > 0 ? { expectPromptContains: presetMarkers } : {}),
          },
        }
        : {}),
      host: {
        moduleRootConfigured: !!suite.host.moduleRoot,
        env: suite.host.env,
        plugins: suite.host.plugins.map(pluginPlan),
      },
      judge: loaded.judge
        ? {
          provider: loaded.judge.provider,
          model: loaded.judge.model,
          plugins: loaded.judge.plugins.map(pluginPlan),
          env: loaded.judge.env,
          timeoutMs: loaded.judge.timeoutMs,
          ...(loaded.judge.roles.length > 0
            ? {
              role: loaded.judge.role ?? null,
              roles: loaded.judge.roles.map(({ id, reference, source, digest }) => ({ id, reference, source, digest })),
            }
            : {}),
          ...(judgePresetRefs.length > 0
            ? {
              preset: loaded.judge.preset ?? null,
              presets: judgePresetRefs.map(({ id, source, digest }) => ({ id, source, digest })),
            }
            : {}),
        }
        : null,
      gradersDigest: loaded.graders?.digest ?? null,
      ...(interactionRecord !== undefined ? { interaction: interactionRecord } : {}),
      cases,
      run: suite.run,
      isolation: record.isolation,
      ...(workspaces ? {
        workspaces: Object.fromEntries(Object.entries(workspaces).map(([caseId, input]) => [caseId,
          {
            ...workspaceDirectories[caseId],
            fixtureDigest: input.fixture.digest,
            ...(input.checks ? { checksDigest: input.checks.digest } : {}),
          }]))
      } : {}),
    };
    await writeFile(join(directory, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`, { mode: 0o600 });
  };

  try {
    try {
      await setup();
    } catch (error) {
      setupFailed = true;
      return await finalize({
        error: error instanceof Error ? error : new Error("Benchmark run setup failed."),
        cancelled: controller.signal.aborted,
      });
    }
    const outcomes = await Promise.allSettled(
      Array.from({ length: suite.run.concurrency }, () => consume()),
    );
    if (outcomes.some(outcome => outcome.status === "rejected")) {
      invariantFailed = true;
      abortRun();
    }
    return await finalize();
  } finally {
    options.signal?.removeEventListener("abort", abortRun);
    try { store.close(); }
    catch { /* Best-effort teardown; it must not mask the run outcome. */ }
  }
}
