import type {
  DispatchManagerConfig,
  DispatchTask,
  SessionMessageSnapshot,
  TaskEventState,
} from "../types.ts";
import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import {
  effectiveConfigFor,
  getInflightCount,
} from "../core/lifecycle-shared.ts";
import { finalizeTerminalTask } from "../core/task-finalizer.ts";
import { recordObservedTranscript } from "../core/task-observation.ts";
import { debugLog } from "../core/debug-log.ts";
import {
  BACKGROUND_STALE_TIMEOUT_MS,
  MATERIALIZE_TIMEOUT_MS,
} from "../config.ts";
import { withTimeout, TimeoutError } from "../core/with-timeout.ts";
import { detectCompletion } from "./completion-detector.ts";
import {
  checkHitlSignals,
  completeAndRelease,
  markError,
  recordTerminatingSignal,
  timeoutAndRelease,
} from "./evaluator-transitions.ts";

/** Reason a task evaluation was scheduled. */
export type EvaluationTrigger =
  | "idle-debounce"
  | "watchdog-reconcile"
  | "global-sweep"
  | "error-event"
  | "deleted-event";

/** Session snapshot fetched for an evaluation pass. */
export interface EvaluationSnapshot {
  messages: SessionMessageSnapshot[];
  status: { type: string } | null | undefined;
}

/** Result of the bounded session snapshot fetch. */
export type FetchEvaluationResult =
  | { kind: "ok"; snapshot: EvaluationSnapshot }
  | { kind: "timeout" };

/** Agent config plus derived fetch timeout for the evaluation pass. */
export interface EvaluationContext {
  agentConfig: DispatchManagerConfig;
  fetchTimeoutMs: number;
}

/** Resolve the effective role config and fetch timeout for an evaluation pass. */
export function resolveEvaluationContext(
  d: TaskLifecycleDeps,
  task: DispatchTask,
): EvaluationContext {
  const agentConfig = effectiveConfigFor(d, task.agent);
  return {
    agentConfig,
    fetchTimeoutMs: agentConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
  };
}

/**
 * Fetch the session transcript and status under bounded timeouts.
 * Timeout is reported as a value; other errors propagate to the caller's
 * fetch-failure handler.
 */
export async function fetchEvaluationSnapshot(
  d: TaskLifecycleDeps,
  sessionId: string,
  timeoutMs: number,
): Promise<FetchEvaluationResult> {
  try {
    const msgs = await withTimeout(
      d.client.messages(sessionId),
      timeoutMs,
      "session.messages",
    );
    const allMessages = (msgs ?? []) as SessionMessageSnapshot[];
    const statusResult = await withTimeout(
      d.client.status(sessionId),
      timeoutMs,
      "session.status",
    );
    return {
      kind: "ok",
      snapshot: { messages: allMessages, status: statusResult as { type: string } | null },
    };
  } catch (e) {
    if (e instanceof TimeoutError) return { kind: "timeout" };
    throw e;
  }
}

/**
 * Record transcript observation, reset fetch failures, and slice the
 * messages belonging to the current run.
 */
export function observeEvaluationSnapshot(
  d: TaskLifecycleDeps,
  task: DispatchTask,
  eventState: TaskEventState,
  allMessages: SessionMessageSnapshot[],
): SessionMessageSnapshot[] {
  if (d.tasks.get(task.id) === task && task.status === "running") {
    recordObservedTranscript(task, eventState, allMessages);
  }
  eventState.consecutiveFetchFailures = 0;
  const startIndex = eventState.messageCountAtStart ?? 0;
  return startIndex > 0 ? allMessages.slice(startIndex) : allMessages;
}

/**
 * When the status lookup returned nothing, verify whether the session is gone.
 * A confirmed missing session ends the evaluation with a terminal error;
 * otherwise the caller continues treating the status as idle-equivalent.
 */
export async function resolveMissingSessionStatus(
  d: TaskLifecycleDeps,
  taskId: string,
  task: DispatchTask,
  status: { type: string } | null | undefined,
): Promise<"stop" | "continue"> {
  if (status !== null && status !== undefined) return "continue";

  const existence = await d.sessionMonitor.verifyExistence(d.client, task.sessionId);
  if (existence === "missing") {
    if (
      finalizeTerminalTask(d, taskId, {
        from: ["running"],
        to: "error",
        error: "Session no longer exists",
      })
    ) {
      debugLog("evaluate", taskId, `session gone (verifyExistence=missing) — erroring task`);
    }
    return "stop";
  }
  debugLog(
    "evaluate",
    taskId,
    `sessionStatus undefined but verifyExistence=${existence} — treating as idle`,
  );
  return "continue";
}

function oldestInflightChildStartedAt(d: TaskLifecycleDeps, sessionId: string): number | null {
  return d.oldestStartedAtByParent.get(sessionId) ?? null;
}

