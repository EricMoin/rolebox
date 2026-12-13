import type { ISessionClient } from "../../platform/ports/session-client.ts";
import type {
  DispatchTask,
  DispatchTaskStatus,
  TaskEventState,
} from "../types.ts";
import {
  DEFAULT_CHECKPOINT_TTL_MS,
  OUTBOX_SWEEP_INTERVAL_MS,
} from "../config.ts";
import { TaskWatchdogManager } from "../core/watchdog.ts";
import { SessionMonitor } from "./session-monitor.ts";
import { MetricsPersister } from "../persistence/metrics-persister.ts";
import { BudgetTracker } from "../budget/budget-tracker.ts";
import type { TaskStateStore } from "../persistence/task-store.ts";
import type { NotificationState } from "../notification.ts";
import {
  ORPHAN_SIDECAR_RETENTION_MS,
  extractResultBlock,
  readResultSidecar,
  cleanupOrphanSidecarsAsync,
} from "./result-extractor.ts";
import { debugLog } from "../core/debug-log.ts";
import {
  ManagedInterval,
  clearKeyedTimeouts,
} from "../core/timer-utils.ts";
import { startBudgetSampler } from "../budget/budget-sampler.ts";
import { transitionTask, pruneCompletedSyncSessions } from "../core/lifecycle-shared.ts";
import {
  cleanupTask as cleanupTaskFn,
  scheduleCleanup as scheduleCleanupFn,
  persistState as persistStateFn,
  addToOutbox as addToOutboxFn,
  flushPersist as flushPersistFn,
  flushStateSync as flushStateSyncFn,
} from "../persistence/persist-helpers.ts";
import { recoverOrchestrator } from "./recovery-orchestrator.ts";
import type { CheckpointStore } from "../types.checkpoint.ts";
import type { ProgressStore } from "../types.progress.ts";
import type { ParentTasksIndex } from "../core/lifecycle-shared.ts";
import {
  OrchestratorRuntime,
  type OrchestratorResources,
} from "./orchestrator-runtime.ts";
import {
  hasConfiguredBudgetLimits,
  type OrchestratorConfigDeps,
  type OrchestratorRoleConfigDeps,
} from "./orchestrator-config.ts";

export interface CompletionOrchestratorDeps extends OrchestratorConfigDeps {
  /** Live role-scoped config/budget lookups (always wired by DispatchManager). */
  roleConfig: OrchestratorRoleConfigDeps;

  // ── Shared state maps owned by DispatchManager ──────────────────
  /** Live task records shared with lifecycle/cancellation. */
  tasks: Map<string, DispatchTask>;
  /** Per-task evaluation bookkeeping (observations/fetch failures). */
  eventState: Map<string, TaskEventState>;
  /** Task session → task id routing index. */
  sessionToTask: Map<string, string>;
  /** Task IDs whose terminal notification awaits outbox delivery. */
  notifyOutbox: Set<string>;
  /** Per-task cleanup (TTL) timers. */
  cleanupTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** Per-task sidecar result GC timers. */
  sidecarGCTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** Cleaned-up task ids → cleanup timestamp (bounded history). */
  cleanedUpTasks: Map<string, number>;
  /** Parent-session ownership for cleaned-up tasks (session isolation). */
  cleanedUpTaskOwners: Map<string, string>;
  /** Per-task deferred idle-debounce timers. */
  deferredIdleTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** Task IDs currently inside a parent-notification call. */
  pendingNotifications: Set<string>;
  /** Retained completed-sync continuations and their eviction bookkeeping. */
  completedSyncSessions: Map<string, string>;
  completedSyncSessionsSetAt: Map<string, number>;
  completedSyncOwners: Map<string, string>;
  /** Parent → task IDs index shared with lifecycle for O(1) queries. */
  parentTasksIndex: ParentTasksIndex;
  /** Inflight running task count per parentSessionId (shared with lifecycle). */
  inflightByParent: Map<string, number>;
  /** Oldest running-task startedAt per parentSessionId (shared with lifecycle). */
  oldestStartedAtByParent: Map<string, number>;

  // ── Collaborators ──────────────────────────────────────────────
  client: ISessionClient;
  watchdog: TaskWatchdogManager;
  sessionMonitor: SessionMonitor;
  budgetTracker: BudgetTracker;
  notificationState: NotificationState;
  progressStore: ProgressStore;

  // ── Callbacks ──────────────────────────────────────────────────
  /** Callback to get inflight count for the sweeper. */
  getInflightCount: (parentSessionId: string) => number;
  /** Callback for sending completion notifications (routes through DispatchManager.notifyCompletion). */
  sendNotification: (task: DispatchTask, remainingTasks: number, resultText?: string) => Promise<boolean>;
  /** Callback to cancel a task from the budget sampler. */
  cancelTask: (taskId: string) => Promise<boolean>;
}

