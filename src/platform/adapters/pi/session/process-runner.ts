import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { Logger, ILogObj } from "../../../../logger.ts";
import type { SpawnCommand } from "../../../system/spawn-command.ts";
import {
  isPiJsonEvent,
  type PiJsonEvent,
  type ProcessRecord,
} from "./process-session-types.ts";
import {
  MAX_RETAINED_SIDECARS,
  appendEvent,
  pruneSidecars,
} from "./sidecar-persister.ts";
import {
  cancelChildProcessTermination,
  isChildProcessAlive,
  terminateChildProcess,
  DEFAULT_SIGKILL_GRACE_MS,
} from "./child-process-control.ts";
import { cleanupTempDir, extractLastAssistantText } from "./process-session-helpers.ts";

/** Default timeout for one child Pi process (10 minutes). */
export const DEFAULT_PI_PROCESS_TIMEOUT_MS = 600_000;
/** Upper bound on retained stderr per child run. */
export const MAX_PI_STDERR_CHARS = 64 * 1024;
/** Upper bound on one unterminated stdout line before it is discarded. */
export const MAX_PI_STDOUT_LINE_CHARS = 8 * 1024 * 1024;

export type PiProcessFailureReason =
  | "nonzero-exit"
  | "signal"
  | "timeout"
  | "aborted"
  | "missing-exit-status";

/** Structured failure for a child that did not end successfully. */
export class PiProcessFailureError extends Error {
  readonly reason: PiProcessFailureReason;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;

  constructor(
    reason: PiProcessFailureReason,
    message: string,
    details: { exitCode?: number | null; signal?: NodeJS.Signals | null } = {},
  ) {
    super(message);
    this.name = "PiProcessFailureError";
    this.reason = reason;
    this.exitCode = details.exitCode ?? null;
    this.signal = details.signal ?? null;
  }
}

