import type { DispatchTask, DispatchTaskStatus } from "../types.ts";
import type { TaskLifecycleDeps } from "./lifecycle-shared.ts";
import {
  transition,
  leaveRunning,
  notifyTerminated,
  notifyCompletion,
  getInflightCount,
} from "./lifecycle-shared.ts";
import { infoLog, debugLog } from "./debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import type { ProgressEvent } from "../types.progress.ts";

export type TerminalTaskStatus = "completed" | "error" | "timeout" | "cancelled";

export interface FinalizeTerminalOptions {
  /** Statuses this terminal transition may win from. */
  from: DispatchTaskStatus[];
  /** Terminal target status. */
  to: TerminalTaskStatus;
  /** Error message stored on the task for error/timeout/cancel. */
  error?: string;
  /** Human-readable reason used in logs (timeout/cancel). */
  reason?: string;
  /** Fire-and-forget client.abort for the task's session. */
  abortSession?: boolean;
  /** Clear any HITL pause signals on the session. */
  clearHitlSignals?: boolean;
  /** Emit final progress event and delete checkpoints on completed (default true). */
  completedCleanup?: boolean;
  /** Notify the parent through the shared outbox/notify pipeline (default true). */
  notifyParent?: boolean;
  /** Optional result text for the parent notification. */
  resultText?: string;
  /** Schedule cleanup timer from leaveRunning (default true). */
  scheduleCleanup?: boolean;
  /** Persist state from leaveRunning (default true). */
  persist?: boolean;
}

/** Build and store the synthetic 100% completion progress event. */
function emitCompletionEvent(d: TaskLifecycleDeps, taskId: string): void {
  const event: ProgressEvent = {
    task_id: taskId,
    percentage: 100,
    stage: "complete",
    message: "Task completed",
    timestamp: new Date().toISOString(),
  };
  d.progressStore.addProgressEvent(taskId, event);
}

/**
 * Notify the parent about a terminal task through the same pending/outbox
 * pipeline used by completed tasks. Every terminal entry point goes through
 * here so a failed notification with no other inflight siblings is persisted
 * in the outbox for sweeper retry, and the remaining count is always the real
 * inflight count (never a hardcoded 0).
 */
export function fireTerminalParentNotification(
  d: TaskLifecycleDeps,
  task: DispatchTask,
  resultText?: string,
): void {
  const remaining = getInflightCount(d, task.parentSessionId);
  if (remaining === 0) d.addToOutbox(task.id);
  void notifyCompletion(d, task, remaining, resultText).catch((err) => {
    debugLog(
      "lifecycle",
      task.id,
      `terminal notification failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
}

/**
 * Single terminal-transition pipeline shared by the evaluator, launcher,
 * cancellation and HITL resolution paths.
 *
 * Guarantees on a won transition:
 *  - completedAt follows the terminal-state invariant (set for terminal states),
 *  - watchdog registration/debounce are cleared,
 *  - terminal listeners fire exactly once right after the transition,
 *  - per-status cleanup/metrics/logging run,
 *  - leaveRunning persists state and schedules cleanup,
 *  - optional parent notification uses the real inflight count + outbox.
 *
 * Cleanup/logging failures are isolated so they can never suppress the
 * listener, persistence or notification stages.
 */
export function finalizeTerminalTask(
  d: TaskLifecycleDeps,
  taskId: string,
  opts: FinalizeTerminalOptions,
): DispatchTask | undefined {
  const fields = opts.error !== undefined ? { error: opts.error } : undefined;
  if (!transition(d, taskId, opts.from, opts.to, fields)) return undefined;
  const t = d.tasks.get(taskId);
  if (!t) return undefined;

  d.watchdog.unregisterTask(taskId);
  d.watchdog.cancelDebounce(taskId);
  if (opts.clearHitlSignals && t.sessionId) {
    sessionSignalLedger.clearHitlSignals(t.sessionId);
  }

  // Fire termination listeners immediately after the winning transition.
  // They must never depend on cleanup/logging/materialization succeeding.
  try {
    notifyTerminated(d, taskId, opts.to);
  } catch (err) {
    debugLog("lifecycle", taskId, `terminated listener dispatch failed: ${String(err)}`);
  }

  try {
    if (opts.to === "completed" && opts.completedCleanup !== false) {
      d.progressStore.clearProgress(taskId);
      emitCompletionEvent(d, taskId);
      d.deleteTaskCheckpoint(taskId).catch((err) => {
        debugLog("lifecycle", taskId, `checkpoint delete failed: ${String(err)}`);
      });
    }

    const duration = Date.now() - t.startedAt.getTime();
    if (opts.to === "completed") {
      infoLog("lifecycle", taskId, `✓ completed agent=${t.agent} duration=${duration}ms`);
      metrics.counter("dispatch_completed_total", { agent: t.agent }).inc();
      metrics.histogram("task_duration_ms", { agent: t.agent }).observe(duration);
    } else if (opts.to === "error") {
      infoLog("lifecycle", taskId, `✗ error agent=${t.agent} duration=${duration}ms`);
      metrics.counter("dispatch_error_total", { agent: t.agent }).inc();
      metrics.histogram("task_duration_ms", { agent: t.agent }).observe(duration);
    } else if (opts.to === "timeout") {
      const detail = opts.reason ?? opts.error ?? "";
      infoLog("lifecycle", taskId, `⏱ timeout agent=${t.agent}${detail ? `: ${detail}` : ""}`);
      metrics.counter("dispatch_timeout_total", { agent: t.agent }).inc();
    } else {
      const detail = opts.reason ?? opts.error ?? "";
      infoLog("lifecycle", taskId, `✕ cancelled agent=${t.agent}${detail ? `: ${detail}` : ""}`);
      metrics.counter("dispatch_cancelled_total", { agent: t.agent }).inc();
    }

    if (opts.abortSession && t.sessionId) {
      void d.client.abort(t.sessionId).catch((err) => {
        debugLog(
          "lifecycle",
          taskId,
          `session abort after ${opts.to} failed (may already be gone): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  } catch (err) {
    debugLog(
      "lifecycle",
      taskId,
      `${opts.to} cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    leaveRunning(d, taskId, {
      persist: opts.persist ?? true,
      scheduleCleanup: opts.scheduleCleanup ?? true,
    });
  } catch (err) {
    debugLog(
      "lifecycle",
      taskId,
      `leaveRunning failed after ${opts.to}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (opts.notifyParent ?? true) {
    fireTerminalParentNotification(d, t, opts.resultText);
  }
  return t;
}
