import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import { debugLog, infoLog } from "../core/debug-log.ts";
import { MAX_CONSECUTIVE_FETCH_FAILURES } from "../config.ts";
import {
  fetchEvaluationSnapshot,
  handleCompletionSignal,
  observeEvaluationSnapshot,
  resolveEvaluationContext,
  resolveMissingSessionStatus,
  type EvaluationTrigger,
} from "./evaluator-steps.ts";
import { guardedMarkError } from "./evaluator-liveness.ts";

/**
 * Evaluate a running task and complete/error/timeout it as appropriate.
 * Triggered by idle-debounce, watchdog-reconcile, global-sweep, error-event, or deleted-event.
 *
 * The pass is split into focused steps (see evaluator-steps.ts):
 *   1. guard non-running/sync-owned tasks and route event-error triggers;
 *   2. fetch the bounded session snapshot;
 *   3. observe the transcript and reset fetch-failure bookkeeping;
 *   4. resolve an absent session status via existence verification;
 *   5. dispatch the detected completion signal to its focused handler.
 * Any fetch/handling exception feeds the bounded consecutive-failure escalator.
 */
export async function evaluateAndComplete(
  d: TaskLifecycleDeps,
  taskId: string,
  trigger: EvaluationTrigger,
  errorDetail?: string,
): Promise<void> {
  const task = d.tasks.get(taskId);
  if (!task || task.status !== "running" || task.mode === "sync") {
    debugLog(
      "evaluate",
      taskId,
      `no-op: task ${!task ? "not found" : task.mode === "sync" ? "is sync-owned" : `status=${task.status}`}`,
    );
    return;
  }

  if (trigger === "error-event") {
    await guardedMarkError(d, taskId, errorDetail ?? "Task error event received", "error-event");
    return;
  }

  if (trigger === "deleted-event") {
    await guardedMarkError(d, taskId, "Session deleted", "deleted-event");
    return;
  }

  try {
    const { agentConfig, fetchTimeoutMs } = resolveEvaluationContext(d, task);
    const fetched = await fetchEvaluationSnapshot(d, task.sessionId, fetchTimeoutMs);
    if (fetched.kind === "timeout") {
      await handleEvaluateFetchFailure(d, taskId, `fetch timed out after ${fetchTimeoutMs}ms`);
      return;
    }

    const eventState = d.eventState.get(taskId);
    if (!eventState) return;
    const scopedMessages = observeEvaluationSnapshot(
      d,
      task,
      eventState,
      fetched.snapshot.messages,
    );

    const statusDisposition = await resolveMissingSessionStatus(
      d,
      taskId,
      task,
      fetched.snapshot.status,
    );
    if (statusDisposition === "stop") return;

    await handleCompletionSignal(
      d,
      taskId,
      task,
      eventState,
      scopedMessages,
      fetched.snapshot.status,
      agentConfig,
      trigger,
    );
  } catch (err) {
    await handleEvaluateFetchFailure(
      d,
      taskId,
      `error fetching: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Handle a consecutive fetch failure in evaluateAndComplete.
 * Returns true iff escalation to error status occurred.
 */
async function handleEvaluateFetchFailure(
  d: TaskLifecycleDeps,
  taskId: string,
  failureLabel: string,
): Promise<boolean> {
  const es = d.eventState.get(taskId);
  if (!es) return false;
  es.consecutiveFetchFailures++;
  infoLog("evaluate", taskId, `${failureLabel} (failure #${es.consecutiveFetchFailures})`);
  if (es.consecutiveFetchFailures >= MAX_CONSECUTIVE_FETCH_FAILURES) {
    const errorMsg = `Cannot verify task liveness — SDK fetch failed ${es.consecutiveFetchFailures} consecutive times`;
    const escalated = await guardedMarkError(d, taskId, errorMsg, "fetch-failure", true);
    d.persistState();
    return escalated;
  }
  d.persistState();
  return false;
}
