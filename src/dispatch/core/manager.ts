import type { ISessionClient } from "../../platform/ports/session-client.ts";
import type { TaskResultResponse } from "../completion/result-materializer.ts";
import type {
  DispatchInput,
  DispatchTask,
  DispatchManagerConfig,
} from "../types.ts";
import {
  DEFAULT_CONFIG,
  DEFAULT_BUDGET_SAMPLE_INTERVAL_MS,
  WATCHDOG_INTERVAL_MS,
  GLOBAL_SWEEP_INTERVAL_MS,
  IDLE_DEBOUNCE_MS,
  hasBudgetLimits,
} from "../config.ts";
import { TaskWatchdogManager } from "./watchdog.ts";
import { createNotificationState, notifyParent, type NotificationState } from "../notification.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import {
  addToParentIndex,
  rebuildInflightTracking,
  type TaskTerminatedListener,
} from "./lifecycle-shared.ts";
import { SessionMonitor } from "../completion/session-monitor.ts";
import { MetricsPersister } from "../persistence/metrics-persister.ts";
import { BudgetTracker } from "../budget/budget-tracker.ts";

import { TaskStateStore } from "../persistence/task-store.ts";
import { debugLog } from "./debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { TaskLifecycleManager } from "./task-lifecycle.ts";
import { CompletionOrchestrator, type CompletionOrchestratorDeps } from "../completion/completion-orchestrator.ts";
import { FileSystemCheckpointStore } from "../checkpoint/checkpoint-store.ts";
import { InMemoryProgressStore } from "../progress/progress-store.ts";
import { clearKeyedTimeouts } from "./timer-utils.ts";
export { extractSessionErrorMessage } from "./error-utils.ts";

export class DispatchManager {
  // ── Shared mutable state (owned here, shared with lifecycle & orchestrator) ─
  private tasks: Map<string, DispatchTask> = new Map();
  private cleanupTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  private sidecarGCTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private pendingNotifications: Set<string> = new Set();
  private cleanedUpTasks = new Map<string, number>();
  private config: DispatchManagerConfig;
  private client: ISessionClient;
  private watchdog: TaskWatchdogManager;
  private sessionToTask: Map<string, string> = new Map();
  private eventState: Map<string, import("../types.ts").TaskEventState> = new Map();
  private store: TaskStateStore;
  private checkpointStore: FileSystemCheckpointStore;

  private _syncControllers: Map<string, AbortController> = new Map();
  /** Maps completed sync task IDs to their opencode session IDs for continuation support. */
  private completedSyncSessions = new Map<string, string>();
  /** Timestamps (epoch ms) for completedSyncSessions entries — used for TTL eviction. */
  private completedSyncSessionsSetAt = new Map<string, number>();
  /** Parent-session owner for retained completed-sync continuations. */
  private completedSyncOwners = new Map<string, string>();
  private subagentModelKey: Map<string, string>;
  /** Role-scoped dispatch configs — resolved per subagent role in lifecycle. */
  private roleConfigs: ReadonlyMap<string, DispatchManagerConfig>;
  /** Subagent → role key map — role-scoped config resolution for model keys. */
  private subagentRoleKey: Map<string, string>;
  private sessionMonitor: SessionMonitor;
  private metricsPersister: MetricsPersister;
  private budgetTracker: BudgetTracker;
  private notifyOutbox = new Set<string>();
  private _deferredIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private _directory: string;
  private progressStore: InMemoryProgressStore;
  private taskTerminatedListeners = new Map<string, Set<TaskTerminatedListener>>();
  /** Parent→taskIds index for O(1) getTasksByParent lookups. */
  private parentTasksIndex: Map<string, Set<string>> = new Map();
  /** Inflight running task count per parentSessionId — replaces O(n) scan in getInflightCount. */
  private inflightByParent: Map<string, number> = new Map();
  /** Oldest startedAt timestamp per parentSessionId — replaces O(n) scan in getOldestInflightChildStartedAt. */
  private oldestStartedAtByParent: Map<string, number> = new Map();
  /** Bounded parent-session ownership for cleaned-up tasks (session isolation checks). */
  private cleanedUpTaskOwners = new Map<string, string>();
  /** Per-manager notification queue + final-notification dedup state. */
  private notificationState: NotificationState = createNotificationState();

