import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { DispatchTask, NotificationPayload } from "./types.ts";
import { createSubLogger } from "../logger.ts";
import { logEvent, withLogScope } from "../log/index.ts";
import { metrics } from "./persistence/metrics.ts";
import { buildReminder, type ReminderField } from "../prompt/reminder.ts";
import { formatDuration } from "../utils/text-format.ts";
import { withTimeout } from "./core/with-timeout.ts";
import { DEFAULT_TIMEOUT_MS } from "../utils/timeout.ts";

const log = createSubLogger("dispatch:notify");

// ── Retry / idempotency constants ───────────────────────────────────

export const NOTIFY_MAX_RETRIES = 3;
export const NOTIFY_BASE_DELAY_MS = 500;
export const NOTIFY_MAX_DELAY_MS = 5000;
/** Deadline for one parent-session prompt call (a hung host must not block the queue). */
export const NOTIFY_PROMPT_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

export interface NotifyOpts {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Deadline for each client.prompt call (default NOTIFY_PROMPT_TIMEOUT_MS). */
  promptTimeoutMs?: number;
  /** Per-manager notification state; standalone callers share the default state. */
  state?: NotificationState;
}

// Markers for `<system-reminder>` messages the dispatch subsystem injects into a
// PARENT session. They re-enter the chat.message hook and must NOT count as
// genuine user turns — otherwise the auto-continue counter resets and loops get
// cancelled (unbounded auto-continue spin). Keep in sync with every
// parent-targeted reminder the subsystem emits.
export const DISPATCH_COMPLETION_MARKER = "[BACKGROUND TASK COMPLETED]";
export const DISPATCH_ALL_COMPLETE_MARKER = "[ALL BACKGROUND TASKS COMPLETE]";
export const DISPATCH_RECOVERY_MARKER = "[RECOVERY: PENDING TASKS DROPPED]";
export const DISPATCH_PROGRESS_MILESTONE_MARKER = "[PROGRESS MILESTONE]";
/**
 * Marker for graph-terminal reminders (GRAPH COMPLETE) injected into the emperor
 * session by the durable graph notification outbox.
 * Like every other parent-targeted reminder, it is part of
 * {@link DISPATCH_NOTIFICATION_MARKERS} so the re-entering chat.message hook
 * recognizes it as a non-user turn.
 */
export const GRAPH_COMPLETE_MARKER = "[GRAPH COMPLETE]";
/**
 * Marker for graph-terminal reminders (GRAPH BLOCKED) injected into the emperor
 * session by the durable graph notification outbox.
 * Distinct from GRAPH_COMPLETE_MARKER so a graph that is blocked-then-resumed-then-completed
 * produces two distinct terminal reminders with different markers.
 */
export const GRAPH_BLOCKED_MARKER = "[GRAPH BLOCKED]";
/**
 * Marker for the startup-time "pending approvals" aggregation reminder injected
 * into the emperor session once when the Pi extension boots (subtask 4). It
 * summarizes every `blocked` `needs_approval` gate recovered from the persisted
 * store so a restart never silently drops an awaiting-human decision. Like every
 * other parent-targeted reminder, it is part of
 * {@link DISPATCH_NOTIFICATION_MARKERS} so the re-entering chat.message hook
 * recognizes it as a non-user turn and does NOT reset the auto-continue counter.
 */
export const PENDING_APPROVALS_MARKER = "[PENDING APPROVALS]";
/**
 * Marker for the HITL approval-required reminder injected into a parent
 * session when a dispatched task pauses in awaiting_approval. Included in
 * {@link DISPATCH_NOTIFICATION_MARKERS} so the chat.message hook classifies it
 * as a synthetic dispatch notification rather than a genuine user turn.
 */
export const HITL_APPROVAL_MARKER = "[HITL APPROVAL REQUIRED]";

