/** Signal names the shutdown coordinator observes. */
export type ProcessShutdownSignal = "SIGINT" | "SIGTERM";

/** Minimal process surface needed by the coordinator (testable). */
export interface ProcessShutdownTarget {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  prependListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  listenerCount?(event: string): number;
  pid?: number;
  kill?(pid: number, signal: ProcessShutdownSignal): unknown;
}

export interface ProcessShutdownCoordinatorOptions {
  /** Synchronous best-effort flush of process-wide rolebox state. */
  flush: () => void;
  /** Listener target; defaults to the host process. */
  target?: ProcessShutdownTarget;
  /** Error sink for flush/dispose failures. */
  onError?: (message: string, error: unknown) => void;
  /** Upper bound for awaiting participant disposal on a signal path. */
  disposeTimeoutMs?: number;
}

const SIGNAL_NUMBERS: Record<ProcessShutdownSignal, number> = { SIGINT: 2, SIGTERM: 15 };
const DEFAULT_DISPOSE_TIMEOUT_MS = 5_000;

/**
 * Process-level shutdown coordination shared by every PluginCore in the
 * process. Listener installation is process-wide, but each registered core's
 * disposal is invoked exactly once; the flush runs once across exit/fatal/
 * signal paths. A signal is only translated into the host's default
 * termination when rolebox is the sole listener for it — otherwise the host
 * keeps ownership of termination.
 *
 * `exit` and fatal paths cannot await, so they call the synchronous
 * `flushSync()` only. The signal path calls `shutdown()`, which awaits every
 * registered disposer (bounded by `disposeTimeoutMs`) before removing the
 * signal listener and re-raising the signal; a slow async cleanup is therefore
 * not truncated by the re-raise.
 */
export class ProcessShutdownCoordinator {
  private readonly target: ProcessShutdownTarget;
  private readonly flushFn: () => void;
  private readonly onError: (message: string, error: unknown) => void;
  private readonly disposeTimeoutMs: number;
  private readonly participants = new Set<() => void | Promise<void>>();
  private readonly listeners = new Map<string, (...args: unknown[]) => void>();
  private installed = false;
  private flushed = false;
  private disposing = false;
  private disposalPromise: Promise<void> | undefined;
  private handlingSignal = false;

  constructor(options: ProcessShutdownCoordinatorOptions) {
    this.target = options.target ?? (process as unknown as ProcessShutdownTarget);
    this.flushFn = options.flush;
    this.onError = options.onError ?? (() => {});
    this.disposeTimeoutMs = options.disposeTimeoutMs ?? DEFAULT_DISPOSE_TIMEOUT_MS;
  }

  /** Register one core's disposer; returns an idempotent unregister hook. */
  register(dispose: () => void | Promise<void>): () => void {
    this.install();
    const participant = () => dispose();
    this.participants.add(participant);
    if (this.disposing) void this.invokeDispose(participant);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      this.participants.delete(participant);
    };
  }

  /** Install process listeners once. Idempotent. */
  install(): void {
    if (this.installed) return;
    this.installed = true;

    // `exit` listeners can only run synchronously; async disposers cannot be
    // awaited here, so this path performs the synchronous state flush only.
    const exitListener = () => this.flushSync();
    this.addListener("exit", exitListener);

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const listener = () => this.handleSignal(signal);
      this.addListener(signal, listener, true);
    }
  }

  /** Flush shared state once, synchronously. Safe to call from exit/fatal paths. */
  flushSync(): void {
    if (this.flushed) return;
    this.flushed = true;
    try {
      this.flushFn();
    } catch (err) {
      this.onError("flush failed", err);
    }
  }

  /**
   * Flush once, then await every registered disposer (or the timeout,
   * whichever comes first). Never rejects; failures and timeouts go through
   * onError.
   */
  async shutdown(): Promise<void> {
    this.flushSync();
    const disposal = this.startDisposal();
    await this.waitBounded(disposal);
  }

  private startDisposal(): Promise<void> {
    if (this.disposalPromise) return this.disposalPromise;
    this.disposing = true;
    const snapshot = [...this.participants];
    this.disposalPromise = Promise.all(
      snapshot.map((participant) => this.invokeDispose(participant)),
    ).then(() => {});
    return this.disposalPromise;
  }

  private async waitBounded(disposal: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        disposal,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            this.onError("dispose timed out", new Error(`shutdown exceeded ${this.disposeTimeoutMs}ms`));
            resolve();
          }, this.disposeTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async invokeDispose(participant: () => void | Promise<void>): Promise<void> {
    try {
      await participant();
    } catch (err) {
      this.onError("dispose failed", err);
    }
  }

  private addListener(event: string, listener: (...args: unknown[]) => void, prepend = false): void {
    try {
      // Observe signal ownership before any existing host once-listener has run.
      if (prepend && this.target.prependListener) this.target.prependListener(event, listener);
      else this.target.on(event, listener);
      this.listeners.set(event, listener);
    } catch (err) {
      this.onError(`register ${event} listener failed`, err);
    }
  }

  private isSoleListener(signal: ProcessShutdownSignal): boolean {
    try {
      return this.target.listenerCount?.(signal) === 1;
    } catch (err) {
      this.onError("listenerCount failed", err);
      return false;
    }
  }

  private async handleSignal(signal: ProcessShutdownSignal): Promise<void> {
    if (this.handlingSignal) return;
    this.handlingSignal = true;
    try {
      const wasSoleListener = this.isSoleListener(signal);
      await this.shutdown();

      const listener = this.listeners.get(signal);
      if (!listener || !wasSoleListener || !this.isSoleListener(signal)) return;

      const remove = this.target.off?.bind(this.target)
        ?? this.target.removeListener?.bind(this.target);
      try {
        remove?.(signal, listener);
        this.listeners.delete(signal);
      } catch (err) {
        this.onError(`remove ${signal} listener failed`, err);
      }

      const pid = this.target.pid ?? process.pid;
      try {
        this.target.kill?.(pid, signal);
      } catch (err) {
        this.onError(`re-raise ${signal} failed`, err);
        try {
          process.exitCode = 128 + SIGNAL_NUMBERS[signal];
        } catch {
          // Nothing else can be done without pre-empting host semantics.
        }
      }
    } catch (err) {
      this.onError("signal handling failed", err);
    } finally {
      this.handlingSignal = false;
    }
  }
}
