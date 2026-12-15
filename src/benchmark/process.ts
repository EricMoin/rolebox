import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import { chmod, mkdtemp, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BENCHMARK_PRESET_ID_PATTERN } from "./preset.ts";
import type {
  BenchmarkProgressSnapshot,
  BenchmarkTurnOutput,
  BenchmarkUsage,
  BenchmarkWorkerRequest,
  BenchmarkWorkerResult,
} from "./types.ts";
import { parseWorkerResult } from "./process-result.ts";
import { removeBenchmarkTree } from "./cleanup.ts";
import {
  TERMINATION_GRACE_MS,
  createIsolatedEnvironment,
  environmentValueForms,
  isOverriddenEnvironment,
  stopProcessGroup,
  waitForProcessGroupExit,
} from "./process-control.ts";
import {
  isStalled,
  observedProgressEvidence,
  readProgressSnapshot,
  redactProgressSnapshot,
} from "./progress.ts";
import { unknownUsage, zeroUsage } from "./usage.ts";

const startupAllowanceMs = 10_000;
const maximumResultBytes = 16 * 1024 * 1024;
const defaultProgressPollMs = 250;
const defaultStallTimeoutMs = 60_000;

/**
 * Preflight the per-trial interaction request.
 *
 * The parent validated the suite, so this only prevents a worker from booting a
 * host with a half-described answer channel (which the responder factory would
 * reject anyway). A script needs its effective script; a simulator needs its
 * block and every id paired with its materialized absolute directory.
 */
function interactionRequestProblem(request: BenchmarkWorkerRequest): string | undefined {
  const interaction = request.interaction;
  if (interaction === undefined) return undefined;
  if (interaction.responder === "script") {
    if (interaction.script === undefined) return "The interaction request is missing its effective script.";
    if (interaction.simulator !== undefined) return "A script interaction request must not carry a simulator configuration.";
    if (interaction.simulatorRolesDirectory !== undefined || interaction.simulatorPresetsDirectory !== undefined) {
      return "A script interaction request must not carry simulator directories.";
    }
    return undefined;
  }
  if (interaction.responder !== "simulator") return "The interaction responder is invalid.";
  const simulator = interaction.simulator;
  if (simulator === undefined) return "The simulator interaction request is missing its simulator configuration.";
  if (interaction.script !== undefined) return "A simulator interaction request must not carry a script.";
  if ((simulator.roleId === undefined) !== (interaction.simulatorRolesDirectory === undefined)) {
    return "The simulator role id must be paired with a materialized simulator-roles directory.";
  }
  if (interaction.simulatorRolesDirectory !== undefined && !isAbsolute(interaction.simulatorRolesDirectory)) {
    return "The simulator roles directory must be an absolute path.";
  }
  if ((simulator.preset === undefined) !== (interaction.simulatorPresetsDirectory === undefined)) {
    return "The simulator preset must be paired with a materialized presets directory.";
  }
  if (interaction.simulatorPresetsDirectory !== undefined && !isAbsolute(interaction.simulatorPresetsDirectory)) {
    return "The simulator presets directory must be an absolute path.";
  }
  return undefined;
}

export interface BenchmarkWorkerOptions {
  signal?: AbortSignal;
  workerPath?: string;
  /** Progress poll interval in ms (test seam; default 250, valid 1..5000). */
  progressPollMs?: number;
  /** Observational stall threshold in ms (default 60_000; runner passes the effective suite value). */
  stallTimeoutMs?: number;
  /** Clock seam for stall checks and progress elapsed time. */
  now?: () => number;
  /** Live progress callback; called for every accepted snapshot and once per stall transition. */
  onProgress?: (update: { snapshot?: BenchmarkProgressSnapshot; stalled: boolean }) => void;
}

function failure(
  status: BenchmarkWorkerResult["status"],
  diagnostic: string,
  started: number,
  terminationConfirmed = true,
  usage: BenchmarkUsage = unknownUsage(),
): BenchmarkWorkerResult {
  return { protocolVersion: 2, status, output: "", turns: [], stopReason: "not_started", diagnostic,
    usage,
    durationMs: Date.now() - started, terminationConfirmed };
}

