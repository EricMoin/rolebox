/**
 * Pure derivation of the benchmark run contract: role/preset snapshots,
 * judge/simulator verification, the plan document and every identity field the
 * run record carries. Shared by fresh runs (runner) and resume validation
 * without either importing the other.
 */

import { basename, resolve } from "node:path";
import { BENCHMARK_SEMANTICS_VERSION } from "./digest.ts";
import {
  assertBenchmarkPresets,
  presetRef,
  selectedBenchmarkPresets,
} from "./preset.ts";
import { effectiveBenchmarkSchedule, planBenchmarkJobs, scheduleOrder, type BenchmarkTrialJob } from "./schedule.ts";
import {
  snapshotBenchmarkJudgeRoles,
  snapshotBenchmarkRolesByDigest,
  snapshotBenchmarkTargetRoles,
  type BenchmarkRoleSnapshot,
  type BenchmarkRoleSnapshotSet,
} from "./snapshot.ts";
import { benchmarkSuiteTargets } from "./spec.ts";
import { snapshotContainsSecretValue } from "./workspace.ts";
import type {
  BenchmarkCase,
  BenchmarkCandidateRecord,
  BenchmarkHostPlugin,
  BenchmarkInteractionConfig,
  BenchmarkInteractionRecord,
  BenchmarkPreset,
  BenchmarkPresetRef,
  BenchmarkRoleOrigin,
  BenchmarkRoleRecordEntry,
  BenchmarkRunRecord,
  BenchmarkScheduleConfig,
  BenchmarkSuite,
  BenchmarkSuiteTarget,
  BenchmarkWorkspaceInput,
  LoadedBenchmarkSuite,
} from "./types.ts";

export interface BenchmarkCandidateContext {
  target: BenchmarkSuiteTarget;
  snapshot: BenchmarkRoleSnapshotSet;
  primarySnapshot: BenchmarkRoleSnapshot;
  preset?: BenchmarkPreset;
  presetRef?: BenchmarkPresetRef;
  targetRole: { roleId: string; displayName?: string; roleDigest: string };
}

export interface BenchmarkWorkspaceDirectories {
  fixtureDirectory: string;
  checksDirectory?: string;
}

export type BenchmarkRunRecordFields = Omit<
  BenchmarkRunRecord,
  "id" | "startedAt" | "completedAt" | "status" | "trials" | "budget"
>;

export interface BenchmarkRunContract {
  matrix: boolean;
  effectiveSchedule?: BenchmarkScheduleConfig;
  plannedJobs: BenchmarkTrialJob[];
  targets: BenchmarkSuiteTarget[];
  snapshot: BenchmarkRoleSnapshotSet;
  targetSnapshots: BenchmarkRoleSnapshotSet[];
  selectedPresets: BenchmarkPreset[];
  judgePresetRefs: BenchmarkPresetRef[];
  presetMarkers: Record<string, string>;
  contexts: Map<string | undefined, BenchmarkCandidateContext>;
  contextList: BenchmarkCandidateContext[];
  singleContext?: BenchmarkCandidateContext;
  judgeRoleSnapshots?: BenchmarkRoleSnapshot[];
  simulatorRoleSnapshots?: BenchmarkRoleSnapshot[];
  interaction?: BenchmarkInteractionConfig;
  interactionRecord?: BenchmarkInteractionRecord;
  suite: BenchmarkSuite;
  cases: BenchmarkCase[];
  workspaces?: Record<string, BenchmarkWorkspaceInput>;
  secretValues: string[];
  caseJudgeAssertions: Record<string, number>;
  candidateRecords?: BenchmarkCandidateRecord[];
  targetPresetRef?: BenchmarkPresetRef;
  workspaceDirectories: Record<string, BenchmarkWorkspaceDirectories>;
  recordFields: BenchmarkRunRecordFields;
  plan: unknown;
}

function pluginPlan(plugin: BenchmarkHostPlugin): { module: string; sourceDigest?: string; config: unknown } {
  if (plugin.sourceDigest) return { module: `local:${plugin.sourceDigest}`, sourceDigest: plugin.sourceDigest, config: plugin.config };
  return { module: plugin.module, config: plugin.config };
}

/** Role record/plan entry; `origin` is present only for git-sourced roles. */
function roleEntry(id: string, digest: string, origins?: ReadonlyMap<string, BenchmarkRoleOrigin>): BenchmarkRoleRecordEntry {
  const origin = origins?.get(id);
  return { id, digest, ...(origin !== undefined ? { origin } : {}) };
}

