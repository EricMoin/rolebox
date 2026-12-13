import type { CompletionOrchestratorDeps } from "../completion/completion-orchestrator.ts";
import type { OrchestratorRuntime } from "../completion/orchestrator-runtime.ts";
import { effectiveConfigForAgent } from "../completion/orchestrator-config.ts";
import { debugLog } from "../core/debug-log.ts";
import { removeFromParentIndex, scheduleTaskCleanup } from "../core/lifecycle-shared.ts";
import { cancelKeyedTimeout } from "../core/timer-utils.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import { createSubLogger } from "../../logger.ts";

const log = createSubLogger("dispatch:persist");

const PERSIST_DEBOUNCE_MS = 500;
const PERSIST_MAX_RETRY_MS = 30_000;

function schedulePersistTimer(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
  delayMs: number,
): void {
  runtime.schedulePersistTimer(delayMs, () => {
    void runDebouncedPersist(deps, runtime);
  });
}

async function saveSnapshot(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
): Promise<boolean> {
  try {
    const result = await runtime.store.save(deps.tasks, deps.notifyOutbox, deps.eventState);
    return result !== false;
  } catch (err) {
    log.warn("Dispatch state save failed", err);
    return false;
  }
}

async function runDebouncedPersist(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
): Promise<void> {
  if (!runtime.dirty) return;
  const version = runtime.dirtyVersion;
  const ok = await saveSnapshot(deps, runtime);
  if (!ok) {
    const failures = runtime.recordPersistFailure();
    const retryDelay = Math.min(
      PERSIST_DEBOUNCE_MS * 2 ** Math.min(failures - 1, 10),
      PERSIST_MAX_RETRY_MS,
    );
    log.warn(
      `Dispatch state save failed; keeping dirty state and retrying in ${retryDelay}ms ` +
        `(attempt ${failures})`,
    );
    if (!runtime.hasPersistTimer) schedulePersistTimer(deps, runtime, retryDelay);
    return;
  }
  runtime.resetPersistFailures();
  if (!runtime.markCleanIfVersion(version) && !runtime.hasPersistTimer) {
    schedulePersistTimer(deps, runtime, PERSIST_DEBOUNCE_MS);
  }
  try {
    await runtime.metricsPersister.persist();
  } catch (err) {
    debugLog("persist", "*", `metrics persist failed: ${err}`);
  }
}

/**
 * Debounced asynchronous state persistence. Safe to call frequently.
 * Dirty state is cleared only after a successful write; failed writes keep
 * the dirty flag and retry with exponential backoff.
 */
export function persistState(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
): void {
  runtime.markDirty();
  if (runtime.hasPersistTimer) return;
  schedulePersistTimer(deps, runtime, PERSIST_DEBOUNCE_MS);
}

/**
 * Adds a task ID to the notification outbox and triggers persistence.
 */
export function addToOutbox(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
  taskId: string,
): void {
  deps.notifyOutbox.add(taskId);
  persistState(deps, runtime);
}

/**
 * Force asynchronous flush of any pending persistState writes.
 */
export async function flushPersist(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
): Promise<void> {
  runtime.cancelPersistTimer();
  if (runtime.dirty) {
    const version = runtime.dirtyVersion;
    const ok = await saveSnapshot(deps, runtime);
    if (!ok) {
      throw new Error("Failed to persist dispatch state");
    }
    runtime.markCleanIfVersion(version);
    runtime.resetPersistFailures();
  }
  await runtime.metricsPersister.persist();
}

/**
 * Synchronous state-flush half of the crash-safety flush. Periodic intervals,
 * watchdog and keyed timers are stopped by the orchestrator that owns them.
 */
export function flushStateSync(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
): void {
  runtime.cancelPersistTimer();
  if (runtime.dirty) {
    const version = runtime.dirtyVersion;
    let ok = true;
    try {
      ok = runtime.store.saveSync(deps.tasks, deps.notifyOutbox, deps.eventState) !== false;
    } catch (err) {
      log.warn("Dispatch state sync flush failed", err);
      ok = false;
    }
    if (ok && runtime.markCleanIfVersion(version)) {
      runtime.resetPersistFailures();
    }
  }
  // Metrics are flushed independently of the state dirty flag (and via
  // flushSync only — dispose() performs its own final flush).
  runtime.metricsPersister.flushSync();
}

/**
 * Remove a task and its event state from all in-memory maps, persist,
 * schedule-side cleanup of sidecar files, clear progress events, and
 * delete checkpoints.
 */
export function cleanupTask(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
  taskId: string,
): void {
  // Defensive resource release: terminal paths already unregister, but cleanup
  // may also be invoked directly (e.g. recovery expiry) and must not leak timers.
  deps.watchdog.unregisterTask(taskId);
  deps.watchdog.cancelDebounce(taskId);
  cancelKeyedTimeout(deps.deferredIdleTimers, taskId);
  deps.notificationState.deleteTask(taskId);
  const t = deps.tasks.get(taskId);
  if (t?.sessionId) {
    deps.sessionToTask.delete(t.sessionId);
    sessionSignalLedger.clearSession(t.sessionId);
  }
  if (t) {
    removeFromParentIndex(deps.parentTasksIndex, t.parentSessionId, taskId);
    deps.cleanedUpTaskOwners.set(taskId, t.parentSessionId);
  }
  deps.eventState.delete(taskId);
  deps.tasks.delete(taskId);

  // Fire-and-forget checkpoint delete (disk I/O, never blocks)
  runtime.checkpointStore.deleteCheckpoint(taskId).catch(() => {});
  // Clean progress events from memory and disk
  deps.progressStore.clearProgress(taskId);

  persistState(deps, runtime);
  deps.cleanedUpTasks.set(taskId, Date.now());
  if (deps.cleanedUpTasks.size > 500) {
    let oldestKey = "";
    let oldestTime = Infinity;
    for (const [key, ts] of deps.cleanedUpTasks) {
      if (ts < oldestTime) {
        oldestTime = ts;
        oldestKey = key;
      }
    }
    if (oldestKey) {
      deps.cleanedUpTasks.delete(oldestKey);
      deps.cleanedUpTaskOwners.delete(oldestKey);
    }
  }
  cancelKeyedTimeout(deps.cleanupTimers, taskId);
}

/**
 * Schedule a delayed cleanup. Used by recovery.
 */
export function scheduleCleanup(
  deps: CompletionOrchestratorDeps,
  runtime: OrchestratorRuntime,
  taskId: string,
): void {
  const task = deps.tasks.get(taskId);
  const config = task ? effectiveConfigForAgent(deps, task.agent) : deps.config;
  scheduleTaskCleanup({
    taskId,
    ttlMs: config.taskTtlMs ?? deps.config.taskTtlMs,
    cleanupTimers: deps.cleanupTimers,
    pendingNotifications: deps.pendingNotifications,
    notifyOutbox: deps.notifyOutbox,
    onCleanup: (id) => cleanupTask(deps, runtime, id),
  });
}
