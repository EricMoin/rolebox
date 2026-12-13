/**
 * TaskWatchdogManager — 3-tier timer orchestration for the dispatch subsystem.
 *
 * Replaces the old GlobalPoller's inline timer management with a dedicated
 * coordinator that operates purely via dependency-injected callbacks.
 *
 * Tier 1: Per-task reconcile watchdog   (setTimeout, self-resetting)
 * Tier 2: Global sweep                   (setInterval, starts/ends with task count)
 * Tier 3: Idle debounce                  (setTimeout, per-task)
 *
 * No imports from SDK or manager.ts — this is pure timer management.
 */

import { debugLog } from "./debug-log.ts";
import {
  GLOBAL_SWEEP_INTERVAL_MS,
  IDLE_DEBOUNCE_MS,
  WATCHDOG_INTERVAL_MS,
} from "../config.ts";
import {
  ManagedInterval,
  cancelKeyedTimeout,
  clearKeyedTimeouts,
  scheduleKeyedTimeout,
} from "./timer-utils.ts";

export interface TaskWatchdogDeps {
  /** Called when a task's reconcile watchdog fires. */
  onReconcile: (taskId: string) => void | Promise<void>;
  /** Called for every running task on each global sweep tick. */
  onSweep: (taskId: string) => void | Promise<void>;
  /** Called when a task's idle debounce timer elapses. */
  onDebounceElapsed: (taskId: string) => void | Promise<void>;
}

export interface TaskWatchdogConfig {
  /** Per-task reconcile watchdog interval (ms); non-positive/non-finite falls back to the default. */
  watchdogIntervalMs: number;
  /** Global sweep interval (ms); non-positive/non-finite falls back to the default. */
  globalSweepIntervalMs: number;
  /** Idle debounce delay (ms); non-positive/non-finite falls back to the default. */
  idleDebounceMs: number;
}

