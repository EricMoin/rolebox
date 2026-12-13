/**
 * Run settlement registry for the dsh loop dispatch adapter.
 *
 * Extracted from `dispatch.ts` with identical lifecycle and degradation
 * semantics: one map owns the live task records, their one-time termination
 * listeners, the per-run hard-timeout timer and the dispatch-parent index used
 * by `resolveSessionChain`. `DshDispatchAdapter` remains the façade for every
 * public export and method surface; this module owns the registry mechanics so
 * the adapter itself only composes and starts runs.
 *
 * @module
 */

import type { DispatchTask } from "../../../../dispatch/types.ts";
import type { Logger } from "../../../../logger.ts";
import type { DshSubagentResult, DshSubagentRun } from "../roles/agent-registrar.ts";
import { sessionSignalLedger } from "../../../../signal/session-signal-ledger.ts";
import { SYNTHETIC_ANSWER_SIGNAL } from "../../../../signal/signal-constants.ts";
import { setBoundedMap } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import type { TaskTerminatedCallback } from "./dispatch-contracts.ts";
import { blocksToText, materializeDshResult, readMaterializedText } from "./dispatch-results.ts";

/** Per-run bookkeeping for the loop dispatch adapter. */
interface DshTaskEntry {
  /** The live DispatchTask record (status mutates as the run settles). */
  task: DispatchTask;
  /** The dsh run handle (`SubagentRun` — dispose() is the abort surface). */
  run: DshSubagentRun;
  /** Raw output text kept as an in-memory fallback for a failed sidecar read. */
  outputText?: string;
  /** One-time termination listeners (fire-once semantics). */
  listeners: Set<TaskTerminatedCallback>;
  /**
   * Settles when the task reaches a terminal status. Deliberately NOT tied to
   * the run's `result` promise — a cancelled/aborted run may never settle its
   * result promise (the provider resolves it only on genuine completion), so
   * `getRoundResult` must not hang on cancellation.
   */
  done: Promise<void>;
  /** Resolves {@link DshTaskEntry.done} (terminal settle). */
  doneResolve: () => void;
  /** Per-run hard-timeout timer; cleared on every terminal transition. */
  timeoutTimer?: ReturnType<typeof setTimeout>;
}

/** Dispatch statuses that end a task. */
const TERMINAL_STATUSES = new Set<string>([
  "completed",
  "error",
  "cancelled",
  "timeout",
]);

/** Inputs for registering one started dsh run. */
export interface DshStartedRunRecord {
  readonly run: DshSubagentRun;
  readonly agent: string;
  readonly prompt: string;
  readonly description: string | undefined;
  readonly parentSessionId: string;
  readonly timeoutMs?: number;
}

export interface DshRunSettlementRegistryOptions {
  readonly directory: string;
  readonly log: Pick<Logger, "warn" | "debug">;
  readonly maxRetainedTasks: number;
  readonly maxChildParentEntries: number;
}

/**
 * Registry of dsh runs started by the loop dispatch adapter.
 *
 * It owns task records, result/settlement translation, timeout enforcement,
 * termination listeners and the child→parent session index. The adapter
 * delegates every registry-facing method here while keeping its public façade
 * unchanged.
 */
export class DshRunSettlementRegistry {
  private readonly tasks = new Map<string, DshTaskEntry>();
  /**
   * Dispatch-parent index: child session id (a `SubagentRun.id`) → the parent
   * session recorded at spawn (`parentSessionId`). Lets a caller walk a
   * dispatched child's session chain up to the outermost live session (see
   * {@link resolveSessionChain}). Entries are never evicted (the run registry
   * itself is lifetime-long), so a chain resolved after the child agent's
   * session has ended still resolves.
   */
  private readonly childToParent = new Map<string, string>();

  constructor(private readonly options: DshRunSettlementRegistryOptions) {}

  /** Bind terminal task records, evicting the oldest completed entries first. */
  private pruneTasks(keepId?: string): void {
    if (this.tasks.size <= this.options.maxRetainedTasks) return;
    for (const [id, entry] of this.tasks) {
      if (this.tasks.size <= this.options.maxRetainedTasks) break;
      if (id === keepId) continue;
      if (entry.task.status === "running") continue;
      this.tasks.delete(id);
    }
  }