/**
 * Internal bridge surface exposed by CompletionOrchestrator for the
 * DispatchManager facade and focused tests. Mutable persistence state lives in
 * OrchestratorRuntime; retargetable resources are updated through the setters.
 */
export interface OrchestratorBridge {
  readonly _dirty: boolean;
  readonly _persistTimer: ReturnType<typeof setTimeout> | undefined;
  readonly sweeperTimer: ReturnType<typeof setInterval> | undefined;
  transition(
    taskId: string,
    from: DispatchTaskStatus[],
    to: DispatchTaskStatus,
    fields?: Partial<Pick<DispatchTask, "error" | "completedAt">>,
  ): boolean;
  setStore(store: TaskStateStore): void;
  setMetricsPersister(persister: MetricsPersister): void;
  setCheckpointStore(store: CheckpointStore): void;
  setDirectory(directory: string): void;
}

/**
 * Owns all completion-orchestration responsibilities that were formerly
 * private methods of DispatchManager: persistence, sweeper, budget sampler,
 * recovery, and the shared-state cleanup / transition primitives.
 *
 * Stable shared Map/Set references live on `CompletionOrchestratorDeps`;
 * mutable resources and persistence/timer state live in the private
 * `OrchestratorRuntime`.
 */
export class CompletionOrchestrator implements OrchestratorBridge {
  private d: CompletionOrchestratorDeps;
  private runtime: OrchestratorRuntime;
  private _recovered = false;
  private sweeper: ManagedInterval | undefined;
  private budgetSampler: ManagedInterval | undefined;

  get _dirty(): boolean { return this.runtime.dirty; }

  get _persistTimer(): ReturnType<typeof setTimeout> | undefined {
    return this.runtime.persistTimer;
  }

  get sweeperTimer(): ReturnType<typeof setInterval> | undefined {
    return this.sweeper?.timerHandle;
  }

  /** Current checkpoint store (retargeted together with the manager). */
  get checkpointStore(): CheckpointStore {
    return this.runtime.checkpointStore;
  }

  /** Current workspace state directory used by the sweeper/sidecar GC. */
  get directory(): string {
    return this.runtime.directory;
  }

  constructor(deps: CompletionOrchestratorDeps, resources: OrchestratorResources) {
    this.d = deps;
    this.runtime = new OrchestratorRuntime(resources);
  }

  // ── Dispose ───────────────────────────────────────────────────

  dispose(): void {
    this.stopSweeper();
    this.stopBudgetSampler();
    this.runtime.cancelPersistTimer();
  }

  /**
   * True while the periodic pipelines that keep the manager operational are
   * armed: the outbox sweeper, plus the budget sampler whenever a budget limit
   * is configured (startBudgetSampler legitimately returns no timer when no
   * limit is set — that absence must not read as a stopped pipeline).
   * The persist timer is deliberately excluded: it is undefined whenever state
   * is clean.
   */
  isRunning(): boolean {
    return (
      this.isSweeperArmed() &&
      (!this.hasBudgetLimits() || this.isBudgetSamplerArmed())
    );
  }

  private isSweeperArmed(): boolean {
    return this.sweeper?.isActive() ?? false;
  }

  /** True while the budget sampler timer is armed. */
  isBudgetSamplerArmed(): boolean {
    return this.budgetSampler?.isActive() ?? false;
  }

  /** True when any of the five budget limits is configured (manager or role-scoped). */
  hasBudgetLimits(): boolean {
    return hasConfiguredBudgetLimits(this.d);
  }

  // ── Cleanup ────────────────────────────────────────────────────

  cleanupTask(taskId: string): void {
    cleanupTaskFn(this.d, this.runtime, taskId);
  }

  scheduleCleanup(taskId: string): void {
    scheduleCleanupFn(this.d, this.runtime, taskId);
  }

  // ── Persistence ────────────────────────────────────────────────

  persistState(): void {
    persistStateFn(this.d, this.runtime);
  }

  addToOutbox(taskId: string): void {
    addToOutboxFn(this.d, this.runtime, taskId);
  }

  async flushPersist(): Promise<void> {
    await flushPersistFn(this.d, this.runtime);
  }

  flushPersistSync(): void {
    flushStateSyncFn(this.d, this.runtime);
    this.stopBudgetSampler();
    this.stopSweeper();
    clearKeyedTimeouts(this.d.sidecarGCTimers);
    clearKeyedTimeouts(this.d.deferredIdleTimers);
    clearKeyedTimeouts(this.d.cleanupTimers);
    this.d.watchdog.dispose();
  }

