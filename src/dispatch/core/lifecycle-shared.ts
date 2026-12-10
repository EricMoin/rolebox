import { unlinkSync } from "node:fs";
import type { DispatchTask, DispatchTaskStatus } from "../types.ts";
import { metrics } from "../persistence/metrics.ts";
import { resultSidecarPath } from "../completion/result-extractor.ts";
import type { ProgressStore } from "../types.progress.ts";
import { clearEmittedThresholds } from "../progress/progress-tools.ts";
import { COMPLETED_SYNC_TTL_MS, type DispatchManagerConfig } from "../config.ts";
import type { BudgetTracker } from "../budget/budget-tracker.ts";
import type { NotificationState } from "../notification.ts";
import { debugLog } from "./debug-log.ts";

/** Index mapping parentSessionId → set of task IDs for O(1) lookup. */
export type ParentTasksIndex = Map<string, Set<string>>;

/**
 * Add a task ID to the parent-tasks index.
 */
export function addToParentIndex(
  index: ParentTasksIndex,
  parentSessionId: string,
  taskId: string,
): void {
  const set = index.get(parentSessionId) ?? new Set<string>();
  set.add(taskId);
  index.set(parentSessionId, set);
}

/**
 * Remove a task ID from the parent-tasks index.
 * Cleans up the parent key if the set becomes empty.
 */
export function removeFromParentIndex(
  index: ParentTasksIndex,
  parentSessionId: string,
  taskId: string,
): void {
  const set = index.get(parentSessionId);
  if (!set) return;
  set.delete(taskId);
  if (set.size === 0) {
    index.delete(parentSessionId);
  }
}

/** Shared mutable state injected by DispatchManager — defined in task-lifecycle.ts for manager.ts imports. */
export interface TaskLifecycleDeps {
  tasks: Map<string, DispatchTask>;
  eventState: Map<string, import("../types.ts").TaskEventState>;
  client: import("../../platform/ports/session-client.ts").ISessionClient;
  watchdog: import("./watchdog.ts").TaskWatchdogManager;
  config: DispatchManagerConfig;
  budgetTracker: BudgetTracker;
  notificationState: NotificationState;
  cancelQueue: Map<string, () => void>;
  syncControllers: Map<string, AbortController>;
  completedSyncSessions: Map<string, string>;
  completedSyncSessionsSetAt: Map<string, number>;
  /** Parent-session owner for each retained completed-sync continuation. */
  completedSyncOwners: Map<string, string>;
  cleanupTimers: Map<string, ReturnType<typeof setTimeout>>;
  sidecarGCTimers: Map<string, ReturnType<typeof setTimeout>>;
  pendingNotifications: Set<string>;
  sessionToTask: Map<string, string>;
  notifyOutbox: Set<string>;
  deferredIdleTimers: Map<string, ReturnType<typeof setTimeout>>;
  cleanedUpTasks: Map<string, number>;
  subagentModelKey: Map<string, string>;
  /** Maps a dispatched agent ID to its owning root role ID — the role prefix of composite concurrency keys. */
  subagentRoleKey: Map<string, string>;
  /** Per-role merged dispatch configs keyed by root role ID — resolved by resolveDispatchingRole/effectiveConfigFor. */
  roleConfigs: ReadonlyMap<string, DispatchManagerConfig>;
  directory: string;
  sessionMonitor: {
    verifyExistence: (client: import("../../platform/ports/session-client.ts").ISessionClient, sessionId: string) => Promise<"exists" | "missing" | "unknown">;
  };
  cleanupTask: (taskId: string) => void;
  persistState: () => void;
  addToOutbox: (taskId: string) => void;
  sendNotification: (task: DispatchTask, remainingTasks: number, resultText?: string) => Promise<boolean>;
  progressStore: ProgressStore;
  /** Clear per-task emitted milestone thresholds (from progress-tools.ts). */
  clearEmittedThresholds: (taskId: string) => void;
  /** Delete on-disk checkpoint data for a task (fire-and-forget). */
  deleteTaskCheckpoint: (taskId: string) => Promise<void>;
  /** Per-task terminated listeners (fire-once: auto-cleared after notify). */
  taskTerminatedListeners: Map<string, Set<Function>>;
  /** Parent→taskIds index for O(1) getTasksByParent lookups. */
  parentTasksIndex: ParentTasksIndex;
  /** Inflight running task count per parentSessionId — replaces O(n) scan in getInflightCount. */
  inflightByParent: Map<string, number>;
  /** Oldest startedAt timestamp per parentSessionId — replaces O(n) scan in getOldestInflightChildStartedAt. */
  oldestStartedAtByParent: Map<string, number>;
}

