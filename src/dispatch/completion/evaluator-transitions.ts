import type { DispatchTask, DispatchTaskStatus } from "../types.ts";
import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import { transition } from "../core/lifecycle-shared.ts";
import { finalizeTerminalTask } from "../core/task-finalizer.ts";
import { infoLog, debugLog } from "../core/debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { materializeAndNotify } from "./result-materializer.ts";
import { buildReminder } from "../../prompt/reminder.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import { SYNTHETIC_ANSWER_SIGNAL } from "../../signal/signal-constants.ts";
import { HITL_APPROVAL_MARKER } from "../notification.ts";

/** Terminating signal shape recorded on a completed task. */
export type TerminatingSignal = { type: string; payload: unknown };

/**
 * Read the terminating signal emitted by the sub-agent session from the
 * function runtime signal ledger.
 *
 * Severity order: escalate > revise_needed > answer.
 *
 * @returns The recorded terminating signal, or `null` when none was recorded.
 */
export function getTerminatingSignal(sessionId: string): TerminatingSignal | null {
  return sessionSignalLedger.getTerminating(sessionId);
}

/** Record the observed (or synthetic answer) terminating signal on a task. */
export function recordTerminatingSignal(task: DispatchTask): TerminatingSignal {
  const signal = getTerminatingSignal(task.sessionId) ?? SYNTHETIC_ANSWER_SIGNAL;
  task.terminatingSignal = signal;
  return signal;
}

/**
 * Check whether the subagent session associated with this task emitted any
 * HITL (human-in-the-loop) signals (need_approval, blocked, need_clarification).
 *
 * When a HITL signal is found, the task transitions to "awaiting_approval"
 * instead of "completed", and the parent session is notified with the signal
 * details so a human can approve or reject via approve_task / reject_task.
 *
 * @returns true if a HITL signal was handled (task is now awaiting_approval).
 */
export async function checkHitlSignals(
  d: TaskLifecycleDeps,
  taskId: string,
): Promise<boolean> {
  const task = d.tasks.get(taskId);
  if (!task || !task.sessionId) return false;

  const hitlInfo = sessionSignalLedger.getHitlSignal(task.sessionId);
  if (!hitlInfo) return false;

  const hitlType = hitlInfo.type;
  const hitlPayload = hitlInfo.payload;

  // Transition to awaiting_approval instead of completed
  if (!transition(d, taskId, ["running"], "awaiting_approval")) return false;

  d.watchdog.unregisterTask(taskId);
  d.watchdog.cancelDebounce(taskId);

  const t = d.tasks.get(taskId)!;
  infoLog("lifecycle", taskId, `⏸ awaiting_approval agent=${t.agent} type=${hitlType}`);

  metrics.counter("dispatch_hitl_paused_total", { type: hitlType }).inc();

  d.persistState();

  // Send <system-reminder> to parent with approval details
  const notifyText = buildReminder({
    marker: HITL_APPROVAL_MARKER,
    fields: [
      { label: "task", value: taskId },
      ...(t.description ? [{ label: "desc", value: t.description }] : []),
      { label: "agent", value: t.agent },
      { label: "signal", value: hitlType },
      { label: "payload", value: JSON.stringify(hitlPayload) },
    ],
    action: [
      `Use \`approve_task(task_id="${taskId}")\` to approve and continue.`,
      `Use \`reject_task(task_id="${taskId}", reason="...")\` to reject.`,
    ].join("\n"),
  });

  try {
    await d.client.prompt(t.parentSessionId, {
      ...(t.parentAgent ? { agent: t.parentAgent } : {}),
      parts: [{ type: "text", text: notifyText }],
      noReply: false,
    });
  } catch {
    // Non-critical — parent may be offline
  }

  // Do NOT schedule cleanup and do NOT fire terminal listeners: awaiting_approval
  // is a pause, not a terminal state. The single terminal notification fires
  // from approveTask/rejectTask after the task leaves awaiting_approval.
  return true;
}

/**
 * Complete a task through the shared terminal pipeline (listeners, cleanup,
 * release, persistence) and then materialize/notify independently. A
 * materialization/notification failure can never drop termination listeners.
 */
export async function completeWithMaterialize(
  d: TaskLifecycleDeps,
  taskId: string,
  from: DispatchTaskStatus[],
): Promise<void> {
  const t = finalizeTerminalTask(d, taskId, {
    from,
    to: "completed",
    notifyParent: false,
  });
  if (!t) return;
  try {
    await materializeAndNotify(d, taskId);
  } catch (err) {
    debugLog(
      "lifecycle",
      taskId,
      `completed-task materialization failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Transition a running task to completed and materialize/notify. */
export async function completeAndRelease(d: TaskLifecycleDeps, taskId: string): Promise<void> {
  await completeWithMaterialize(d, taskId, ["running"]);
}

/** Transition a running task to timeout, notify, and release. */
export function timeoutAndRelease(
  d: TaskLifecycleDeps,
  taskId: string,
  reason: string,
): void {
  finalizeTerminalTask(d, taskId, {
    from: ["running"],
    to: "timeout",
    error: reason,
    reason,
    abortSession: true,
  });
}

/** Mark a running task errored through the shared terminal pipeline. */
export function markError(d: TaskLifecycleDeps, taskId: string, errorMsg: string): void {
  finalizeTerminalTask(d, taskId, {
    from: ["running"],
    to: "error",
    error: errorMsg,
  });
}