  /** Delegated lifecycle manager. */
  private lifecycle: TaskLifecycleManager;
  /** Delegated completion orchestrator. */
  private orchestrator: CompletionOrchestrator;

  constructor(
    client: ISessionClient,
    config?: Partial<DispatchManagerConfig>,
    subagentModelKey?: Map<string, string>,
    roleConfigs?: ReadonlyMap<string, DispatchManagerConfig>,
    subagentRoleKey?: Map<string, string>,
    storeDirectory?: string,
  ) {
    this.client = client;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this._directory = storeDirectory ?? process.cwd();
    this.store = new TaskStateStore(this._directory);
    this.subagentModelKey = subagentModelKey ?? new Map();
    this.roleConfigs = roleConfigs ?? new Map();
    this.subagentRoleKey = subagentRoleKey ?? new Map();
    this.sessionMonitor = new SessionMonitor();
    this.metricsPersister = new MetricsPersister(this._directory);
    this.checkpointStore = new FileSystemCheckpointStore(this._directory);
    this.progressStore = new InMemoryProgressStore(this._directory);
    this.budgetTracker = new BudgetTracker(this.config, this._directory);

    // Create TaskWatchdogManager — lifecycle deps require it.
    // The `?.` guard on this.lifecycle covers the brief window before construction completes;
    // no tasks are registered yet so no callbacks fire during that window.
    this.watchdog = new TaskWatchdogManager(
      {
        onReconcile: (taskId: string) => this.lifecycle?.evaluateAndComplete(taskId, "watchdog-reconcile"),
        onSweep: (taskId: string) => {
          if (!this.watchdog.isDebouncing(taskId)) {
            return this.lifecycle?.evaluateAndComplete(taskId, "global-sweep");
          }
        },
        onDebounceElapsed: (taskId: string) => this.lifecycle?.evaluateAndComplete(taskId, "idle-debounce"),
      },
      {
        watchdogIntervalMs: this.config.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS,
        globalSweepIntervalMs: this.config.globalSweepIntervalMs ?? GLOBAL_SWEEP_INTERVAL_MS,
        idleDebounceMs: this.config.idleDebounceMs ?? IDLE_DEBOUNCE_MS,
      },
    );

    // Create CompletionOrchestrator — share all Map/Set references via deps.
    // getInflightCount and sendNotification callbacks bounce through DispatchManager
    // so they resolve after lifecycle is created below.
    const orchestratorDeps: CompletionOrchestratorDeps = {
      tasks: this.tasks,
      eventState: this.eventState,
      client: this.client,
      watchdog: this.watchdog,
      config: this.config,
      notificationState: this.notificationState,
      sessionToTask: this.sessionToTask,
      completedSyncSessions: this.completedSyncSessions,
      completedSyncSessionsSetAt: this.completedSyncSessionsSetAt,
      completedSyncOwners: this.completedSyncOwners,
      cleanedUpTaskOwners: this.cleanedUpTaskOwners,
      notifyOutbox: this.notifyOutbox,
      cleanupTimers: this.cleanupTimers,
      sidecarGCTimers: this.sidecarGCTimers,
      cleanedUpTasks: this.cleanedUpTasks,
      deferredIdleTimers: this._deferredIdleTimers,
      pendingNotifications: this.pendingNotifications,
      sessionMonitor: this.sessionMonitor,
      budgetTracker: this.budgetTracker,
      progressStore: this.progressStore,
      roleConfig: {
        resolveConfigForAgent: (agentId: string) => this.getEffectiveConfigForAgent(agentId),
        hasAnyBudgetLimits: () => this.hasConfiguredBudgetLimits(),
        getBudgetSampleIntervalMs: () => this.getEffectiveBudgetSampleIntervalMs(),
      },
      getInflightCount: (parentSessionId: string) => this.getInflightCount(parentSessionId),
      sendNotification: (task: DispatchTask, remainingTasks: number, resultText?: string) =>
        this.notifyCompletion(task, remainingTasks, resultText),
      cancelTask: (taskId: string) => this.cancelTask(taskId),
      parentTasksIndex: this.parentTasksIndex,
      inflightByParent: this.inflightByParent,
      oldestStartedAtByParent: this.oldestStartedAtByParent,
    };
    this.orchestrator = new CompletionOrchestrator(orchestratorDeps, {
      store: this.store,
      metricsPersister: this.metricsPersister,
      directory: this._directory,
      checkpointStore: this.checkpointStore,
    });

    // Create TaskLifecycleManager — from this point onward, watchdog callbacks see a real lifecycle
    this.lifecycle = new TaskLifecycleManager({
      tasks: this.tasks,
      eventState: this.eventState,
      client: this.client,
      watchdog: this.watchdog,
      config: this.config,
      budgetTracker: this.budgetTracker,
      notificationState: this.notificationState,
      syncControllers: this._syncControllers,
      completedSyncSessions: this.completedSyncSessions,
      completedSyncSessionsSetAt: this.completedSyncSessionsSetAt,
      completedSyncOwners: this.completedSyncOwners,
      cleanupTimers: this.cleanupTimers,
      sidecarGCTimers: this.sidecarGCTimers,
      pendingNotifications: this.pendingNotifications,
      sessionToTask: this.sessionToTask,
      notifyOutbox: this.notifyOutbox,
      deferredIdleTimers: this._deferredIdleTimers,
      cleanedUpTasks: this.cleanedUpTasks,
      subagentModelKey: this.subagentModelKey,
      // Role-scoped maps — default to empty Maps when not supplied,
      // keeping resolveDispatchingRole on the plain-model-key path.
      subagentRoleKey: this.subagentRoleKey,
      roleConfigs: this.roleConfigs,
      directory: this._directory,
      sessionMonitor: this.sessionMonitor,
      cleanupTask: (taskId: string) => this.orchestrator.cleanupTask(taskId),
      persistState: () => this.orchestrator.persistState(),
      addToOutbox: (taskId: string) => this.orchestrator.addToOutbox(taskId),
      sendNotification: (task: DispatchTask, remainingTasks: number, resultText?: string) =>
        this.notifyCompletion(task, remainingTasks, resultText),
      progressStore: this.progressStore,
      deleteTaskCheckpoint: (taskId: string) => this.checkpointStore.deleteCheckpoint(taskId),
      taskTerminatedListeners: this.taskTerminatedListeners,
      parentTasksIndex: this.parentTasksIndex,
      inflightByParent: this.inflightByParent,
      oldestStartedAtByParent: this.oldestStartedAtByParent,
    });
    this.progressStore.startSweeper();
    this.orchestrator.startSweeper();
    this.orchestrator.startBudgetSampler();
  }