const redactionDiagnostic =
  "The worker exposed an explicitly allowed environment value; sensitive content was redacted.";
const maximumTurnOutput = 1_048_576;
const maximumTotalTurns = 7 * 1_048_576;
const maximumOutput = 4_194_304;

function redactText(text: string, values: readonly string[]): string {
  let redacted = text;
  for (const value of values) {
    for (const form of environmentValueForms(value)) redacted = redacted.replaceAll(form, "[redacted]");
  }
  return redacted;
}

function leakedValues(result: BenchmarkWorkerResult, values: readonly string[]): string[] {
  const serialized = JSON.stringify(result);
  return values.filter(value => environmentValueForms(value).some(form => serialized.includes(form)));
}

/**
 * Last line of defense for allowed host env values. A leak invalidates the
 * trial and every retained text field is redacted (or dropped when redaction
 * cannot keep the result inside its protocol bounds), so no allowed value ever
 * reaches a saved record.
 */
function redactEnvironmentValues(result: BenchmarkWorkerResult, values: readonly string[]): BenchmarkWorkerResult {
  const leaked = leakedValues(result, values);
  if (leaked.length === 0) return result;
  const turns = result.turns.map(turn => {
    const output = redactText(turn.output, leaked);
    return { index: turn.index, output, chars: output.length, truncated: turn.truncated };
  });
  const runtime = result.runtime === undefined ? undefined : {
    dshVersion: redactText(result.runtime.dshVersion, leaked),
    roleboxVersion: redactText(result.runtime.roleboxVersion, leaked),
  };
  const output = turns.at(-1)?.output ?? "";
  const retained = output.length <= maximumOutput
    && turns.every(turn => turn.output.length <= maximumTurnOutput)
    && turns.reduce((total, turn) => total + turn.output.length, 0) <= maximumTotalTurns;
  return { protocolVersion: 2, status: "invalid",
    output: retained ? output : "",
    turns: retained ? turns : [],
    // An incomplete episode that started a turn must record a turn failure;
    // otherwise the saved record would reject the redacted result.
    stopReason: retained && turns.length > 0 ? "turn_failed" : "not_started",
    ...(retained && runtime ? { runtime } : {}),
    usage: result.usage, durationMs: result.durationMs, terminationConfirmed: result.terminationConfirmed,
    diagnostic: redactionDiagnostic };
}

async function readResult(path: string, request: BenchmarkWorkerRequest): Promise<BenchmarkWorkerResult | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > maximumResultBytes) return;
    const buffer = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > stat.size) return;
    return parseWorkerResult(JSON.parse(buffer.subarray(0, length).toString("utf8")), request);
  } finally { await file.close(); }
}

type WorkerOutcome = { code: number | null; failed: boolean };

function workerPreflight(
  request: BenchmarkWorkerRequest,
  options: BenchmarkWorkerOptions,
  started: number,
): BenchmarkWorkerResult | undefined {
  if (options.signal?.aborted) {
    return failure("cancelled", "The benchmark trial was cancelled before startup.", started, true, zeroUsage());
  }
  if (process.platform === "win32") {
    return failure("invalid", "Benchmark process-tree termination is not supported on Windows.", started, true, zeroUsage());
  }
  if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs <= 0 || request.timeoutMs > 2_147_483_647 - startupAllowanceMs) {
    return failure("invalid", "The benchmark execution deadline is invalid.", started, true, zeroUsage());
  }
  if ((request.preset === undefined) !== (request.presetsDirectory === undefined)) {
    return failure("invalid", "The target preset request must pair a preset reference with a presets directory.", started, true, zeroUsage());
  }
  if (request.preset !== undefined
    && (!BENCHMARK_PRESET_ID_PATTERN.test(request.preset.id)
      || !/^[a-f0-9]{64}$/.test(request.preset.digest)
      || (request.preset.source !== "suite" && request.preset.source !== "installed"))) {
    return failure("invalid", "The target preset reference is invalid.", started, true, zeroUsage());
  }
  if (request.presetsDirectory !== undefined && !isAbsolute(request.presetsDirectory)) {
    return failure("invalid", "The target presets directory must be an absolute path.", started, true, zeroUsage());
  }
  const interactionProblem = interactionRequestProblem(request);
  if (interactionProblem !== undefined) {
    return failure("invalid", interactionProblem, started, true, zeroUsage());
  }
  return undefined;
}

