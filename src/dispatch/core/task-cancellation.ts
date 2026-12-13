import type { DispatchTask, DispatchTaskStatus } from "../types.ts";
import type { TaskLifecycleDeps } from "./lifecycle-shared.ts";
import { isTerminalTaskStatus } from "./lifecycle-shared.ts";
import {
  finalizeTerminalTask,
  type FinalizeTerminalOptions,
} from "./task-finalizer.ts";
import { debugLog } from "./debug-log.ts";

/**
 * Declarative cancellation branch description.
 *
 * Branch precedence is preserved from the legacy implementation:
 *   pending → sync-owned → running/awaiting_approval.
 */
export interface CancellationPlan {
  from: DispatchTaskStatus[];
  reason?: string;
  notifyParent: boolean;
  abortSession?: boolean;
  clearHitlSignals?: boolean;
  scheduleCleanup?: boolean;
  persist?: boolean;
  /** Abort the sync controller/session after the cancelled transition. */
  abortSync?: boolean;
}

/** Resolve the cancellation branch for a non-terminal task. */
export function resolveCancellationPlan(task: DispatchTask): CancellationPlan {
  // Pending task that has not started running yet
  if (task.status === "pending") {
    return {
      from: ["pending"],
      reason: "pending",
      notifyParent: true,
    };
  }

  // Sync task: caller owns the result flow; no parent notify/cleanup/persist.
  if (task.mode === "sync") {
    return {
      from: ["pending", "running"],
      reason: "sync",
      notifyParent: false,
      abortSession: false,
      scheduleCleanup: false,
      persist: false,
      abortSync: true,
    };
  }

  // Running or awaiting_approval (HITL pause) task
  return {
    from: ["pending", "running", "awaiting_approval"],
    notifyParent: true,
    abortSession: true,
    clearHitlSignals: true,
  };
}

function toFinalizeOptions(plan: CancellationPlan): FinalizeTerminalOptions {
  const options: FinalizeTerminalOptions = {
    from: plan.from,
    to: "cancelled",
    notifyParent: plan.notifyParent,
  };
  if (plan.reason !== undefined) options.reason = plan.reason;
  if (plan.abortSession !== undefined) options.abortSession = plan.abortSession;
  if (plan.clearHitlSignals !== undefined) options.clearHitlSignals = plan.clearHitlSignals;
  if (plan.scheduleCleanup !== undefined) options.scheduleCleanup = plan.scheduleCleanup;
  if (plan.persist !== undefined) options.persist = plan.persist;
  return options;
}

async function abortSyncTask(
  d: TaskLifecycleDeps,
  taskId: string,
  task: DispatchTask,
): Promise<void> {
  const controller = d.syncControllers.get(taskId);
  if (!controller) return;
  if (task.sessionId) {
    try {
      await d.client.abort(task.sessionId);
    } catch (err) {
      debugLog(
        "cancelTask",
        taskId,
        `Session cancel failed (may already be gone): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  controller.abort();
}

/**
 * Cancel a dispatch task.
 * Handles pending, sync, running and awaiting_approval (HITL pause) states.
 * Returns true if the task was actually cancelled (not already terminal).
 */
export async function cancelTask(
  d: TaskLifecycleDeps,
  taskId: string,
): Promise<boolean> {
  const task = d.tasks.get(taskId);
  if (!task) return false;

  if (isTerminalTaskStatus(task.status)) {
    debugLog("cancelTask", taskId, `already in terminal status ${task.status} — skipping`);
    return false;
  }

  if (d.pendingNotifications.has(taskId)) {
    debugLog("cancelTask", taskId, `has in-flight notification — skipping`);
    return false;
  }

  const plan = resolveCancellationPlan(task);
  const finalized = finalizeTerminalTask(d, taskId, toFinalizeOptions(plan));
  if (!finalized) return false;
  if (plan.abortSync) {
    await abortSyncTask(d, taskId, task);
  }
  return true;
}