  // ── Delegated lifecycle methods ───────────────────────────────

  async launch(
    input: DispatchInput,
    parentContext: { sessionID: string; agent: string; directory: string },
  ): Promise<DispatchTask> {
    return this.lifecycle.launch(input, parentContext);
  }

  async executeSync(
    input: DispatchInput,
    parentContext: { sessionID: string; agent: string; directory: string },
  ): Promise<string> {
    return this.lifecycle.executeSync(input, parentContext);
  }

  async reopenForContinuation(
    taskId: string,
    input: DispatchInput,
    parentContext: { sessionID: string; agent: string; directory: string },
  ): Promise<DispatchTask> {
    return this.lifecycle.reopenForContinuation(taskId, input, parentContext);
  }

  async cancelTask(taskId: string): Promise<boolean> {
    return this.lifecycle.cancelTask(taskId);
  }

  /**
   * Approve a task that is paused in "awaiting_approval" state.
   * Transitions the task to "completed" and notifies the parent.
   * Returns false if the task is not in awaiting_approval state or not found.
   */
  async approveTask(taskId: string): Promise<boolean> {
    return this.lifecycle.approveTask(taskId);
  }

  /**
   * Reject a task that is paused in "awaiting_approval" state.
   * Transitions the task to "error" with the provided reason and notifies the parent.
   * Returns false if the task is not in awaiting_approval state or not found.
   */
  async rejectTask(taskId: string, reason?: string): Promise<boolean> {
    return this.lifecycle.rejectTask(taskId, reason);
  }