function createUnconfirmedSignal(): {
  promise: Promise<WorkerOutcome>;
  report: () => void;
} {
  let report = () => {};
  const promise = new Promise<WorkerOutcome>(resolve => {
    report = () => resolve({ code: null, failed: true });
  });
  return { promise, report: () => report() };
}

function collectForwardedEnvironmentValues(
  request: BenchmarkWorkerRequest,
  env: NodeJS.ProcessEnv,
): string[] {
  return [...new Set(request.host.env.filter((name) => !isOverriddenEnvironment(name))
    .map(name => env[name]).filter((value): value is string => typeof value === "string" && value.length > 0))]
    .sort((left, right) => right.length - left.length);
}

function workerInvocationArgs(
  options: BenchmarkWorkerOptions,
  env: NodeJS.ProcessEnv,
  requestPath: string,
  resultPath: string,
  progressPath: string,
): string[] {
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const workerPath = options.workerPath ?? fileURLToPath(new URL(`./hosts/dsh-worker.${extension}`, import.meta.url));
  const runtimeArgs = workerPath.endsWith(".ts") ? ["--import", import.meta.resolve("tsx")] : [];
  if (runtimeArgs.length) env.TSX_DISABLE_CACHE = "1";
  return [...runtimeArgs, workerPath, requestPath, resultPath, progressPath];
}

function observeWorkerProcess(child: ChildProcess): Promise<WorkerOutcome> {
  return new Promise(resolve => {
    child.once("error", () => resolve({ code: null, failed: true }));
    child.once("exit", (code) => resolve({ code, failed: false }));
  });
}

/**
 * Synthesize the result of a worker that left no valid result.json, carrying
 * the last accepted bounded progress snapshot (partial turns/output/usage)
 * after confirmed termination.
 */
function synthesizeResult(
  status: "cancelled" | "infra_error",
  diagnostic: string,
  started: number,
  snapshot: BenchmarkProgressSnapshot | undefined,
  terminationConfirmed = true,
): BenchmarkWorkerResult {
  const turns: BenchmarkTurnOutput[] = [];
  let usage: BenchmarkUsage = unknownUsage();
  if (snapshot !== undefined) {
    for (const turn of snapshot.turns.outputs) {
      turns.push({ index: turn.index, output: turn.output, chars: turn.output.length, truncated: turn.truncated });
    }
    if (!snapshot.turns.truncated && snapshot.currentTurn !== undefined && turns.length < 20) {
      const turn = snapshot.currentTurn;
      turns.push({ index: turn.index, output: turn.output, chars: turn.output.length, truncated: turn.truncated });
    }
    usage = snapshot.usage;
  }
  return {
    protocolVersion: 2,
    status,
    output: turns.at(-1)?.output ?? "",
    turns,
    stopReason: turns.length > 0 ? "turn_failed" : "not_started",
    usage,
    durationMs: Date.now() - started,
    terminationConfirmed,
    diagnostic,
  };
}

