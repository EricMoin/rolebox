/**
 * Pi platform — the OUTCOME run path's dispatch delivery
 *
 * Version: 1.0
 * Date: 2026-09-23
 *
 * THE PLATFORM HALF OF THE HOST DISPATCH ADAPTER for the Pi entry. The outcome
 * runtime commits a dispatch effect and calls the host's `create(request,
 * effect)`; this module delivers that request to the Pi dispatch manager:
 *
 * - `manager.launch(input, parentContext)` starts one background task for the
 *   plan's agent, with the plan's own prompt plus the attempt handoff
 *   (`src/graph/host/delivery.ts`) — the one channel the bearer credential
 *   travels over — and, when the attempt consumes upstream results, the INPUT
 *   VIEW the host materialized (D7): the producing node, its accepted outcome,
 *   the producing attempt, the accepted data and the paths of the real files the
 *   worker reads. The view arrives WITH the delivery, materialized by the host
 *   adapter before this seam is called, so this adapter never reads a store, a
 *   credential or a policy to build a prompt and a refused view never reaches
 *   it at all (the host raises before launching anything);
 * - the task's terminal transition is observed through
 *   `manager.onTaskTerminated`: `completed` is a natural completion, every
 *   other status is REPORTED as a failed attempt (no completion to fabricate);
 * - a launch that rejects before any task exists is reported with the stable
 *   effect key through `onStartFailed`, so the host drops the execution-index
 *   record — the same "the execution did not start" fact a synchronous throw
 *   records;
 * - the invocation the task is launched under arrives WITH the delivery (the
 *   host's third argument: the graph's declaring invocation, recorded by the
 *   host and re-supplied on every window that arms a dispatch). The adapter
 *   keeps no session state of its own, so a successor armed by an out-of-band
 *   completion is launched under the same parent as the entry attempt, and a
 *   delivery whose host knows no invocation is refused by name instead of
 *   being attributed to whatever call happens to be running.
 *
 * GraphApplication owns durable run notifications. Individual dispatch tasks
 * suppress completion notices so intermediate attempts do not wake the parent.
 *
 * THE PLATFORM PORTS (P2 part 2). The delivery also carries the three platform
 * answers the host layer asks for, all against the manager's own records:
 *
 * - {@link PiOutcomeDelivery.executionQuery} — the execution query (P2 item 5):
 *   the task's `description` IS the stable key
 *   (`graphId + "/dispatch:" + attemptId`), the manager persists it with the
 *   task and restores it at boot, so a restart correlates the effect with the
 *   SAME task. A task it does not hold answers `unknown` — never `absent`,
 *   because a cleaned-up or unrecovered record is not proof of non-existence;
 * - {@link PiOutcomeDelivery.observeExecution} — the terminal-state read (P2
 *   item 6): the task's status, with `completed` separated from the ends that
 *   are NOT completions (`error`, `cancelled`, `timeout` — reported, never
 *   settled as a success);
 * - {@link PiOutcomeDelivery.watchCompletion} — the re-subscribe half (F4):
 *   `DispatchManager.onTaskTerminated`, which fires immediately for a task that
 *   is already terminal, so a restarted process both re-establishes the
 *   announcement and receives the end it missed.
 *
 * THE CANCEL PORT (P3). {@link PiOutcomeDelivery.cancelExecution} asks the
 * dispatch manager to cancel one task and then reads the manager's OWN task
 * record back:
 *
 * - `cancelled` in that record is the CONFIRMATION — the platform's durable-ish
 *   task state, whichever call produced it;
 * - `cancelTask` returning `true` without a record that says `cancelled` (the
 *   manager cleaned the record up, or exposes no read) is `requested`: the
 *   transition was reported and nothing visible substantiates it;
 * - a task that is already terminal with another status, a manager that holds no
 *   record, and a manager with no `cancelTask` at all are `unsupported` — the
 *   execution was NOT cancelled and stays visible.
 *
 * The order matters: the READ decides, never the boolean. An unsubstantiated
 * "true" is exactly the kind of claim the plan forbids a host from reporting as
 * a cancellation.
 */