/**
 * Resolve the owning root role ID for a dispatched agent.
 *
 * Priority: the explicit subagent→role map (d.subagentRoleKey), then treating
 * the agent ID itself as a root role ID when it has a per-role dispatch config
 * (covers graph dispatch of a root role id). Returns undefined when neither
 * applies — the legacy plain-model-key path.
 */
export function resolveDispatchingRole(d: TaskLifecycleDeps, agentId: string): string | undefined {
  const roleId = d.subagentRoleKey.get(agentId);
  if (roleId !== undefined) return roleId;
  if (d.roleConfigs.has(agentId)) return agentId;
  return undefined;
}

/**
 * Resolve the effective dispatch config for a dispatched agent: the owning
 * role's merged config when a role resolves, otherwise the manager's base config.
 */
export function effectiveConfigFor(d: TaskLifecycleDeps, agentId: string): DispatchManagerConfig {
  return d.roleConfigs.get(resolveDispatchingRole(d, agentId) ?? "") ?? d.config;
}

/** Compute the nesting depth for a task dispatched from the given parent session. */
export function computeDepth(d: TaskLifecycleDeps, parentSessionId: string): number {
  const parentTaskId = d.sessionToTask.get(parentSessionId);
  if (!parentTaskId) return 0;
  const parentTask = d.tasks.get(parentTaskId);
  if (!parentTask) return 0;
  return (parentTask.depth ?? 0) + 1;
}

/** State maps used to track running tasks per parent and their oldest start. */
export interface InflightTrackingState {
  tasks: Map<string, DispatchTask>;
  inflightByParent: Map<string, number>;
  oldestStartedAtByParent: Map<string, number>;
}

/**
 * Tasks whose contribution to the process-wide `inflight_tasks` gauge is
 * currently counted. Using a WeakSet keyed by the task object keeps the gauge
 * balanced without persisting runtime bookkeeping on DispatchTask.
 */
const runningGaugeTasks = new WeakSet<DispatchTask>();

function markRunningGauge(task: DispatchTask): void {
  if (runningGaugeTasks.has(task)) return;
  runningGaugeTasks.add(task);
  metrics.gauge("inflight_tasks").inc();
}

function releaseRunningGauge(task: DispatchTask | undefined): void {
  if (!task || !runningGaugeTasks.has(task)) return;
  runningGaugeTasks.delete(task);
  metrics.gauge("inflight_tasks").dec();
}

function recomputeOldestRunning(state: InflightTrackingState, parentSessionId: string): void {
  let oldest: number | undefined;
  for (const task of state.tasks.values()) {
    if (task.parentSessionId !== parentSessionId || task.status !== "running") continue;
    const startedAt = task.startedAt.getTime();
    if (oldest === undefined || startedAt < oldest) oldest = startedAt;
  }
  if (oldest === undefined) state.oldestStartedAtByParent.delete(parentSessionId);
  else state.oldestStartedAtByParent.set(parentSessionId, oldest);
}

function trackEnteringRunning(state: InflightTrackingState, task: DispatchTask): void {
  const pid = task.parentSessionId;
  state.inflightByParent.set(pid, (state.inflightByParent.get(pid) ?? 0) + 1);
  const startedAt = task.startedAt.getTime();
  const currOldest = state.oldestStartedAtByParent.get(pid);
  if (currOldest === undefined || startedAt < currOldest) {
    state.oldestStartedAtByParent.set(pid, startedAt);
  }
  markRunningGauge(task);
}