export const DISPATCH_NOTIFICATION_MARKERS = [
  DISPATCH_COMPLETION_MARKER,
  DISPATCH_ALL_COMPLETE_MARKER,
  DISPATCH_RECOVERY_MARKER,
  DISPATCH_PROGRESS_MILESTONE_MARKER,
  GRAPH_COMPLETE_MARKER,
  GRAPH_BLOCKED_MARKER,
  PENDING_APPROVALS_MARKER,
  HITL_APPROVAL_MARKER,
] as const;

export function isDispatchNotification(text: string): boolean {
  return DISPATCH_NOTIFICATION_MARKERS.some((m) => text.includes(m));
}

/** Upper bound on remembered final-notification task IDs per state instance. */
export const MAX_SENT_FINAL_NOTIFIES = 2000;

/**
 * Per-manager notification serialization and final-notification idempotency.
 *
 * A DispatchManager owns one instance so notification queues and dedup sets
 * never leak across managers or grow without bound in a long-lived process.
 */
export class NotificationState {
  private readonly parentQueues = new Map<string, Promise<boolean>>();
  private readonly sentFinalNotifies = new Set<string>();
  /** Per-task run epoch bumped by forget(); stale queued sends must not mark sent. */
  private readonly epochs = new Map<string, number>();

  constructor(private readonly maxSentFinalNotifies: number = MAX_SENT_FINAL_NOTIFIES) {}

  hasSent(taskId: string): boolean {
    return this.sentFinalNotifies.has(taskId);
  }

  /** Current notification epoch for a task (bumped whenever the task is reopened). */
  epoch(taskId: string): number {
    return this.epochs.get(taskId) ?? 0;
  }

  /**
   * Clear the final-notification dedup entry for a task so a reopened task can
   * notify its parent again. Bumps the task epoch so a notification queued for
   * the previous run cannot mark the new run as already sent.
   */
  forget(taskId: string): void {
    this.sentFinalNotifies.delete(taskId);
    const next = this.epoch(taskId) + 1;
    this.epochs.set(taskId, next);
  }

  /**
   * Drop all per-task state once the task record itself is cleaned up.
   * Reopening uses forget() instead so a fresh notification epoch survives.
   */
  deleteTask(taskId: string): void {
    this.sentFinalNotifies.delete(taskId);
    this.epochs.delete(taskId);
  }

  /**
   * Mark a task's final notification sent. When `epoch` is supplied, a stale
   * epoch (the task was reopened while this send was in flight) is ignored.
   * Returns true when the state records the task as sent.
   */
  markSent(taskId: string, epoch?: number): boolean {
    if (epoch !== undefined && epoch !== this.epoch(taskId)) return false;
    if (this.sentFinalNotifies.has(taskId)) return true;
    this.sentFinalNotifies.add(taskId);
    if (this.sentFinalNotifies.size > this.maxSentFinalNotifies) {
      const oldest = this.sentFinalNotifies.values().next().value;
      if (oldest !== undefined) this.sentFinalNotifies.delete(oldest);
    }
    return true;
  }

  seed(ids: Iterable<string>): void {
    for (const id of ids) this.markSent(id);
  }

  getSentFinalNotifies(): Set<string> {
    return new Set(this.sentFinalNotifies);
  }

  clearSentFinalNotifies(): void {
    this.sentFinalNotifies.clear();
  }

  clearParentQueues(): void {
    this.parentQueues.clear();
  }

  dispose(): void {
    this.parentQueues.clear();
    this.sentFinalNotifies.clear();
    this.epochs.clear();
  }

  enqueue(parentSessionId: string, fn: () => Promise<boolean>): Promise<boolean> {
    const prev = this.parentQueues.get(parentSessionId) ?? Promise.resolve(true);
    const next = prev.then(() => fn(), () => fn()).catch((err) => {
      metrics.counter("notify_failed_total").inc();
      log.warn("notify chain error", err instanceof Error ? err.message : String(err));
      return false;
    });
    next.finally(() => {
      if (this.parentQueues.get(parentSessionId) === next) {
        this.parentQueues.delete(parentSessionId);
      }
    });
    this.parentQueues.set(parentSessionId, next);
    return next;
  }
}

