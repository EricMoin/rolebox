/**
 * Timer helpers shared by dispatch subsystems.
 *
 * Node timer handles expose `unref()`, while DOM-typed timers may be numeric
 * handles. Keep the feature probe in one typed helper instead of scattering
 * `any`/double casts at every timer creation site.
 *
 * The module also owns the shared timer-lifecycle primitives so every periodic
 * sweep, watchdog and keyed timeout uses the same registration, re-entrancy
 * guard and cleanup semantics:
 * - `ManagedInterval` — unref'd interval with idempotent start/stop and an
 *   exclusive runner that skips a tick while the previous async tick is still
 *   in flight.
 * - `scheduleKeyedTimeout` / `cancelKeyedTimeout` / `clearKeyedTimeouts` —
 *   keyed one-shot registries (cleanup, sidecar GC, debounce, watchdog).
 */

type TimerHandle = ReturnType<typeof setTimeout>;

function isUnrefable(value: unknown): value is { unref: () => void } {
  if (typeof value !== "object" || value === null) return false;
  if (!("unref" in value)) return false;
  return typeof value.unref === "function";
}

/** Call `unref()` when the timer handle supports it; otherwise no-op. */
export function unrefTimer(timer: unknown): void {
  if (isUnrefable(timer)) {
    timer.unref();
  }
}

/** Create an unref'd one-shot timeout handle. */
export function scheduleUnrefTimeout(delayMs: number, onExpire: () => void): TimerHandle {
  const timer = setTimeout(onExpire, delayMs);
  unrefTimer(timer);
  return timer;
}

/**
 * Register or replace a keyed one-shot timeout in `timers`.
 *
 * Replaces any existing timer for the same key (no stale callback can run),
 * removes the entry before invoking `onExpire`, and always `unref()`s.
 */
export function scheduleKeyedTimeout<K>(
  timers: Map<K, TimerHandle>,
  key: K,
  delayMs: number,
  onExpire: () => void,
): TimerHandle {
  cancelKeyedTimeout(timers, key);
  const timer = scheduleUnrefTimeout(delayMs, () => {
    if (timers.get(key) === timer) {
      timers.delete(key);
    }
    onExpire();
  });
  timers.set(key, timer);
  return timer;
}

/** Cancel and remove one keyed timeout, if present. */
export function cancelKeyedTimeout<K>(timers: Map<K, TimerHandle>, key: K): void {
  const existing = timers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
    timers.delete(key);
  }
}

/** Clear every keyed timeout and empty the registry. */
export function clearKeyedTimeouts<K>(timers: Map<K, TimerHandle>): void {
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
}

/** Minimal non-reentrant gate shared by interval ticks and direct entrypoints. */
export class ExclusiveRunner {
  private running = false;

  get inFlight(): boolean {
    return this.running;
  }

  /** Enter the critical section; false when already running. */
  tryStart(): boolean {
    if (this.running) return false;
    this.running = true;
    return true;
  }

  /** Leave the critical section. */
  finish(): void {
    this.running = false;
  }
}

export interface ManagedIntervalOptions {
  intervalMs: number;
  /** Tick body; may be async. */
  onTick: () => void | Promise<void>;
  /** Called when a tick throws or rejects. */
  onError?: (err: unknown) => void;
  /** Called when an overlapping tick is skipped (default exclusive=true). */
  onSkip?: () => void;
  /** Skip ticks while the previous tick is in flight (default true). */
  exclusive?: boolean;
}

function isPromiseLike(value: unknown): value is PromiseLike<void> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

/**
 * Unref'd interval with an idempotent lifecycle and overlapping-tick guard.
 *
 * `start()` arms the timer once until `stop()`/`dispose()`. The interval
 * callback returns the tick promise so externally captured timers can be
 * awaited; callers never observe unhandled rejections from tick failures.
 */
export class ManagedInterval {
  private handle: ReturnType<typeof setInterval> | undefined;
  private readonly gate = new ExclusiveRunner();
  private disposed = false;

  constructor(private readonly options: ManagedIntervalOptions) {}

  /** True while the underlying interval handle is armed. */
  isActive(): boolean {
    return this.handle !== undefined;
  }

  /** Underlying interval handle (undefined when stopped). */
  get timerHandle(): ReturnType<typeof setInterval> | undefined {
    return this.handle;
  }

  /** Arm the interval once; repeated calls are no-ops. */
  start(): void {
    if (this.disposed || this.handle !== undefined) return;
    this.handle = setInterval(() => this.runTick(), this.options.intervalMs);
    unrefTimer(this.handle);
  }

  /** Stop the interval, allowing a later `start()`. */
  stop(): void {
    if (this.handle !== undefined) {
      clearInterval(this.handle);
      this.handle = undefined;
    }
  }

  /** Terminal teardown: stop the interval and reject future starts/ticks. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  /**
   * Execute one tick through the exclusive guard. Exposed for deterministic
   * tests and maintained as the interval callback body.
   */
  runTick(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const exclusive = this.options.exclusive ?? true;
    if (exclusive && !this.gate.tryStart()) {
      this.options.onSkip?.();
      return Promise.resolve();
    }
    const finish = () => {
      if (exclusive) this.gate.finish();
    };

    let result: void | Promise<void>;
    try {
      result = this.options.onTick();
    } catch (err) {
      finish();
      this.reportError(err);
      return Promise.resolve();
    }

    if (isPromiseLike(result)) {
      return Promise.resolve(result)
        .then(
          () => undefined,
          (err: unknown) => {
            this.reportError(err);
          },
        )
        .finally(finish);
    }
    finish();
    return Promise.resolve();
  }

  private reportError(err: unknown): void {
    this.options.onError?.(err);
  }
}
