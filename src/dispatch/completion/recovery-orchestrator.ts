import type { CompletionOrchestratorDeps } from "./completion-orchestrator.ts";
import type { OrchestratorRuntime } from "./orchestrator-runtime.ts";
import type { DispatchManagerConfig, DispatchTask } from "../types.ts";
import { effectiveConfigForAgent } from "./orchestrator-config.ts";
import { DISPATCH_RECOVERY_MARKER } from "../notification.ts";
import { debugLog } from "../core/debug-log.ts";
import { scheduleKeyedTimeout } from "../core/timer-utils.ts";
import { metrics } from "../persistence/metrics.ts";
import { buildReminder } from "../../prompt/reminder.ts";
import {
  addToParentIndex,
  removeFromParentIndex,
  rebuildInflightTracking,
  transitionTask,
} from "../core/lifecycle-shared.ts";

export async function recoverOrchestrator(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
  isRecovered: () => boolean,
  setRecovered: () => void,
  scheduleCleanupCb: (taskId: string) => void,
  cleanupTaskCb: (taskId: string) => void,
  persistStateCb: () => void,
): Promise<void> {
  if (isRecovered()) return;
  setRecovered();

  if (!runtime.store.tryLock()) {
    debugLog("recover", "*", "Could not acquire state lock, operating in read-only recover mode");
  }

  const migrated = restoreState(deps, runtime);

  const runningTasks: DispatchTask[] = [];
  const toRemove: string[] = [];
  const lostPendingByParent = new Map<string, DispatchTask[]>();

  for (const [taskId, task] of deps.tasks) {
    switch (task.status) {
      case "pending": {
        toRemove.push(taskId);
        const siblings = lostPendingByParent.get(task.parentSessionId) ?? [];
        siblings.push(task);
        lostPendingByParent.set(task.parentSessionId, siblings);
        break;
      }
      case "running": {
        if (task.mode === "sync") {
          const moved = transitionTask(
            deps,
            taskId,
            ["running"],
            "error",
            { error: "Sync task interrupted by restart" },
          );
          if (!moved) {
            task.status = "error";
            task.error = "Sync task interrupted by restart";
            task.completedAt = new Date();
          }
          scheduleCleanupFromRecovery(deps, task, scheduleCleanupCb, cleanupTaskCb);
          debugLog("recover", taskId, "sync task interrupted by restart — marked error, NOT notified");
        } else {
          runningTasks.push(task);
        }
        break;
      }
      case "completed":
        if (!task.result) {
          debugLog("recover", taskId, "completed task without result — lazy fetch on first read");
        }
        scheduleCleanupFromRecovery(deps, task, scheduleCleanupCb, cleanupTaskCb);
        break;
      case "error":
      case "timeout":
      case "cancelled":
        scheduleCleanupFromRecovery(deps, task, scheduleCleanupCb, cleanupTaskCb);
        break;
    }
  }

  for (const id of toRemove) {
    const pendingTask = deps.tasks.get(id);
    if (pendingTask) {
      removeFromParentIndex(deps.parentTasksIndex, pendingTask.parentSessionId, id);
    }
    deps.tasks.delete(id);
  }

  for (const [parentSessionId, lostTasks] of lostPendingByParent) {
    void notifyLostPendingTasks(deps, parentSessionId, lostTasks);
  }

  const failedRunning: TaskLifecycleFailure[] = [];
  for (const task of runningTasks) {
    try {
      const result = await deps.client.get(task.sessionId);
      if (result) {
        deps.watchdog.registerTask(task.id);
        deps.sessionToTask.set(task.sessionId, task.id);
        deps.eventState.set(task.id, {
          lastMessageCount: 0,
          lastProgressUpdate: Date.now(),
          hasProducedOutput: false,
          lastEventAt: Date.now(),
          messageCountAtStart: task.messageCountAtStart ?? 0,
          consecutiveFetchFailures: 0,
        });
      } else {
        failedRunning.push({
          task,
          error: "Session lost after process restart — You can re-dispatch with dispatch(...)",
        });
        debugLog("recover", task.id, "session gone after restart");
      }
    } catch {
      failedRunning.push({
        task,
        error: "Session verification failed after restart — You can re-dispatch with dispatch(...)",
      });
    }
  }

  // Mark failed recovered tasks terminal before rebuilding inflight indexes so
  // their terminal notifications see the authoritative remaining count of the
  // alive siblings (not the empty pre-rebuild map).
  for (const failure of failedRunning) {
    const moved = transitionTask(
      deps,
      failure.task.id,
      ["running"],
      "error",
      { error: failure.error },
    );
    if (!moved) {
      failure.task.status = "error";
      failure.task.error = failure.error;
      failure.task.completedAt = new Date();
    }
  }
  rebuildInflightTracking(deps);

  for (const failure of failedRunning) {
    const task = failure.task;
    const remaining = deps.getInflightCount(task.parentSessionId);
    if (remaining === 0) {
      deps.notifyOutbox.add(task.id);
    }
    void deps.sendNotification(task, remaining).catch((err) => {
      debugLog(
        "recover",
        task.id,
        `terminal notification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    scheduleCleanupFromRecovery(deps, task, scheduleCleanupCb, cleanupTaskCb);
  }

  if (migrated || toRemove.length > 0 || runningTasks.length > 0) {
    persistStateCb();
  }
}

interface TaskLifecycleFailure {
  task: DispatchTask;
  error: string;
}

function configForTask(
  deps: CompletionOrchestratorDeps,
  task: DispatchTask,
): DispatchManagerConfig {
  return effectiveConfigForAgent(deps, task.agent);
}

function restoreState(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
): boolean {
  const loaded = runtime.store.load();
  if (!loaded) return false;
  const { tasks: loadedTasks, outbox, eventState: loadedEventState, migrated } = loaded;
  for (const [taskId, task] of loadedTasks) {
    deps.tasks.set(taskId, task);
    addToParentIndex(deps.parentTasksIndex, task.parentSessionId, taskId);
  }
  for (const id of outbox) {
    deps.notifyOutbox.add(id);
  }
  for (const [taskId, es] of loadedEventState) {
    deps.eventState.set(taskId, es);
  }
  return migrated;
}

async function notifyLostPendingTasks(
  deps: CompletionOrchestratorDeps,
  parentSessionId: string,
  lostTasks: DispatchTask[],
): Promise<void> {
  const taskList = lostTasks
    .map((t) => `- ${t.description || t.id}`)
    .join("\n");
  const text = buildReminder({
    marker: DISPATCH_RECOVERY_MARKER,
    fields: [{ label: "count", value: String(lostTasks.length) }],
    action: "You can re-dispatch these tasks with dispatch(...).",
    body: taskList,
  });

  const parentAgent = lostTasks[0]?.parentAgent;
  try {
    await deps.client.prompt(parentSessionId, {
      ...(parentAgent ? { agent: parentAgent } : {}),
      parts: [{ type: "text", text }],
      noReply: true,
    });
    metrics.counter("notify_sent_total").inc();
  } catch (err) {
    metrics.counter("notify_failed_total").inc();
    debugLog("recover", "notify",
      `Failed to notify parent ${parentSessionId} about lost pending tasks`);
  }
}

function scheduleCleanupFromRecovery(
  deps: CompletionOrchestratorDeps,
  task: DispatchTask,
  scheduleCleanupCb: (taskId: string) => void,
  cleanupTaskCb: (taskId: string) => void,
): void {
  if (!task.completedAt) {
    scheduleCleanupCb(task.id);
    return;
  }
  const elapsed = Date.now() - new Date(task.completedAt).getTime();
  const ttlMs = configForTask(deps, task).taskTtlMs ?? deps.config.taskTtlMs;
  const remaining = Math.max(ttlMs - elapsed, 0);
  if (remaining === 0) {
    cleanupTaskCb(task.id);
    return;
  }
  scheduleKeyedTimeout(deps.cleanupTimers, task.id, remaining, () => {
    cleanupTaskCb(task.id);
  });
}