function trackLeavingRunning(state: InflightTrackingState, task: DispatchTask): void {
  const pid = task.parentSessionId;
  const curr = state.inflightByParent.get(pid);
  if (curr !== undefined) {
    if (curr <= 1) {
      state.inflightByParent.delete(pid);
      state.oldestStartedAtByParent.delete(pid);
    } else {
      state.inflightByParent.set(pid, curr - 1);
      const oldest = state.oldestStartedAtByParent.get(pid);
      if (oldest === undefined || oldest === task.startedAt.getTime()) {
        recomputeOldestRunning(state, pid);
      }
    }
  }
  releaseRunningGauge(task);
}

/**
 * Shared compare-and-swap status transition implementation used by both the
 * lifecycle facade and the completion orchestrator.
 * Returns true iff THIS call won the race.
 */
export function transitionTask(
  state: InflightTrackingState,
  taskId: string,
  from: DispatchTaskStatus[],
  to: DispatchTaskStatus,
  fields?: Partial<Pick<DispatchTask, "error" | "completedAt">>,
): boolean {
  const t = state.tasks.get(taskId);
  if (!t) return false;
  if (!from.includes(t.status)) return false;
  const wasRunning = t.status === "running";
  t.status = to;
  t.completedAt = fields && "completedAt" in fields ? fields.completedAt : new Date();
  if (fields?.error !== undefined) t.error = fields.error;
  if (to === "running" && !wasRunning) {
    trackEnteringRunning(state, t);
  } else if (wasRunning && to !== "running") {
    trackLeavingRunning(state, t);
  }
  return true;
}

/**
 * Atomic compare-and-swap status transition.
 * Returns true iff THIS call won the race.
 */
export function transition(
  d: TaskLifecycleDeps,
  taskId: string,
  from: DispatchTaskStatus[],
  to: DispatchTaskStatus,
  fields?: Partial<Pick<DispatchTask, "error" | "completedAt">>,
): boolean {
  return transitionTask(d, taskId, from, to, fields);
}

/** Count inflight (running) tasks for a given parent session. */
export function getInflightCount(d: TaskLifecycleDeps, parentSessionId: string): number {
  return d.inflightByParent.get(parentSessionId) ?? 0;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

/** Maximum cleanup deferrals while waiting for a pending notification. */
export const MAX_CLEANUP_DEFERRALS = 20;

export interface TaskCleanupSchedule {
  taskId: string;
  ttlMs: number;
  cleanupTimers: Map<string, ReturnType<typeof setTimeout>>;
  pendingNotifications: Set<string>;
  notifyOutbox: Set<string>;
  onCleanup: (taskId: string) => void;
}

/**
 * Shared cleanup scheduling used by both the lifecycle facade and the
 * persistence helpers. Defers while a notification is pending, bounded by
 * MAX_CLEANUP_DEFERRALS so a permanently failing notification cannot
 * reschedule timers forever.
 */
export function scheduleTaskCleanup(deps: TaskCleanupSchedule, attempt = 0): void {
  const existing = deps.cleanupTimers.get(deps.taskId);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    deps.cleanupTimers.delete(deps.taskId);
    if (deps.pendingNotifications.has(deps.taskId) || deps.notifyOutbox.has(deps.taskId)) {
      if (attempt + 1 >= MAX_CLEANUP_DEFERRALS) {
        debugLog("cleanup", deps.taskId, `notification still pending after ${MAX_CLEANUP_DEFERRALS} deferrals — cleaning up task record`);
        deps.onCleanup(deps.taskId);
        return;
      }
      scheduleTaskCleanup(deps, attempt + 1);
      return;
    }
    deps.onCleanup(deps.taskId);
  }, deps.ttlMs);
  unrefTimer(timer);
  deps.cleanupTimers.set(deps.taskId, timer);
}