async function evaluateWorkerOutcome(input: {
  request: BenchmarkWorkerRequest;
  resultPath: string;
  started: number;
  outcome: WorkerOutcome;
  expired: boolean;
  terminationConfirmed: boolean;
  lingering: boolean;
  snapshot: BenchmarkProgressSnapshot | undefined;
}): Promise<BenchmarkWorkerResult> {
  if (!input.terminationConfirmed) {
    return failure("infra_error", "The benchmark worker process group did not confirm termination.", input.started, false);
  }
  if (input.expired) {
    return synthesizeResult("infra_error",
      "The worker exceeded the outer deadline before completing initialization, execution and teardown.",
      input.started, input.snapshot);
  }
  if (input.outcome.failed || input.outcome.code !== 0) {
    // A worker that wrote an unconfirmed result before exiting non-zero must
    // reach the runner's unconfirmed-termination abort path instead of being
    // masked by a generic exit diagnostic.
    try {
      const parsed = await readResult(input.resultPath, input.request);
      if (parsed !== undefined && !parsed.terminationConfirmed) {
        return {
          ...parsed,
          status: "infra_error",
          diagnostic: "The benchmark worker did not confirm host teardown.",
        };
      }
    } catch { /* fall through to the exit diagnostic */ }
    return synthesizeResult("infra_error", "The benchmark worker exited unsuccessfully.", input.started, input.snapshot);
  }
  if (input.lingering) {
    return synthesizeResult("infra_error", "The benchmark worker exited with descendant processes still running.", input.started, input.snapshot);
  }
  try {
    let result = await readResult(input.resultPath, input.request) ??
      synthesizeResult("infra_error", "The benchmark worker result did not satisfy the protocol.", input.started, input.snapshot);
    if (!result.terminationConfirmed) {
      result = { ...result, status: "infra_error", diagnostic: "The benchmark worker did not confirm host teardown." };
    }
    return result;
  } catch {
    return synthesizeResult("infra_error", "The benchmark worker result is missing or unreadable.", input.started, input.snapshot);
  }
}

function cleanupControlDirectoryFailure(
  started: number,
  terminationConfirmed: boolean,
): BenchmarkWorkerResult {
  return failure("infra_error", "The benchmark control directory could not be removed.", started, terminationConfirmed);
}

