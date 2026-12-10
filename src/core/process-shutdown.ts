/** Signal names the shutdown coordinator observes. */
export type ProcessShutdownSignal = "SIGINT" | "SIGTERM";

/** Minimal process surface needed by the coordinator (testable). */
export interface ProcessShutdownTarget {
  on(event: string, listener: (...args: any[]) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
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
}

const SIGNAL_NUMBERS: Record<ProcessShutdownSignal, number> = { SIGINT: 2, SIGTERM: 15 };

/**
 * Process-level shutdown coordination shared by every PluginCore in the
 * process. Listener installation is process-wide, but each registered core's
 * disposal is invoked exactly once; the flush runs once across exit/fatal/
 * signal paths. A signal is only translated into the host's default
 * termination when rolebox is the sole listener for it — otherwise the host
 * keeps ownership of termination.
 */
export class ProcessShutdownCoordinator {
  private readonly target: ProcessShutdownTarget;
  private readonly flushFn: () => void;
  private readonly onError: (message: string, error: unknown) => void;
  private readonly participants = new Set<() => void | Promise<void>>();
  private readonly listeners = new Map<string, (...args: any[]) => void>();
  private installed = false;
  private flushed = false;
  private disposing = false;

  constructor(options: ProcessShutdownCoordinatorOptions) {
    this.target = options.target ?? (process as unknown as ProcessShutdownTarget);
    this.flushFn = options.flush;
    this.onError = options.onError ?? (() => {});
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

    const exitListener = () => this.shutdown();
    this.addListener("exit", exitListener);

    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      const listener = () => this.handleSignal(signal);
      this.addListener(signal, listener);
    }
  }

  /** Flush once and begin disposal once; safe to call from any shutdown path. */
  shutdown(): void {
    if (!this.flushed) {
      this.flushed = true;
      try {
        this.flushFn();
      } catch (err) {
        this.onError("flush failed", err);
      }
    }
    if (!this.disposing) {
      this.disposing = true;
      for (const participant of [...this.participants]) {
        void this.invokeDispose(participant);
      }
    }
  }

  private async invokeDispose(participant: () => void | Promise<void>): Promise<void> {
    try {
      await participant();
    } catch (err) {
      this.onError("dispose failed", err);
    }
  }

  private addListener(event: string, listener: (...args: any[]) => void): void {
    try {
      this.target.on(event, listener);
      this.listeners.set(event, listener);
    } catch (err) {
      this.onError(`register ${event} listener failed`, err);
    }
  }

  private handleSignal(signal: ProcessShutdownSignal): void {
    this.shutdown();

    let count: number | undefined;
    try {
      count = this.target.listenerCount?.(signal);
    } catch (err) {
      this.onError("listenerCount failed", err);
    }
    // Unknown census or another host listener: the host owns termination.
    if (count === undefined || count > 1) return;

    const listener = this.listeners.get(signal);
    if (!listener) return;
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
  }
}