/** Schedule cleanup of a task (via the cleanupTask callback). */
export function scheduleCleanup(d: TaskLifecycleDeps, taskId: string): void {
  scheduleTaskCleanup({
    taskId,
    ttlMs: d.config.taskTtlMs,
    cleanupTimers: d.cleanupTimers,
    pendingNotifications: d.pendingNotifications,
    notifyOutbox: d.notifyOutbox,
    onCleanup: d.cleanupTask,
  });
}

/** Schedule garbage collection of the result sidecar file. */
export function scheduleSidecarGC(d: TaskLifecycleDeps, taskId: string): void {
  const t = d.tasks.get(taskId);
  if (!t?.result) return;

  const existing = d.sidecarGCTimers.get(taskId);
  if (existing) clearTimeout(existing);

  const retention = d.config.resultRetentionMs ?? 3_600_000;
  const timer = setTimeout(() => {
    d.sidecarGCTimers.delete(taskId);
    const path = resultSidecarPath(taskId, d.directory);
    try { unlinkSync(path); } catch {}
  }, retention);
  unrefTimer(timer);
  d.sidecarGCTimers.set(taskId, timer);
}

/** Notify parent about task completion. */
export async function notifyCompletion(
  d: TaskLifecycleDeps,
  task: DispatchTask,
  remainingTasks: number,
  resultText?: string,
): Promise<boolean> {
  d.pendingNotifications.add(task.id);
  try {
    return await d.sendNotification(task, remainingTasks, resultText);
  } finally {
    d.pendingNotifications.delete(task.id);
  }
}

/** Schedule cleanup for a task that has finished running. */
export function leaveRunning(d: TaskLifecycleDeps, taskId: string): void {
  const t = d.tasks.get(taskId);
  if (!t) return;
  const timer = d.deferredIdleTimers.get(taskId);
  if (timer) {
    clearTimeout(timer);
    d.deferredIdleTimers.delete(taskId);
  }
  releaseRunningGauge(t);
  d.persistState();
  scheduleCleanup(d, taskId);
  clearEmittedThresholds(taskId);
}

/** Notify terminated listeners for a task (fire-once — auto-clears after notification).

 * Must be called AFTER the task status has been transitioned to its terminal value.
 * Callbacks receive (taskId, status). */

export function notifyTerminated(d: TaskLifecycleDeps, taskId: string, status: string): void {
  const t = d.tasks.get(taskId);
  if (!t) return;
  const listeners = d.taskTerminatedListeners.get(taskId);
  if (!listeners || listeners.size === 0) return;

  for (const cb of listeners) {
    try {
      (cb as (taskId: string, status: string) => void)(taskId, status);
    } catch {
      // Swallow listener errors — never crash dispatch on a misbehaving listener
    }
  }
  d.taskTerminatedListeners.delete(taskId);
}


/** Evict completed sync-session continuation entries older than the TTL. */
export function pruneCompletedSyncSessions(
  completedSyncSessions: Map<string, string>,
  completedSyncSessionsSetAt: Map<string, number>,
  ttlMs: number = COMPLETED_SYNC_TTL_MS,
  now: number = Date.now(),
  completedSyncOwners?: Map<string, string>,
): number {
  let removed = 0;
  for (const [taskId, setAt] of completedSyncSessionsSetAt) {
    if (now - setAt > ttlMs) {
      completedSyncSessions.delete(taskId);
      completedSyncSessionsSetAt.delete(taskId);
      completedSyncOwners?.delete(taskId);
      removed++;
    }
  }
  // Keep orphaned entries bounded even if the companion timestamp is missing.
  for (const taskId of completedSyncSessions.keys()) {
    if (!completedSyncSessionsSetAt.has(taskId)) {
      completedSyncSessions.delete(taskId);
      completedSyncOwners?.delete(taskId);
      removed++;
    }
  }
  return removed;
}
