import type { ChildProcess } from "node:child_process";
import { unrefHandle } from "./process-session-helpers.ts";

/** Grace period between SIGTERM and the unconditional SIGKILL backstop. */
export const DEFAULT_SIGKILL_GRACE_MS = 5_000;

export interface TerminateChildProcessOptions {
  /** Grace period before escalating to SIGKILL. */
  readonly graceMs?: number;
  /** Called after the SIGKILL backstop was successfully delivered. */
  readonly onEscalation?: () => void;
  /** Called when a signal delivery fails or throws. */
  readonly onKillError?: (error: unknown) => void;
}

const pendingEscalations = new WeakMap<ChildProcess, ReturnType<typeof setTimeout>>();

/**
 * True while the child has not reported an exit code or terminating signal.
 *
 * `ChildProcess.killed` only records that `kill()` was called successfully; it
 * becomes true immediately after SIGTERM and must never be used as a liveness
 * test.
 */
export function isChildProcessAlive(proc: ChildProcess | null | undefined): boolean {
  if (!proc) return false;
  if (typeof proc.exitCode === "number") return false;
  if (typeof proc.signalCode === "string") return false;
  return true;
}

/** Cancel any pending SIGKILL escalation for `proc`. */
export function cancelChildProcessTermination(proc: ChildProcess | null | undefined): void {
  if (!proc) return;
  const handle = pendingEscalations.get(proc);
  if (handle === undefined) return;
  clearTimeout(handle);
  pendingEscalations.delete(proc);
}

function reportError(options: TerminateChildProcessOptions, error: unknown): void {
  try {
    options.onKillError?.(error);
  } catch {
    // Logging/reporting must never turn signal delivery into a crash.
  }
}

/**
 * Request graceful termination with a single unconditional SIGKILL backstop.
 *
 * Returns true when SIGTERM was delivered to a live child. The SIGKILL timer
 * checks real process liveness (`exitCode`/`signalCode`) instead of the
 * `killed` flag, so a child that ignores SIGTERM is still escalated.
 */
export function terminateChildProcess(
  proc: ChildProcess | null | undefined,
  options: TerminateChildProcessOptions = {},
): boolean {
  if (!proc || !isChildProcessAlive(proc)) return false;

  try {
    const delivered = proc.kill("SIGTERM");
    if (delivered === false) {
      reportError(options, new Error("kill(SIGTERM) returned false"));
      return false;
    }
  } catch (error) {
    reportError(options, error);
    return false;
  }

  cancelChildProcessTermination(proc);
  const handle = setTimeout(() => {
    pendingEscalations.delete(proc);
    if (!isChildProcessAlive(proc)) return;
    try {
      const delivered = proc.kill("SIGKILL");
      if (delivered === false) {
        reportError(options, new Error("kill(SIGKILL) returned false"));
        return;
      }
      try {
        options.onEscalation?.();
      } catch {
        // Callback failures must not mask the delivered signal.
      }
    } catch (error) {
      reportError(options, error);
    }
  }, options.graceMs ?? DEFAULT_SIGKILL_GRACE_MS);
  unrefHandle(handle);
  pendingEscalations.set(proc, handle);
  return true;
}
