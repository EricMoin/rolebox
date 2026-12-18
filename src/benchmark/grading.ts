import type {
  BenchmarkAssertion,
  BenchmarkAssertionEvidence,
  BenchmarkCase,
  BenchmarkFileSnapshot,
  BenchmarkGrade,
  BenchmarkJudgeConfig,
  BenchmarkJudgeEvidence,
  BenchmarkJudgeHostActivation,
  BenchmarkJudgeRole,
  BenchmarkJudgeWorkspaceSummary,
  BenchmarkPresetActivation,
  BenchmarkPresetRef,
  BenchmarkTargetIdentity,
  BenchmarkWorkerResult,
} from "./types.ts";
import { runBenchmarkCommand } from "./command-grader.ts";
import { extractJsonDocument, validateJsonInstance } from "./json-schema.ts";
import { evaluateObservedAssertion } from "./observed.ts";
import { buildBenchmarkTraceSummary, isTraceSummaryTruncated } from "./trace-summary.ts";
import { buildBenchmarkTraceEvidence, isTraceEvidenceTruncated } from "./trace-evidence.ts";
import { sha256Hex } from "./digest.ts";
import {
  BenchmarkJudgeTransportError,
  runBenchmarkJudgeTransport,
  type BenchmarkJudgeRequest,
  type BenchmarkJudgeResponse,
  type BenchmarkJudgeTransport,
} from "./judge.ts";

export interface BenchmarkGradingOptions {
  workspace?: BenchmarkFileSnapshot;
  checks?: BenchmarkFileSnapshot;
  signal?: AbortSignal;
  judge?: BenchmarkJudgeConfig;
  judgeModuleRoot?: string;
  workspaceSummary?: string;
  /** Metadata for the workspace summary actually built by the runner. */
  workspaceSummaryEvidence?: BenchmarkJudgeWorkspaceSummary;
  /** Test seam: canned judge responses for offline grader self-tests. */
  judgeTransport?: BenchmarkJudgeTransport;
  /** Absolute materialized judge-role directory (runner-owned). */
  judgeRolesDirectory?: string;
  /** Absolute materialized preset directory (runner-owned). */
  judgePresetsDirectory?: string;
  /** Selected target preset expected in the worker result (runner-owned). */
  targetPreset?: BenchmarkPresetRef;
  /** Target role identity supplied to the judge (runner-owned). */
  targetRole?: { roleId: string; displayName?: string; roleDigest: string };
}

const MAX_JUDGE_OUTPUT = 32_768;
const MAX_JUDGE_WORKSPACE_SUMMARY = 16_384;
const MAX_JUDGE_OBSERVATIONS = 8_192;

function decodeText(content: string): string | undefined {
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content) return;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text) ? undefined : text;
  } catch { return; }
}

function turnOf(assertion: BenchmarkAssertion): number | undefined {
  return "turn" in assertion ? assertion.turn : undefined;
}

/**
 * Select the graded output. An explicit `turn` (1-based) addresses driven
 * turns only; without `turn` the post-episode async final reply wins when
 * present, otherwise the last driven turn.
 */
export function selectDrivenOutput(
  assertion: { turn?: number },
  result: BenchmarkWorkerResult,
): { found: boolean; output: string } {
  if (assertion.turn !== undefined) {
    const turn = result.turns[assertion.turn - 1];
    if (!turn) return { found: false, output: "" };
    return { found: true, output: turn.output };
  }
  return { found: true, output: result.finalReply?.output ?? result.turns.at(-1)?.output ?? result.output };
}

/** Whether the output selected for this assertion was already truncated by the worker. */
function selectedOutputTruncated(assertion: { turn?: number }, result: BenchmarkWorkerResult): boolean {
  if (assertion.turn !== undefined) return result.turns[assertion.turn - 1]?.truncated ?? false;
  if (result.finalReply !== undefined) return result.finalReply.truncated;
  return result.turns.at(-1)?.truncated ?? false;
}

type TextAssertion = Extract<BenchmarkAssertion, { kind: "equals" | "contains" | "regex" | "json_schema" }>;
type FileAssertion = Extract<BenchmarkAssertion, { kind: "file_exists" | "file_equals" | "file_contains" }>;