export function createNotificationState(maxSentFinalNotifies?: number): NotificationState {
  return new NotificationState(maxSentFinalNotifies);
}

const defaultNotificationState = new NotificationState();

export function clearSentFinalNotifies(state: NotificationState = defaultNotificationState): void {
  state.clearSentFinalNotifies();
}

export function seedSentFinalNotifies(ids: Iterable<string>, state: NotificationState = defaultNotificationState): void {
  state.seed(ids);
}

export function getSentFinalNotifies(state: NotificationState = defaultNotificationState): Set<string> {
  return state.getSentFinalNotifies();
}

export function clearParentQueues(state: NotificationState = defaultNotificationState): void {
  state.clearParentQueues();
}

export function hasFinalNotifyBeenSent(taskId: string, state: NotificationState = defaultNotificationState): boolean {
  return state.hasSent(taskId);
}

export function enqueueNotify(
  parentSessionId: string,
  fn: () => Promise<boolean>,
  state: NotificationState = defaultNotificationState,
): Promise<boolean> {
  return state.enqueue(parentSessionId, fn);
}

/**
 * Build `<system-reminder>` XML for a completed background task.
 * Uses intermediate format when tasks remain, final format when all done.
 */
export function buildNotificationText(payload: NotificationPayload): string {
  const label = payload.description || payload.taskId;
  const duration = payload.duration;
  const isTaskFailure =
    payload.status === "error" || payload.status === "cancelled" || payload.status === "timeout";

  if (payload.remainingTasks > 0) {
    // Intermediate: single task finished, more remain. Failure tasks are sent
    // as actionable final-style reminders (noReply:false, deduped) because the
    // task itself will not notify again; say what happened instead of
    // promising another future notification for this task.
    return buildReminder({
      marker: DISPATCH_COMPLETION_MARKER,
      fields: [
        { label: "task", value: payload.taskId },
        { label: "desc", value: payload.description || "N/A" },
        { label: "dur", value: duration },
        { label: "status", value: payload.status },
      ],
      action: isTaskFailure
        ? `Task ended with status '${payload.status}'. ${payload.remainingTasks} task(s) still in progress.`
        : `${payload.remainingTasks} task(s) still in progress. You'll be notified when all complete.`,
    });
  }

  // Final notification
  const fields: ReminderField[] = [
    { label: "task", value: label },
    { label: "dur", value: duration },
  ];
  if (isTaskFailure) {
    fields.push({ label: "status", value: payload.status });
  }

  if (payload.resultText) {
    const MAX_INLINE_CHARS = 4000;
    const truncated = payload.resultText.length > MAX_INLINE_CHARS
      ? payload.resultText.slice(0, MAX_INLINE_CHARS) + "\n\n[... result truncated ...]"
      : payload.resultText;

    return buildReminder({
      marker: DISPATCH_ALL_COMPLETE_MARKER,
      fields,
      action: `Use dispatch_output(task_id="${payload.taskId}") to retrieve the full result or paginate.`,
      body: ["```result", truncated, "```"].join("\n"),
    });
  }

  return buildReminder({
    marker: DISPATCH_ALL_COMPLETE_MARKER,
    fields,
    action: isTaskFailure
      ? `All background tasks have finished. Task ${payload.taskId} ended with status '${payload.status}'.`
      : "All background tasks have finished. You may continue.",
  });
}

/**
 * Send `<system-reminder>` to parent session via `promptAsync`.
 * Serialized per parent session to prevent race conditions.
 * `noReply: true` for intermediate; `noReply: false` for final.
 */