export async function runBenchmarkWorker(request: BenchmarkWorkerRequest,
  options: BenchmarkWorkerOptions = {}): Promise<BenchmarkWorkerResult> {
  const clock = options.now ?? (() => Date.now());
  const started = clock();
  const preflight = workerPreflight(request, options, started);
  if (preflight) return preflight;

  let root: string | undefined;
  let child: ChildProcess | undefined;
  let exit: Promise<WorkerOutcome> | undefined;
  let stopped: Promise<boolean> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let expired = false;
  let terminationConfirmed = true;
  let forwardedValues: string[] = [];
  const unconfirmed = createUnconfirmedSignal();
  let result = failure("infra_error", "The benchmark worker could not be started.", started);
  const progressPollMsRaw = options.progressPollMs ?? defaultProgressPollMs;
  const progressPollMs = Number.isSafeInteger(progressPollMsRaw) && progressPollMsRaw >= 1 && progressPollMsRaw <= 5_000
    ? progressPollMsRaw : defaultProgressPollMs;
  const stallTimeoutMsRaw = options.stallTimeoutMs ?? defaultStallTimeoutMs;
  const stallTimeoutMs = Number.isFinite(stallTimeoutMsRaw) && stallTimeoutMsRaw > 0 ? Math.trunc(stallTimeoutMsRaw) : defaultStallTimeoutMs;
  let lastSnapshot: BenchmarkProgressSnapshot | undefined;
  let lastAcceptedSequence = 0;
  let lastAcceptedAt = started;
  let snapshotCount = 0;
  let stalled = false;
  let polling = false;
  let progressTimer: ReturnType<typeof setInterval> | undefined;
  const emitProgress = (update: { snapshot?: BenchmarkProgressSnapshot; stalled: boolean }): void => {
    try { options.onProgress?.(update); } catch { /* observer isolation */ }
  };
  const acceptLatestSnapshot = async (): Promise<void> => {
    if (root === undefined) return;
    const snapshot = await readProgressSnapshot(join(root, "progress.json"));
    if (snapshot === undefined || snapshot.sequence <= lastAcceptedSequence) return;
    lastAcceptedSequence = snapshot.sequence;
    lastSnapshot = redactProgressSnapshot(snapshot, forwardedValues);
    lastAcceptedAt = clock();
    snapshotCount += 1;
    emitProgress({ snapshot: lastSnapshot, stalled });
  };
  const poll = (): void => {
    if (polling || root === undefined) return;
    polling = true;
    void (async () => {
      try {
        await acceptLatestSnapshot();
        const stalledNow = isStalled({
          now: clock(),
          startedAt: started,
          lastAcceptedAt,
          ...(lastSnapshot !== undefined ? { lastSnapshot } : {}),
          stallTimeoutMs,
        });
        if (stalledNow && !stalled) {
          stalled = true;
          emitProgress({ ...(lastSnapshot !== undefined ? { snapshot: lastSnapshot } : {}), stalled: true });
        }
      } finally {
        polling = false;
      }
    })();
  };
  const stop = (): Promise<boolean> => {
    if (child?.pid) stopped ??= stopProcessGroup(child.pid).then(confirmed => {
      if (!confirmed) unconfirmed.report();
      return confirmed;
    });
    return stopped ?? Promise.resolve(true);
  };
  const abort = (): void => { cancelled = true; void stop(); };
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-worker-"));
    await chmod(root, 0o700);
    const requestPath = join(root, "request.json");
    const resultPath = join(root, "result.json");
    const progressPath = join(root, "progress.json");
    const env = await createIsolatedEnvironment(root, request.host.env);
    forwardedValues = collectForwardedEnvironmentValues(request, env);
    await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
    if (!cancelled) {
      const argv = workerInvocationArgs(options, env, requestPath, resultPath, progressPath);
      child = spawn(process.execPath, argv, {
        cwd: request.workspace, env, detached: true, stdio: "ignore", shell: false,
      });
      progressTimer = setInterval(poll, progressPollMs);
      progressTimer.unref?.();
      exit = observeWorkerProcess(child);
      if (cancelled || options.signal?.aborted) abort();
      deadline = setTimeout(() => { expired = true; void stop(); }, request.timeoutMs + startupAllowanceMs);
      const outcome = await Promise.race([exit, unconfirmed.promise]);
      clearTimeout(deadline);
      if (progressTimer !== undefined) { clearInterval(progressTimer); progressTimer = undefined; }
      // Loader helpers may need a scheduling turn to exit after their worker.
      const lingering = child.pid !== undefined && !await waitForProcessGroupExit(child.pid, TERMINATION_GRACE_MS);
      if (lingering) await stop();
      terminationConfirmed = stopped ? await stopped : true;
      await acceptLatestSnapshot();
      result = await evaluateWorkerOutcome({
        request, resultPath, started, outcome, expired, terminationConfirmed, lingering,
        snapshot: lastSnapshot,
      });
    }
  } catch {
    terminationConfirmed = await stop();
    if (exit && terminationConfirmed) await exit;
    result = failure("infra_error", "The benchmark worker could not complete its process lifecycle.", started, terminationConfirmed);
  } finally {
    clearTimeout(deadline);
    if (progressTimer !== undefined) { clearInterval(progressTimer); progressTimer = undefined; }
    if (stopped) terminationConfirmed = await stopped;
    if (root && terminationConfirmed) {
      try { await removeBenchmarkTree(root); }
      catch { result = cleanupControlDirectoryFailure(started, terminationConfirmed); }
    }
    options.signal?.removeEventListener("abort", abort);
  }
  if (cancelled) {
    result = terminationConfirmed
      ? synthesizeResult("cancelled", "The benchmark trial was cancelled.", started, lastSnapshot)
      : failure("cancelled", "The benchmark trial was cancelled.", started, false);
  }
  // Only a confirmed worker outcome carries progress evidence; an unconfirmed
  // process group is never trusted with a snapshot merge or progress summary.
  if (result.terminationConfirmed) {
    const evidence = observedProgressEvidence({
      snapshots: snapshotCount,
      ...(lastSnapshot !== undefined ? { lastSnapshot } : {}),
      stalled,
      stallTimeoutMs,
    });
    if (evidence !== undefined) result = { ...result, progress: evidence };
  }
  return redactEnvironmentValues(result, forwardedValues);
}