  // ── Sweeper ────────────────────────────────────────────────────

  startSweeper(): void {
    if (this.isSweeperArmed()) return;
    const interval = this.d.config.outboxSweepIntervalMs ?? OUTBOX_SWEEP_INTERVAL_MS;
    const sweeper = new ManagedInterval({
      intervalMs: interval,
      onTick: () => this.runSweeperTick(),
      onSkip: () => debugLog("sweeper", "*", "tick skipped — previous tick still in flight"),
      onError: (err) => {
        debugLog("sweeper", "*", `sweeper tick failed: ${err instanceof Error ? err.message : String(err)}`);
      },
    });
    sweeper.start();
    this.sweeper = sweeper;
  }

  private stopSweeper(): void {
    if (this.sweeper) {
      this.sweeper.dispose();
      this.sweeper = undefined;
    }
  }

  private async runSweeperTick(): Promise<void> {
    // Periodic sync-session continuation TTL eviction (long-lived hosts).
    pruneCompletedSyncSessions(
      this.d.completedSyncSessions,
      this.d.completedSyncSessionsSetAt,
      undefined,
      undefined,
      this.d.completedSyncOwners,
    );
    // Fire-and-forget periodic checkpoint cleanup (never blocks outbox processing).
    // Checkpoints have their own 24h TTL; task TTL must not silently delete them.
    this.runtime.checkpointStore.cleanupExpired(DEFAULT_CHECKPOINT_TTL_MS).catch((err) => {
      debugLog("sweeper", "*", `checkpoint cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    // Start the async orphan sidecar scan concurrently so a large results
    // directory neither blocks the event loop nor delays outbox processing.
    const orphanCleanup = cleanupOrphanSidecarsAsync(
      this.runtime.directory,
      this.d.tasks,
      this.d.config.resultRetentionMs ?? ORPHAN_SIDECAR_RETENTION_MS,
    ).catch((err) => {
      debugLog("sweeper", "*", `orphan sidecar cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    });
    let outboxChanged = false;
    for (const taskId of this.d.notifyOutbox) {
      const task = this.d.tasks.get(taskId);
      if (!task || this.d.notificationState.hasSent(taskId)) {
        this.d.notifyOutbox.delete(taskId);
        outboxChanged = true;
        continue;
      }
      let sweeperResultText: string | undefined;
      if (task.result?.sidecarPath && !task.result.fetchError) {
        try {
          const sidecarText = readResultSidecar(task.result.sidecarPath);
          if (sidecarText !== null) {
            sweeperResultText = extractResultBlock(sidecarText).result;
          }
        } catch (err) {
          debugLog("sweeper", taskId, `sidecar read failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      try {
        const sent = await this.d.sendNotification(task, 0, sweeperResultText);
        if (sent) {
          this.d.notifyOutbox.delete(taskId);
          outboxChanged = true;
        }
      } catch (err) {
        debugLog("sweeper", taskId, `outbox notify failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await orphanCleanup;
    if (outboxChanged) {
      this.persistState();
    }
  }

  // ── Budget sampler ─────────────────────────────────────────────

  startBudgetSampler(): void {
    this.budgetSampler = startBudgetSampler(this.d);
  }

  stopBudgetSampler(): void {
    if (this.budgetSampler) {
      this.budgetSampler.dispose();
      this.budgetSampler = undefined;
    }
  }

  /** Stop and re-arm the budget sampler using the current config gates. */
  restartBudgetSampler(): void {
    this.stopBudgetSampler();
    this.startBudgetSampler();
  }

  // ── Recovery ───────────────────────────────────────────────────

  async recover(): Promise<void> {
    await recoverOrchestrator(
      this.d,
      this.runtime,
      () => this._recovered,
      () => { this._recovered = true; },
      (taskId) => this.scheduleCleanup(taskId),
      (taskId) => this.cleanupTask(taskId),
      () => this.persistState(),
    );
  }

  // ── Transition ─────────────────────────────────────────────────

  transition(
    taskId: string,
    from: DispatchTaskStatus[],
    to: DispatchTaskStatus,
    fields?: Partial<Pick<DispatchTask, "error" | "completedAt">>,
  ): boolean {
    return transitionTask(this.d, taskId, from, to, fields);
  }

  // ── Bridge setter methods (mutate runtime resources from DispatchManager) ──

  setStore(store: TaskStateStore): void {
    this.runtime.setStore(store);
  }

  setMetricsPersister(persister: MetricsPersister): void {
    this.runtime.setMetricsPersister(persister);
  }

  setCheckpointStore(store: CheckpointStore): void {
    this.runtime.setCheckpointStore(store);
  }

  setDirectory(directory: string): void {
    this.runtime.setDirectory(directory);
  }
}