/** Handle a `completed` detection signal (re-confirmation, inflight children, HITL). */
export async function handleCompletedSignal(
  d: TaskLifecycleDeps,
  taskId: string,
  task: DispatchTask,
  eventState: TaskEventState,
  scopedMessages: SessionMessageSnapshot[],
  agentConfig: DispatchManagerConfig,
  trigger: EvaluationTrigger,
): Promise<void> {
  if (trigger === "idle-debounce") {
    const pc = eventState.pendingConfirm;
    if (!pc) {
      eventState.pendingConfirm = { messageCount: scopedMessages.length, at: Date.now() };
      d.watchdog.startDebounce(taskId);
      debugLog(
        "evaluate",
        taskId,
        `idle-debounce pendingConfirm recorded (msgCount=${scopedMessages.length}) — re-armed`,
      );
      return;
    }
    if (scopedMessages.length !== pc.messageCount) {
      delete eventState.pendingConfirm;
      debugLog(
        "evaluate",
        taskId,
        `pendingConfirm failed: msgCount ${pc.messageCount} → ${scopedMessages.length} — staying running`,
      );
      return;
    }
    delete eventState.pendingConfirm;
    debugLog(
      "evaluate",
      taskId,
      `pendingConfirm passed: msgCount stable at ${scopedMessages.length} — completing`,
    );
  } else {
    // Non-idle-debounce triggers (watchdog-reconcile, global-sweep):
    // if the task has inflight child tasks, it yielded its turn waiting for a
    // background subagent — treat as not_ready instead of completing prematurely.
    const inflight = getInflightCount(d, task.sessionId);
    if (inflight > 0) {
      const oldest = oldestInflightChildStartedAt(d, task.sessionId);
      const now = Date.now();
      if (oldest !== null) {
        const childElapsed = now - oldest;
        const staleMs =
          task.timeoutMs ?? agentConfig.backgroundStaleTimeoutMs ?? BACKGROUND_STALE_TIMEOUT_MS;
        if (childElapsed <= staleMs) {
          eventState.lastProgressUpdate = now;
          debugLog(
            "evaluate",
            taskId,
            `completed but ${inflight} inflight child(ren) within stale timeout — treating as not_ready`,
          );
          return; // treat as not_ready — children are healthy
        }
        // child is stale — fall through to completeAndRelease (natural timeout)
      }
    }
  }

  // Check for HITL signals (need_approval, blocked, need_clarification)
  // before completing. If found, the task pauses instead of completing.
  if (await checkHitlSignals(d, taskId)) return;

  // Record the real terminating signal (if any) from the function runtime
  // state before completing, so the graph engine emits the correct signal
  // type (e.g. revise_needed) instead of unconditionally mapping
  // completed → answer. When the sub-agent never called signal(), we
  // populate a synthetic answer on its behalf.
  recordTerminatingSignal(task);
  await completeAndRelease(d, taskId);
}

/** Handle a `not_ready` detection signal (stale-timeout + inflight-child protection). */
export function handleNotReadySignal(
  d: TaskLifecycleDeps,
  taskId: string,
  task: DispatchTask,
  eventState: TaskEventState,
  agentConfig: DispatchManagerConfig,
): void {
  const now = Date.now();
  const elapsed = now - task.startedAt.getTime();
  const staleMs =
    task.timeoutMs ?? agentConfig.backgroundStaleTimeoutMs ?? BACKGROUND_STALE_TIMEOUT_MS;
  if (!eventState.hasProducedOutput && elapsed > staleMs) {
    timeoutAndRelease(d, taskId, "Never produced output");
    return;
  }
  if (eventState.hasProducedOutput && now - eventState.lastProgressUpdate > staleMs) {
    timeoutAndRelease(d, taskId, "Task stalled");
    return;
  }

  const inflight = getInflightCount(d, task.sessionId);
  if (inflight > 0) {
    const oldest = oldestInflightChildStartedAt(d, task.sessionId);
    if (oldest !== null) {
      const childElapsed = now - oldest;
      if (childElapsed <= staleMs) {
        eventState.lastProgressUpdate = now;
        debugLog(
          "evaluate",
          taskId,
          `not_ready — ${inflight} inflight child(ren) within stale timeout, reset lastProgressUpdate`,
        );
        return;
      }
      debugLog(
        "evaluate",
        taskId,
        `not_ready — oldest inflight child exceeded stale timeout (${childElapsed}ms > ${staleMs}ms), allowing parent timeout`,
      );
    }
  }
  debugLog("evaluate", taskId, `not_ready — no stale timeout`);
}

/** Dispatch a detected completion signal to its focused step. */
export async function handleCompletionSignal(
  d: TaskLifecycleDeps,
  taskId: string,
  task: DispatchTask,
  eventState: TaskEventState,
  scopedMessages: SessionMessageSnapshot[],
  status: { type: string } | null | undefined,
  agentConfig: DispatchManagerConfig,
  trigger: EvaluationTrigger,
): Promise<void> {
  const sig = detectCompletion(scopedMessages, status ?? undefined, eventState, true);

  switch (sig.type) {
    case "completed": {
      await handleCompletedSignal(d, taskId, task, eventState, scopedMessages, agentConfig, trigger);
      return;
    }
    case "error": {
      markError(d, taskId, sig.message);
      return;
    }
    case "not_ready": {
      handleNotReadySignal(d, taskId, task, eventState, agentConfig);
      return;
    }
    default: {
      const exhaustive: never = sig;
      debugLog("evaluate", taskId, `unexpected completion signal: ${String(exhaustive)}`);
    }
  }
}