  async getResult(taskId: string): Promise<TaskResultResponse> {
    return this.lifecycle.getResult(taskId);
  }

  getInflightCount(parentSessionId: string): number {
    return this.lifecycle.getInflightCount(parentSessionId);
  }

  // ── Delegated orchestrator methods (public API) ──────────────

  cleanupTask(taskId: string): void {
    this.orchestrator.cleanupTask(taskId);
  }

  async flushPersist(): Promise<void> {
    await this.orchestrator.flushPersist();
  }

  flushPersistSync(): void {
    this.orchestrator.flushPersistSync();
    // Stop and flush the progress pipeline too — leaving its sweeper armed
    // while the orchestrator pipelines are stopped is a half-stopped state.
    this.progressStore.stopSweeper();
    this.progressStore.flushSync();
  }

  async dispose(): Promise<void> {
    for (const timers of [this.cleanupTimers, this.sidecarGCTimers, this._deferredIdleTimers]) {
      clearKeyedTimeouts(timers);
    }
    this.orchestrator.dispose();
    this.progressStore.stopSweeper();
    this.progressStore.dispose();
    this.budgetTracker.dispose();
    this.completedSyncSessions.clear();
    this.completedSyncSessionsSetAt.clear();
    this.completedSyncOwners.clear();
    // The release tail is unconditional: a throwing flush must not leave the
    // watchdog timers running or the state lock held for its stale window.
    try {
      await this.flushPersist();
    } finally {
      this.watchdog.dispose();
      this.store.unlock();
      this.notificationState.dispose();
    }
  }

  /**
   * True while the periodic pipelines that keep a manager live are armed:
   * the outbox sweeper, the config-aware budget sampler (see
   * CompletionOrchestrator.isRunning) and the progress sweeper. A manager
   * whose timers were stopped (flushPersistSync, dispose) reports false so
   * health() can surface the zombie instead of reporting healthy.
   */
  isOperational(): boolean {
    return this.orchestrator.isRunning() && this.progressStore.isSweeping();
  }

  /** True while the config-gated budget sampler interval is armed. */
  isBudgetSamplerArmed(): boolean {
    return this.orchestrator.isBudgetSamplerArmed();
  }

  /** Stop the periodic budget sampler without touching the outbox sweeper. */
  stopBudgetSampler(): void {
    this.orchestrator.stopBudgetSampler();
  }

  async recover(): Promise<void> {
    await this.orchestrator.recover();
    // Rebuild indexes and inflight counters from recovered tasks (one-time O(n)).
    this.parentTasksIndex.clear();
    for (const [taskId, task] of this.tasks) {
      addToParentIndex(this.parentTasksIndex, task.parentSessionId, taskId);
    }
    rebuildInflightTracking({
      tasks: this.tasks,
      inflightByParent: this.inflightByParent,
      oldestStartedAtByParent: this.oldestStartedAtByParent,
    });
  }

  // ── Notification ──────────────────────────────────────────────

  /** Notify the parent session about a task's completion. */
  async notifyCompletion(task: DispatchTask, remainingTasks: number, resultText?: string): Promise<boolean> {
    return notifyParent(this.client, task, remainingTasks, { state: this.notificationState }, resultText);
  }

  /** Seed persistent notification dedup IDs for this manager (host restart support). */
  seedSentFinalNotifies(ids: Iterable<string>): void {
    this.notificationState.seed(ids);
  }

