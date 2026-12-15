import { createHash } from "node:crypto";
import { parseBenchmarkRunRecord, summarizeBenchmarkRun } from "./report.ts";
import type {
  BenchmarkCandidateComparison,
  BenchmarkCandidateRecord,
  BenchmarkCandidateSummary,
  BenchmarkCaseComparison,
  BenchmarkCaseSummary,
  BenchmarkCompareOptions,
  BenchmarkComparison,
  BenchmarkComparisonChange,
  BenchmarkComparisonSide,
  BenchmarkConditionMetadata,
  BenchmarkDurationSummary,
  BenchmarkInteractionRecord,
  BenchmarkJudgeScoreSummary,
  BenchmarkMatrixComparison,
  BenchmarkMatrixComparisonCandidate,
  BenchmarkMatrixComparisonSide,
  BenchmarkPresetSource,
  BenchmarkRunRecord,
  BenchmarkRunSummary,
  BenchmarkTrial,
  BenchmarkUsageComparison,
  BenchmarkUsageSummary,
} from "./types.ts";

export type {
  BenchmarkCandidateComparison,
  BenchmarkCaseComparison,
  BenchmarkCompareOptions,
  BenchmarkComparison,
  BenchmarkComparisonSide,
  BenchmarkConditionMetadata,
  BenchmarkDurationSummary,
  BenchmarkMatrixComparison,
  BenchmarkUsageComparison,
} from "./types.ts";

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value).filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => compareStrings(left, right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function benchmarkRecordDigest(record: BenchmarkRunRecord): string {
  const validated = parseBenchmarkRunRecord(record);
  validated.caseIds.sort(compareStrings);
  validated.trials.sort((left, right) => compareStrings(left.caseId, right.caseId)
    || left.repetition - right.repetition
    || compareStrings(left.candidateId ?? "", right.candidateId ?? "")
    || compareStrings(left.id, right.id));
  return createHash("sha256").update(canonical(validated)).digest("hex");
}

interface ComparisonUnit {
  record: BenchmarkRunRecord;
  candidate?: BenchmarkCandidateRecord;
  candidateId?: string;
  trials: BenchmarkTrial[];
  primaryRoleId: string;
  roles: Array<{ id: string; digest: string }>;
  roleDigest: string;
  targetPreset?: { id: string; source: BenchmarkPresetSource; digest: string };
  summary: BenchmarkRunSummary;
  plannedTrials: number;
  complete: boolean;
}

function selectUnit(
  record: BenchmarkRunRecord,
  requested: string | undefined,
  sideLabel: "Baseline" | "Candidate",
  selectionFlag: string,
): ComparisonUnit {
  const summary = summarizeBenchmarkRun(record);
  if (record.candidates === undefined) {
    if (requested !== undefined) throw new Error(`${sideLabel} run has no candidates`);
    if (record.primaryRoleId === undefined) throw new Error("Benchmark result requires a primary role");
    return {
      record,
      trials: record.trials,
      primaryRoleId: record.primaryRoleId,
      roles: record.roles,
      roleDigest: record.roleDigest,
      ...(record.targetPreset ? { targetPreset: record.targetPreset } : {}),
      summary,
      plannedTrials: record.plannedTrials,
      complete: summary.successRate !== null,
    };
  }
  let candidate: BenchmarkCandidateRecord | undefined;
  if (requested !== undefined) {
    candidate = record.candidates.find((item) => item.id === requested);
    if (candidate === undefined) {
      throw new Error(`${sideLabel} run has no candidate "${requested}"; available candidates: ${record.candidates.map((item) => item.id).join(", ")}`);
    }
  } else if (record.candidates.length === 1) {
    candidate = record.candidates[0]!;
  } else {
    throw new Error(`${sideLabel} run contains multiple candidates (${record.candidates.map((item) => item.id).join(", ")}); select one with ${selectionFlag}`);
  }
  const candidateSummary = summary.candidates?.find((item) => item.candidateId === candidate!.id);
  if (candidateSummary === undefined) throw new Error("Benchmark candidate summary is missing");
  const trials = record.trials.filter((trial) => trial.candidateId === candidate!.id);
  return {
    record,
    candidate,
    candidateId: candidate.id,
    trials,
    primaryRoleId: candidate.primaryRoleId,
    roles: candidate.roles,
    roleDigest: candidate.roleDigest,
    ...(candidate.targetPreset ? { targetPreset: candidate.targetPreset } : {}),
    summary: candidateSummary,
    plannedTrials: record.caseIds.length * record.repetitions,
    complete: candidateSummary.successRate !== null,
  };
}

function side(unit: ComparisonUnit): BenchmarkComparisonSide {
  const summary = unit.summary;
  for (const item of Object.values(summary.usage)) {
    if (item.observed !== null && !Number.isFinite(item.observed)) {
      throw new Error("Benchmark usage totals exceed the supported numeric range");
    }
  }
  return {
    runId: unit.record.id, recordDigest: benchmarkRecordDigest(unit.record), suiteId: unit.record.suiteId,
    suiteDigest: unit.record.suiteDigest,
    ...(unit.candidateId !== undefined ? { candidateId: unit.candidateId } : {}),
    primaryRoleId: unit.primaryRoleId, roles: unit.roles,
    roleDigest: unit.roleDigest,
    ...(unit.targetPreset ? { targetPreset: unit.targetPreset } : {}),
    ...(unit.record.judge ? { judge: unit.record.judge } : {}),
    ...(unit.record.interaction ? { interaction: unit.record.interaction } : {}),
    startedAt: unit.record.startedAt, status: unit.record.status, summary,
  };
}

function duration(trials: readonly BenchmarkTrial[], complete: boolean): BenchmarkDurationSummary {
  const values = trials.map((trial) => trial.result.durationMs).sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  return {
    observedTrials: values.length, complete,
    meanMs: values.length ? values.reduce((mean, value, index) => mean + (value - mean) / (index + 1), 0) : null,
    medianMs: values.length ? values.length % 2 ? values[middle]! : values[middle - 1]! / 2 + values[middle]! / 2 : null,
    minMs: values[0] ?? null, maxMs: values[values.length - 1] ?? null,
  };
}

function compatibility(
  baseline: ComparisonUnit,
  candidate: ComparisonUnit,
  options?: BenchmarkCompareOptions,
): BenchmarkComparison["compatibility"] {
  const incompatible: string[] = [];
  const unverified: string[] = [];
  if (baseline.record.suiteId !== candidate.record.suiteId
    || baseline.record.suiteDigest !== candidate.record.suiteDigest) {
    incompatible.push("Suite identity or frozen non-role conditions differ.");
  }
  if (baseline.record.isolation !== candidate.record.isolation) incompatible.push("Execution isolation differs.");
  // Only the explicit primary-role identity gate is relaxed by opt-in; every
  // other frozen condition in the suite digest and record remains a gate.
  if (baseline.primaryRoleId !== candidate.primaryRoleId && options?.allowCrossRole !== true) {
    incompatible.push("Primary roles differ.");
  }
  // Compare the judge *condition* only: a judge-role revision is identified by
  // per-role digests (like target roles), not by an incompatibility.
  const judgeCondition = (record: BenchmarkRunRecord): string | null => record.judge
    ? canonical({ provider: record.judge.provider, model: record.judge.model, timeoutMs: record.judge.timeoutMs })
    : null;
  if (judgeCondition(baseline.record) !== judgeCondition(candidate.record)) incompatible.push("Judge configurations differ.");
  // The interaction *condition* is the responder, the script digest and the
  // simulator route/timeout. Simulator role/preset revisions stay identified by
  // their own digests (warned below), exactly like judge roles.
  const interactionCondition = (record: BenchmarkRunRecord): string | null => record.interaction
    ? canonical({
      responder: record.interaction.responder,
      scriptDigest: record.interaction.scriptDigest,
      simulator: record.interaction.simulator
        ? {
          provider: record.interaction.simulator.provider,
          model: record.interaction.simulator.model,
          timeoutMs: record.interaction.simulator.timeoutMs,
        }
        : null,
    })
    : null;
  if (interactionCondition(baseline.record) !== interactionCondition(candidate.record)) {
    incompatible.push("Interaction configurations differ.");
  }
  if (baseline.record.repetitions !== candidate.record.repetitions || baseline.plannedTrials !== candidate.plannedTrials
    || canonical([...baseline.record.caseIds].sort(compareStrings)) !== canonical([...candidate.record.caseIds].sort(compareStrings))) {
    incompatible.push("Case plans or repetition counts differ.");
  }
  const runtimes: Set<string>[] = [];
  const routes: Set<string>[] = [];
  for (const [label, unit] of [["Baseline", baseline], ["Candidate", candidate]] as const) {
    const runtime = new Set(unit.trials.flatMap((trial) => trial.result.runtime ? [canonical(trial.result.runtime)] : []));
    const route = new Set(unit.trials.flatMap((trial) => trial.result.activation
      ? [canonical({ provider: trial.result.activation.provider, model: trial.result.activation.model })] : []));
    runtimes.push(runtime);
    routes.push(route);
    if (runtime.size > 1) incompatible.push(`${label} contains mixed runtime versions.`);
    if (route.size > 1) incompatible.push(`${label} contains mixed observed provider or model routes.`);
    if (!unit.trials.length || unit.trials.some((trial) => !trial.result.runtime)) {
      unverified.push(`${label} has missing runtime version evidence.`);
    }
    if (!route.size) unverified.push(`${label} has no observed provider or model route.`);
  }
  if (runtimes[0]!.size === 1 && runtimes[1]!.size === 1 && [...runtimes[0]!][0] !== [...runtimes[1]!][0]) {
    incompatible.push("Recorded dsh or rolebox runtime versions differ.");
  }
  if (routes[0]!.size === 1 && routes[1]!.size === 1 && [...routes[0]!][0] !== [...routes[1]!][0]) {
    incompatible.push("Observed provider or model routes differ.");
  }
  return {
    status: incompatible.length ? "incompatible" : unverified.length ? "unverified" : "comparable",
    reasons: [...incompatible, ...unverified],
  };
}

function judgeDeltaUnavailableReason(
  comparable: boolean,
  complete: boolean,
  before: BenchmarkJudgeScoreSummary,
  after: BenchmarkJudgeScoreSummary,
): string {
  if (!comparable) return "conditions not comparable";
  if (!complete) return "at least one side is incomplete";
  const ineligible = [before, after].filter((item) => !item.eligible);
  if (ineligible.length > 0) {
    if (ineligible.some((item) => item.provenance === "recorded")) return "one or both sides have no judge assertions";
    return "legacy record has no authoritative judge score";
  }
  return "judge score coverage incomplete";
}

function judgeChange(delta: number | null): BenchmarkComparisonChange {
  return delta === null ? "not_compared" : delta > 0 ? "improved" : delta < 0 ? "regressed" : "unchanged";
}

export function compareBenchmarkRuns(
  baselineRecord: BenchmarkRunRecord,
  candidateRecord: BenchmarkRunRecord,
  options: BenchmarkCompareOptions = {},
): BenchmarkComparison {
  const baselineRun = parseBenchmarkRunRecord(baselineRecord);
  const candidateRun = parseBenchmarkRunRecord(candidateRecord);
  const baselineUnit = selectUnit(baselineRun, options.baselineCandidate, "Baseline", "--baseline-candidate");
  const candidateUnit = selectUnit(candidateRun, options.candidateCandidate, "Candidate", "--candidate");
  const baseline = side(baselineUnit);
  const candidate = side(candidateUnit);
  const conditions = compatibility(baselineUnit, candidateUnit, options);
  const comparable = conditions.status === "comparable";
  const complete = baseline.summary.successRate !== null && candidate.summary.successRate !== null;
  const canCompare = comparable && complete;
  const samePrimaryRole = baselineUnit.primaryRoleId === candidateUnit.primaryRoleId;
  const baselineCandidateId = baselineUnit.candidateId;
  const candidateCandidateId = candidateUnit.candidateId;
  const candidateAlignment: BenchmarkConditionMetadata["candidateAlignment"] =
    baselineCandidateId === undefined && candidateCandidateId === undefined
      ? "single-target"
      : baselineCandidateId !== undefined && candidateCandidateId !== undefined
        ? baselineCandidateId === candidateCandidateId ? "same-candidate" : "cross-candidate"
        : "mixed";
  const condition: BenchmarkConditionMetadata = {
    samePrimaryRole,
    crossRole: !samePrimaryRole,
    allowCrossRole: options.allowCrossRole === true,
    baselinePrimaryRoleId: baselineUnit.primaryRoleId,
    candidatePrimaryRoleId: candidateUnit.primaryRoleId,
    ...(baselineCandidateId !== undefined ? { baselineCandidateId } : {}),
    ...(candidateCandidateId !== undefined ? { candidateCandidateId } : {}),
    candidateAlignment,
  };
  const baselineCases = new Map(baseline.summary.cases.map((item) => [item.caseId, item]));
  const candidateCases = new Map(candidate.summary.cases.map((item) => [item.caseId, item]));
  const caseIds = [...new Set([...baselineRun.caseIds, ...candidateRun.caseIds])].sort(compareStrings);
  const cases: BenchmarkCaseComparison[] = caseIds.map((caseId) => {
    const before = baselineCases.get(caseId) ?? null;
    const after = candidateCases.get(caseId) ?? null;
    const delta = canCompare && before && after && before.successRate !== null && after.successRate !== null
      ? after.successRate - before.successRate : null;
    const judgeDelta = canCompare && before && after
      && before.judgeScore.score !== null && after.judgeScore.score !== null
      ? after.judgeScore.score - before.judgeScore.score : null;
    let judgeReason: string | undefined;
    if (judgeDelta === null) {
      if (!comparable) judgeReason = "conditions not comparable";
      else if (!complete) judgeReason = "at least one side is incomplete";
      else if (!before || !after) judgeReason = "one or both sides have no judge assertions";
      else judgeReason = judgeDeltaUnavailableReason(true, true, before.judgeScore, after.judgeScore);
    }
    return {
      caseId, baseline: before, candidate: after, successRateDelta: delta,
      change: delta === null ? "not_compared" : delta > 0 ? "improved" : delta < 0 ? "regressed" : "unchanged",
      judgeScoreDelta: judgeDelta,
      judgeScoreChange: judgeChange(judgeDelta),
      ...(judgeReason !== undefined ? { judgeScoreReason: judgeReason } : {}),
    };
  });
  const judgeScoreDelta = canCompare
    && baseline.summary.judgeScore.score !== null && candidate.summary.judgeScore.score !== null
    ? candidate.summary.judgeScore.score - baseline.summary.judgeScore.score
    : null;
  const judgeScoreReason = judgeScoreDelta === null
    ? judgeDeltaUnavailableReason(comparable, complete, baseline.summary.judgeScore, candidate.summary.judgeScore)
    : undefined;
  function usage(key: "inputTokens" | "outputTokens" | "costUsd"): BenchmarkUsageComparison {
    const before = baseline.summary.usage[key];
    const after = candidate.summary.usage[key];
    return { baseline: before, candidate: after, delta: canCompare && before.complete && after.complete
      && before.observed !== null && after.observed !== null ? after.observed - before.observed : null };
  }
  const beforeDuration = duration(baselineUnit.trials, baseline.summary.successRate !== null);
  const afterDuration = duration(candidateUnit.trials, candidate.summary.successRate !== null);
  const warnings = [
    "Historical results are descriptive observations, not a fresh paired experiment, causal evidence, a significance test, or a CI regression gate.",
    "Matching recorded conditions do not freeze server-side models, external services, environment variable values, or the complete host and plugin dependency tree.",
    "Durations include host startup, task execution, and cleanup for all recorded trials, including failures and timeouts; faster failures do not demonstrate improved quality.",
  ];
  if (!complete) warnings.push("At least one run is incomplete. Observed scores and partial usage totals must not be treated as overall comparison results.");
  if (!comparable) warnings.push("Comparison deltas are unavailable until recorded conditions are verified as compatible.");
  if (condition.crossRole && condition.allowCrossRole) {
    warnings.push(`Cross-role comparison: the baseline and candidate primary roles differ (${baselineUnit.primaryRoleId} vs ${candidateUnit.primaryRoleId}). The sides are different experimental conditions; deltas are descriptive differences between roles, not the effect of editing one role.`);
  }
  if (condition.crossRole && !condition.allowCrossRole) {
    warnings.push(`Cross-role comparison is disabled by default; the runs use different primary roles (${baselineUnit.primaryRoleId} vs ${candidateUnit.primaryRoleId}) and are not comparable.`);
  }
  if (candidateAlignment === "cross-candidate") {
    warnings.push(`The selected candidates differ (baseline candidate ${baselineCandidateId} vs candidate ${candidateCandidateId}); the comparison describes different configured candidates.`);
  }
  if (baseline.roleDigest === candidate.roleDigest) warnings.push("Both runs use the same role digest; differences represent repeated observations of the same role revision.");
  const baselineRoles = new Set(baseline.roles.map((role) => role.id));
  const candidateRoles = new Set(candidate.roles.map((role) => role.id));
  if (baselineRoles.size !== candidateRoles.size || [...baselineRoles].some((id) => !candidateRoles.has(id))) {
    warnings.push("Participating role ids differ; per-role digests identify the revisions actually observed.");
  }
  if (baseline.runId === candidate.runId && baseline.recordDigest !== candidate.recordDigest) {
    warnings.push("The same run ID has different record contents; record digests identify the exact observations used here.");
  }
  const baselineJudgeRoles = baselineUnit.record.judge?.roles;
  const candidateJudgeRoles = candidateUnit.record.judge?.roles;
  if (baselineJudgeRoles && candidateJudgeRoles
    && baselineJudgeRoles.length === candidateJudgeRoles.length
    && baselineJudgeRoles.every((role, index) => role.id === candidateJudgeRoles[index]!.id)
    && baselineJudgeRoles.some((role, index) => role.digest !== candidateJudgeRoles[index]!.digest)) {
    warnings.push("Both runs configure the same judge role ids with different revisions; per-role digests identify the revisions actually observed.");
  }
  const baselineSimulator = baselineUnit.record.interaction?.simulator;
  const candidateSimulator = candidateUnit.record.interaction?.simulator;
  if (baselineSimulator && candidateSimulator) {
    const baselineRole = baselineSimulator.role;
    const candidateRole = candidateSimulator.role;
    if (baselineRole && candidateRole && baselineRole.id === candidateRole.id && baselineRole.digest !== candidateRole.digest) {
      warnings.push("Both runs use the same simulator role id with different revisions; digests identify the revisions actually observed.");
    }
    const baselinePreset = baselineSimulator.preset;
    const candidatePreset = candidateSimulator.preset;
    if (baselinePreset && candidatePreset && baselinePreset.id === candidatePreset.id
      && baselinePreset.source === candidatePreset.source && baselinePreset.digest !== candidatePreset.digest) {
      warnings.push("Both runs use the same simulator preset id with different revisions; digests identify the revisions actually observed.");
    }
  }
  return {
    schemaVersion: 2, mode: "historical", comparable, compatibility: conditions, complete,
    crossRole: condition.crossRole, condition,
    baseline, candidate,
    successRateDelta: canCompare ? candidate.summary.successRate! - baseline.summary.successRate! : null,
    judgeScoreDelta,
    ...(judgeScoreReason !== undefined ? { judgeScoreReason } : {}),
    cases, usage: { inputTokens: usage("inputTokens"), outputTokens: usage("outputTokens"), costUsd: usage("costUsd") },
    duration: { baseline: beforeDuration, candidate: afterDuration,
      meanMsDelta: canCompare ? afterDuration.meanMs! - beforeDuration.meanMs! : null,
      medianMsDelta: canCompare ? afterDuration.medianMs! - beforeDuration.medianMs! : null },
    warnings,
  };
}

function candidateError(run: BenchmarkRunRecord, id: string): Error {
  return new Error(`Benchmark run has no candidate "${id}"; available candidates: ${(run.candidates ?? []).map((item) => item.id).join(", ")}`);
}

export function compareBenchmarkCandidates(
  run: BenchmarkRunRecord,
  baselineCandidateId: string,
  candidateCandidateId: string,
): BenchmarkCandidateComparison {
  const record = parseBenchmarkRunRecord(run);
  if (record.candidates === undefined) throw new Error("Benchmark run has no candidates");
  if (baselineCandidateId === candidateCandidateId) {
    throw new Error("Candidate comparison requires two different candidates");
  }
  const summary = summarizeBenchmarkRun(record);
  const baseline = summary.candidates?.find((item) => item.candidateId === baselineCandidateId);
  const candidate = summary.candidates?.find((item) => item.candidateId === candidateCandidateId);
  if (!baseline) throw candidateError(record, baselineCandidateId);
  if (!candidate) throw candidateError(record, candidateCandidateId);
  const crossRole = baseline.primaryRoleId !== candidate.primaryRoleId;
  const canCompare = baseline.complete && candidate.complete;
  const successRateDelta = canCompare && baseline.successRate !== null && candidate.successRate !== null
    ? candidate.successRate - baseline.successRate
    : null;
  const judgeScoreDelta = canCompare
    && baseline.judgeScore.score !== null && candidate.judgeScore.score !== null
    ? candidate.judgeScore.score - baseline.judgeScore.score
    : null;
  const judgeScoreReason = judgeScoreDelta === null
    ? (!canCompare
      ? "at least one side is incomplete"
      : judgeDeltaUnavailableReason(true, true, baseline.judgeScore, candidate.judgeScore))
    : undefined;
  const baselineCases = new Map(baseline.cases.map((item) => [item.caseId, item]));
  const candidateCases = new Map(candidate.cases.map((item) => [item.caseId, item]));
  const caseIds = [...new Set([...baselineCases.keys(), ...candidateCases.keys()])].sort(compareStrings);
  const cases: BenchmarkCaseComparison[] = caseIds.map((caseId) => {
    const before = baselineCases.get(caseId) ?? null;
    const after = candidateCases.get(caseId) ?? null;
    const delta = canCompare && before && after && before.successRate !== null && after.successRate !== null
      ? after.successRate - before.successRate : null;
    const judgeDelta = canCompare && before && after
      && before.judgeScore.score !== null && after.judgeScore.score !== null
      ? after.judgeScore.score - before.judgeScore.score : null;
    let judgeReason: string | undefined;
    if (judgeDelta === null) {
      if (!canCompare) judgeReason = "at least one side is incomplete";
      else if (!before || !after) judgeReason = "one or both sides have no judge assertions";
      else judgeReason = judgeDeltaUnavailableReason(true, true, before.judgeScore, after.judgeScore);
    }
    return {
      caseId, baseline: before, candidate: after, successRateDelta: delta,
      change: delta === null ? "not_compared" : delta > 0 ? "improved" : delta < 0 ? "regressed" : "unchanged",
      judgeScoreDelta: judgeDelta,
      judgeScoreChange: judgeChange(judgeDelta),
      ...(judgeReason !== undefined ? { judgeScoreReason: judgeReason } : {}),
    };
  });
  const warnings = [
    "Candidate comparisons are descriptive observations across declared candidate conditions, not a fresh paired experiment, causal evidence, a significance test, or a CI regression gate.",
  ];
  if (crossRole) {
    warnings.push(`Cross-role candidate comparison: the baseline and candidate primary roles differ (${baseline.primaryRoleId} vs ${candidate.primaryRoleId}). The candidates are different experimental conditions; deltas are descriptive differences between roles, not the effect of editing one role.`);
  }
  if (baseline.provider !== candidate.provider || baseline.model !== candidate.model) {
    warnings.push(`Candidate provider or model routes differ (${baseline.provider}/${baseline.model} vs ${candidate.provider}/${candidate.model}); the comparison is across declared candidate conditions, not one controlled condition.`);
  }
  const presetLabel = (preset: { id: string; source: BenchmarkPresetSource; digest: string } | undefined): string =>
    preset === undefined ? "none" : `${preset.id} (${preset.source}, ${preset.digest})`;
  if (presetLabel(baseline.targetPreset) !== presetLabel(candidate.targetPreset)) {
    warnings.push(`Candidate target presets differ (${presetLabel(baseline.targetPreset)} vs ${presetLabel(candidate.targetPreset)}); the comparison is across declared candidate conditions, not one controlled condition.`);
  }
  const candidateRecord = (id: string): BenchmarkCandidateRecord | undefined =>
    record.candidates?.find((item) => item.id === id);
  const teammates = (item: BenchmarkCandidateRecord | undefined): string[] =>
    (item?.roles ?? [])
      .map((role) => role.id)
      .filter((id) => id !== item?.primaryRoleId)
      .sort(compareStrings);
  const baselineTeammates = teammates(candidateRecord(baselineCandidateId));
  const candidateTeammates = teammates(candidateRecord(candidateCandidateId));
  if (canonical(baselineTeammates) !== canonical(candidateTeammates)) {
    warnings.push(`Candidate teammate role sets differ (${baselineTeammates.join(", ") || "none"} vs ${candidateTeammates.join(", ") || "none"}); the comparison is across declared candidate conditions, not one controlled condition.`);
  }
  return {
    schemaVersion: 2, mode: "candidate", runId: record.id,
    baselineCandidateId, candidateCandidateId, crossRole,
    baselinePrimaryRoleId: baseline.primaryRoleId,
    candidatePrimaryRoleId: candidate.primaryRoleId,
    baseline, candidate,
    successRateDelta,
    judgeScoreDelta,
    ...(judgeScoreReason !== undefined ? { judgeScoreReason } : {}),
    cases, warnings,
  };
}

function matrixSide(run: BenchmarkRunRecord, summary: BenchmarkRunSummary): BenchmarkMatrixComparisonSide {
  let candidates: BenchmarkMatrixComparisonCandidate[];
  if (run.candidates !== undefined) {
    const byId = new Map((summary.candidates ?? []).map((item) => [item.candidateId, item]));
    candidates = run.candidates.map((candidate) => {
      const candidateSummary = byId.get(candidate.id);
      if (!candidateSummary) throw new Error("Benchmark candidate summary is missing");
      return {
        candidateId: candidate.id,
        primaryRoleId: candidate.primaryRoleId,
        roles: candidate.roles,
        roleDigest: candidate.roleDigest,
        provider: candidate.provider,
        model: candidate.model,
        ...(candidate.targetPreset ? { targetPreset: candidate.targetPreset } : {}),
        summary: candidateSummary,
      };
    });
  } else {
    if (run.primaryRoleId === undefined) throw new Error("Benchmark result requires a primary role");
    candidates = [{
      primaryRoleId: run.primaryRoleId,
      roles: run.roles,
      roleDigest: run.roleDigest,
      ...(run.targetPreset ? { targetPreset: run.targetPreset } : {}),
      summary,
    }];
  }
  return {
    runId: run.id,
    recordDigest: benchmarkRecordDigest(run),
    suiteId: run.suiteId,
    suiteDigest: run.suiteDigest,
    singleTarget: run.candidates === undefined,
    candidates,
  };
}

export function compareBenchmarkMatrixRuns(
  baselineRecord: BenchmarkRunRecord,
  candidateRecord: BenchmarkRunRecord,
  options: { allowCrossRole?: boolean } = {},
): BenchmarkMatrixComparison {
  const baselineRun = parseBenchmarkRunRecord(baselineRecord);
  const candidateRun = parseBenchmarkRunRecord(candidateRecord);
  const baselineSummary = summarizeBenchmarkRun(baselineRun);
  const candidateSummary = summarizeBenchmarkRun(candidateRun);
  const baselineSide = matrixSide(baselineRun, baselineSummary);
  const candidateSide = matrixSide(candidateRun, candidateSummary);
  let comparisons: BenchmarkComparison[] = [];
  let unaligned: BenchmarkMatrixComparison["unaligned"] = { baselineOnly: [], candidateOnly: [] };
  let compatibilityResult: BenchmarkMatrixComparison["compatibility"];
  const baselineMatrix = baselineRun.candidates;
  const candidateMatrix = candidateRun.candidates;
  if (baselineMatrix === undefined && candidateMatrix === undefined) {
    const comparison = compareBenchmarkRuns(baselineRun, candidateRun, { allowCrossRole: options.allowCrossRole === true });
    comparisons = [comparison];
    compatibilityResult = comparison.compatibility;
  } else if (baselineMatrix !== undefined && candidateMatrix !== undefined) {
    const baselineIds = baselineMatrix.map((candidate) => candidate.id).sort(compareStrings);
    const candidateIds = candidateMatrix.map((candidate) => candidate.id).sort(compareStrings);
    const baselineSet = new Set(baselineIds);
    const candidateSet = new Set(candidateIds);
    unaligned = {
      baselineOnly: baselineIds.filter((id) => !candidateSet.has(id)),
      candidateOnly: candidateIds.filter((id) => !baselineSet.has(id)),
    };
    const aligned = baselineIds.filter((id) => candidateSet.has(id));
    comparisons = aligned.map((id) => compareBenchmarkRuns(baselineRun, candidateRun, {
      allowCrossRole: options.allowCrossRole === true,
      baselineCandidate: id,
      candidateCandidate: id,
    }));
    const incompatibleReasons: string[] = [];
    const unverifiedReasons: string[] = [];
    const pushUnique = (list: string[], reason: string): void => {
      if (!list.includes(reason)) list.push(reason);
    };
    let anyIncompatible = unaligned.baselineOnly.length > 0 || unaligned.candidateOnly.length > 0;
    if (anyIncompatible) pushUnique(incompatibleReasons, "Candidate sets differ.");
    let anyUnverified = false;
    for (const comparison of comparisons) {
      if (comparison.compatibility.status === "incompatible") {
        anyIncompatible = true;
        for (const reason of comparison.compatibility.reasons) pushUnique(incompatibleReasons, reason);
      } else if (comparison.compatibility.status === "unverified") {
        anyUnverified = true;
        for (const reason of comparison.compatibility.reasons) pushUnique(unverifiedReasons, reason);
      }
    }
    compatibilityResult = {
      status: anyIncompatible ? "incompatible" : anyUnverified ? "unverified" : "comparable",
      reasons: [...incompatibleReasons, ...unverifiedReasons],
    };
  } else {
    const matrixSide = baselineMatrix !== undefined ? baselineMatrix : candidateMatrix!;
    const matrixIds = matrixSide.map((candidate) => candidate.id).sort(compareStrings);
    unaligned = baselineMatrix !== undefined
      ? { baselineOnly: matrixIds, candidateOnly: [] }
      : { baselineOnly: [], candidateOnly: matrixIds };
    comparisons = [];
    compatibilityResult = {
      status: "incompatible",
      reasons: ["Candidate sets cannot be aligned: one run is single-target and the other is a matrix."],
    };
  }
  const comparable = compatibilityResult.status === "comparable"
    && comparisons.length > 0
    && unaligned.baselineOnly.length === 0
    && unaligned.candidateOnly.length === 0;
  const complete = comparisons.length > 0 && comparisons.every((comparison) => comparison.complete);
  const warnings = [
    "Candidate comparisons are descriptive observations across aligned candidate ids, not a fresh paired experiment, causal evidence, a significance test, or a CI regression gate.",
  ];
  if (unaligned.baselineOnly.length > 0 || unaligned.candidateOnly.length > 0) {
    warnings.push("Candidate ids present on only one side were not compared; unaligned candidates are reported separately.");
  }
  return {
    schemaVersion: 2,
    mode: "historical-matrix",
    comparable,
    complete,
    compatibility: compatibilityResult,
    baseline: baselineSide,
    candidate: candidateSide,
    comparisons,
    unaligned,
    warnings,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function number(value: number | null): string {
  return value === null ? "Unavailable" : value.toLocaleString("en-US", { maximumFractionDigits: 6 });
}

function percent(value: number | null): string {
  return value === null ? "Unavailable" : `${(value * 100).toFixed(1)}%`;
}

function percentagePoints(value: number | null): string {
  return value === null ? "Unavailable" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`;
}

function judgeScoreValue(value: number | null): string {
  return value === null ? "Unavailable" : value.toFixed(3);
}

function renderJudgeScore(value: BenchmarkJudgeScoreSummary): string {
  const declared = value.declaredAssertions === null ? "unknown" : String(value.declaredAssertions);
  const coverage = value.assertionCoverage === null ? "unknown" : `${(value.assertionCoverage * 100).toFixed(1)}%`;
  const reasons = Object.entries(value.unknownReasons)
    .map(([reason, count]) => `${escapeHtml(reason)}: ${count}`)
    .join(", ") || "none";
  return `observed ${judgeScoreValue(value.observedScore)}; complete ${judgeScoreValue(value.score)}; eligible: ${value.eligible ? "yes" : "no"}; provenance: ${escapeHtml(value.provenance)}; assertions ${value.scoredAssertions}/${declared} (${coverage}); trials ${value.scoredTrials} scored / ${value.completeTrials} complete / ${value.unknownTrials} unknown / ${value.missingTrials} missing; unknown reasons: ${reasons}`;
}

function renderSide(side: BenchmarkComparisonSide, title: string): string {
  const summary = side.summary;
  return `<section><h2>${title}</h2><p>Run <code>${escapeHtml(side.runId)}</code> · ${escapeHtml(side.status)} · ${escapeHtml(side.startedAt)}</p>
<dl><dt>Suite</dt><dd>${escapeHtml(side.suiteId)}</dd><dt>Record digest</dt><dd><code>${escapeHtml(side.recordDigest)}</code></dd>
<dt>Suite digest</dt><dd><code>${escapeHtml(side.suiteDigest)}</code></dd>${side.candidateId !== undefined ? `<dt>Candidate</dt><dd>${escapeHtml(side.candidateId)}</dd>` : ""}<dt>Primary role</dt><dd>${escapeHtml(side.primaryRoleId)}</dd>
<dt>Roles</dt><dd>${side.roles.map((role) => `${escapeHtml(role.id)}${role.id === side.primaryRoleId ? " (primary)" : ""}`).join(", ")}</dd>
<dt>Role digest</dt><dd><code>${escapeHtml(side.roleDigest)}</code></dd>
<dt>Target preset</dt><dd>${side.targetPreset ? `${escapeHtml(side.targetPreset.id)} (${escapeHtml(side.targetPreset.source)}); <code>${escapeHtml(side.targetPreset.digest)}</code>` : "none"}</dd>
<dt>Judge</dt><dd>${side.judge ? `${escapeHtml(side.judge.provider)}/${escapeHtml(side.judge.model)}${side.judge.role !== undefined && side.judge.role !== null ? ` (role: ${escapeHtml(side.judge.role)})` : ""}${side.judge.presets ? ` (presets: ${side.judge.presets.map((preset) => `${escapeHtml(preset.id)}/${escapeHtml(preset.digest)}`).join(", ")}; default ${escapeHtml(side.judge.preset ?? "none")})` : ""}` : "none"}</dd>
<dt>Interaction</dt><dd>${side.interaction ? `${escapeHtml(side.interaction.responder)}${side.interaction.scriptDigest ? `; script digest <code>${escapeHtml(side.interaction.scriptDigest)}</code>` : ""}${side.interaction.simulator ? `; simulator ${escapeHtml(side.interaction.simulator.provider)}/${escapeHtml(side.interaction.simulator.model)}; timeout ${side.interaction.simulator.timeoutMs} ms${side.interaction.simulator.role ? `; role ${escapeHtml(side.interaction.simulator.role.id)}/${escapeHtml(side.interaction.simulator.role.digest)}` : ""}${side.interaction.simulator.preset ? `; preset ${escapeHtml(side.interaction.simulator.preset.id)}/${escapeHtml(side.interaction.simulator.preset.digest)}` : ""}` : ""}` : "none"}</dd>
<dt>Overall success</dt><dd>${percent(summary.successRate)}</dd><dt>Observed case success</dt><dd>${percent(summary.observedCaseSuccessRate)}${summary.successRate === null ? " (partial observations)" : ""}</dd>
<dt>Judge score</dt><dd>${renderJudgeScore(summary.judgeScore)}</dd>
<dt>Scored coverage</dt><dd>${summary.validTrials}/${summary.plannedTrials}; ${summary.unscoredTrials} unscored; ${summary.missingTrials} missing</dd>
<dt>Execution states</dt><dd>${Object.entries(summary.statuses).map(([status, count]) => `${escapeHtml(status)}: ${count}`).join("; ")}</dd></dl></section>`;
}

function renderUsage(value: BenchmarkUsageSummary): string {
  return `${number(value.observed)}${value.complete ? "" : " (partial or missing)"}; ${value.knownTrials} known, ${value.unknownTrials} unknown`;
}

function renderDuration(value: BenchmarkDurationSummary): string {
  return `${value.observedTrials} observed${value.complete ? "" : " (partial)"}; mean ${number(value.meanMs)} ms; median ${number(value.medianMs)} ms; range ${number(value.minMs)}–${number(value.maxMs)} ms`;
}

function renderCase(value: BenchmarkCaseSummary | null): string {
  return value ? `${percent(value.successRate)} (${value.passed}/${value.passed + value.failed} scored passed; ${value.trials}/${value.plannedTrials} recorded)` : "Unavailable";
}

function renderCaseJudge(value: BenchmarkCaseSummary | null): string {
  if (!value) return "Unavailable";
  return `${judgeScoreValue(value.judgeScore.observedScore)} (complete ${judgeScoreValue(value.judgeScore.score)}; coverage ${value.judgeScore.assertionCoverage === null ? "unknown" : `${(value.judgeScore.assertionCoverage * 100).toFixed(1)}%`})`;
}

export function renderBenchmarkComparisonHtml(comparison: BenchmarkComparison): string {
  const caseRows = comparison.cases.map((item) => {
    const judgeDelta = item.judgeScoreDelta === null
      ? `Unavailable${item.judgeScoreReason ? ` (${escapeHtml(item.judgeScoreReason)})` : ""}`
      : item.judgeScoreDelta.toFixed(3);
    return `<tr><td>${escapeHtml(item.caseId)}</td><td>${renderCase(item.baseline)}</td><td>${renderCase(item.candidate)}</td><td>${percentagePoints(item.successRateDelta)}</td><td>${item.change === "not_compared" ? "Not compared" : escapeHtml(item.change)}</td><td>${renderCaseJudge(item.baseline)}</td><td>${renderCaseJudge(item.candidate)}</td><td>${judgeDelta}</td><td>${item.judgeScoreChange === "not_compared" ? "Not compared" : escapeHtml(item.judgeScoreChange)}</td></tr>`;
  }).join("\n");
  const usageRows = Object.entries(comparison.usage).map(([key, value]) => `<tr><td>${escapeHtml(key)}</td><td>${renderUsage(value.baseline)}</td><td>${renderUsage(value.candidate)}</td><td>${number(value.delta)}</td></tr>`).join("\n");
  const overallJudge = comparison.judgeScoreDelta === null
    ? `Unavailable${comparison.judgeScoreReason ? ` (${escapeHtml(comparison.judgeScoreReason)})` : ""}`
    : comparison.judgeScoreDelta.toFixed(3);
  const conditionLine = `Condition: ${comparison.condition.crossRole ? "cross-role" : "same-role"}; baseline primary role ${escapeHtml(comparison.condition.baselinePrimaryRoleId)}${comparison.condition.baselineCandidateId !== undefined ? ` (candidate ${escapeHtml(comparison.condition.baselineCandidateId)})` : ""}; candidate primary role ${escapeHtml(comparison.condition.candidatePrimaryRoleId)}${comparison.condition.candidateCandidateId !== undefined ? ` (candidate ${escapeHtml(comparison.condition.candidateCandidateId)})` : ""}; candidate alignment: ${escapeHtml(comparison.condition.candidateAlignment)}; cross-role allowed: ${comparison.condition.allowCrossRole ? "yes" : "no"}.`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Historical benchmark comparison</title>
<style>body{font:16px/1.6 system-ui,sans-serif;max-width:1100px;margin:3rem auto;padding:0 1.5rem;color:#182030;background:#fafbfc}h1,h2{line-height:1.2}table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{text-align:left;padding:.5rem;border-bottom:1px solid #ccd2dc}dt{font-weight:600}dd{margin:0 0 .75rem}code{overflow-wrap:anywhere}.runs{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:2rem}</style></head><body>
<h1>Historical benchmark comparison</h1><p>Conditions: ${escapeHtml(comparison.compatibility.status)}. Both runs complete: ${comparison.complete ? "yes" : "no"}.</p>
<p>${conditionLine}</p>
<p>Overall task success change (candidate − baseline, equal weight per case): <strong>${percentagePoints(comparison.successRateDelta)}</strong>.</p>
<p>Overall complete judge score change (candidate − baseline, equal weight per case; per-trial mean over valid llm_judge assertions; unknown is never 0): <strong>${overallJudge}</strong>.</p>
<ul>${comparison.compatibility.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("")}${comparison.warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul>
<div class="runs">${renderSide(comparison.baseline, "Baseline")}${renderSide(comparison.candidate, "Candidate")}</div>
<h2>Cases</h2><p>Side scores are observed pass rates and judge scores; deltas require two complete runs with verified compatible conditions and complete judge-score coverage.</p><table><thead><tr><th>Case</th><th>Baseline</th><th>Candidate</th><th>Change</th><th>Observation</th><th>Baseline judge</th><th>Candidate judge</th><th>Judge change</th><th>Judge observation</th></tr></thead><tbody>${caseRows}</tbody></table>
<h2>Usage totals</h2><p>A delta requires complete observations for that metric on both sides.</p><table><thead><tr><th>Metric</th><th>Baseline</th><th>Candidate</th><th>Candidate − baseline</th></tr></thead><tbody>${usageRows}</tbody></table>
<h2>Worker durations</h2><p>Baseline: ${renderDuration(comparison.duration.baseline)}.</p><p>Candidate: ${renderDuration(comparison.duration.candidate)}.</p><p>Mean change: ${number(comparison.duration.meanMsDelta)} ms; median change: ${number(comparison.duration.medianMsDelta)} ms.</p>
</body></html>`;
}