  /**
   * Register one started run and wire settlement + optional hard timeout.
   *
   * The returned task is the live record the adapter hands back to the loop
   * coordinator; its fields mutate as the run settles.
   */
  registerStartedRun(input: DshStartedRunRecord): DispatchTask {
    const { run, agent, prompt, description, parentSessionId, timeoutMs } = input;
    const id = run.id;
    // Record the dispatch-parent edge BEFORE any settlement can fire so the
    // chain is resolvable even if the run settles immediately.
    setBoundedMap(this.childToParent, id, parentSessionId, this.options.maxChildParentEntries);
    const task: DispatchTask = {
      id,
      sessionId: id,
      parentSessionId,
      depth: 0,
      status: "running",
      agent,
      prompt,
      description,
      startedAt: new Date(),
      progress: { lastUpdate: new Date(), toolCalls: 0 },
      priority: 0,
    };
    let doneResolve!: () => void;
    const done = new Promise<void>((resolveDone) => {
      doneResolve = resolveDone;
    });
    const entry: DshTaskEntry = {
      task,
      run,
      listeners: new Set(),
      done,
      doneResolve,
    };
    this.tasks.set(id, entry);
    this.pruneTasks(id);
    // Fire-and-forget: translate the run's result into a task status when the
    // provider settles it. The registry's `done` is resolved separately by the
    // terminal-settle paths, so cancellation never hangs `getRoundResult`.
    void this.wireRunSettlement(id, run).catch((err) => {
      this.options.log.warn("dsh subagent settlement wiring failed", { id, error: errorText(err) });
    });

    // Per-run hard timeout (node `budget.timeout_ms` / loop round timeout).
    // dsh's SubagentStartRequest has no native timeout field — enforce with a
    // timer that settles the run as `timeout` (documented degradation for the
    // missing native capability).
    if (timeoutMs !== undefined && timeoutMs > 0) {
      const timer = setTimeout(() => {
        this.forceSettle(
          id,
          "timeout",
          `dsh subagent run exceeded its ${timeoutMs}ms timeout`,
        );
      }, timeoutMs);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref?: () => unknown }).unref?.();
      }
      entry.timeoutTimer = timer;
    }
    return task;
  }

  /**
   * Wire the run's `result` promise into the registry: on settle, translate
   * the dsh stopReason into a DispatchTask status, materialize output, and
   * fire termination listeners. The returned promise never rejects and every
   * path still reaches {@link finishTerminal}.
   */
  private wireRunSettlement(id: string, run: DshSubagentRun): Promise<void> {
    return Promise.resolve()
      .then(() => run.result)
      .then(
        (value) => {
          this.settleFromResult(id, value);
        },
        (err) => {
          this.options.log.warn("dsh subagent run result rejected", { id, error: errorText(err) });
          this.settleError(id, err);
        },
      )
      .catch((err) => {
        this.options.log.warn("dsh subagent settlement handler failed", { id, error: errorText(err) });
      });
  }

  /** Translate a resolved dsh SubagentResult into a task status + output. */
  private settleFromResult(id: string, result: DshSubagentResult): void {
    const entry = this.tasks.get(id);
    if (!entry || entry.task.status !== "running") return; // superseded/cancelled
    const task = entry.task;
    try {
      const outputText = blocksToText(result?.output);
      switch (result?.stopReason) {
        case "completed":
          task.status = "completed";
          task.completedAt = new Date();
          entry.outputText = outputText;
          task.result = materializeDshResult(id, outputText, this.options.directory, this.options.log);
          this.recordTerminatingSignal(task);
          break;
        case "aborted":
          task.status = "cancelled";
          task.completedAt = new Date();
          break;
        case "max-tokens":
          task.status = "timeout";
          task.completedAt = new Date();
          task.error = outputText || "dsh subagent exceeded max-tokens";
          break;
        case "error":
        case "refusal":
        default: {
          task.status = "error";
          task.completedAt = new Date();
          task.error =
            outputText ||
            (result?.stopReason === "refusal"
              ? "dsh subagent refused the task"
              : "dsh subagent errored");
          break;
        }
      }
      this.options.log.debug("dsh subagent run settled", { id, status: task.status });
    } catch (error) {
      task.status = "error";
      task.completedAt = new Date();
      task.error = errorText(error);
      this.options.log.warn("dsh subagent settlement failed", { id, error: task.error });
    } finally {
      try {
        this.disposeRun(entry.run, id);
      } finally {
        this.finishTerminal(id);
      }
    }
  }

  /** Best-effort disposal of a run handle; never throws and accepts non-promises. */
  private disposeRun(run: DshSubagentRun, id: string): void {
    try {
      if (typeof run.dispose !== "function") return;
      const result: unknown = run.dispose();
      if (result !== null && typeof result === "object" && "then" in result
        && typeof (result as { then?: unknown }).then === "function") {
        void Promise.resolve(result).catch((err) => {
          this.options.log.warn("dsh subagent run dispose failed", { id, error: errorText(err) });
        });
      }
    } catch (err) {
      this.options.log.warn("dsh subagent run dispose failed", { id, error: errorText(err) });
    }
  }

  /**
   * Record the run's terminating signal on the task before it settles, with
   * parity to the completion evaluator (`completion-evaluator.ts` sets
   * `task.terminatingSignal` on the in-process / opencode / pi paths). The dsh
   * adapter settles its own tasks, so it makes the same assignment instead of
   * diverging; the field has no surviving consumer here and is kept as
   * dispatch-level metadata.
   *
   * Infallible by construction: settlement is fire-and-forget and must never
   * reject (see {@link wireRunSettlement}), so a throwing ledger falls back to
   * the same synthetic answer the completion evaluator uses.
   */
  private recordTerminatingSignal(task: DispatchTask): void {
    let signal: { type: string; payload: unknown } | null = null;
    try {
      signal = sessionSignalLedger.getTerminating(task.sessionId);
    } catch (err) {
      // Defensive: a broken ledger must not break settlement — degrade to the
      // synthetic answer below rather than propagating out of a settle path.
      this.options.log.debug("dsh terminating-signal ledger lookup failed", {
        id: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    task.terminatingSignal = signal ?? SYNTHETIC_ANSWER_SIGNAL;
  }

  /** Settle a run as `error` from a rejected result promise (defensive). */
  private settleError(id: string, err: unknown): void {
    const entry = this.tasks.get(id);
    if (!entry || entry.task.status !== "running") return;
    try {
      entry.task.status = "error";
      entry.task.completedAt = new Date();
      entry.task.error = err instanceof Error ? err.message : `dsh subagent run failed: ${errorText(err)}`;
    } finally {
      try {
        this.disposeRun(entry.run, id);
      } finally {
        this.finishTerminal(id);
      }
    }
  }

  /**
   * Force a terminal status onto a still-running task (cancellation and the
   * per-run timeout timer). No-op for an unknown or already-terminal task.
   */
  private forceSettle(id: string, status: "cancelled" | "timeout", reason: string): void {
    const entry = this.tasks.get(id);
    if (!entry || entry.task.status !== "running") return;
    try {
      entry.task.status = status;
      entry.task.completedAt = new Date();
      entry.task.error = reason;
      this.options.log.debug("dsh subagent run force-settled", { id, status, reason });
    } finally {
      try {
        this.disposeRun(entry.run, id);
      } finally {
        this.finishTerminal(id);
      }
    }
  }

  /**
   * Terminal-settle funnel: fire the termination listeners and resolve the
   * registry's `done` promise (so `getRoundResult` never hangs on a run whose
   * result promise the provider left unsettled after abort).
   */
  private finishTerminal(id: string): void {
    const entry = this.tasks.get(id);
    if (!entry) return;
    this.clearTimeoutTimer(entry);
    entry.doneResolve();
    this.fireTerminated(id);
  }

  /** Release a task's per-run timeout timer (idempotent). */
  private clearTimeoutTimer(entry: DshTaskEntry): void {
    if (entry.timeoutTimer === undefined) return;
    clearTimeout(entry.timeoutTimer);
    entry.timeoutTimer = undefined;
  }

  /** Fire every one-time termination listener for a settled task, then clear. */
  private fireTerminated(id: string): void {
    const entry = this.tasks.get(id);
    if (!entry) return;
    const status = entry.task.status;
    for (const cb of [...entry.listeners]) {
      try {
        cb(id, status);
      } catch {
        // Swallow — same policy as DispatchManager.notifyTerminated.
      }
    }
    entry.listeners.clear();
  }

  /**
   * Cancel a running dsh subagent run (the dsh abort surface): dispose the
   * run and settle the task as `cancelled`. Returns `true` when the
   * cancellation was issued (task was running), `false` for unknown or
   * already-terminal tasks.
   */
  async cancelTask(taskId: string): Promise<boolean> {
    const entry = this.tasks.get(taskId);
    if (!entry || entry.task.status !== "running") return false;
    this.clearTimeoutTimer(entry);
    this.forceSettle(taskId, "cancelled", "dsh subagent run cancelled");
    return true;
  }

  /** Look up a dispatched task's current record (status + result ref). */
  getTask(taskId: string): DispatchTask | undefined {
    return this.tasks.get(taskId)?.task;
  }

  /**
   * Walk a dispatched child session up to the outermost live session by
   * following the dispatch-parent index recorded at each
   * {@link registerStartedRun} (`childToParent`).
   *
   * In dsh a `SubagentRun.id` IS a `SessionId`; each run records the REAL live
   * parent session that owned its spawn. Starting from a nested graph's
   * invoking session (the child session that declared or drove the run), this
   * returns `[sessionId, parent, ..., outermost]` — the chain a reminder for a
   * nested run must travel to reach the user's orchestrator session. A session
   * with no tracked dispatcher is its own outermost (`[sessionId]`), so a
   * single-level graph (whose invoking session IS the orchestrator) yields a
   * length-1 chain and the caller skips propagation.
   *
   * Cycle-safe: a seen-set stops a malformed parent loop, and the walk is
   * bounded by the registry size.
   */
  resolveSessionChain(sessionId: string): string[] {
    const chain = [sessionId];
    const seen = new Set<string>([sessionId]);
    let current = sessionId;
    for (;;) {
      const parent = this.childToParent.get(current);
      if (!parent || seen.has(parent)) break;
      chain.push(parent);
      seen.add(parent);
      current = parent;
    }
    return chain;
  }

  /**
   * Register a one-time termination listener (fire-once semantics mirroring
   * `DispatchManager.onTaskTerminated`). When the task is already terminal the
   * callback fires async via microtask (the listen-after-terminate race).
   */
  onTaskTerminated(taskId: string, callback: TaskTerminatedCallback): void {
    const entry = this.tasks.get(taskId);
    if (!entry) return;
    entry.listeners.add(callback);
    if (TERMINAL_STATUSES.has(entry.task.status)) {
      entry.listeners.delete(callback);
      const status = entry.task.status;
      queueMicrotask(() => {
        try {
          callback(taskId, status);
        } catch {
          // Swallow — same policy as the manager's immediate-fire guard.
        }
      });
    }
  }

  /** Remove a previously-registered termination listener. */
  removeTaskTerminatedListener(
    taskId: string,
    callback: TaskTerminatedCallback,
  ): void {
    const entry = this.tasks.get(taskId);
    if (!entry) return;
    entry.listeners.delete(callback);
  }

  /**
   * Retrieve the result of a completed worker round (awaits settlement).
   *
   * A completed round whose result sidecar could not be written or read reports
   * `hadError: true` with the failure reason; the raw output kept in memory is
   * returned as the fallback text instead of silently degrading to `""`.
   */
  async getRoundResult(workerTaskId: string): Promise<{
    text: string;
    hadError: boolean;
    errorReason?: string;
  }> {
    const entry = this.tasks.get(workerTaskId);
    if (!entry) {
      return { text: "", hadError: true, errorReason: "unknown worker task" };
    }
    await entry.done;
    const task = entry.task;
    const read = readMaterializedText(task.result, entry.outputText);
    if (task.status === "completed") {
      if (read.error !== undefined) {
        return { text: read.text, hadError: true, errorReason: read.error };
      }
      return { text: read.text, hadError: false };
    }
    return { text: read.text, hadError: true, errorReason: task.error ?? task.status };
  }

  /** Read-only query: current lifecycle status of a dispatched task. */
  async getTaskStatus(taskId: string): Promise<string | undefined> {
    return this.tasks.get(taskId)?.task.status;
  }
}
