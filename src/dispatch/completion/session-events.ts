import type { SessionMessageSnapshot } from "../types.ts";
import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import {
  effectiveConfigFor,
  getInflightCount,
} from "../core/lifecycle-shared.ts";
import { recordObservedTranscript } from "../core/task-observation.ts";
import {
  findLastAssistantMessage,
  hasInflightToolPart,
  hasToolPart,
  isToolFinishReason,
} from "./completion-detector.ts";
import { extractSessionErrorMessage } from "../core/error-utils.ts";
import { debugLog } from "../core/debug-log.ts";
import { MATERIALIZE_TIMEOUT_MS } from "../config.ts";
import { withTimeout } from "../core/with-timeout.ts";
import { scheduleKeyedTimeout } from "../core/timer-utils.ts";
import { evaluateAndComplete } from "./evaluator-runner.ts";

/** Handle session.idle event: validate and start debounce if appropriate. */
export async function handleSessionIdle(d: TaskLifecycleDeps, sessionId: string): Promise<void> {
  const taskId = d.sessionToTask.get(sessionId);
  if (!taskId) return;

  const task = d.tasks.get(taskId);
  if (!task || task.status !== "running" || task.mode === "sync") return;
  const agentConfig = effectiveConfigFor(d, task.agent);

  const elapsed = Date.now() - task.startedAt.getTime();
  if (elapsed < agentConfig.minRuntimeMs) {
    if (!d.deferredIdleTimers.has(taskId)) {
      const remaining = agentConfig.minRuntimeMs - elapsed;
      debugLog("event", taskId, `session.idle too early (${elapsed}ms) — deferring by ${remaining}ms`);
      scheduleKeyedTimeout(d.deferredIdleTimers, taskId, remaining, () => {
        const t = d.tasks.get(taskId);
        if (t && t.status === "running") {
          void handleSessionIdle(d, sessionId);
        }
      });
    }
    d.watchdog.resetWatchdog(taskId);
    return;
  }

  d.watchdog.resetWatchdog(taskId);

  try {
    const msgs = await withTimeout(
      d.client.messages(sessionId),
      agentConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
      "handleSessionIdle:session.messages",
    );

    const allMessages = (msgs ?? []) as SessionMessageSnapshot[];

    const eventState = d.eventState.get(taskId);
    if (d.tasks.get(taskId) === task && task.status === "running") {
      recordObservedTranscript(task, eventState, allMessages);
    }
    const startIndex = eventState?.messageCountAtStart ?? 0;
    const messages = allMessages.slice(startIndex);

    let hasAssistantOutput = false;
    const lastAssistant = findLastAssistantMessage(messages);
    if (lastAssistant) {
      if (hasInflightToolPart(lastAssistant.parts)) {
        debugLog("event", taskId, "session.idle but tools still pending — skipping");
        return;
      }
      if (isToolFinishReason(lastAssistant.info.finish)) {
        debugLog("event", taskId, `session.idle but finish=${lastAssistant.info.finish} — skipping`);
        return;
      }
      const hasText = lastAssistant.parts.some(
        (p) => p.type === "text" && p.text && p.text.length > 0,
      );
      if (hasText || hasToolPart(lastAssistant.parts)) {
        hasAssistantOutput = true;
      }
    }

    if (!hasAssistantOutput) {
      debugLog("event", taskId, "session.idle but no assistant output — skipping");
      return;
    }

    if (d.watchdog.isDebouncing(taskId)) {
      debugLog("event", taskId, "already debouncing — ignoring duplicate idle");
      return;
    }

    const inflight = getInflightCount(d, sessionId);
    if (inflight > 0) {
      debugLog("event", taskId, `session.idle but ${inflight} child task(s) inflight — dispatch-and-yield pattern, skipping debounce`);
      return;
    }

    debugLog("event", taskId, "session.idle validated — starting debounce");
    d.watchdog.startDebounce(taskId);
  } catch (err) {
    debugLog("event", taskId, "handleSessionIdle error: " + (err instanceof Error ? err.message : String(err)));
  }
}