function textAssertion(assertion: TextAssertion, result: BenchmarkWorkerResult): BenchmarkAssertionEvidence {
  const selected = selectDrivenOutput({ turn: turnOf(assertion) }, result);
  if (!selected.found) {
    return { kind: assertion.kind, passed: false, detail: "The episode did not produce the selected turn." };
  }
  if (assertion.kind === "equals") {
    const passed = selected.output === assertion.value;
    return { kind: assertion.kind, passed, ...(passed ? {} : { detail: "The selected output did not equal the expected value." }) };
  }
  if (assertion.kind === "contains") {
    const passed = selected.output.includes(assertion.value);
    return { kind: assertion.kind, passed, ...(passed ? {} : { detail: "The selected output did not contain the required text." }) };
  }
  if (assertion.kind === "regex") {
    let passed = false;
    try { passed = new RegExp(assertion.pattern, assertion.flags ?? "").test(selected.output); }
    catch { passed = false; }
    return { kind: assertion.kind, passed, ...(passed ? {} : { detail: "The selected output did not match the assertion pattern." }) };
  }
  const extracted = extractJsonDocument(selected.output);
  if (!extracted.found) {
    return { kind: assertion.kind, passed: false, detail: "The selected output did not contain extractable JSON." };
  }
  const validation = validateJsonInstance(assertion.schema, extracted.value);
  if (validation.valid) return { kind: assertion.kind, passed: true };
  return { kind: assertion.kind, passed: false, detail: `JSON schema validation failed at ${validation.path}: ${validation.message}` };
}

function fileAssertion(
  assertion: FileAssertion,
  files: ReadonlyMap<string, { content: string }>,
): BenchmarkAssertionEvidence {
  if (assertion.kind === "file_exists") {
    const passed = files.has(assertion.path);
    return { kind: assertion.kind, path: assertion.path, passed, ...(passed ? {} : { detail: "The captured workspace did not contain the required file." }) };
  }
  if (assertion.kind !== "file_equals" && assertion.kind !== "file_contains") {
    throw new Error("Unexpected file assertion");
  }
  const file = files.get(assertion.path);
  const text = file ? decodeText(file.content) : undefined;
  const passed = text !== undefined && (assertion.kind === "file_equals" ? text === assertion.value : text.includes(assertion.value));
  return { kind: assertion.kind, path: assertion.path, passed, ...(passed ? {} : { detail: "The captured file did not satisfy the assertion." }) };
}

function judgeEvidence(
  response: BenchmarkJudgeResponse,
  roleDigest?: string,
  target?: BenchmarkTargetIdentity,
  workspace?: BenchmarkJudgeWorkspaceSummary,
): BenchmarkJudgeEvidence | undefined {
  const verdict = response.verdict;
  if (!verdict) return undefined;
  return {
    verdict: verdict.verdict,
    score: verdict.score,
    reason: verdict.reason,
    evidence: verdict.evidence,
    ...(response.usage ? { usage: response.usage } : {}),
    outputDigest: response.outputDigest ?? sha256Hex(JSON.stringify(verdict)),
    inputTruncated: false,
    ...(response.activation && roleDigest !== undefined
      ? { activation: { ...response.activation, roleDigest } }
      : {}),
    ...(response.presetActivation ? { preset: response.presetActivation } : {}),
    ...(target ? { target } : {}),
    ...(workspace ? { workspace } : {}),
  };
}

/**
 * Verify the worker's preset evidence against the frozen selection. A missing,
 * mismatched or unrequested preset means the observed verdict cannot be
 * attributed to the benchmark condition, so the trial is unscored.
 */
function verifyWorkerPreset(
  activation: BenchmarkPresetActivation | undefined,
  expected: BenchmarkPresetRef | undefined,
): string | undefined {
  if (expected === undefined) {
    return activation === undefined ? undefined : "The trial reported a preset activation that was not requested.";
  }
  if (activation === undefined) return "The trial did not report the selected agent preset.";
  if (activation.id !== expected.id) return "The recorded target preset does not match the suite selection.";
  if (activation.digest !== expected.digest || activation.source !== expected.source) {
    return "The recorded target preset revision does not match the suite selection.";
  }
  if (activation.promptVerified !== (expected.promptContains !== undefined)) {
    return "The trial reported inconsistent preset prompt evidence.";
  }
  return undefined;
}

/**
 * Verify the judge child's preset evidence. A judge that did not mount the
 * requested preset produced an untrustworthy verdict, never a `fail`.
 */