import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
  OutcomeExecutionLookup,
  OutcomeExecutionProbe,
  OutcomeExecutionQuery,
} from "../../../../graph/outcome/dispatch-effects.ts";
import { dispatchIdempotencyKeyOf } from "../../../../graph/outcome/dispatch-effects.ts";
import type {
  OutcomeExecutionCancelAnswer,
  OutcomeExecutionCancelProbe,
  OutcomeExecutionCancellation,
} from "../../../../graph/outcome/cancel.ts";
import type { DispatchInput, DispatchTask } from "../../../../dispatch/types.ts";
import { buildAttemptDeliveryPrompt } from "../../../../graph/host/delivery.ts";
import type { HostDispatchInvocation } from "../../../../graph/host/dispatch-host.ts";
import type { DeliveredInputView } from "../../../../graph/host/input-view.ts";
import type { HostExecutionIdentity } from "../../../../graph/host/execution-index.ts";
import type {
  HostCompletionWatchPort,
  HostExecutionObservationPort,
} from "../../../../graph/host/outcome-host.ts";
import { createSubLogger } from "../../../../logger.ts";
import { errorText } from "../../../../utils/error-text.ts";

/** One `unknown` execution answer, with the platform's own reason. */
function unknownAnswer(reason: string): OutcomeExecutionLookup {
  return Object.freeze({ kind: "unknown" as const, reason });
}

/** A terminal status that is a COMPLETION, as opposed to an end that is not. */
const COMPLETION_STATUSES: ReadonlySet<string> = new Set<string>(["completed"]);

/** Terminal dispatch statuses that are NOT a natural completion. */
const NON_COMPLETION_STATUSES: ReadonlySet<string> = new Set<string>([
  "error",
  "cancelled",
  "timeout",
]);

/**
 * Dispatch statuses that END an execution (the manager's own terminal set,
 * derived from the completion/non-completion partition so the sets cannot
 * drift apart).
 */
const TERMINAL_STATUSES: ReadonlySet<string> = new Set<string>([
  ...COMPLETION_STATUSES,
  ...NON_COMPLETION_STATUSES,
]);

/** What the platform observed about one attempt. */
export type PiOutcomeSettlement =
  | { readonly kind: "completed"; readonly request: OutcomeDispatchRequest }
  | {
    readonly kind: "failed";
    readonly request: OutcomeDispatchRequest;
    readonly reason: string;
  };

/**
 * The Pi dispatch port this delivery needs: start one background task and be
 * told when it reaches a terminal status. The real `DispatchManager`
 * satisfies it structurally, so the adapter is testable without one.
 */
export interface PiOutcomeDispatchPort {
  launch(
    input: DispatchInput,
    parentContext: { sessionID: string; agent: string; directory: string },
  ): Promise<DispatchTask>;
  onTaskTerminated(
    taskId: string,
    callback: (taskId: string, status: string) => void,
  ): unknown;
  /**
   * One task's current record (`DispatchManager.getTask`). Optional on this
   * port because the delivery seam does not need it; the observation and watch
   * ports answer `unknown`/`"unsupported"` when it is absent, which is the
   * honest degradation for a manager that cannot be read.
   */
  getTask?(taskId: string): DispatchTask | undefined;
  /**
   * Every task the manager currently holds (`DispatchManager.getAllTasks`).
   *
   * THE CORRELATION SOURCE AFTER A RESTART. The manager restores its task
   * records from its own persisted state, but it does NOT rebuild the
   * per-parent index (`parentTasksIndex`) on recovery — `addToParentIndex` runs
   * at launch only, and `restoreState` repopulates `tasks` alone — so
   * `getTasksByParent` is empty in a process that recovered rather than
   * launched. Reading the whole (restored) registry and matching the stable
   * key is what makes the query work in BOTH processes.
   */
  getAllTasks?(): DispatchTask[];
  /**
   * Cancel one dispatch task (`DispatchManager.cancelTask`). Optional on this
   * port: a manager that cannot cancel answers `unsupported` rather than
   * pretending. The boolean means "the manager transitioned the task to
   * `cancelled`", and it is NOT by itself the port's confirmation — the task
   * record read back ({@link PiOutcomeDispatchPort.getTask}) is.
   */
  cancelTask?(taskId: string): Promise<boolean>;
  /**
   * Remove a previously registered termination listener
   * (`DispatchManager.removeTaskTerminatedListener`). Optional: close still
   * drops its own references when the manager does not expose removal.
   */
  removeTaskTerminatedListener?(
    taskId: string,
    callback: (taskId: string, status: string) => void,
  ): void;
}