  /** Snapshot this manager's final-notification dedup IDs. */
  getNotifiedTaskIds(): Set<string> {
    return this.notificationState.getSentFinalNotifies();
  }

  /** True when this manager already sent a final notification for taskId. */
  hasFinalNotificationBeenSent(taskId: string): boolean {
    return this.notificationState.hasSent(taskId);
  }

  /**
   * Ownership check for a task ID: a live task's parentSessionId, or the
   * recorded parent of a cleaned-up task.
   */
  getTaskOwnership(taskId: string, sessionId: string): "owned" | "foreign" | "unknown" {
    const task = this.tasks.get(taskId);
    if (task) return task.parentSessionId === sessionId ? "owned" : "foreign";
    const owner = this.cleanedUpTaskOwners.get(taskId);
    if (owner !== undefined) return owner === sessionId ? "owned" : "foreign";
    return "unknown";
  }

  /**
   * Send a progress milestone `<system-reminder>` to the parent session.
   * Used by dispatch_progress tool when a 25/50/75/100% threshold is crossed.
   * Fire-and-forget — errors are silently caught.
   */
  async sendProgressMilestone(taskId: string, text: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) return;
    try {
      await this.client.prompt(task.parentSessionId, {
        ...(task.parentAgent ? { agent: task.parentAgent } : {}),
        parts: [{ type: "text", text }],
        noReply: true,
      });
    } catch {
      // Fire-and-forget — errors are non-critical
    }
  }

  // ── Delegated event handlers ──────────────────────────────────

  async handleSessionIdle(sessionId: string): Promise<void> {
    return this.lifecycle.handleSessionIdle(sessionId);
  }

  handleSessionStatus(sessionId: string, statusType: string): Promise<void> {
    return this.lifecycle.handleSessionStatus(sessionId, statusType);
  }

  handleMessageUpdated(sessionId: string): void {
    return this.lifecycle.handleMessageUpdated(sessionId);
  }

  async handleSessionError(sessionId: string, error: unknown): Promise<void> {
    return this.lifecycle.handleSessionError(sessionId, error);
  }

  async handleSessionDeleted(sessionId: string): Promise<void> {
    // Session-level usage belongs to the deleted session itself. Request-level
    // usage is keyed by the PARENT session: clearing it here for a child
    // session is a no-op for the key, while clearing the parent request when
    // the deleted session is itself a parent (or a nested task that owns
    // child requests) reclaims the entry correctly. Child deletion must never
    // reset the parent's request budget.
    const isTaskSession = this.sessionToTask.has(sessionId) ||
      [...this.tasks.values()].some((t) => t.sessionId === sessionId);
    const isParentSession = [...this.tasks.values()].some(
      (t) => t.parentSessionId === sessionId,
    );
    this.budgetTracker.removeSession(sessionId);
    if (!isTaskSession || isParentSession) {
      this.budgetTracker.removeRequest(sessionId);
    }
    sessionSignalLedger.clearSession(sessionId);
    return this.lifecycle.handleSessionDeleted(sessionId);
  }

  // ── Query methods ────────────────────────────────────────────

  getTask(taskId: string): DispatchTask | undefined {
    return this.tasks.get(taskId);
  }

  getTasksByParent(parentSessionId: string): DispatchTask[] {
    const ids = this.parentTasksIndex.get(parentSessionId);
    if (!ids || ids.size === 0) return [];
    const result: DispatchTask[] = [];
    for (const id of ids) {
      const task = this.tasks.get(id);
      if (task) result.push(task);
    }
    return result;
  }

  getAllTasks(): DispatchTask[] {
    return [...this.tasks.values()];
  }

  getMetricsSnapshot(): import("../persistence/metrics.ts").MetricsSnapshot {
    return metrics.snapshot();
  }

  isSyncSession(sessionId: string): boolean {
    const taskId = this.sessionToTask.get(sessionId);
    if (!taskId) return false;
    const task = this.tasks.get(taskId);
    return task?.mode === "sync";
  }

  getBudgetTracker(): BudgetTracker {
    return this.budgetTracker;
  }

  getBudgetStatus(parentSessionId: string): string {
    return this.budgetTracker.getStatus(parentSessionId);
  }

  getConfig(): Readonly<DispatchManagerConfig> {
    return this.config;
  }

  getEventState(): Map<string, import("../types.ts").TaskEventState> {
    return this.eventState;
  }

  getCheckpointStore(): FileSystemCheckpointStore {
    return this.checkpointStore;
  }

  getProgressStore(): InMemoryProgressStore {
    return this.progressStore;
  }

  /** Register a one-time listener for when a task enters a terminal state.
   *
   * If the task is already in a terminal status (completed/error/cancelled/timeout),
   * the callback fires immediately (async via microtask) to handle the listen-after-
   * terminate race — e.g. the loop coordinator registering after the worker has already finished.
   * Fire-once semantics are preserved: the callback is removed from the listener set
   * before the microtask fires, so notifyTerminated will not call it again. */
  onTaskTerminated(taskId: string, callback: (taskId: string, status: string) => void): (taskId: string, status: string) => void {
    let set = this.taskTerminatedListeners.get(taskId);
    if (!set) {
      set = new Set();
      this.taskTerminatedListeners.set(taskId, set);
    }
    set.add(callback);

    // Immediate-fire guard: if the task is already terminal, the normal
    // notifyTerminated path can never fire because it runs only when the
    // task transitions to terminal. Fire async via microtask to avoid
    // synchronous re-entrancy into the caller's registration stack frame.
    const task = this.getTask(taskId);
    if (task && (task.status === "completed" || task.status === "error" || task.status === "cancelled" || task.status === "timeout")) {
      // Remove from listener set immediately (fire-once — prevent double-fire
      // in case notifyTerminated somehow runs, though it won't for an already-terminal task)
      set.delete(callback);
      if (set.size === 0) {
        this.taskTerminatedListeners.delete(taskId);
      }
      queueMicrotask(() => {
        try {
          callback(taskId, task.status);
        } catch (err) {
          // Never let a misbehaving listener crash dispatch; keep it observable.
          debugLog(
            "lifecycle",
            taskId,
            `terminated listener failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    }

    return callback;
  }

  /** Remove a previously registered task-terminated listener. */
  removeTaskTerminatedListener(taskId: string, callback: (taskId: string, status: string) => void): void {
    const set = this.taskTerminatedListeners.get(taskId);
    if (!set) return;
    set.delete(callback);
    if (set.size === 0) {
      this.taskTerminatedListeners.delete(taskId);
    }
  }

  // ── Internal bridge methods (used by focused tests) ──
  // These one-liners delegate to lifecycle/orchestrator internals without
  // widening the manager's public API.

  get _dirty(): boolean { return this.orchestrator._dirty; }
  get _persistTimer(): ReturnType<typeof setTimeout> | undefined { return this.orchestrator._persistTimer; }
  get sweeperTimer(): ReturnType<typeof setInterval> | undefined { return this.orchestrator.sweeperTimer; }

  evaluateAndComplete(taskId: string, trigger: "idle-debounce" | "watchdog-reconcile" | "global-sweep" | "error-event" | "deleted-event", errorDetail?: string): Promise<void> { return this.lifecycle.evaluateAndComplete(taskId, trigger, errorDetail); }
  async handleTaskCompleted(taskId: string): Promise<void> { return this.lifecycle.handleTaskCompleted(taskId); }
  handleTaskError(taskId: string, error: string): void { this.lifecycle.handleTaskError(taskId, error); }
  handleTaskTimeout(taskId: string, reason: string): void { this.lifecycle.handleTaskTimeout(taskId, reason); }
  materializeResult(taskId: string): Promise<import("../types.ts").MaterializedResultRef> { return this.lifecycle.materializeResult(taskId); }
  materializeAndNotify(taskId: string): Promise<void> { return this.lifecycle.materializeAndNotify(taskId); }
  computeDepth(parentSessionId: string): number { return this.lifecycle.computeDepth(parentSessionId); }
  leaveRunning(taskId: string): void { this.lifecycle.leaveRunning(taskId); }
  persistState(): void { this.orchestrator.persistState(); }
  scheduleCleanup(taskId: string): void { this.orchestrator.scheduleCleanup(taskId); }
  transition(taskId: string, from: import("../types.ts").DispatchTaskStatus[], to: import("../types.ts").DispatchTaskStatus, fields?: Partial<Pick<DispatchTask, "error" | "completedAt">>): boolean { return this.orchestrator.transition(taskId, from, to, fields); }

  /**
   * Update role-scoped dispatch configs and the subagent→role key map at runtime.
   */
  updateDispatchConfigs(
    roleConfigs: ReadonlyMap<string, DispatchManagerConfig>,
    subagentRoleKey: Map<string, string>,
  ): void {
    this.roleConfigs = roleConfigs;
    this.subagentRoleKey = subagentRoleKey;
    // Propagate the new maps into the lifecycle deps — they were captured by
    // reference at construction, so rebinding the manager's fields alone would
    // leave effectiveConfigFor reading stale role mappings.
    this.lifecycle.setDispatchConfigs(roleConfigs, subagentRoleKey);
    // Hot reload can add/remove/change budget limits or the sampling interval;
    // re-arm the sampler so the new role configs take effect immediately.
    this.orchestrator.restartBudgetSampler();
  }

  setStoreDirectory(directory: string): void {
    this._directory = directory;
    // Release any lock (and its heartbeat interval) held by the previous
    // store before replacing it; otherwise the old lock file stays refreshed
    // by a live process indefinitely.
    this.store.unlock();
    this.store = new TaskStateStore(directory);
    this.metricsPersister = new MetricsPersister(directory);
    this.progressStore.setDirectory(directory);
    this.checkpointStore = new FileSystemCheckpointStore(directory);
    this.budgetTracker.setDirectory(directory);
    this.lifecycle.setDirectory(directory);
    this.orchestrator.setStore(this.store);
    this.orchestrator.setMetricsPersister(this.metricsPersister);
    this.orchestrator.setCheckpointStore(this.checkpointStore);
    this.orchestrator.setDirectory(directory);
  }

  /** Resolve the effective (role-scoped) dispatch config for a dispatched agent. */
  getEffectiveConfigForAgent(agentId: string): DispatchManagerConfig {
    const roleId = this.subagentRoleKey.get(agentId) ??
      (this.roleConfigs.has(agentId) ? agentId : undefined);
    return (roleId !== undefined ? this.roleConfigs.get(roleId) : undefined) ?? this.config;
  }

  /** True when the manager config or any role-scoped config declares a budget limit. */
  hasConfiguredBudgetLimits(): boolean {
    if (hasBudgetLimits(this.config)) return true;
    for (const config of this.roleConfigs.values()) {
      if (hasBudgetLimits(config)) return true;
    }
    return false;
  }

  /** Minimum configured budget sampling interval across manager/role configs. */
  getEffectiveBudgetSampleIntervalMs(): number {
    const intervals: number[] = [];
    if (hasBudgetLimits(this.config)) {
      intervals.push(this.config.budgetSampleIntervalMs ?? DEFAULT_BUDGET_SAMPLE_INTERVAL_MS);
    }
    for (const config of this.roleConfigs.values()) {
      if (!hasBudgetLimits(config)) continue;
      intervals.push(config.budgetSampleIntervalMs ?? DEFAULT_BUDGET_SAMPLE_INTERVAL_MS);
    }
    if (intervals.length === 0) {
      return this.config.budgetSampleIntervalMs ?? DEFAULT_BUDGET_SAMPLE_INTERVAL_MS;
    }
    return Math.min(...intervals);
  }

  setRecoverySnapshotProvider(
    provider: (() => import("../../recovery/types.ts").RecoveryMetricsSnapshot | null) | null,
  ): void {
    this.metricsPersister.setRecoverySnapshotProvider(provider);
  }
}