export async function deriveBenchmarkRunContract(loaded: LoadedBenchmarkSuite): Promise<BenchmarkRunContract> {
  // Re-verify every selected preset (declaration digest, runtime module
  // resolution) before any run record exists, so a changed or unresolvable
  // preset aborts instead of leaving a half-described run behind.
  await assertBenchmarkPresets(loaded);
  const selectedPresets = selectedBenchmarkPresets(loaded);
  const judgePresetRefs = loaded.judge?.presets ?? [];
  const presetMarkers = Object.fromEntries(selectedPresets
    .filter((preset) => preset.promptContains !== undefined)
    .map((preset) => [preset.id, preset.promptContains!]));
  const matrix = loaded.candidates !== undefined;
  const effectiveSchedule = effectiveBenchmarkSchedule(loaded);
  const plannedJobs = planBenchmarkJobs(loaded);
  const targets = benchmarkSuiteTargets(loaded);
  const snapshotResult = await snapshotBenchmarkTargetRoles(targets.map((target) => ({
    primaryDirectory: target.roleDirectory,
    teammateDirectories: target.roleDirectories.slice(1),
  })));
  const targetSnapshots = snapshotResult.targets;
  const snapshot = matrix ? snapshotResult.union : targetSnapshots[0]!;
  // Git role origins by role id for this target set (union across candidates).
  const unionOrigins = new Map<string, BenchmarkRoleOrigin>();
  for (const target of targets) {
    for (const [id, origin] of Object.entries(target.roleOrigins ?? {})) {
      if (!unionOrigins.has(id)) unionOrigins.set(id, origin);
    }
  }
  const contextOrigins = new Map<string | undefined, ReadonlyMap<string, BenchmarkRoleOrigin>>();
  for (const target of targets) {
    contextOrigins.set(target.candidateId, new Map(Object.entries(target.roleOrigins ?? {})));
  }
  const contexts = new Map<string | undefined, BenchmarkCandidateContext>();
  const contextList: BenchmarkCandidateContext[] = targets.map((target, index) => {
    const targetSnapshotSet = targetSnapshots[index]!;
    const primarySnapshot = targetSnapshotSet.roles.find((role) => role.roleId === target.primaryRoleId);
    if (!primarySnapshot) throw new Error("Benchmark primary role snapshot is missing");
    const preset = target.preset === undefined
      ? undefined
      : selectedPresets.find((candidate) => candidate.id === target.preset);
    const context: BenchmarkCandidateContext = {
      target,
      snapshot: targetSnapshotSet,
      primarySnapshot,
      ...(preset !== undefined ? { preset } : {}),
      ...(preset !== undefined ? { presetRef: presetRef(preset) } : {}),
      targetRole: {
        roleId: primarySnapshot.roleId,
        ...(primarySnapshot.displayName ? { displayName: primarySnapshot.displayName } : {}),
        roleDigest: primarySnapshot.digest,
      },
    };
    contexts.set(target.candidateId, context);
    return context;
  });
  const singleContext = matrix ? undefined : contextList[0]!;
  // Reuse target snapshots for judge roles that are also declared target roles;
  // every other judge role is snapshotted fresh and must match its load digest.
  const knownRoleSnapshots = new Map<string, BenchmarkRoleSnapshot>();
  for (const [index, target] of targets.entries()) {
    const targetSnapshotSet = targetSnapshots[index]!;
    for (const roleDirectory of target.roleDirectories) {
      const targetSnapshot = targetSnapshotSet.roles.find((role) => role.roleId === basename(roleDirectory));
      if (targetSnapshot) knownRoleSnapshots.set(resolve(roleDirectory), targetSnapshot);
    }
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
            : {
              id: interaction.simulator.role.id,
              digest: interaction.simulator.role.digest,
              ...(interaction.simulator.role.origin !== undefined ? { origin: interaction.simulator.role.origin } : {}),
            },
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
    if (snapshotContainsSecretValue(input.fixture, secretValues) || (input.checks && snapshotContainsSecretValue(input.checks, secretValues))) {
      throw new Error("Workspace inputs contain an explicitly allowed environment value");
    }
  }
  const caseJudgeAssertions: Record<string, number> = {};
  for (const item of cases) {
    const count = item.assertions.filter((assertion) => assertion.kind === "llm_judge").length;
    if (count > 0) caseJudgeAssertions[item.id] = count;
  }
  const candidateRecords: BenchmarkCandidateRecord[] | undefined = matrix
    ? contextList.map((context) => ({
      id: context.target.candidateId!,
      primaryRoleId: context.target.primaryRoleId,
      provider: context.target.provider,
      model: context.target.model,
      roles: context.snapshot.roles.map((role) => roleEntry(role.roleId, role.digest, contextOrigins.get(context.target.candidateId))),
      roleDigest: context.snapshot.digest,
      ...(context.presetRef !== undefined
        ? { targetPreset: { id: context.presetRef.id, source: context.presetRef.source, digest: context.presetRef.digest } }
        : {}),
    }))
    : undefined;
  const targetPresetRef = singleContext?.presetRef;
  const workspaceDirectories: Record<string, BenchmarkWorkspaceDirectories> = Object.create(null);
  for (const [caseIndex, item] of cases.entries()) {
    const input = item.workspace ? workspaces?.[item.id] : undefined;
    if (!input) continue;
    const prefix = `fixtures/${String(caseIndex).padStart(6, "0")}`;
    const fixtureDirectory = `${prefix}/workspace`;
    const checksDirectory = input.checks ? `${prefix}/checks` : undefined;
    workspaceDirectories[item.id] = { fixtureDirectory, ...(checksDirectory ? { checksDirectory } : {}) };
  }
  const sharedPresets = selectedPresets.length > 0
    ? {
      selected: selectedPresets.map((preset) => ({
        id: preset.id,
        source: preset.source,
        digest: preset.digest,
        modules: preset.requiredModules,
      })),
      ...(Object.keys(presetMarkers).length > 0 ? { expectPromptContains: presetMarkers } : {}),
    }
    : undefined;
  const hostPlan = {
    moduleRootConfigured: !!suite.host.moduleRoot,
    env: suite.host.env,
    plugins: suite.host.plugins.map(pluginPlan),
  };
  const judgeOrigins = new Map<string, BenchmarkRoleOrigin>();
  for (const role of loaded.judge?.roles ?? []) {
    if (role.origin !== undefined) judgeOrigins.set(role.id, role.origin);
  }
  const judgePlan = loaded.judge
    ? {
      provider: loaded.judge.provider,
      model: loaded.judge.model,
      plugins: loaded.judge.plugins.map(pluginPlan),
      env: loaded.judge.env,
      timeoutMs: loaded.judge.timeoutMs,
      ...(loaded.judge.roles.length > 0
        ? {
          role: loaded.judge.role ?? null,
          roles: loaded.judge.roles.map(({ id, reference, source, digest, origin }) => ({
            id,
            reference,
            source,
            digest,
            ...(origin !== undefined ? { origin } : {}),
          })),
        }
        : {}),
      ...(judgePresetRefs.length > 0
        ? {
          preset: loaded.judge.preset ?? null,
          presets: judgePresetRefs.map(({ id, source, digest }) => ({ id, source, digest })),
        }
        : {}),
    }
    : null;
  const workspacesPlan = workspaces
    ? Object.fromEntries(Object.entries(workspaces).map(([caseId, input]) => [caseId,
      {
        ...workspaceDirectories[caseId],
        fixtureDigest: input.fixture.digest,
        ...(input.checks ? { checksDigest: input.checks.digest } : {}),
      }]))
    : undefined;
  const recordRoles = snapshot.roles.map((role) => roleEntry(role.roleId, role.digest, unionOrigins));
  const plan = matrix
    ? {
      schemaVersion: 2,
      semanticsVersion: BENCHMARK_SEMANTICS_VERSION,
      suiteId: suite.id,
      suiteDigest: loaded.digest,
      candidates: contextList.map((context) => ({
        id: context.target.candidateId!,
        primaryRoleId: context.target.primaryRoleId,
        target: {
          host: "dsh",
          provider: context.target.provider,
          model: context.target.model,
          ...(context.presetRef !== undefined
            ? { preset: { id: context.presetRef.id, source: context.presetRef.source, digest: context.presetRef.digest } }
            : {}),
        },
        roles: context.snapshot.roles.map((role) => roleEntry(role.roleId, role.digest, contextOrigins.get(context.target.candidateId))),
        roleDigest: context.snapshot.digest,
      })),
      roles: recordRoles,
      roleDigest: snapshot.digest,
      schedule: {
        mode: effectiveSchedule!.mode,
        ...(effectiveSchedule!.seed !== undefined ? { seed: effectiveSchedule!.seed } : {}),
        trialCount: plannedJobs.length,
        order: scheduleOrder(plannedJobs),
      },
      ...(sharedPresets !== undefined ? { presets: sharedPresets } : {}),
      host: hostPlan,
      judge: judgePlan,
      gradersDigest: loaded.graders?.digest ?? null,
      ...(interactionRecord !== undefined ? { interaction: interactionRecord } : {}),
      cases,
      run: suite.run,
      isolation: "trusted-process",
      ...(workspacesPlan !== undefined ? { workspaces: workspacesPlan } : {}),
    }
    : {
      schemaVersion: 2,
      semanticsVersion: BENCHMARK_SEMANTICS_VERSION,
      suiteId: suite.id,
      suiteDigest: loaded.digest,
      primaryRoleId: loaded.primaryRoleId,
      roles: recordRoles,
      roleDigest: snapshot.digest,
      target: {
        host: suite.target!.host,
        provider: suite.target!.provider,
        model: suite.target!.model,
        ...(targetPresetRef !== undefined
          ? { preset: { id: targetPresetRef.id, source: targetPresetRef.source, digest: targetPresetRef.digest } }
          : {}),
      },
      ...(sharedPresets !== undefined ? { presets: sharedPresets } : {}),
      host: hostPlan,
      judge: judgePlan,
      gradersDigest: loaded.graders?.digest ?? null,
      ...(interactionRecord !== undefined ? { interaction: interactionRecord } : {}),
      cases,
      run: suite.run,
      isolation: "trusted-process",
      ...(workspacesPlan !== undefined ? { workspaces: workspacesPlan } : {}),
    };
  const recordFields: BenchmarkRunRecordFields = {
    schemaVersion: 2,
    suiteId: suite.id,
    suiteDigest: loaded.digest,
    ...(matrix ? {} : { primaryRoleId: loaded.primaryRoleId }),
    roles: recordRoles,
    roleDigest: snapshot.digest,
    isolation: "trusted-process",
    plannedTrials: plannedJobs.length,
    caseIds: cases.map(item => item.id),
    repetitions: suite.run.repetitions,
    ...(matrix
      ? {}
      : {
        ...(targetPresetRef !== undefined
          ? { targetPreset: { id: targetPresetRef.id, source: targetPresetRef.source, digest: targetPresetRef.digest } }
          : {}),
      }),
    ...(matrix
      ? {
        candidates: candidateRecords!,
        schedule: {
          mode: effectiveSchedule!.mode,
          ...(effectiveSchedule!.seed !== undefined ? { seed: effectiveSchedule!.seed } : {}),
          trialCount: plannedJobs.length,
        },
      }
      : {}),
    ...(Object.keys(caseJudgeAssertions).length > 0 ? { caseJudgeAssertions } : {}),
    ...(loaded.judge ? {
      judge: {
        provider: loaded.judge.provider,
        model: loaded.judge.model,
        timeoutMs: loaded.judge.timeoutMs,
        ...(judgeRoleSnapshots
          ? {
            role: loaded.judge.role ?? null,
            roles: judgeRoleSnapshots.map((role) => roleEntry(role.roleId, role.digest, judgeOrigins)),
          }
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
  };
  return {
    matrix,
    ...(effectiveSchedule !== undefined ? { effectiveSchedule } : {}),
    plannedJobs,
    targets,
    snapshot,
    targetSnapshots,
    selectedPresets,
    judgePresetRefs,
    presetMarkers,
    contexts,
    contextList,
    ...(singleContext !== undefined ? { singleContext } : {}),
    ...(judgeRoleSnapshots !== undefined ? { judgeRoleSnapshots } : {}),
    ...(simulatorRoleSnapshots !== undefined ? { simulatorRoleSnapshots } : {}),
    ...(interaction !== undefined ? { interaction } : {}),
    ...(interactionRecord !== undefined ? { interactionRecord } : {}),
    suite,
    cases,
    ...(workspaces !== undefined ? { workspaces } : {}),
    secretValues,
    caseJudgeAssertions,
    ...(candidateRecords !== undefined ? { candidateRecords } : {}),
    ...(targetPresetRef !== undefined ? { targetPresetRef } : {}),
    workspaceDirectories,
    recordFields,
    plan,
  };
}