function verifyJudgePreset(
  activation: BenchmarkPresetActivation | undefined,
  expected: BenchmarkPresetRef | undefined,
): string | undefined {
  if (expected === undefined) {
    return activation === undefined ? undefined : "The LLM judge reported a preset activation that was not requested.";
  }
  if (activation === undefined || activation.id !== expected.id) {
    return "The LLM judge did not mount the requested judge preset.";
  }
  if (activation.digest !== expected.digest || activation.source !== expected.source) {
    return "The LLM judge reported an unexpected preset revision.";
  }
  if (activation.promptVerified !== (expected.promptContains !== undefined)) {
    return "The LLM judge reported inconsistent preset prompt evidence.";
  }
  return undefined;
}

/**
 * Verify the judge child's self-reported activation against the request. A
 * mismatch is an unscored grading error, never a `fail` verdict: the observed
 * verdict cannot be trusted when a different role or route produced it.
 */
function verifyJudgeActivation(
  activation: BenchmarkJudgeHostActivation | undefined,
  roleId: string | undefined,
  judge: BenchmarkJudgeConfig,
): string | undefined {
  if (roleId === undefined) {
    return activation === undefined ? undefined : "The LLM judge reported a role activation that was not requested.";
  }
  if (activation === undefined || activation.roleId !== roleId) {
    return "The LLM judge did not activate the requested judge role.";
  }
  if (activation.provider !== judge.provider || activation.model !== judge.model) {
    return "The LLM judge reported an unexpected provider or model route.";
  }
  return undefined;
}

