import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { Logger, ILogObj } from "../../../../logger.ts";
import type { SpawnCommand } from "../../../system/spawn-command.ts";
import type { PiJsonEvent, ProcessRecord } from "./process-session-types.ts";
import {
  MAX_RETAINED_SIDECARS,
  appendEvent,
  pruneSidecars,
} from "./sidecar-persister.ts";
import { cleanupTempDir, extractLastAssistantText, unrefHandle } from "./process-session-helpers.ts";

/** Default timeout for one child Pi process (10 minutes). */
export const DEFAULT_PI_PROCESS_TIMEOUT_MS = 600_000;

export interface LaunchPiProcessInput {
  readonly id: string;
  readonly record: ProcessRecord;
  readonly command: SpawnCommand;
  readonly env: NodeJS.ProcessEnv;
  readonly tmpDir: string;
  readonly sysPromptPath: string;
  readonly log: Logger<ILogObj>;
  /** Read the adapter's current bridge; finalizers consult it when they run. */
  eventBridgeOf(): IEventBridge | undefined;
  /** Handle one parsed stdout event (the session adapter's transcript reducer). */
  onEvent(event: PiJsonEvent): void;
}

/**
 * Start one Pi CLI child process and wire its whole lifecycle.
 *
 * This owns the process runner: spawn (including the Windows command vector),
 * the timeout/SIGKILL backstop, line-buffered JSON stdout parsing with sidecar
 * persistence, stderr accumulation, and the single idempotent exit/error
 * finalizer that settles the record and publishes idle/error events. The
 * adapter keeps prompt/config resolution and channel/env grants.
 */
export async function launchPiProcess(input: LaunchPiProcessInput): Promise<void> {
  const { id, record, command, env, tmpDir, sysPromptPath, log, eventBridgeOf, onEvent } = input;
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
      await cleanupTempDir(tmpDir, sysPromptPath);
      record.proc = null;
      throw error;
    }

    record.proc = proc;

    // Close stdin immediately — the Pi CLI receives the prompt via a positional
    // argument (`Task: ...`) and --no-session prevents interactive input. An
    // open but unwritten stdin pipe can cause the child to hang indefinitely.
    if (proc.stdin) {
      proc.stdin.end();
    }

    // ── Per-process timeout (default 600s) ────────────────────────
    const timeoutHandle = setTimeout(() => {
      if (record.proc && !record.proc.killed && record.exitCode === null) {
        log.warn("Pi process timeout — sending SIGTERM", { id });
        record.proc.kill("SIGTERM");
        const sigkillHandle = setTimeout(() => {
          if (record.proc && !record.proc.killed) {
            record.proc.kill("SIGKILL");
          }
        }, 5000);
        unrefHandle(sigkillHandle);
      }
    }, DEFAULT_PI_PROCESS_TIMEOUT_MS);
    unrefHandle(timeoutHandle);

    // ── stdout handler: parse JSON events line by line ─────────────
    let stdoutBuffer = "";
    const processStdout = (chunk: Buffer): void => {
      stdoutBuffer += chunk.toString("utf-8");
      const lines = stdoutBuffer.split("\n");

      // Keep the last (potentially incomplete) line in the buffer.
      stdoutBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        try {
          const event: PiJsonEvent = JSON.parse(trimmed);
          onEvent(event);
          // Persist the raw event to the sidecar file (best-effort, fire-and-forget).
          if (record.sidecarPath) {
            void appendEvent(id, event).then((ok) => {
              if (ok === false) {
                log.warn("Failed to persist Pi sidecar event", { id, type: event.type });
              }
            });
          }
        } catch {
          // Non-JSON lines from pi's stderr or status output are ignored.
          log.debug("Non-JSON stdout line", { id, line: trimmed.slice(0, 120) });
        }
      }
    };

    proc.stdout?.on("data", processStdout);

    // ── stderr handler: accumulate ─────────────────────────────────
    proc.stderr?.on("data", (chunk: Buffer) => {
      record.stderr += chunk.toString("utf-8");
    });

    // ── unified terminal path (exit / close / async error) ──────────
    let finalized = false;
    const finalizeExit = (code: number | null): void => {
      if (finalized) return;
      finalized = true;
      record.exitCode = code;
      record.exited = true;
      log.debug("Pi process exited", { id, code });

      // Clear the timeout.
      clearTimeout(timeoutHandle);

      // Retain the child transcript sidecar for diagnosis/recovery. The
      // just-finished transcript is NEVER deleted here — `session_read`,
      // escalate-recovery, and cross-session result retrieval all depend
      // on it surviving process exit. Growth is bounded by pruning the
      // OLDEST sidecars beyond the retention cap (by mtime); the file just
      // written is always the newest, so it always survives the prune.
      // A failed child (non-zero exit or no valid completion) is thereby
      // always retained as well — its sidecar is the one just written.
      void pruneSidecars(MAX_RETAINED_SIDECARS);

      // Clean up the ephemeral temp directory (the system prompt was also
      // persisted next to the transcript — see _spawnProcess).
      void cleanupTempDir(tmpDir, sysPromptPath);

      // If there are pending resolver(s), resolve with the last assistant text.
      if (record.resolve) {
        const lastAssistantText = extractLastAssistantText(record.messages);
        record.resolve({
          parts: [{ type: "text", text: lastAssistantText }],
        });
        record.resolve = null;
        record.reject = null;
      } else {
        record.reject = null;
      }

      // Emit a synthetic session.idle event so completion evaluation triggers
      // immediately instead of waiting for the watchdog to time out. Skipped
      // when the turn already completed from the event stream (turn_end)
      // and already emitted its own session.idle.
      const bridge = eventBridgeOf();
      if (bridge && !record.idleEmitted) {
        record.idleEmitted = true;
        void bridge.emit({
          type: "session.idle",
          rawType: "process.exit",
          properties: { sessionID: id, exitCode: code },
        }).catch((err: unknown) => {
          log.debug("Failed to emit session.idle for process exit", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    };

    const finalizeError = (err: Error): void => {
      if (finalized) return;
      finalized = true;
      clearTimeout(timeoutHandle);
      // A spawn/stream error is terminal even when Node does not emit `exit`.
      record.exitCode = 1;
      record.exited = true;
      record.stderr += `\nProcess error: ${err.message}`;
      log.error("Pi process error", { id, error: err.message });

      // Drop the temp directory: no exit handler will run for a failed spawn.
      void cleanupTempDir(tmpDir, sysPromptPath);
      void pruneSidecars(MAX_RETAINED_SIDECARS);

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
            error: emitErr instanceof Error ? emitErr.message : String(emitErr),
          });
        });
      }
    };

    proc.on("exit", (code: number | null) => {
      finalizeExit(code);
    });
    // `close` is Node's authoritative end-of-process event and fires even for
    // some spawn failures that never emit `exit`; the idempotent finalizer
    // makes both safe to observe.
    proc.on("close", (code: number | null) => {
      if (!finalized) finalizeExit(code);
    });

    // ── error handler ──────────────────────────────────────────────
    proc.on("error", (err: Error) => {
      finalizeError(err);
    });
}