export interface PiOutcomeDeliveryOptions {
  readonly observeWorker?: HostExecutionObservationPort;
  readonly confirmWorkerStopped?: (execution: HostExecutionIdentity) => Promise<boolean>;
  readonly launchWorker?: (input: DispatchInput, context: Parameters<PiOutcomeDispatchPort["launch"]>[1], inputView?: DeliveredInputView, request?: OutcomeDispatchRequest) => Promise<DispatchTask>;
  /** The Pi dispatch port that starts and tracks the worker task. */
  readonly manager: PiOutcomeDispatchPort;
  /** Reports one attempt's terminal observation (completion or failure). */
  readonly onSettled: (settlement: PiOutcomeSettlement) => void;
  /** Reports a launch that failed asynchronously, with its stable effect key. */
  readonly onStartFailed: (
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    reason: string,
  ) => void;
  /**
   * Reports the dispatch task the platform actually created, as soon as its id
   * is known. This is the host fact that turns the execution registry's
   * `creating` row into `created`; a host that omits it leaves the effect
   * `unknown` after a restart — reported as unsettled, never re-dispatched.
   */
  readonly onStarted?: (
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ) => void;
  /** The workspace directory dispatched tasks run against. */
  readonly directory: string;
  /** Optional logger name override. */
  readonly loggerName?: string;
}

interface PiNativeWatch {
  readonly timer: ReturnType<typeof setInterval>;
  readonly callbacks: Set<() => void>;
  readonly execution: HostExecutionIdentity;
}

interface PiManagerListener {
  readonly taskId: string;
  readonly callback: (taskId: string, status: string) => void;
}

/**
 * The Pi delivery seam, one per host process, and STATELESS about invocations:
 * the session a task is launched under arrives with each delivery as the host's
 * own attribution of the graph's declaring invocation.
 */
