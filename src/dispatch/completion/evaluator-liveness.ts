import type { SessionMessageSnapshot, DispatchTask } from "../types.ts";
import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import { recordObservedTranscript } from "../core/task-observation.ts";
import { withTimeout } from "../core/with-timeout.ts";
import { infoLog, debugLog } from "../core/debug-log.ts";
import { findLastAssistantMessage, hasInflightToolPart } from "./completion-detector.ts";
import { markError } from "./evaluator-transitions.ts";

/** Timeout (ms) for each individual SDK call made during a liveness re-check. */
export const LIVENESS_CHECK_TIMEOUT_MS = 5_000;

/**
 * True when the session has produced new activity since the last observed
 * transcript: a new assistant message was appended, or the last assistant
 * message still carries an in-flight tool part.
 *
 * Merely having historical assistant output is NOT activity — otherwise a task
 * that produced output once would be treated as "still producing" forever and a
 * genuine error event could never latch.
 */
async function hasRecentMessageActivity(
  d: TaskLifecycleDeps,
  task: DispatchTask,
  sessionId: string,
): Promise<boolean> {
  try {
    const msgs = await withTimeout(
      d.client.messages(sessionId),
      LIVENESS_CHECK_TIMEOUT_MS,
      "liveness:messages",
    );
    const allMessages = (msgs ?? []) as SessionMessageSnapshot[];
    const eventState = d.eventState.get(task.id);
    const previousCount = eventState?.lastMessageCount ?? 0;
    if (d.tasks.get(task.id) === task && task.status === "running") {
      recordObservedTranscript(task, eventState, allMessages);
    }
    if (allMessages.length > previousCount) {
      const baseline = eventState?.messageCountAtStart ?? 0;
      const startIndex = Math.max(previousCount, baseline);
      const newMessages = allMessages.slice(startIndex);
      if (newMessages.some((m) => m.info.role === "assistant")) return true;
    }
    const lastAssistant = findLastAssistantMessage(allMessages);
    return lastAssistant !== undefined && hasInflightToolPart(lastAssistant.parts);
  } catch {
    return false;
  }
}

/**
 * Re-verify a sub-agent session's liveness before committing a terminal
 * `error` transition.
 *
 * `session.error` / `session.deleted` events and bursts of SDK fetch failures
 * are frequently transient — the underlying sub-agent session may still be
 * alive and producing output. Guarding the terminal transition with a liveness
 * re-check prevents a transient execution error from latching the node as a
 * terminal error while the session continues.
 *
 * Combines three signals:
 *   - SessionMonitor.verifyExistence() → "exists" | "missing" | "unknown"
 *   - client.status()                  → active (busy/retry/running) vs idle
 *   - recent message activity          → is the session still producing output
 *
 * @returns `true`  when the session is genuinely gone or terminally failed
 *                  (the caller should proceed with markError).
 *          `false` when the session is still alive/active (the caller should
 *                  log a transient note, reset the watchdog, keep the task
 *                  `running`, and return WITHOUT terminal notification or
 *                  monitoring unregistration).
 */
async function isSessionTerminal(
  d: TaskLifecycleDeps,
  taskId: string,
  errorLabel: string,
  allowUnknownExistence: boolean,
): Promise<boolean> {
  const task = d.tasks.get(taskId);
  if (!task || !task.sessionId) return true; // nothing to verify → conservative terminal

  let existence: "exists" | "missing" | "unknown";
  try {
    existence = await withTimeout(
      d.sessionMonitor.verifyExistence(d.client, task.sessionId),
      LIVENESS_CHECK_TIMEOUT_MS,
      "liveness:verifyExistence",
    );
  } catch {
    existence = "unknown";
  }

  // Session genuinely gone — real terminal failure.
  if (existence === "missing") {
    debugLog("evaluate", taskId, `${errorLabel} — verifyExistence=missing, genuine terminal`);
    return true;
  }

  // Session still exists (or existence is unconfirmed). Determine whether it is
  // actively working.
  let statusType: string | null = null;
  try {
    const st = await withTimeout(
      d.client.status(task.sessionId),
      LIVENESS_CHECK_TIMEOUT_MS,
      "liveness:status",
    );
    statusType = (st as { type?: string } | null)?.type ?? null;
  } catch {
    statusType = null;
  }

  // Active statuses mean the sub-agent is still working.
  if (statusType === "busy" || statusType === "retry" || statusType === "running") {
    infoLog("evaluate", taskId, `${errorLabel} — session alive & active (status=${statusType}), transient`);
    return false;
  }

  // The session is still producing output.
  if (await hasRecentMessageActivity(d, task, task.sessionId)) {
    infoLog("evaluate", taskId, `${errorLabel} — session has recent message activity, transient`);
    return false;
  }

  // SessionMonitor documents "unknown" as NOT confirmed deletion (transport
  // error / adapter null). Only the bounded fetch-failure escalator is allowed
  // to downgrade unknown existence into a terminal error; event-driven error
  // paths wait for either a later missing confirmation or that escalator.
  if (existence === "unknown" && !allowUnknownExistence) {
    debugLog(
      "evaluate",
      taskId,
      `${errorLabel} — verifyExistence=unknown (not confirmed deletion), treating as transient`,
    );
    return false;
  }

  // No evidence of continued life. For events, the session was confirmed to
  // exist and is idle with no recent output; for fetch-failure escalation,
  // unknown existence is the documented bounded downgrade.
  debugLog(
    "evaluate",
    taskId,
    `${errorLabel} — no active status and no recent output (existence=${existence}), genuine terminal`,
  );
  return true;
}

/**
 * Guard a terminal error transition with a session-liveness re-check.
 *
 * When the underlying session is genuinely gone or terminally failed, the task
 * is transitioned to `error`. When the session is still alive/active, a
 * transient-error note is logged, the watchdog is reset, the task stays
 * `running`, and no terminal notification or monitoring unregistration occurs.
 *
 * @param allowUnknownExistence - Whether `verifyExistence="unknown"` may still
 *   conclude terminal error after active/activity checks. Only the bounded
 *   fetch-failure escalator sets this true.
 * @returns `true` if the task transitioned to `error`; `false` if it was
 *          kept running because the session is still alive.
 */
export async function guardedMarkError(
  d: TaskLifecycleDeps,
  taskId: string,
  errorMsg: string,
  errorLabel: string,
  allowUnknownExistence = false,
): Promise<boolean> {
  if (await isSessionTerminal(d, taskId, errorLabel, allowUnknownExistence)) {
    markError(d, taskId, errorMsg);
    return true;
  }
  // Transient — session still alive (or not confirmed gone). Keep running.
  d.watchdog.resetWatchdog(taskId);
  debugLog("evaluate", taskId, `${errorLabel} — transient, task stays running`);
  return false;
}