/** Use `value` only when it is a positive finite interval, else `fallback`. */
function positiveIntervalOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export class TaskWatchdogManager {
  private deps: TaskWatchdogDeps;
  private config: TaskWatchdogConfig;

  /** Per-task reconcile watchdog timeout handles. */
  private watchdogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Per-task idle debounce timeout handles. */
  private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Tasks with a currently-pending debounce timer. */
  private pendingDebounce = new Set<string>();
  /** Registered task IDs. */
  private registeredTasks = new Set<string>();
  /** Tasks whose callback is currently executing (per-task re-entrancy guard). */
  private inFlightTasks = new Set<string>();

  /** Global sweep interval. */
  private sweepInterval: ManagedInterval | null = null;
  /** Track whether dispose() was called to prevent re-entry. */
  private disposed = false;

  constructor(deps: TaskWatchdogDeps, config: TaskWatchdogConfig) {
    this.deps = deps;
    this.config = {
      watchdogIntervalMs: positiveIntervalOr(config.watchdogIntervalMs, WATCHDOG_INTERVAL_MS),
      globalSweepIntervalMs: positiveIntervalOr(config.globalSweepIntervalMs, GLOBAL_SWEEP_INTERVAL_MS),
      idleDebounceMs: positiveIntervalOr(config.idleDebounceMs, IDLE_DEBOUNCE_MS),
    };
  }

  // ── Public API ──────────────────────────────────────────────────────

  /**
   * Register a running task: start its watchdog.
   * Starts the global sweep if this is the first task.
   * Idempotent — calling twice for the same taskId is a no-op.
   */
  registerTask(taskId: string): void {
    if (this.disposed) return;
    if (this.registeredTasks.has(taskId)) return;

    this.registeredTasks.add(taskId);
    this._startWatchdog(taskId);

    if (this.registeredTasks.size === 1) {
      this._startGlobalSweep();
    }
  }

  /**
   * Remove a task: clear its watchdog and debounce timers.
   * Stops the global sweep if this was the last task.
   */
  unregisterTask(taskId: string): void {
    if (this.disposed) return;

    this.registeredTasks.delete(taskId);
    this._clearWatchdog(taskId);
    this._clearDebounce(taskId);

    if (this.registeredTasks.size === 0) {
      this._stopGlobalSweep();
    }
  }

  /** Reset a task's watchdog timer (called on every routed event). No-op if not registered. */
  resetWatchdog(taskId: string): void {
    if (this.disposed || !this.registeredTasks.has(taskId)) return;

    this._clearWatchdog(taskId);
    this._startWatchdog(taskId);
  }

  /** Start the idle-debounce timer for a task. Replaces any existing one. */
  startDebounce(taskId: string): void {
    if (this.disposed || !this.registeredTasks.has(taskId)) return;

    this._clearDebounce(taskId);

    scheduleKeyedTimeout(this.debounceTimers, taskId, this.config.idleDebounceMs, () => {
      this.pendingDebounce.delete(taskId);
      void this._runGuarded(taskId, () => this.deps.onDebounceElapsed(taskId));
    });
    this.pendingDebounce.add(taskId);
  }

  /** Cancel a task's debounce timer (task resumed). No-op if none. */
  cancelDebounce(taskId: string): void {
    this._clearDebounce(taskId);
  }

  /** True if a debounce timer is currently pending for this task. */
  isDebouncing(taskId: string): boolean {
    return this.pendingDebounce.has(taskId);
  }

  /** Clear ALL timers (watchdogs, debounces, global sweep). Safe to call multiple times. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    // Clear all per-task watchdogs
    clearKeyedTimeouts(this.watchdogTimers);

    // Clear all debounce timers
    clearKeyedTimeouts(this.debounceTimers);
    this.pendingDebounce.clear();

    // Stop global sweep
    this._stopGlobalSweep();

    // Clear task registry
    this.registeredTasks.clear();
    this.inFlightTasks.clear();
  }

  // ── Test hooks (do not call in production code) ──────────────────────

  /** Directly fire the reconcile callback for a task, emulating a watchdog timeout. */
  triggerWatchdog(taskId: string): void | Promise<void> {
    if (this.disposed || !this.registeredTasks.has(taskId)) return;
    return this._runGuarded(taskId, () => this.deps.onReconcile(taskId));
  }

  /** Directly fire the sweep callback for all registered tasks. */
  triggerSweep(): void | Promise<void> {
    if (this.disposed) return;
    const promises: Array<Promise<void>> = [];
    for (const taskId of this.registeredTasks) {
      promises.push(this._runGuarded(taskId, () => this.deps.onSweep(taskId)));
    }
    if (promises.length === 0) return;
    return Promise.all(promises).then(() => {});
  }

  /** Directly fire the debounce callback for a task, emulating debounce timer expiry. */
  triggerDebounce(taskId: string): void | Promise<void> {
    if (this.disposed) return;
    if (!this.pendingDebounce.has(taskId)) return;
    this.pendingDebounce.delete(taskId);
    this._clearDebounce(taskId);
    return this._runGuarded(taskId, () => this.deps.onDebounceElapsed(taskId));
  }

  /** Return a snapshot of currently-registered task IDs (for test assertions). */
  getRegisteredTaskIds(): string[] {
    return [...this.registeredTasks];
  }

  // ── Private helpers ─────────────────────────────────────────────────

  /** Start the per-task reconcile watchdog (self-resetting setTimeout). */
  private _startWatchdog(taskId: string): void {
    if (this.disposed) return;

    scheduleKeyedTimeout(this.watchdogTimers, taskId, this.config.watchdogIntervalMs, () => {
      void this._runGuarded(taskId, () => this.deps.onReconcile(taskId));
      // Re-set if still registered
      if (this.registeredTasks.has(taskId) && !this.disposed) {
        this._startWatchdog(taskId);
      }
    });
  }

  /** Clear a task's watchdog timer. */
  private _clearWatchdog(taskId: string): void {
    cancelKeyedTimeout(this.watchdogTimers, taskId);
  }

  /** Clear a task's debounce timer and remove from pending set. */
  private _clearDebounce(taskId: string): void {
    cancelKeyedTimeout(this.debounceTimers, taskId);
    this.pendingDebounce.delete(taskId);
  }

  /** Start the global sweep interval. */
  private _startGlobalSweep(): void {
    if (this.sweepInterval !== null || this.disposed) return;

    this.sweepInterval = new ManagedInterval({
      intervalMs: this.config.globalSweepIntervalMs,
      onTick: () => {
        for (const taskId of this.registeredTasks) {
          void this._runGuarded(taskId, () => this.deps.onSweep(taskId));
        }
      },
      onError: (err) => this._logError("sweep", err),
    });
    this.sweepInterval.start();
  }

  /** Stop the global sweep interval. */
  private _stopGlobalSweep(): void {
    if (this.sweepInterval !== null) {
      this.sweepInterval.dispose();
      this.sweepInterval = null;
    }
  }

  /**
   * Run a per-task callback at most once at a time for a given task.
   * Errors never escape; overlapping invocations are skipped and logged.
   */
  private _runGuarded(taskId: string, fn: () => void | Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlightTasks.has(taskId)) {
      debugLog("watchdog", taskId, "callback skipped — previous invocation still in flight");
      return Promise.resolve();
    }
    this.inFlightTasks.add(taskId);
    const finish = () => {
      this.inFlightTasks.delete(taskId);
    };

    let result: void | Promise<void>;
    try {
      result = fn();
    } catch (err) {
      finish();
      this._logError(taskId, err);
      return Promise.resolve();
    }

    if (isPromiseLike(result)) {
      return Promise.resolve(result)
        .then(
          () => undefined,
          (err: unknown) => {
            this._logError(taskId, err);
          },
        )
        .finally(finish);
    }
    finish();
    return Promise.resolve();
  }

  private _logError(_taskId: string, err: unknown): void {
    debugLog("watchdog", "*", `error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}
