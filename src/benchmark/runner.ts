import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gradeBenchmarkResult, gradeBenchmarkTrial } from "./grading.ts";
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
  type BenchmarkRoleSnapshot,
} from "./snapshot.ts";
import { BenchmarkStore } from "./store.ts";
import { describeBenchmarkWorkspace, materializeBenchmarkFiles, snapshotBenchmarkFiles } from "./workspace.ts";
import type {
  BenchmarkFileSnapshot,
  BenchmarkGrade,
  BenchmarkHostPlugin,
  BenchmarkRunRecord,
  BenchmarkTrial,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
  BenchmarkWorkspaceEvidence,
  LoadedBenchmarkSuite,
} from "./types.ts";

export interface BenchmarkRunOptions {
  outputDirectory: string;
  signal?: AbortSignal;
  onTrial?: (trial: BenchmarkTrial) => void;
  execute?: (request: BenchmarkWorkerRequest, options: { signal?: AbortSignal }) => Promise<BenchmarkWorkerResult>;
  /** Test seam: canned judge responses. */
  judgeTransport?: BenchmarkJudgeTransport;
}

function interrupted(status: "cancelled" | "infra_error", diagnostic: string): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status, output: "", turns: [], stopReason: "not_started",
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 0, terminationConfirmed: true, diagnostic,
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
  const { suite, cases, workspaces } = structuredClone(loaded);
  const secretValues = [...new Set([...suite.host.env, ...(loaded.judge?.env ?? [])]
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
    trials: [],
  };
  const directory = join(outputDirectory, record.id);
  const store = new BenchmarkStore(directory);
  const execute = options.execute ?? runBenchmarkWorker;
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) controller.abort();
  const jobs = cases.flatMap(item => Array.from({ length: suite.run.repetitions }, (_, repetition) => ({ item, repetition })));
  let cursor = 0;
  try {
    store.create(record);
    await materializeBenchmarkRoles(snapshot, join(directory, "snapshot", "roles"));
    if (selectedPresets.length > 0) {
      await materializeBenchmarkPresets(selectedPresets, join(directory, "snapshot", "presets"));
    }
    if (judgeRoleSnapshots) {
      await materializeBenchmarkRoleSnapshots(judgeRoleSnapshots, join(directory, "snapshot", "judge-roles"));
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

    async function consume(): Promise<void> {
      for (;;) {
        const index = cursor++;
        const job = jobs[index];
        if (!job) return;
        let result: BenchmarkWorkerResult;
        let grade: BenchmarkGrade | undefined;
        let evidence: BenchmarkWorkspaceEvidence | undefined;
        if (controller.signal.aborted) result = interrupted("cancelled", "Benchmark run cancelled before trial start");
        else {
          const root = await mkdtemp(join(tmpdir(), "rolebox-bench-trial-"));
          let terminationConfirmed = true;
          try {
            const workspace = join(root, "workspace");
            const rolesDirectory = join(root, "roles");
            const presetsDirectory = join(root, "presets");
            const input = job.item.workspace ? workspaces?.[job.item.id] : undefined;
            if (input) await materializeBenchmarkFiles(input.fixture, workspace);
            else await mkdir(workspace, { mode: 0o700 });
            await materializeBenchmarkRoles(snapshot, rolesDirectory);
            if (selectedPresets.length > 0) await materializeBenchmarkPresets(selectedPresets, presetsDirectory);
            terminationConfirmed = false;
            result = await execute({
              protocolVersion: 2,
              workspace,
              rolesDirectory,
              roleId: snapshot.primary,
              provider: suite.target.provider,
              model: suite.target.model,
              host: suite.host,
              turns: [job.item.prompt, ...(job.item.turns ?? [])],
              ...(job.item.stopWhen ? { stopWhen: job.item.stopWhen } : {}),
              timeoutMs: suite.run.timeoutMs,
              ...(input ? { workspaceTask: true } : {}),
              ...(targetPresetRef !== undefined
                ? { preset: targetPresetRef, presetsDirectory }
                : {}),
            }, { signal: controller.signal });
            terminationConfirmed = result.terminationConfirmed;
            if (!result.terminationConfirmed) {
              controller.abort();
              result = { ...result, status: "infra_error", diagnostic: "Worker termination could not be confirmed" };
            }
            if (input && result.status === "completed" && terminationConfirmed) {
              let finalWorkspace: BenchmarkFileSnapshot | undefined;
              try {
                finalWorkspace = await snapshotBenchmarkFiles(workspace, { omitRoleboxState: true });
                if (snapshotContainsSecret(finalWorkspace, secretValues)) {
                  grade = { verdict: "unscored", assertions: [], error: "Workspace evidence contained an explicitly allowed environment value; artifacts were not saved.", terminationConfirmed: true };
                } else {
                  const artifactDirectory = `artifacts/${String(index).padStart(6, "0")}/workspace`;
                  const captured = describeBenchmarkWorkspace(input.fixture, finalWorkspace, artifactDirectory);
                  await materializeBenchmarkFiles(finalWorkspace, join(directory, artifactDirectory));
                  evidence = captured;
                }
              } catch {
                grade = { verdict: "unscored", assertions: [], error: "Workspace evidence could not be captured within supported file limits.", terminationConfirmed: true };
              }
              if (finalWorkspace && !grade) {
                try {
                  grade = redactGrade(await gradeBenchmarkTrial(job.item, result, {
                    workspace: finalWorkspace,
                    ...(input.checks ? { checks: input.checks } : {}),
                    signal: controller.signal,
                    ...(loaded.judge ? { judge: loaded.judge } : {}),
                    ...(suite.host.moduleRoot ? { judgeModuleRoot: suite.host.moduleRoot } : {}),
                    ...(evidence ? { workspaceSummary: workspaceSummary(evidence) } : {}),
                    ...(judgeRoleSnapshots ? { judgeRolesDirectory: join(directory, "snapshot", "judge-roles") } : {}),
                    ...(judgePresetRefs.length > 0
                      ? { judgePresetsDirectory: join(directory, "snapshot", "presets") }
                      : {}),
                    ...(targetPresetRef !== undefined ? { targetPreset: targetPresetRef } : {}),
                    ...(options.judgeTransport ? { judgeTransport: options.judgeTransport } : {}),
                  }), secretValues);
                  if (grade.terminationConfirmed === false) { terminationConfirmed = false; controller.abort(); }
                } catch {
                  controller.abort();
                  terminationConfirmed = false;
                  grade = { verdict: "unscored", assertions: [], error: "Grading failed; cleanup could not be verified.", terminationConfirmed: false };
                }
              }
            } else if (result.status === "completed" && terminationConfirmed) {
              try {
                grade = redactGrade(await gradeBenchmarkTrial(job.item, result, {
                  signal: controller.signal,
                  ...(loaded.judge ? { judge: loaded.judge } : {}),
                  ...(suite.host.moduleRoot ? { judgeModuleRoot: suite.host.moduleRoot } : {}),
                  ...(judgeRoleSnapshots ? { judgeRolesDirectory: join(directory, "snapshot", "judge-roles") } : {}),
                  ...(judgePresetRefs.length > 0
                    ? { judgePresetsDirectory: join(directory, "snapshot", "presets") }
                    : {}),
                  ...(targetPresetRef !== undefined ? { targetPreset: targetPresetRef } : {}),
                  ...(options.judgeTransport ? { judgeTransport: options.judgeTransport } : {}),
                }), secretValues);
              } catch {
                grade = { verdict: "unscored", assertions: [], error: "Grading failed.", terminationConfirmed: true };
              }
            }
          } catch {
            if (!terminationConfirmed) controller.abort();
            result = { ...interrupted("infra_error", "Benchmark worker failed; inspect the host capability check"), terminationConfirmed };
          } finally {
            if (terminationConfirmed) await rm(root, { recursive: true, force: true });
          }
        }
        const trial: BenchmarkTrial = {
          id: String(index).padStart(6, "0"),
          caseId: job.item.id,
          repetition: job.repetition,
          result,
          grade: grade ?? gradeBenchmarkResult(job.item, result),
          ...(evidence ? { workspace: evidence } : {}),
        };
        store.recordTrial(record.id, trial);
        record.trials.push(trial);
        options.onTrial?.(trial);
      }
    }
    const outcomes = await Promise.allSettled(Array.from({ length: suite.run.concurrency }, () => consume().catch(error => { controller.abort(); throw error; })));
    const failure = outcomes.find(outcome => outcome.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    record.trials.sort((a, b) => a.id.localeCompare(b.id));
    record.status = record.trials.length === record.plannedTrials
      && record.trials.every(trial => trial.grade.verdict !== "unscored" && trial.grade.terminationConfirmed !== false && trial.result.terminationConfirmed)
      ? "completed" : "incomplete";
    record.completedAt = new Date().toISOString();
    store.finish(record);
    return { record, directory };
  } finally {
    options.signal?.removeEventListener("abort", abort);
    store.close();
  }
}