export async function notifyParent(
  client: ISessionClient,
  task: DispatchTask,
  remainingProvider: (() => number) | number,
  opts?: NotifyOpts,
  resultText?: string,
): Promise<boolean> {
  if (task.suppressCompletionNotification) return true;
  const state = opts?.state ?? defaultNotificationState;
  const maxRetries = opts?.maxRetries ?? NOTIFY_MAX_RETRIES;
  const baseDelayMs = opts?.baseDelayMs ?? NOTIFY_BASE_DELAY_MS;
  const maxDelayMs = opts?.maxDelayMs ?? NOTIFY_MAX_DELAY_MS;
  const promptTimeoutMs = opts?.promptTimeoutMs ?? NOTIFY_PROMPT_TIMEOUT_MS;
  const scheduledEpoch = state.epoch(task.id);

  const isTaskFailure = task.status === "error" || task.status === "cancelled" || task.status === "timeout";

  const doNotify = async (): Promise<boolean> => {
    // The task was reopened while this notification sat in the per-parent queue.
    if (state.epoch(task.id) !== scheduledEpoch) return true;
    const remainingCount = typeof remainingProvider === "function"
      ? remainingProvider()
      : remainingProvider;
    const duration = computeDuration(task.startedAt, task.completedAt);

    const payload: NotificationPayload = {
      taskId: task.id,
      description: task.description,
      duration,
      status: task.status,
      remainingTasks: remainingCount,
      resultText,
    };

    const text = buildNotificationText(payload);
    const shouldReply = remainingCount === 0 || isTaskFailure;

    if (shouldReply) {
      if (state.hasSent(task.id)) {
        return true;
      }

      let lastError: unknown;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          await withTimeout(
            client.prompt(task.parentSessionId, {
              ...(task.parentAgent ? { agent: task.parentAgent } : {}),
              parts: [{ type: "text", text }],
              noReply: false,
            }),
            promptTimeoutMs,
            "notifyParent:prompt",
          );
          metrics.counter("notify_sent_total").inc();
          state.markSent(task.id, scheduledEpoch);
          return true;
        } catch (err) {
          lastError = err;
          if (attempt < maxRetries) {
            metrics.counter("notify_retry_total").inc();
            const delay = Math.min(
              baseDelayMs * Math.pow(2, attempt),
              maxDelayMs,
            );
            await new Promise((r) => setTimeout(r, delay));
          }
        }
      }

      metrics.counter("notify_failed_total").inc();
      withLogScope({ sessionId: task.parentSessionId }, () =>
        logEvent("notify.parent-notify-failed", {
          taskId: task.id,
          error: lastError instanceof Error ? lastError.message : String(lastError),
        }));
      return false;
    } else {
      try {
        await withTimeout(
          client.prompt(task.parentSessionId, {
            ...(task.parentAgent ? { agent: task.parentAgent } : {}),
            parts: [{ type: "text", text }],
            noReply: true,
          }),
          promptTimeoutMs,
          "notifyParent:prompt",
        );
        metrics.counter("notify_sent_total").inc();
        return true;
      } catch (err) {
        metrics.counter("notify_failed_total").inc();
        withLogScope({ sessionId: task.parentSessionId }, () =>
          logEvent("notify.parent-notify-failed", {
            taskId: task.id,
            error: err instanceof Error ? err.message : String(err),
          }));
        return false;
      }
    }
  };

  return state.enqueue(task.parentSessionId, doNotify);
}

/**
 * Duration shown in the completion reminder.
 *
 * A negative delta (clock skew) keeps its explicit `"0s"` clamp rather than the
 * canonical `"stall"` sentinel; every other value delegates to
 * `formatDuration`. That ladder is total, so an invalid `Date` renders `"?"`
 * instead of the old literal `NaNm NaNs` text.
 */
function computeDuration(start: Date, end?: Date): string {
  const endTime = end ?? new Date();
  const ms = endTime.getTime() - start.getTime();
  if (ms < 0) return "0s";
  return formatDuration(ms, "stall");
}
