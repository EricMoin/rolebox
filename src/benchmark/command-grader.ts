import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BenchmarkAssertion, BenchmarkFileSnapshot, BenchmarkGrade } from "./types.ts";
import { materializeBenchmarkFiles } from "./workspace.ts";
import { removeBenchmarkTree } from "./cleanup.ts";
import { TERMINATION_CONFIRMATION_MS, createIsolatedEnvironment, processGroupExists, stopProcessGroup } from "./process-control.ts";

type CommandAssertion = Extract<BenchmarkAssertion, { kind: "command" }>;
type CommandEvidence = NonNullable<BenchmarkGrade["assertions"][number]["command"]>;

export interface BenchmarkCommandInput {
  workspace: BenchmarkFileSnapshot;
  checks?: BenchmarkFileSnapshot;
  signal?: AbortSignal;
}

export interface BenchmarkCommandGrade {
  assertion: BenchmarkGrade["assertions"][number];
  terminationConfirmed: boolean;
  error?: string;
}

const outputLimit = 16_384;

async function waitForClose(closed: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), TERMINATION_CONFIRMATION_MS); }),
    ]);
  } finally { clearTimeout(timer); }
}

type CommandOutcome = { code: number | null; failed: boolean };

function createCommandEvidence(): CommandEvidence {
  return { status: "error", exitCode: null, stdout: "", stderr: "", durationMs: 0,
    terminationConfirmed: true, truncated: false };
}

function commandPreflight(
  assertion: CommandAssertion,
  input: BenchmarkCommandInput,
): { error: string; cancelled?: true } | undefined {
  if (input.signal?.aborted) {
    return { cancelled: true, error: "The benchmark grader was cancelled before startup." };
  }
  if (process.platform === "win32") {
    return { error: "Benchmark command process-tree termination is not supported on Windows." };
  }
  if (!Number.isSafeInteger(assertion.timeoutMs) || assertion.timeoutMs <= 0 || assertion.timeoutMs > 2_147_483_647 ||
    !Number.isSafeInteger(assertion.expectedExitCode) || assertion.expectedExitCode < 0 || assertion.expectedExitCode > 255 ||
    !Array.isArray(assertion.argv) || assertion.argv.length === 0 || !assertion.argv[0] ||
    assertion.argv.some(value => typeof value !== "string" || value.includes("\0"))) {
    return { error: "The benchmark command assertion is invalid." };
  }
  if (!input.checks && assertion.argv.some(value => value.includes("{checks}"))) {
    return { error: "The benchmark command requires a checks snapshot." };
  }
  return undefined;
}

function createUnconfirmedSignal(): {
  promise: Promise<CommandOutcome>;
  report: () => void;
} {
  let report = () => {};
  const promise = new Promise<CommandOutcome>(resolve => {
    report = () => resolve({ code: null, failed: true });
  });
  return { promise, report: () => report() };
}

function observeCommandProcess(child: ChildProcess): { exit: Promise<CommandOutcome>; closed: Promise<void> } {
  const exit = new Promise<CommandOutcome>(resolve => {
    child.once("error", () => resolve({ code: null, failed: true }));
    child.once("exit", code => resolve({ code, failed: false }));
  });
  const closed = new Promise<void>(resolve => { child.once("close", () => resolve()); });
  return { exit, closed };
}

function captureCommandOutput(
  child: ChildProcess,
  evidence: CommandEvidence,
  onReadError: () => void,
): void {
  for (const key of ["stdout", "stderr"] as const) {
    child[key]!.setEncoding("utf8");
    child[key]!.on("data", (chunk: string) => {
      const available = outputLimit - evidence[key].length;
      if (chunk.length > available) evidence.truncated = true;
      if (available > 0) evidence[key] += chunk.slice(0, available);
    });
    child[key]!.on("error", onReadError);
  }
}

function settleCommandStatus(
  evidence: CommandEvidence,
  flags: {
    outcome: CommandOutcome;
    cancelled: boolean;
    expired: boolean;
    lingering: boolean;
    hadOutputError: boolean;
  },
): string | undefined {
  if (!evidence.terminationConfirmed) {
    return "The benchmark command did not confirm process-tree termination.";
  }
  if (flags.cancelled) {
    evidence.status = "cancelled";
    return "The benchmark grader was cancelled.";
  }
  if (flags.expired) {
    evidence.status = "timeout";
    return undefined;
  }
  if (flags.outcome.failed || flags.outcome.code === null) {
    return "The benchmark command could not start or exited without an exit code.";
  }
  if (flags.lingering) {
    return "The benchmark command exited with descendant processes still running.";
  }
  if (!flags.hadOutputError) evidence.status = "completed";
  return undefined;
}

