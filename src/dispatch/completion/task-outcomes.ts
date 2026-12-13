import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import { finalizeTerminalTask } from "../core/task-finalizer.ts";
import {
  completeWithMaterialize,
  recordTerminatingSignal,
} from "./evaluator-transitions.ts";

/** Handle an externally-detected task completed signal. */
export async function handleTaskCompleted(d: TaskLifecycleDeps, taskId: string): Promise<void> {
  // Record the real terminating signal (if any) from the function runtime
  // state before completing, so the graph engine emits the correct signal
  // type (e.g. revise_needed) instead of unconditionally mapping
  // completed → answer. Must happen before the transition so it's
  // available when notifyTerminated fires downstream.
  const task = d.tasks.get(taskId);
  if (task && task.sessionId) {
    recordTerminatingSignal(task);
  }

  await completeWithMaterialize(d, taskId, ["pending", "running"]);
}

/** Handle an externally-detected task error. */
export function handleTaskError(d: TaskLifecycleDeps, taskId: string, error: string): void {
  finalizeTerminalTask(d, taskId, {
    from: ["pending", "running"],
    to: "error",
    error,
  });
}

/** Handle an externally-detected task timeout. */
export function handleTaskTimeout(d: TaskLifecycleDeps, taskId: string, reason: string): void {
  finalizeTerminalTask(d, taskId, {
    from: ["pending", "running"],
    to: "timeout",
    error: reason,
    reason,
  });
}

/**
 * Resolve an awaiting_approval pause into its terminal state. Clears the
 * session's HITL signals so a later continuation cannot re-pause on the same
 * signal, persists/schedules cleanup, notifies the parent, and fires the
 * single terminal listener notification after the status transition.
 */
async function resolveAwaitingTask(
  d: TaskLifecycleDeps,
  taskId: string,
  to: "completed" | "error",
  reason?: string,
): Promise<boolean> {
  const task = d.tasks.get(taskId);
  if (!task || task.status !== "awaiting_approval") return false;
  const finalized = finalizeTerminalTask(d, taskId, {
    from: ["awaiting_approval"],
    to,
    error: to === "error" ? (reason ?? "Rejected by parent") : undefined,
    clearHitlSignals: true,
    completedCleanup: true,
    notifyParent: true,
  });
  return finalized !== undefined;
}

/** Approve a paused task: awaiting_approval → completed, then notify once. */
export async function approveTask(d: TaskLifecycleDeps, taskId: string): Promise<boolean> {
  return resolveAwaitingTask(d, taskId, "completed");
}

/** Reject a paused task: awaiting_approval → error, then notify once. */
export async function rejectTask(d: TaskLifecycleDeps, taskId: string, reason?: string): Promise<boolean> {
  return resolveAwaitingTask(d, taskId, "error", reason);
}