export interface LaunchPiProcessInput {
  readonly id: string;
  readonly record: ProcessRecord;
  /** Run generation owned by this launch (see ProcessRecord.runId). */
  readonly runId: number;
  readonly command: SpawnCommand;
  readonly env: NodeJS.ProcessEnv;
  readonly tmpDir: string;
  readonly log: Logger<ILogObj>;
  /** Per-run timeout before graceful termination starts. */
  readonly timeoutMs?: number;
  /** Grace period between SIGTERM and the SIGKILL backstop. */
  readonly sigkillGraceMs?: number;
  /** Read the adapter's current bridge; finalizers consult it when they run. */
  eventBridgeOf(): IEventBridge | undefined;
  /** Handle one parsed stdout event (the session adapter's transcript reducer). */
  onEvent(event: PiJsonEvent): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyExitFailure(
  timedOut: PiProcessFailureError | null,
  code: number | null,
  signal: NodeJS.Signals | null,
  abortRequested: boolean,
): PiProcessFailureError | null {
  if (timedOut) return timedOut;
  if (abortRequested) {
    return new PiProcessFailureError("aborted", "Pi process was aborted", {
      exitCode: code,
      signal,
    });
  }
  if (signal) {
    return new PiProcessFailureError(
      "signal",
      `Pi process exited after signal ${signal}`,
      { exitCode: code, signal },
    );
  }
  if (code === null) {
    return new PiProcessFailureError(
      "missing-exit-status",
      "Pi process exited without an exit code",
      { exitCode: code, signal },
    );
  }
  if (code !== 0) {
    return new PiProcessFailureError(
      "nonzero-exit",
      `Pi process exited with code ${code}`,
      { exitCode: code, signal },
    );
  }
  return null;
}

/**
 * Start one Pi CLI child process and wire its whole lifecycle.
 *
 * This owns the process runner: spawn (including the Windows command vector),
 * the timeout/SIGKILL backstop, line-buffered JSON stdout parsing with sidecar
 * persistence, stderr accumulation, and the single idempotent terminal
 * finalizer that settles the record and publishes idle/error events. The
 * adapter keeps prompt/config resolution and channel/env grants.
 */
export async function launchPiProcess(input: LaunchPiProcessInput): Promise<void> {
  const {
    id,
    record,
    runId,
    command,
    env,
    tmpDir,
    log,
    eventBridgeOf,
    onEvent,
  } = input;
  const timeoutMs = input.timeoutMs ?? DEFAULT_PI_PROCESS_TIMEOUT_MS;
  const sigkillGraceMs = input.sigkillGraceMs ?? DEFAULT_SIGKILL_GRACE_MS;

  let proc: ChildProcess;
  try {
    proc = spawn(command.argv[0], command.argv.slice(1), {
      stdio: ["pipe", "pipe", "pipe"],
      env,
      // True only for the shell vector, whose command string this module already
      // quoted for cmd.exe; Node must then pass it through instead of quoting it
      // a second time. False is Node's own default, so a direct spawn is
      // byte-identical to before.
      windowsVerbatimArguments: command.windowsVerbatimArguments,
    });
  } catch (error) {
    await cleanupTempDir(tmpDir);
    if (record.runId === runId) record.proc = null;
    throw error;
  }

  if (record.runId !== runId) {
    log.debug("Discarding child spawned for superseded Pi run", { id, runId });
    void cleanupTempDir(tmpDir);
    try {
      proc.kill("SIGKILL");
    } catch {
      // Best-effort discard of the stale child.
    }
    return;
  }

  record.proc = proc;
  const isCurrentRun = (): boolean =>
    record.runId === runId && record.proc === proc;

  // Close stdin immediately — the Pi CLI receives the prompt via a positional
  // argument (`Task: ...`) and runs non-interactively with the native session
  // file, so no interactive stdin is expected. An open but unwritten stdin
  // pipe can cause the child to hang indefinitely.
  if (proc.stdin) {
    proc.stdin.end();
  }

  // Sidecar writes are enqueued synchronously in event order (appendEvent
  // serializes per file); this chain lets the finalizer prune only after every
  // event of this run has been persisted.
  let sidecarWrites: Promise<void> = Promise.resolve();
  const persistSidecarEvent = (event: PiJsonEvent): void => {
    const write = appendEvent(id, event)
      .then((ok) => {
        if (ok === false) {
          log.warn("Failed to persist Pi sidecar event", { id, type: event.type });
        }
      })
      .catch((error: unknown) => {
        log.error("Pi sidecar persistence threw", {
          id,
          type: event.type,
          error: errorMessage(error),
        });
      });
    sidecarWrites = sidecarWrites.then(() => write);
  };

  // ── Per-process timeout (default 600s) ────────────────────────
  let timedOutFailure: PiProcessFailureError | null = null;
  const timeoutHandle = setTimeout(() => {
    if (!isCurrentRun() || !isChildProcessAlive(proc)) return;
    const failure = new PiProcessFailureError(
      "timeout",
      `Pi process timed out after ${timeoutMs}ms`,
      { exitCode: proc.exitCode, signal: proc.signalCode },
    );
    timedOutFailure = failure;
    log.warn("Pi process timeout — sending SIGTERM", { id, runId });
    settlePendingFailure(failure);
    terminateChildProcess(proc, {
      graceMs: sigkillGraceMs,
      onEscalation: () => log.warn("Pi process timeout — sent SIGKILL after fallback", { id, runId }),
      onKillError: (error) => log.error("Pi process timeout termination failed", {
        id,
        runId,
        error: errorMessage(error),
      }),
    });
  }, timeoutMs);
  timeoutHandle.unref?.();

  // ── stdout handler: decode UTF-8 once, parse JSON events line by line ──
  const stdoutDecoder = new StringDecoder("utf8");
  let stdoutBuffer = "";
  let stdoutFlushed = false;
  let discardingLongLine = false;

  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!isCurrentRun()) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Non-JSON lines from pi's status output are ignored.
      log.debug("Non-JSON stdout line", { id, line: trimmed.slice(0, 120) });
      return;
    }
    if (!isPiJsonEvent(parsed)) {
      log.debug("Ignoring Pi stdout JSON that is not an event object", {
        id,
        line: trimmed.slice(0, 120),
      });
      return;
    }

    try {
      onEvent(parsed);
    } catch (error) {
      // Event dispatch failures are real handler defects, not malformed JSON.
      log.error("Failed to handle Pi JSON event", {
        id,
        runId,
        type: parsed.type,
        error: errorMessage(error),
      });
    }

    // Persist the raw event even when the in-memory handler failed.
    if (record.sidecarPath) {
      persistSidecarEvent(parsed);
    }
  };

  const feedStdoutText = (text: string): void => {
    let remaining = text;
    if (discardingLongLine) {
      const newlineIndex = remaining.indexOf("\n");
      if (newlineIndex === -1) return;
      remaining = remaining.slice(newlineIndex + 1);
      discardingLongLine = false;
    }
    stdoutBuffer += remaining;
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      processLine(line);
      newlineIndex = stdoutBuffer.indexOf("\n");
    }
    if (stdoutBuffer.length > MAX_PI_STDOUT_LINE_CHARS) {
      log.error("Pi stdout line exceeded limit; discarding", {
        id,
        runId,
        limit: MAX_PI_STDOUT_LINE_CHARS,
      });
      stdoutBuffer = "";
      discardingLongLine = true;
    }
  };

  const flushStdout = (): void => {
    if (stdoutFlushed) return;
    stdoutFlushed = true;
    const tail = stdoutDecoder.end();
    if (tail) feedStdoutText(tail);
    if (discardingLongLine) {
      discardingLongLine = false;
      stdoutBuffer = "";
      return;
    }
    const remainder = stdoutBuffer;
    stdoutBuffer = "";
    if (remainder.length > MAX_PI_STDOUT_LINE_CHARS) {
      log.error("Pi stdout trailing line exceeded limit; discarding", {
        id,
        runId,
        limit: MAX_PI_STDOUT_LINE_CHARS,
      });
      return;
    }
    if (remainder.trim().length > 0) processLine(remainder);
  };

  const processStdout = (chunk: Buffer | string): void => {
    if (!isCurrentRun()) {
      log.debug("Ignoring stdout from superseded Pi run", { id, runId });
      return;
    }
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    feedStdoutText(stdoutDecoder.write(buffer));
  };

  proc.stdout?.on("data", processStdout);
  proc.stdout?.on("end", flushStdout);

  // ── stderr handler: bounded accumulation ───────────────────────
  let stderrTruncated = false;
  const appendStderr = (text: string): void => {
    if (stderrTruncated) return;
    const remaining = MAX_PI_STDERR_CHARS - record.stderr.length;
    if (text.length <= remaining) {
      record.stderr += text;
      return;
    }
    if (remaining > 0) record.stderr += text.slice(0, remaining);
    record.stderr += "\n[stderr truncated]";
    stderrTruncated = true;
  };
  proc.stderr?.on("data", (chunk: Buffer | string) => {
    if (!isCurrentRun()) return;
    appendStderr(typeof chunk === "string" ? chunk : chunk.toString("utf-8"));
  });

  // ── unified terminal path (close / async error) ────────────────
  let finalized = false;

  const settlePendingSuccess = (): void => {
    const resolve = record.resolve;
    record.resolve = null;
    record.reject = null;
    if (!resolve) return;
    const lastAssistantText = extractLastAssistantText(record.messages);
    resolve({
      parts: [{ type: "text", text: lastAssistantText }],
    });
  };

  function settlePendingFailure(error: Error): void {
    const reject = record.reject;
    record.resolve = null;
    record.reject = null;
    if (reject) reject(error);
  }

  const pruneAfterSidecarWrites = (): void => {
    void sidecarWrites.then(() => {
      try {
        pruneSidecars(MAX_RETAINED_SIDECARS);
      } catch (error) {
        log.debug("Pruning Pi sidecars failed", { id, error: errorMessage(error) });
      }
    }).catch((error: unknown) => {
      log.debug("Waiting for Pi sidecar writes before pruning failed", {
        id,
        error: errorMessage(error),
      });
    });
  };

  const finalizeExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void => {
    if (finalized) return;
    finalized = true;
    clearTimeout(timeoutHandle);
    cancelChildProcessTermination(proc);
    if (!isCurrentRun()) {
      log.debug("Ignoring exit from superseded Pi run", { id, runId, code, signal });
      void cleanupTempDir(tmpDir);
      return;
    }

    // `close` fires after stdio streams are drained; still flush a possible
    // decoder tail or unterminated final line before settling.
    flushStdout();
    const exitCode = code ?? proc.exitCode ?? null;
    const exitSignal = signal ?? proc.signalCode ?? null;
    record.exitCode = exitCode;
    record.exited = true;
    log.debug("Pi process exited", { id, runId, code: exitCode, signal: exitSignal });

    // Retain the child transcript sidecar for diagnosis/recovery. The
    // just-finished transcript is NEVER deleted here — `session_read`,
    // escalate-recovery, and cross-session result retrieval all depend
    // on it surviving process exit. Growth is bounded by pruning the
    // OLDEST sidecars beyond the retention cap (by mtime); the file just
    // written is always the newest, so it always survives the prune.
    // A failed child (non-zero exit or no valid completion) is thereby
    // always retained as well — its sidecar is the one just written.
    pruneAfterSidecarWrites();

    // Clean up the ephemeral temp directory (the system prompt was also
    // persisted next to the transcript — see _spawnProcess).
    void cleanupTempDir(tmpDir);

    // A completed turn already settled the prompt and emitted idle during
    // _completeTurn; the SIGTERM'd child's exit must not turn it into a failure.
    if (record.idleEmitted) {
      record.reject = null;
      return;
    }

    const failure = classifyExitFailure(
      timedOutFailure,
      exitCode,
      exitSignal,
      record.abortRequested === true,
    );
    const bridge = eventBridgeOf();

    if (failure) {
      record.stderr += `${record.stderr.length > 0 ? "\n" : ""}${failure.message}`;
      log.error("Pi process failed", {
        id,
        runId,
        reason: failure.reason,
        exitCode: failure.exitCode,
        signal: failure.signal,
        error: failure.message,
      });
      settlePendingFailure(failure);
      record.idleEmitted = true;
      if (bridge) {
        void bridge.emit({
          type: "session.error",
          rawType: "process.exit",
          properties: { sessionID: id, error: failure.message },
        }).catch((err: unknown) => {
          log.debug("Failed to emit session.error for process failure", {
            id,
            error: errorMessage(err),
          });
        });
      }
      return;
    }

    settlePendingSuccess();
    // Emit a synthetic session.idle event so completion evaluation triggers
    // immediately instead of waiting for the watchdog to time out.
    if (bridge && !record.idleEmitted) {
      record.idleEmitted = true;
      void bridge.emit({
        type: "session.idle",
        rawType: "process.exit",
        properties: { sessionID: id, exitCode: exitCode },
      }).catch((err: unknown) => {
        log.debug("Failed to emit session.idle for process exit", {
          id,
          error: errorMessage(err),
        });
      });
    }
  };

  const finalizeError = (err: Error): void => {
    if (finalized) return;
    finalized = true;
    clearTimeout(timeoutHandle);
    cancelChildProcessTermination(proc);
    if (!isCurrentRun()) {
      log.debug("Ignoring error from superseded Pi run", {
        id,
        runId,
        error: err.message,
      });
      void cleanupTempDir(tmpDir);
      return;
    }
    flushStdout();
    // A spawn/stream error is terminal even when Node does not emit `exit`.
    record.exitCode = 1;
    record.exited = true;
    record.stderr += `\nProcess error: ${err.message}`;
    log.error("Pi process error", { id, runId, error: err.message });

    // Drop the temp directory: no exit handler will run for a failed spawn.
    void cleanupTempDir(tmpDir);
    pruneAfterSidecarWrites();

    const reject = record.reject;
    record.resolve = null;
    record.reject = null;
    if (reject) reject(err);

    // Emit a session.error so dispatchManager transitions to error state
    // immediately instead of waiting for the watchdog timeout.
    const bridge = eventBridgeOf();
    if (bridge) {
      void bridge.emit({
        type: "session.error",
        rawType: "process.error",
        properties: { sessionID: id, error: err.message },
      }).catch((emitErr: unknown) => {
        log.debug("Failed to emit session.error for process error", {
          id,
          error: errorMessage(emitErr),
        });
      });
    }
  };

  // `close` is Node's authoritative end-of-process event: it fires after the
  // stdio streams are closed, so listening to it avoids truncating buffered
  // output that may still arrive after `exit`.
  proc.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
    finalizeExit(code, signal);
  });

  // ── error handler ──────────────────────────────────────────────
  proc.on("error", (err: Error) => {
    finalizeError(err);
  });
}