function finalizeCommandStatus(
  evidence: CommandEvidence,
  cancelled: boolean,
  error: string | undefined,
): string | undefined {
  if (cancelled) {
    evidence.status = "cancelled";
    return evidence.terminationConfirmed
      ? "The benchmark grader was cancelled."
      : "The benchmark grader was cancelled without confirmed process-tree termination.";
  }
  if (error) evidence.status = "error";
  return error;
}

async function cleanupCommandDirectory(
  root: string | undefined,
  evidence: CommandEvidence,
): Promise<string | undefined> {
  if (!root || !evidence.terminationConfirmed) return undefined;
  try {
    await removeBenchmarkTree(root);
    return undefined;
  } catch {
    return "The benchmark grader directory could not be removed.";
  }
}

export async function runBenchmarkCommand(assertion: CommandAssertion,
  input: BenchmarkCommandInput): Promise<BenchmarkCommandGrade> {
  const started = Date.now();
  const evidence = createCommandEvidence();
  let error: string | undefined;
  const finish = (): BenchmarkCommandGrade => ({
    assertion: { kind: "command", passed: evidence.status === "completed" && evidence.exitCode === assertion.expectedExitCode,
      command: { ...evidence, durationMs: Date.now() - started } },
    terminationConfirmed: evidence.terminationConfirmed,
    ...(error ? { error } : {}),
  });

  const preflight = commandPreflight(assertion, input);
  if (preflight) {
    if (preflight.cancelled) evidence.status = "cancelled";
    error = preflight.error;
    return finish();
  }

  let root: string | undefined;
  let child: ChildProcess | undefined;
  let stopped: Promise<boolean> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let cancelled = false;
  let expired = false;
  const unconfirmed = createUnconfirmedSignal();
  const stop = (): Promise<boolean> => {
    if (child?.pid) stopped ??= stopProcessGroup(child.pid).then(confirmed => {
      if (!confirmed) unconfirmed.report();
      return confirmed;
    });
    return stopped ?? Promise.resolve(true);
  };
  const abort = (): void => { cancelled = true; void stop(); };
  input.signal?.addEventListener("abort", abort, { once: true });
  if (input.signal?.aborted) abort();
  try {
    root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-grader-"));
    await chmod(root, 0o700);
    const workspace = join(root, "workspace");
    const checks = join(root, "checks");
    await materializeBenchmarkFiles(input.workspace, workspace);
    if (input.checks) await materializeBenchmarkFiles(input.checks, checks);
    const env = await createIsolatedEnvironment(root);
    if (!cancelled) {
      const argv = assertion.argv.map(value => value.replaceAll("{workspace}", workspace).replaceAll("{checks}", checks));
      child = spawn(argv[0]!, argv.slice(1), { cwd: workspace, env, detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"] });
      const process_ = observeCommandProcess(child);
      captureCommandOutput(child, evidence, () => { error = "The benchmark command output could not be read."; });
      if (cancelled || input.signal?.aborted) abort();
      deadline = setTimeout(() => { expired = true; void stop(); }, assertion.timeoutMs);
      const outcome = await Promise.race([process_.exit, unconfirmed.promise]);
      clearTimeout(deadline);
      evidence.exitCode = outcome.code;
      const lingering = child.pid !== undefined && processGroupExists(child.pid);
      if (lingering) await stop();
      evidence.terminationConfirmed = stopped ? await stopped : true;
      if (evidence.terminationConfirmed && !await waitForClose(process_.closed)) evidence.terminationConfirmed = false;
      const outcomeError = settleCommandStatus(evidence, {
        outcome,
        cancelled,
        expired,
        lingering,
        hadOutputError: error !== undefined,
      });
      if (outcomeError) error = outcomeError;
    }
  } catch {
    evidence.terminationConfirmed = await stop();
    error = "The benchmark command could not complete its process lifecycle.";
  } finally {
    clearTimeout(deadline);
    if (stopped) evidence.terminationConfirmed &&= await stopped;
    input.signal?.removeEventListener("abort", abort);
    const cleanupError = await cleanupCommandDirectory(root, evidence);
    if (cleanupError) error = cleanupError;
    if (!evidence.terminationConfirmed) {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      child?.unref();
    }
  }
  error = finalizeCommandStatus(evidence, cancelled, error);
  return finish();
}