function judgeRequest(
  item: BenchmarkCase,
  result: BenchmarkWorkerResult,
  assertion: Extract<BenchmarkAssertion, { kind: "llm_judge" }>,
  options: BenchmarkGradingOptions,
): BenchmarkJudgeRequest {
  const judge = options.judge!;
  let inputTruncated = false;
  const prompts = [item.prompt, ...(item.turns ?? [])];
  const drivenCount = Math.max(1, result.turns.length);
  let taskTurns = prompts.slice(0, drivenCount);
  if (taskTurns.some((prompt) => prompt.length > 32_768)) {
    taskTurns = taskTurns.map((prompt) => prompt.slice(0, 32_768));
    inputTruncated = true;
  }
  let output = selectDrivenOutput(assertion, result).output;
  if (selectedOutputTruncated(assertion, result)) inputTruncated = true;
  if (output.length > MAX_JUDGE_OUTPUT) {
    output = output.slice(0, MAX_JUDGE_OUTPUT);
    inputTruncated = true;
  }
  let workspaceSummary: string | undefined;
  if (assertion.includeWorkspace && options.workspaceSummary !== undefined) {
    const budget = item.judgeEvidence?.summaryMaxChars ?? MAX_JUDGE_WORKSPACE_SUMMARY;
    workspaceSummary = options.workspaceSummary;
    if (workspaceSummary.length > budget) {
      workspaceSummary = workspaceSummary.slice(0, budget);
      inputTruncated = true;
    }
    if (options.workspaceSummaryEvidence?.truncated === true) inputTruncated = true;
  }
  let observations = result.observations;
  const traceSummary = result.observations === undefined ? undefined : buildBenchmarkTraceSummary(result.observations);
  if (traceSummary !== undefined && isTraceSummaryTruncated(traceSummary)) inputTruncated = true;
  const traceEvidence = result.observations === undefined ? undefined : buildBenchmarkTraceEvidence(result.observations);
  if (traceEvidence !== undefined && isTraceEvidenceTruncated(traceEvidence)) inputTruncated = true;
  if (observations !== undefined && JSON.stringify(observations).length > MAX_JUDGE_OBSERVATIONS) {
    observations = undefined;
    inputTruncated = true;
  }
  const roleId = assertion.role ?? judge.role;
  const presetId = assertion.preset ?? judge.preset;
  const preset = presetId === undefined ? undefined : judge.presets?.find((candidate) => candidate.id === presetId);
  const target: BenchmarkTargetIdentity | undefined = options.targetRole === undefined
    ? undefined
    : {
      roleId: options.targetRole.roleId,
      ...(options.targetRole.displayName ? { displayName: options.targetRole.displayName } : {}),
      roleDigest: options.targetRole.roleDigest,
      ...(options.targetPreset !== undefined
        ? { preset: { id: options.targetPreset.id, source: options.targetPreset.source, digest: options.targetPreset.digest } }
        : {}),
    };
  return {
    protocolVersion: 1,
    workspace: "",
    ...(options.judgeModuleRoot ? { moduleRoot: options.judgeModuleRoot } : {}),
    provider: judge.provider,
    model: judge.model,
    plugins: judge.plugins,
    env: judge.env,
    timeoutMs: judge.timeoutMs,
    rubric: assertion.rubric,
    taskTurns,
    output,
    ...(workspaceSummary !== undefined ? { workspaceSummary } : {}),
    ...(observations !== undefined ? { observations } : {}),
    ...(traceSummary !== undefined ? { traceSummary } : {}),
    ...(traceEvidence !== undefined ? { traceEvidence } : {}),
    ...(target !== undefined ? { target } : {}),
    inputTruncated,
    ...(roleId !== undefined ? { roleId } : {}),
    ...(roleId !== undefined && options.judgeRolesDirectory !== undefined ? { rolesDirectory: options.judgeRolesDirectory } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(preset !== undefined && options.judgePresetsDirectory !== undefined
      ? { presetsDirectory: options.judgePresetsDirectory }
      : {}),
  };
}

function requireWorkspace(options: BenchmarkGradingOptions): BenchmarkFileSnapshot | undefined {
  return options.workspace;
}

/**
 * Unified grading pipeline: deterministic assertions first (declared order),
 * then judge assertions only when every deterministic assertion passed.
 */
export async function gradeBenchmarkTrial(
  item: BenchmarkCase,
  result: BenchmarkWorkerResult,
  options: BenchmarkGradingOptions = {},
): Promise<BenchmarkGrade> {
  if (result.status === "task_timeout" || result.status === "task_failure") {
    return { verdict: "fail", assertions: [] };
  }
  if (result.status !== "completed" || !result.terminationConfirmed) {
    return { verdict: "unscored", assertions: [] };
  }
  const targetPresetProblem = verifyWorkerPreset(result.presetActivation, options.targetPreset);
  if (targetPresetProblem !== undefined) {
    return { verdict: "unscored", assertions: [], error: targetPresetProblem };
  }
  const assertions: BenchmarkAssertionEvidence[] = [];
  const judgeAssertions = item.assertions.filter(
    (assertion): assertion is Extract<BenchmarkAssertion, { kind: "llm_judge" }> => assertion.kind === "llm_judge",
  );
  let error: string | undefined;
  let deterministicFailure = false;
  let terminationConfirmed = true;

  const markJudgeSkipped = (): void => {
    for (const _assertion of judgeAssertions) {
      assertions.push({ kind: "llm_judge", passed: false, skipped: true, detail: "Skipped because deterministic grading did not pass." });
    }
  };
  const markRemainingJudgeSkipped = (from: number, detail: string): void => {
    for (let rest = from; rest < judgeAssertions.length; rest++) {
      assertions.push({ kind: "llm_judge", passed: false, skipped: true, detail });
    }
  };

  for (const assertion of item.assertions) {
    if (assertion.kind === "llm_judge") continue;
    if (options.signal?.aborted) {
      error = "The benchmark grader was cancelled.";
      break;
    }
    if (assertion.kind === "equals" || assertion.kind === "contains" || assertion.kind === "regex" || assertion.kind === "json_schema") {
      const evidence = textAssertion(assertion, result);
      assertions.push(evidence);
      if (!evidence.passed) { deterministicFailure = true; break; }
      continue;
    }
    if (assertion.kind === "observed") {
      if (!result.observations) {
        error = "Observation evidence is unavailable for this trial.";
        break;
      }
      const evaluation = evaluateObservedAssertion(assertion, result.observations);
      assertions.push({
        kind: "observed",
        passed: evaluation.passed,
        observed: { selector: assertion.selector, actual: evaluation.actual, truncated: evaluation.truncated },
        ...(evaluation.passed ? {} : { detail: evaluation.detail }),
      });
      if (!evaluation.passed) { deterministicFailure = true; break; }
      continue;
    }
    if (assertion.kind === "file_exists" || assertion.kind === "file_equals" || assertion.kind === "file_contains") {
      const workspace = requireWorkspace(options);
      if (!workspace) {
        error = "Workspace evidence is unavailable for this trial.";
        break;
      }
      const files = new Map(workspace.files.map((file) => [file.path, file]));
      const evidence = fileAssertion(assertion, files);
      assertions.push(evidence);
      if (!evidence.passed) { deterministicFailure = true; break; }
      continue;
    }
    if (assertion.kind !== "command") {
      error = "Unsupported assertion kind.";
      break;
    }
    const workspace = requireWorkspace(options);
    if (!workspace) {
      error = "Workspace evidence is unavailable for this trial.";
      break;
    }
    const outcome = await runBenchmarkCommand(assertion, { workspace, ...(options.checks ? { checks: options.checks } : {}), ...(options.signal ? { signal: options.signal } : {}) });
    assertions.push(outcome.assertion);
    if (!outcome.terminationConfirmed) {
      terminationConfirmed = false;
      error = outcome.error ?? "The benchmark grader did not confirm termination.";
      break;
    }
    if (outcome.error) {
      error = outcome.error;
      break;
    }
    if (!outcome.assertion.passed) { deterministicFailure = true; break; }
  }

  if (error || deterministicFailure) {
    markJudgeSkipped();
    return {
      verdict: error ? "unscored" : "fail",
      assertions,
      ...(error ? { error } : {}),
      ...(terminationConfirmed ? {} : { terminationConfirmed: false }),
    };
  }

  // Turn selection is deterministic. Reject a selector the episode never
  // produced before spawning any judge child: an empty output must never be
  // scored, and the judge is not called for a turn that does not exist.
  const missingTurnIndex = judgeAssertions.findIndex(
    (assertion) => !selectDrivenOutput(assertion, result).found,
  );
  if (missingTurnIndex >= 0) {
    for (const [index, _assertion] of judgeAssertions.entries()) {
      assertions.push(index === missingTurnIndex
        ? { kind: "llm_judge", passed: false, detail: "The episode did not produce the selected turn." }
        : { kind: "llm_judge", passed: false, skipped: true, detail: "Skipped because a deterministic turn selection failed." });
    }
    return { verdict: "fail", assertions, ...(terminationConfirmed ? {} : { terminationConfirmed: false }) };
  }

  for (const [index, assertion] of judgeAssertions.entries()) {
    const judge = options.judge;
    if (!judge) {
      error = "LLM judge assertions require an effective judge configuration.";
      markRemainingJudgeSkipped(index, "Skipped because no effective judge configuration exists.");
      break;
    }
    if (options.signal?.aborted) {
      error = "The benchmark grader was cancelled.";
      markRemainingJudgeSkipped(index, "Skipped because the benchmark grader was cancelled.");
      break;
    }
    const presetId = assertion.preset ?? judge.preset;
    let judgePreset: BenchmarkPresetRef | undefined;
    if (presetId !== undefined) {
      judgePreset = judge.presets?.find((candidate) => candidate.id === presetId);
      if (!judgePreset) {
        error = `The judge preset "${presetId}" is not configured for this suite.`;
        markRemainingJudgeSkipped(index, "Skipped because the judge preset is not configured.");
        break;
      }
      // A canned transport stays hermetic; only the default transport needs a
      // materialized directory.
      if (options.judgePresetsDirectory === undefined && options.judgeTransport === undefined) {
        error = "Judge presets are not materialized for this trial.";
        markRemainingJudgeSkipped(index, "Skipped because judge presets are not materialized.");
        break;
      }
    }
    const roleId = assertion.role ?? judge.role;
    let role: BenchmarkJudgeRole | undefined;
    if (roleId !== undefined) {
      role = judge.roles.find((candidate) => candidate.id === roleId);
      if (!role) {
        error = `The judge role "${roleId}" is not configured for this suite.`;
        markRemainingJudgeSkipped(index, "Skipped because the judge role is not configured.");
        break;
      }
      // D14: a canned transport stays hermetic; only the default transport
      // needs a materialized directory.
      if (options.judgeRolesDirectory === undefined && options.judgeTransport === undefined) {
        error = "Judge roles are not materialized for this trial.";
        markRemainingJudgeSkipped(index, "Skipped because judge roles are not materialized.");
        break;
      }
    }
    // Turn selection is deterministic: a selector the episode never produced
    // fails the assertion and must never spawn a judge with an empty output.
    if (!selectDrivenOutput(assertion, result).found) {
      assertions.push({ kind: "llm_judge", passed: false, detail: "The episode did not produce the selected turn." });
      markRemainingJudgeSkipped(index + 1, "Skipped after an earlier assertion failure.");
      return { verdict: "fail", assertions, ...(terminationConfirmed ? {} : { terminationConfirmed: false }) };
    }
    let response: BenchmarkJudgeResponse;
    const request = judgeRequest(item, result, assertion, options);
    try {
      const transport = options.judgeTransport ?? runBenchmarkJudgeTransport;
      response = await transport(request, { signal: options.signal });
    } catch (caught) {
      error = caught instanceof BenchmarkJudgeTransportError
        ? caught.diagnostic
        : "The LLM judge request failed.";
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge was unavailable.");
      break;
    }
    if (!response.terminationConfirmed) {
      terminationConfirmed = false;
      error = "The LLM judge did not confirm termination.";
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge was unavailable.");
      break;
    }
    if (response.status === "timeout") {
      error = "The LLM judge timed out.";
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge was unavailable.");
      break;
    }
    if (response.status === "invalid" || response.status === "infra_error") {
      error = response.diagnostic ?? "The LLM judge failed before producing a verdict.";
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge was unavailable.");
      break;
    }
    const verdict = response.verdict;
    if (!verdict) {
      error = "The LLM judge response did not contain a verdict.";
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge was unavailable.");
      break;
    }
    const activationProblem = verifyJudgeActivation(response.activation, roleId, judge);
    if (activationProblem) {
      error = activationProblem;
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge activation could not be verified.");
      break;
    }
    const presetProblem = verifyJudgePreset(response.presetActivation, judgePreset);
    if (presetProblem) {
      error = presetProblem;
      markRemainingJudgeSkipped(index, "Skipped because the LLM judge preset could not be verified.");
      break;
    }
    const passed = verdict.verdict === "pass" && verdict.score >= assertion.minScore;
    const evidence = judgeEvidence(
      response,
      role?.digest,
      request.target,
      assertion.includeWorkspace && request.workspaceSummary !== undefined
        ? options.workspaceSummaryEvidence
        : undefined,
    );
    assertions.push({
      kind: "llm_judge",
      passed,
      ...(evidence ? { judge: { ...evidence, inputTruncated: request.inputTruncated } } : {}),
      ...(passed ? {} : { detail: "The LLM judge did not pass the rubric." }),
    });
    if (!passed) {
      markRemainingJudgeSkipped(index + 1, "Skipped after an earlier judge failure.");
      return { verdict: "fail", assertions, ...(terminationConfirmed ? {} : { terminationConfirmed: false }) };
    }
  }

  if (error) {
    return { verdict: "unscored", assertions, error, ...(terminationConfirmed ? {} : { terminationConfirmed: false }) };
  }
  const passed = assertions.every((assertion) => assertion.passed) && assertions.every((assertion) => !assertion.skipped);
  return { verdict: passed ? "pass" : "fail", assertions, ...(terminationConfirmed ? {} : { terminationConfirmed: false }) };
}

/** Synchronous text-only grading retained for no-workspace unit callers. */
export function gradeBenchmarkResult(item: BenchmarkCase, result: BenchmarkWorkerResult): BenchmarkGrade {
  if (result.status === "task_timeout" || result.status === "task_failure") return { verdict: "fail", assertions: [] };
  if (result.status !== "completed" || !result.terminationConfirmed) return { verdict: "unscored", assertions: [] };
  const assertions: BenchmarkAssertionEvidence[] = [];
  for (const assertion of item.assertions) {
    if (assertion.kind !== "equals" && assertion.kind !== "contains" && assertion.kind !== "regex" && assertion.kind !== "json_schema") {
      return { verdict: "unscored", assertions, error: "Workspace and judge assertions require the full grading pipeline." };
    }
    assertions.push(textAssertion(assertion, result));
  }
  return {
    verdict: assertions.length > 0 && assertions.every((assertion) => assertion.passed) ? "pass" : "fail",
    assertions,
  };
}

/** Workspace wrapper retained for callers that already captured artifacts. */
export async function gradeBenchmarkWorkspace(
  item: BenchmarkCase,
  result: BenchmarkWorkerResult,
  input: { workspace: BenchmarkFileSnapshot; checks?: BenchmarkFileSnapshot; signal?: AbortSignal; judge?: BenchmarkJudgeConfig; judgeModuleRoot?: string },
): Promise<BenchmarkGrade> {
  return gradeBenchmarkTrial(item, result, input);
}