export class PiOutcomeDelivery {
  private readonly log;
  private closed = false;
  /** request per launched task id, so a terminal callback can name the attempt. */
  private readonly attempts = new Map<string, OutcomeDispatchRequest>();
  /** termination listener registered per launched task, released on settle/close. */
  private readonly taskListeners = new Map<string, PiManagerListener>();
  /** every manager listener (task or watch) for close-time removal. */
  private readonly managerListeners = new Set<PiManagerListener>();
  /** live native-completion polls de-duplicated by execution identity. */
  private readonly nativeWatches = new Map<string, PiNativeWatch>();

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const watch of this.nativeWatches.values()) clearInterval(watch.timer);
    this.nativeWatches.clear();
    for (const listener of [...this.managerListeners]) {
      this.removeManagerListener(listener);
    }
    this.managerListeners.clear();
    this.taskListeners.clear();
    this.attempts.clear();
  }

  constructor(private readonly opts: PiOutcomeDeliveryOptions) {
    this.log = createSubLogger(opts.loggerName ?? "pi-outcome-dispatch");
  }

  /**
   * THE PLATFORM EXECUTION QUERY PORT (P2 item 5 / F3).
   *
   * Pi's dispatch manager keeps a task record per dispatched worker, restored
   * from its own persisted state at boot, so the correlation question can be
   * answered SYNCHRONOUSLY — no priming phase is needed for this platform. The
   * probe's stable key ({@link dispatchIdempotencyKeyOf}) is the string the
   * create call carried as the task's `description`, and the manager's own
   * records are the only place the answer comes from.
   *
   * WHAT IT ANSWERS, AND WHAT IT REFUSES TO. Exactly one task carrying the key
   * IS the execution: `created`, naming the native child session as executionId and the dispatch record as taskId. Two
   * tasks carrying it are AMBIGUOUS; no task — and a manager whose task TTL has
   * already cleaned the record, or whose recovery could not read its store —
   * answers `unknown`. It NEVER answers `absent`: a task the manager does not
   * hold is not a proof that no execution exists, and only a proof may release a
   * create right.
   */
  readonly executionQuery: OutcomeExecutionQuery = Object.freeze({
    lookup: (probe: OutcomeExecutionProbe): OutcomeExecutionLookup => {
      const allTasks = this.opts.manager.getAllTasks;
      if (allTasks === undefined) {
        return unknownAnswer(
          "this Pi dispatch port exposes no task listing, so a dispatch task cannot be " +
          "correlated with the effect that created it",
        );
      }
      const key = dispatchIdempotencyKeyOf(probe.effect);
      let tasks: readonly DispatchTask[];
      try {
        tasks = allTasks.call(this.opts.manager);
      } catch (error) {
        return unknownAnswer(
          "the Pi dispatch manager's task listing failed (" +
          errorText(error) +
          "), so whether an execution exists for effect " +
          JSON.stringify(probe.effect.effectId) +
          " cannot be established",
        );
      }
      const matches = tasks.filter((task) => task.description === key);
      if (matches.length === 1) {
        const task = matches[0];
        if (task?.sessionId) {
          return Object.freeze({
            kind: "created" as const,
            execution: Object.freeze({ executionId: task.sessionId, taskId: task.id }),
          });
        }
        return unknownAnswer(
          "one dispatch task carries the stable key " +
          JSON.stringify(key) +
          " but its record names no native session, so the execution for effect " +
          JSON.stringify(probe.effect.effectId) +
          " cannot be confirmed",
        );
      }
      if (matches.length > 1) {
        return unknownAnswer(
          "more than one dispatch task carries the stable key " +
          JSON.stringify(key) +
          " — an ambiguous correlation cannot say which execution belongs to effect " +
          JSON.stringify(probe.effect.effectId),
        );
      }
      return unknownAnswer(
        "the Pi dispatch manager holds no task carrying the stable key " +
        JSON.stringify(key) +
        " — a task it already cleaned up after its TTL, or one its recovery could not " +
        "read, is not evidence of absence, so the effect stays blocked",
      );
    },
  });

  /**
   * THE PLATFORM EXECUTION OBSERVATION PORT (P2 item 6 / F3).
   *
   * The manager's own task record IS the platform's answer: `completed` is a
   * completion fact; `error`/`cancelled`/`timeout` are ENDS that are NOT
   * completions and are reported as such (plan §3.4: a failed run is never
   * settled as a successful outcome); a task still `pending`/`running`/
   * `awaiting_approval` is running; a task the manager does not hold — including
   * one its TTL cleanup already removed — is `unknown`, never rounded into an
   * end.
   */
  readonly observeExecution: HostExecutionObservationPort = (
    execution: HostExecutionIdentity,
  ) => {
    if (this.opts.observeWorker) return this.opts.observeWorker(execution);
    const getTask = this.opts.manager.getTask;
    const taskId = execution.taskId ?? execution.executionId;
    if (getTask === undefined) {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "this Pi dispatch port exposes no per-task read, so the state of dispatch task " +
          JSON.stringify(taskId) +
          " cannot be established",
      });
    }
    let task: DispatchTask | undefined;
    try {
      task = getTask.call(this.opts.manager, taskId);
    } catch (error) {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the Pi dispatch manager's task read failed (" +
          errorText(error) +
          "), so the state of dispatch task " +
          JSON.stringify(taskId) +
          " cannot be established",
      });
    }
    if (task === undefined) {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the Pi dispatch manager holds no record of dispatch task " +
          JSON.stringify(taskId) +
          " (it may have been cleaned up after its TTL, or lost by a failed recovery), " +
          "so whether it has ended cannot be established",
      });
    }
    if (!TERMINAL_STATUSES.has(task.status)) {
      return Object.freeze({ kind: "running" as const });
    }
    if (COMPLETION_STATUSES.has(task.status)) {
      return Object.freeze({ kind: "completed" as const });
    }
    return Object.freeze({
      kind: "failed" as const,
      reason:
        "the Pi dispatch task ended with status " +
        JSON.stringify(task.status) +
        (task.error === undefined || task.error.length === 0
          ? ""
          : " (" + task.error + ")"),
    });
  };

  /** Re-observe native worker facts after reload; a manager event alone cannot prove completion. */
  readonly watchCompletion: HostCompletionWatchPort = (entry, onEnded) => {
    if (this.closed) return "unsupported";
    if (this.opts.observeWorker) {
      this.watchNativeCompletion(entry, onEnded);
      return "watching";
    }
    const taskId = entry.taskId ?? entry.executionId;
    const getTask = this.opts.manager.getTask;
    if (getTask === undefined) return "unsupported";
    let known: DispatchTask | undefined;
    try {
      known = getTask.call(this.opts.manager, taskId);
    } catch {
      return "unsupported";
    }
    if (known === undefined) return "unsupported";
    let listener: PiManagerListener | undefined;
    let fired = false;
    const callback = (_taskId: string, _status: string): void => {
      fired = true;
      if (listener !== undefined) this.removeManagerListener(listener);
      if (this.closed) return;
      try {
        onEnded();
      } catch (error) {
        this.log.warn("Pi outcome dispatch: completion watch callback threw", {
          taskId,
          error: errorText(error),
        });
      }
    };
    try {
      listener = this.addManagerListener(taskId, callback);
    } catch (error) {
      this.log.warn("Pi outcome dispatch: watchCompletion registration failed", {
        taskId,
        error: errorText(error),
      });
      return "unsupported";
    }
    if (fired) this.removeManagerListener(listener);
    return "watching";
  };

  private watchNativeCompletion(execution: HostExecutionIdentity, onEnded: () => void): void {
    if (this.closed) return;
    const key = this.executionWatchKey(execution);
    const existing = this.nativeWatches.get(key);
    if (existing !== undefined) {
      existing.callbacks.add(onEnded);
      return;
    }
    const callbacks = new Set<() => void>([onEnded]);
    const timer = setInterval(() => {
      if (this.closed) {
        clearInterval(timer);
        this.nativeWatches.delete(key);
        return;
      }
      let observation: ReturnType<HostExecutionObservationPort>;
      try {
        observation = this.observeExecution(execution);
      } catch (error) {
        this.log.error("Pi outcome dispatch: completion watch observation threw", {
          executionId: execution.executionId,
          taskId: execution.taskId,
          error: errorText(error),
        });
        clearInterval(timer);
        this.nativeWatches.delete(key);
        return;
      }
      if (observation.kind !== "completed" && observation.kind !== "failed") return;
      clearInterval(timer);
      this.nativeWatches.delete(key);
      for (const callback of callbacks) {
        try {
          callback();
        } catch (error) {
          this.log.warn("Pi outcome dispatch: completion watch callback threw", {
            executionId: execution.executionId,
            error: errorText(error),
          });
        }
      }
    }, 250);
    timer.unref();
    this.nativeWatches.set(key, { timer, callbacks, execution });
  }

  private executionWatchKey(execution: HostExecutionIdentity): string {
    return `${execution.executionId}\u0000${execution.taskId ?? ""}`;
  }

  private cancelNativeWatches(execution: HostExecutionIdentity): void {
    const key = this.executionWatchKey(execution);
    const watch = this.nativeWatches.get(key);
    if (watch === undefined) return;
    clearInterval(watch.timer);
    this.nativeWatches.delete(key);
  }

  private addManagerListener(
    taskId: string,
    callback: (taskId: string, status: string) => void,
  ): PiManagerListener {
    const listener: PiManagerListener = { taskId, callback };
    this.managerListeners.add(listener);
    try {
      this.opts.manager.onTaskTerminated(taskId, callback);
    } catch (error) {
      this.managerListeners.delete(listener);
      throw error;
    }
    return listener;
  }

  private removeManagerListener(listener: PiManagerListener): void {
    if (!this.managerListeners.delete(listener)) return;
    const remove = this.opts.manager.removeTaskTerminatedListener;
    if (typeof remove !== "function") return;
    try {
      remove.call(this.opts.manager, listener.taskId, listener.callback);
    } catch (error) {
      this.log.debug("Pi outcome dispatch: removeTaskTerminatedListener failed", {
        taskId: listener.taskId,
        error: errorText(error),
      });
    }
  }

  /**
   * THE PLATFORM CANCEL PORT (P3).
   *
   * ONE CALL AND ONE READ, IN THAT ORDER: `DispatchManager.cancelTask` asks the
   * platform to end the task, and the manager's OWN task record decides what the
   * port may report. `cancelled` in that record is a CONFIRMATION — the same
   * state the completion observer reads, so the cancel and the end can never be
   * reported as different things. Everything else is unconfirmed:
   *
   * - the transition reported but no record visible -> `requested`;
   * - the task already terminal with another status -> `unsupported` (it was NOT
   *   cancelled; it ended, and the completion path reports that end);
   * - no record, no `cancelTask`, or a throwing manager -> `unsupported`.
   *
   * A probe that names no execution is `unsupported`: a Pi task is addressable
   * only by the id the launch returned.
   */
  readonly cancelExecution: OutcomeExecutionCancellation = Object.freeze({
    cancel: async (probe: OutcomeExecutionCancelProbe): Promise<OutcomeExecutionCancelAnswer> => {
      const executionId = probe.execution?.executionId;
      const taskId = probe.execution?.taskId ?? executionId;
      if (executionId === undefined || executionId.length === 0 || taskId === undefined) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "the host holds no confirmed Pi dispatch task for attempt " +
            JSON.stringify(probe.effect.attemptId) +
            " (a launch whose confirmation never arrived names no task, and a Pi task is " +
            "addressable only by the id its launch returned), so there is nothing to cancel — " +
            "the execution stays visible and is NOT reported as cancelled",
        });
      }
      const cancelTask = this.opts.manager.cancelTask;
      if (cancelTask === undefined) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "this Pi dispatch port exposes no cancelTask, so dispatch task " +
            JSON.stringify(taskId) +
            " could not be cancelled — the execution stays visible and is NOT reported as " +
            "cancelled",
        });
      }
      let transitioned: boolean;
      try {
        transitioned = await cancelTask.call(this.opts.manager, taskId);
      } catch (error) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "the Pi dispatch manager's cancelTask threw for dispatch task " +
            JSON.stringify(taskId) +
            ", so the cancellation was NOT substantiated (" +
            errorText(error) +
            ") — the execution stays visible",
        });
      }
      const status = this.dispatchTaskStatusOf(taskId);
      if (status === "cancelled" && this.opts.confirmWorkerStopped && probe.execution) {
        let stopped: boolean;
        try {
          stopped = await this.opts.confirmWorkerStopped(probe.execution);
        } catch (error) {
          return Object.freeze({
            kind: "requested" as const,
            reason:
              "The Pi cancellation was issued, but confirming native process termination threw (" +
              errorText(error) +
              "), so the stop is not confirmed",
          });
        }
        if (!stopped) {
          return { kind: "requested", reason: "The Pi cancellation was issued, but native process termination has not been observed" };
        }
      }
      if (status === "cancelled") {
        return Object.freeze({
          kind: "confirmed" as const,
          reason:
            "the Pi dispatch manager's own task record reports dispatch task " +
            JSON.stringify(taskId) +
            " cancelled" +
            (transitioned ? " after cancelTask transitioned it" : " (it already was)") +
            ", which is the platform's own state for the execution the host recorded",
        });
      }
      if (transitioned) {
        return Object.freeze({
          kind: "requested" as const,
          reason:
            "the Pi dispatch manager reported dispatch task " +
            JSON.stringify(taskId) +
            " cancelled, but its own task record does not substantiate that state (" +
            (status === undefined ? "no record is readable" : "status " + JSON.stringify(status)) +
            "), so the cancellation is a REQUEST and not a confirmed fact — the execution stays " +
            "visible and unsettled",
        });
      }
      if (status !== undefined && TERMINAL_STATUSES.has(status)) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "dispatch task " +
            JSON.stringify(taskId) +
            " is already terminal with status " +
            JSON.stringify(status) +
            ", so it was NOT cancelled by this request — whether the execution reached its " +
            "authorized outcome is decided by the platform's own end, never by a cancellation",
        });
      }
      return Object.freeze({
        kind: "unsupported" as const,
        reason:
          "the Pi dispatch manager did not cancel dispatch task " +
          JSON.stringify(taskId) +
          (status === undefined
            ? " and holds no readable record of it (it may have been cleaned up after its TTL, " +
            "or lost by a failed recovery)"
            : " (its record still reports status " + JSON.stringify(status) + ")") +
          ", so the cancellation was NOT substantiated — the execution stays visible",
      });
    },
  });

  /** The manager's own status for one task, or `undefined` when it cannot say. */
  private dispatchTaskStatusOf(taskId: string): string | undefined {
    const getTask = this.opts.manager.getTask;
    if (getTask === undefined) return undefined;
    try {
      return getTask.call(this.opts.manager, taskId)?.status;
    } catch {
      return undefined;
    }
  }

  /** Report a start failure without letting the callback throw into a Promise tail. */
  private reportStartFailure(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    reason: string,
  ): void {
    try {
      this.opts.onStartFailed(request, effect, reason);
    } catch (error) {
      this.log.error("Pi outcome dispatch: onStartFailed callback threw", {
        graphId: request.graphId,
        attemptId: request.attemptId,
        error: errorText(error),
      });
    }
  }

  private handleLaunchFulfilled(
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    task: DispatchTask,
  ): void {
    if (this.closed) return;
    this.attempts.set(task.id, request);
    const execution = { executionId: task.sessionId, taskId: task.id };
    // The platform named the task, so the host can record the execution it
    // created; the terminal callback below may then settle against a
    // `created` row instead of an unknown one.
    if (task.sessionId) {
      try {
        this.opts.onStarted?.(request, effect, execution);
      } catch (error) {
        this.attempts.delete(task.id);
        this.reportStartFailure(
          request,
          effect,
          "onStarted callback failed: " + errorText(error),
        );
        return;
      }
      if (this.closed) {
        this.attempts.delete(task.id);
        return;
      }
    }
    const settle = (status: string): void => {
      this.settleTask(task.id, request, execution, status);
    };
    try {
      const listener = this.addManagerListener(task.id, (_taskId, status) => settle(status));
      this.taskListeners.set(task.id, listener);
    } catch (error) {
      this.attempts.delete(task.id);
      this.reportStartFailure(
        request,
        effect,
        "manager.onTaskTerminated failed: " + errorText(error),
      );
      return;
    }
    if (this.opts.observeWorker) {
      try {
        this.watchNativeCompletion(execution, () => settle("native-end"));
      } catch (error) {
        this.log.warn("Pi outcome dispatch: native completion watch failed", {
          graphId: request.graphId,
          attemptId: request.attemptId,
          error: errorText(error),
        });
      }
    }
  }

  private settleTask(
    taskId: string,
    request: OutcomeDispatchRequest,
    execution: HostExecutionIdentity,
    status: string,
  ): void {
    if (this.closed) return;
    try {
      const observed = this.attempts.get(taskId);
      if (observed === undefined) return;
      let native: ReturnType<HostExecutionObservationPort> | undefined;
      if (this.opts.observeWorker) {
        try {
          native = this.opts.observeWorker(execution);
        } catch (error) {
          this.attempts.delete(taskId);
          this.releaseTaskResources(taskId, execution);
          this.reportSettledSafe({
            kind: "failed",
            request: observed,
            reason: "observeWorker failed: " + errorText(error),
          });
          return;
        }
      }
      if (native && native.kind !== "completed" && native.kind !== "failed") return;
      this.attempts.delete(taskId);
      this.releaseTaskResources(taskId, execution);
      const settled = (native ? native.kind === "completed" : status === "completed")
        ? { kind: "completed" as const, request: observed }
        : {
            kind: "failed" as const,
            request: observed,
            reason: native?.kind === "failed"
              ? native.reason
              : "The Pi dispatch task ended with status " + JSON.stringify(status) +
                (NON_COMPLETION_STATUSES.has(status) ? "" : " (not a completion)"),
          };
      this.reportSettledSafe(settled);
    } catch (error) {
      this.log.error("Pi outcome dispatch: settlement failed", {
        taskId,
        graphId: request.graphId,
        attemptId: request.attemptId,
        error: errorText(error),
      });
    }
  }

  private reportSettledSafe(settlement: PiOutcomeSettlement): void {
    try {
      this.opts.onSettled(settlement);
    } catch (error) {
      this.log.error("Pi outcome dispatch: onSettled callback threw", {
        graphId: settlement.request.graphId,
        attemptId: settlement.request.attemptId,
        kind: settlement.kind,
        error: errorText(error),
      });
    }
  }

  private releaseTaskResources(taskId: string, execution: HostExecutionIdentity): void {
    const listener = this.taskListeners.get(taskId);
    if (listener !== undefined) {
      this.taskListeners.delete(taskId);
      this.removeManagerListener(listener);
    }
    this.cancelNativeWatches(execution);
  }

  deliver = (
    request: OutcomeDispatchRequest,
    effect: OutcomeDispatchEffectKey,
    invocation?: HostDispatchInvocation,
    inputView?: DeliveredInputView,
  ): void => {
    if (this.closed) {
      throw new Error(
        "Pi outcome dispatch: delivery is closed; refusing to start a new run for graph " +
        JSON.stringify(request.graphId),
      );
    }
    const parentSessionId = invocation?.sessionId;
    if (parentSessionId === undefined || parentSessionId.length === 0) {
      throw new Error(
        "Pi outcome dispatch: no invoking session is in effect for graph " +
        JSON.stringify(request.graphId) +
        " — a dispatched attempt needs the session its task is launched under",
      );
    }
    const launched = (this.opts.launchWorker ?? this.opts.manager.launch.bind(this.opts.manager))(
      {
        subagent: request.agent,
        // THE WORKER'S ONE PROMPT (D7): the plan's prompt, the attempt handoff
        // and the input view the host materialized beside it. The view's file
        // paths are the worker's own copies, verified before this call.
        prompt: buildAttemptDeliveryPrompt(request, inputView),
        run_in_background: true,
        suppressCompletionNotification: true,
        // THE STABLE IDEMPOTENCY KEY IS THE TASK DESCRIPTION (P2 item 5). The
        // manager persists a task's description with its record and recovers it
        // at boot, so the key the platform stored is exactly the string
        // {@link PiOutcomeDelivery.executionQuery} matches on later —
        // `graphId + "/dispatch:" + attemptId`, derived by the one function both
        // sides use. (Pi does not DEDUPE on it: at-most-once remains the host's
        // fenced create right, and the description is the correlation, not the
        // fence.)
        description: dispatchIdempotencyKeyOf(effect),
      },
      {
        sessionID: parentSessionId,
        agent: invocation?.agent ?? "",
        directory: this.opts.directory,
      },
      inputView,
      request,
    );
    // Synchronous launch throws propagate to the caller (the host records the
    // undelivered effect); asynchronous rejection and ANY exception thrown by
    // the fulfillment/rejection port callbacks are caught here and reported
    // through onStartFailed so the chain can never become an unhandled reject.
    void Promise.resolve(launched)
      .then(
        (task) => {
          try {
            this.handleLaunchFulfilled(request, effect, task);
          } catch (error) {
            this.attempts.delete(task.id);
            this.releaseTaskResources(task.id, {
              executionId: task.sessionId,
              taskId: task.id,
            });
            this.log.error("Pi outcome dispatch: delivery fulfillment failed", {
              graphId: request.graphId,
              attemptId: request.attemptId,
              error: errorText(error),
            });
            this.reportStartFailure(
              request,
              effect,
              "delivery fulfillment failed: " + errorText(error),
            );
          }
        },
        (err: unknown) => {
          this.log.warn("Pi outcome dispatch: launch rejected", {
            graphId: request.graphId,
            attemptId: request.attemptId,
            error: errorText(err),
          });
          this.reportStartFailure(request, effect, errorText(err));
        },
      )
      .catch((err: unknown) => {
        // Defensive tail: no port callback failure may become an unhandled
        // rejection. reportStartFailure itself never throws.
        this.log.error("Pi outcome dispatch: delivery callback failed", {
          graphId: request.graphId,
          attemptId: request.attemptId,
          error: errorText(err),
        });
        this.reportStartFailure(
          request,
          effect,
          "delivery callback failed: " + errorText(err),
        );
      });
  };
}