/** Handle session.status event — update event state and heartbeat. */
export async function handleSessionStatus(d: TaskLifecycleDeps, sessionId: string, statusType: string): Promise<void> {
  const taskId = d.sessionToTask.get(sessionId);
  if (!taskId) return;
  const task = d.tasks.get(taskId);
  if (!task || task.status !== "running" || task.mode === "sync") return;

  const eventState = d.eventState.get(taskId);
  if (!eventState) return;
  const agentConfig = effectiveConfigFor(d, task.agent);

  eventState.lastEventAt = Date.now();
  d.watchdog.resetWatchdog(taskId);

  // A busy/retry status means the session is actively working (typically
  // executing a tool/shell command) — treat it as a progress heartbeat.
  if (statusType === "busy" || statusType === "retry") {
    eventState.lastProgressUpdate = Date.now();
    eventState.hasProducedOutput = true;
    d.watchdog.cancelDebounce(taskId);
    debugLog("event", taskId, `session.status=${statusType} — progress heartbeat, cancelled debounce`);
    return;
  }

  // For idle (or other) statuses, a stale 'idle' must never complete a task
  // while the last assistant message still has an in-flight (pending/running)
  // tool part. If one is present, treat the status as a progress heartbeat:
  // refresh the stale clock and cancel any armed idle debounce.
  let hasInflightTool = false;
  try {
    const msgs = await withTimeout(
      d.client.messages(sessionId),
      agentConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
      "handleSessionStatus:session.messages",
    );
    const allMessages = (msgs ?? []) as SessionMessageSnapshot[];
    if (d.tasks.get(taskId) === task && task.status === "running") {
      recordObservedTranscript(task, d.eventState.get(taskId), allMessages);
    }
    const startIndex = eventState.messageCountAtStart ?? 0;
    const scoped = startIndex > 0 ? allMessages.slice(startIndex) : allMessages;
    const lastAssistant = findLastAssistantMessage(scoped);
    if (lastAssistant) {
      hasInflightTool = hasInflightToolPart(lastAssistant.parts);
    }
  } catch {
    // Non-fatal — if we cannot observe the message state, fall back to idle
    hasInflightTool = false;
  }

  if (hasInflightTool) {
    eventState.lastProgressUpdate = Date.now();
    eventState.hasProducedOutput = true;
    d.watchdog.cancelDebounce(taskId);
    debugLog("event", taskId, `session.status=${statusType} — in-flight tool detected, progress heartbeat, cancelled debounce`);
    return;
  }

  debugLog("event", taskId, `session.status=${statusType} — idle heartbeat (stale clock preserved)`);
}

/**
 * Handle message.updated event — progress heartbeat.
 *
 * Tool-call and message-count observations are refreshed from transcript
 * fetches (status/idle/evaluation/sampling/materialization) instead of issuing
 * an SDK `messages` fetch on every streaming update.
 */
export function handleMessageUpdated(d: TaskLifecycleDeps, sessionId: string): void {
  const taskId = d.sessionToTask.get(sessionId);
  if (!taskId) return;
  const task = d.tasks.get(taskId);
  if (!task || task.status !== "running" || task.mode === "sync") return;

  const eventState = d.eventState.get(taskId);
  if (!eventState) return;

  eventState.lastProgressUpdate = Date.now();
  eventState.hasProducedOutput = true;
  eventState.lastEventAt = Date.now();
  d.watchdog.resetWatchdog(taskId);
  d.watchdog.cancelDebounce(taskId);
  debugLog("event", taskId, "message.updated — progress heartbeat, cancelled debounce");
}

/** Handle session.error event — route to evaluateAndComplete with error-event trigger. */
export async function handleSessionError(d: TaskLifecycleDeps, sessionId: string, error: unknown): Promise<void> {
  const taskId = d.sessionToTask.get(sessionId);
  if (!taskId) return;
  const errorMsg = extractSessionErrorMessage(error);
  debugLog("event", taskId, `session.error (${errorMsg}) — routing to evaluateAndComplete`);
  await evaluateAndComplete(d, taskId, "error-event", errorMsg);
}

/** Handle session.deleted event — route to evaluateAndComplete with deleted-event trigger. */
export async function handleSessionDeleted(d: TaskLifecycleDeps, sessionId: string): Promise<void> {
  const taskId = d.sessionToTask.get(sessionId);
  if (!taskId) return;
  debugLog("event", taskId, `session.deleted — routing to evaluateAndComplete`);
  await evaluateAndComplete(d, taskId, "deleted-event");
}
