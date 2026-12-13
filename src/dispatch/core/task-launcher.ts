import type { DispatchInput, DispatchTask } from "../types.ts";
import type { TaskLifecycleDeps } from "./lifecycle-shared.ts";
import {
  computeDepth,
  transition,
  addToParentIndex,
  effectiveConfigFor,
} from "./lifecycle-shared.ts";
import { finalizeTerminalTask } from "./task-finalizer.ts";
import { infoLog, debugLog } from "./debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { withTimeout } from "./with-timeout.ts";
import {
  DEFAULT_CREATE_RETRY_ATTEMPTS,
  DEFAULT_CREATE_RETRY_BACKOFF_MS,
  MATERIALIZE_TIMEOUT_MS,
} from "../config.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import { cancelKeyedTimeout, scheduleUnrefTimeout } from "./timer-utils.ts";
import {
  SessionCreateRejectedError,
  isSessionCreateRejected,
  type SessionInfo,
} from "../../platform/types.ts";

/**
 * Launch a background dispatch task.
 */
export async function launch(
  d: TaskLifecycleDeps,
  input: DispatchInput,
  parentContext: { sessionID: string; agent: string; directory: string },
): Promise<DispatchTask> {
  const taskId = `bg_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;

  const task: DispatchTask = {
    id: taskId,
    sessionId: "",
    parentSessionId: parentContext.sessionID,
    parentAgent: parentContext.agent,
    suppressCompletionNotification: input.suppressCompletionNotification,
    depth: computeDepth(d, parentContext.sessionID),
    status: "pending",
    agent: input.subagent,
    prompt: input.prompt,
    description: input.description,
    startedAt: new Date(),
    progress: { lastUpdate: new Date(), toolCalls: 0 },
    timeoutMs: input.timeout_ms,
    priority: input.priority ?? 0,
  };

  d.tasks.set(taskId, task);
  addToParentIndex(d.parentTasksIndex, task.parentSessionId, taskId);

  debugLog("launch", taskId, `agent=${input.subagent} bg=${input.run_in_background} desc="${input.description ?? ""}"`);

  await startBackgroundTask(d, taskId, input, parentContext);
  return task;
}

/**
 * Start a background task by creating a session and sending the prompt.
 * Marks the task as "running" on success.
 */
export async function startBackgroundTask(
  d: TaskLifecycleDeps,
  taskId: string,
  input: DispatchInput,
  parentContext: { sessionID: string; agent: string; directory: string },
): Promise<void> {
  const task = d.tasks.get(taskId);
  if (!task) return;

  let didMarkRunning = false;
  const agentConfig = effectiveConfigFor(d, input.subagent);

  try {
    const budgetCheck = d.budgetTracker.isRequestBudgetExceeded(parentContext.sessionID, agentConfig);
    if (budgetCheck.exceeded) {
      throw new Error(`Request budget exhausted: ${budgetCheck.reason}`);
    }

    // Bounded retry around session creation for TRANSIENT failures only.
    // Classification (mirrors OpencodeSessionAdapter.create, session.ts:236-270):
    //   - SessionCreateRejectedError (tagged) → server-side rejection (r.error)
    //     → REAL error, never retried; reason surfaced verbatim.
    //   - THROWN plain error → transient transport/network failure → retry with
    //     backoff, then surface the underlying error after exhaustion.
    //   - null RETURN → rejection with no reason available → never retried
    //     (reported as "empty response").
    // The happy path below is a single `await d.client.create(...)` — identical
    // await/microtask count to a bare call, so concurrency-timing behavior is
    // unchanged. Retries only add awaits when a throw actually occurs.
    const createOptions = () => ({
      directory: parentContext.directory,
      agent: input.subagent,
      ...(input.noParentInherit ? {} : { parentID: parentContext.sessionID }),
    });
    const totalAttempts = agentConfig.createRetryAttempts ?? DEFAULT_CREATE_RETRY_ATTEMPTS;
    const backoffMs = agentConfig.createRetryBackoffMs ?? DEFAULT_CREATE_RETRY_BACKOFF_MS;

    let session: SessionInfo | null = null;
    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      try {
        session = await d.client.create(createOptions());
      } catch (err) {
        // A SessionCreateRejectedError is a SERVER REJECTION (real,
        // non-transient) — surface it immediately, never retried. This mirrors
        // the pre-subtask-4 null-return semantics: a rejection was never
        // retried. Any OTHER thrown error is a transient transport failure →
        // retry, preserving the underlying error. After retries are exhausted
        // the underlying error is re-thrown — never silently swallowed.
        if (isSessionCreateRejected(err)) throw err;
        if (attempt < totalAttempts) {
          debugLog("launch", taskId, `session.create threw (transient) attempt=${attempt}/${totalAttempts} — retrying: ${err instanceof Error ? err.message : String(err)}`);
          await new Promise<void>((resolve) => {
            scheduleUnrefTimeout(backoffMs, resolve);
          });
          continue;
        }
        debugLog("launch", taskId, `session.create exhausted after ${totalAttempts} attempts`);
        throw err;
      }
      // Reached only when create() returned (did not throw).
      break;
    }

    // A bare null return is a rejection with no server reason available (some
    // platforms / stubs return null with no error detail). Treat it as a tagged
    // rejection so the classification stays uniform: never retried. When the
    // adapter surfaced a real reason it already threw a
    // SessionCreateRejectedError above, which re-threw past this point.
    if (!session) throw new SessionCreateRejectedError("Failed to create session: empty response");

    if (!transition(d, taskId, ["pending"], "running", { completedAt: undefined })) {
      // Cancelled while session creation was in flight: undo the new session.
      try { await d.client.abort(session.id); } catch { /* session may already be gone */ }
      return;
    }
    didMarkRunning = true;
    task.sessionId = session.id;
    d.sessionToTask.set(session.id, taskId);
    d.eventState.set(taskId, {
      lastMessageCount: 0,
      lastProgressUpdate: Date.now(),
      hasProducedOutput: false,
      messageCountAtStart: 0,
      lastEventAt: Date.now(),
      consecutiveFetchFailures: 0,
    });
    infoLog("launch", taskId, `running agent=${input.subagent}`);
    metrics.counter("dispatch_total", { agent: input.subagent, mode: "background" }).inc();
    task.progress.lastUpdate = new Date();
    d.persistState();

    debugLog("launch", taskId, `session created: ${session.id}`);

    if (input.run_in_background) {
      const promptResult = await d.client.prompt(session.id, {
        agent: input.subagent,
        parts: [{ type: "text", text: input.prompt }],
      });

      if (!promptResult) {
        // Spawn failed — sub-agent process never started
        debugLog("launch", taskId, `SPAWN-FAILED: prompt returned null for agent=${input.subagent}`);
        if (d.sessionToTask.get(task.sessionId) === taskId) {
          d.sessionToTask.delete(task.sessionId);
        }
        finalizeTerminalTask(d, taskId, {
          from: ["running"],
          to: "error",
          error: "Failed to spawn sub-agent process",
          abortSession: true,
          notifyParent: true,
        });
        return;
      }

      debugLog("launch", taskId, "promptAsync sent — registering with watchdog");
      d.watchdog.registerTask(taskId);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    debugLog("launch", taskId, `ERROR: ${message}`);
    if (didMarkRunning) {
      if (d.sessionToTask.get(task.sessionId) === taskId) {
        d.sessionToTask.delete(task.sessionId);
      }
      finalizeTerminalTask(d, taskId, {
        from: ["running"],
        to: "error",
        error: message,
        abortSession: true,
        notifyParent: true,
      });
    } else {
      finalizeTerminalTask(d, taskId, {
        from: ["pending"],
        to: "error",
        error: message,
        notifyParent: true,
      });
    }
  }
}

/**
 * Reopen a completed/errored/timed-out task for continuation with a new
 * prompt. The task is returned to "running" status on the same session only
 * after the transition succeeds; watchdog, event state and persistence are
 * armed before prompting, and a failed prompt releases the task as "error".
 */
export async function reopenForContinuation(
  d: TaskLifecycleDeps,
  taskId: string,
  input: DispatchInput,
  parentContext: { sessionID: string; agent: string; directory: string },
): Promise<DispatchTask> {
  if (d.cleanedUpTasks.has(taskId)) throw new Error(`Task '${taskId}' was cleaned up`);
  const task = d.tasks.get(taskId);
  if (!task) throw new Error(`Task '${taskId}' not found`);
  if (task.parentSessionId !== parentContext.sessionID) {
    throw new Error(`Task '${taskId}' not found`);
  }
  if (task.agent !== input.subagent) throw new Error(`Task '${taskId}' agent mismatch: expected ${task.agent}, got ${input.subagent}`);
  if (task.status !== "completed" && task.status !== "error" && task.status !== "timeout") {
    throw new Error(`Task '${taskId}' cannot be reopened from status '${task.status}'`);
  }
  if (!task.sessionId) {
    throw new Error(`Task '${taskId}' has no session to continue`);
  }

  const agentConfig = effectiveConfigFor(d, input.subagent);
  const budgetCheck = d.budgetTracker.isRequestBudgetExceeded(parentContext.sessionID, agentConfig);
  if (budgetCheck.exceeded) {
    throw new Error(`Request budget exhausted: ${budgetCheck.reason}`);
  }

  const msgs = await withTimeout(
    d.client.messages(task.sessionId),
    agentConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
    "reopen:session.messages",
  );
  const messageCountAtStart = (msgs ?? []).length;

  // No await between the status re-check/mutations and the CAS transition:
  // cancellation or cleanup cannot interleave and leave half-reset fields.
  const currentTask = d.tasks.get(taskId);
  if (!currentTask || currentTask.status !== "completed" && currentTask.status !== "error" && currentTask.status !== "timeout") {
    throw new Error(`Task '${taskId}' cannot be reopened from status '${currentTask?.status ?? "missing"}'`);
  }
  currentTask.startedAt = new Date();
  currentTask.progress = { lastUpdate: new Date(), toolCalls: 0 };
  currentTask.error = undefined;
  currentTask.result = undefined;
  currentTask.terminatingSignal = undefined;
  currentTask.messageCountAtStart = messageCountAtStart;
  if (input.timeout_ms !== undefined) {
    currentTask.timeoutMs = input.timeout_ms;
  }
  if (!transition(d, taskId, ["completed", "error", "timeout"], "running", { completedAt: undefined })) {
    throw new Error(`Task '${taskId}' cannot be reopened from status '${task.status}'`);
  }
  // A reopened run is a fresh completion run: clear the previous final-notify
  // dedup entry (and any stale outbox entry from the prior completion) so the
  // next completion sends a new <system-reminder>, and drop HITL signals left
  // over from a resolved/abandoned pause.
  d.notificationState.forget(taskId);
  d.notifyOutbox.delete(taskId);
  if (currentTask.sessionId) sessionSignalLedger.clearHitlSignals(currentTask.sessionId);
  const previousCleanup = d.cleanupTimers.get(taskId);
  if (previousCleanup) {
    clearTimeout(previousCleanup);
    d.cleanupTimers.delete(taskId);
  }
  // A reopened run invalidates the previous result's sidecar GC timer.
  cancelKeyedTimeout(d.sidecarGCTimers, taskId);

  debugLog("reopen", taskId, `continuing ${task.agent} on session ${task.sessionId} (msgCount=${messageCountAtStart})`);

  // Start the fresh run from a clean event state: stale pendingConfirm,
  // fetch-failure counters and observed message count must not carry over.
  d.eventState.set(taskId, {
    lastMessageCount: 0,
    lastProgressUpdate: Date.now(),
    hasProducedOutput: false,
    messageCountAtStart,
    lastEventAt: Date.now(),
    consecutiveFetchFailures: 0,
  });

  d.watchdog.cancelDebounce(taskId);
  d.watchdog.unregisterTask(taskId);
  d.watchdog.registerTask(taskId);
  d.sessionToTask.set(task.sessionId, taskId);
  d.persistState();

  try {
    const promptResult = await d.client.prompt(task.sessionId, {
      agent: input.subagent,
      parts: [{ type: "text", text: input.prompt }],
    });
    if (!promptResult) throw new Error("Failed to spawn sub-agent process");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (d.sessionToTask.get(task.sessionId) === taskId) {
      d.sessionToTask.delete(task.sessionId);
    }
    finalizeTerminalTask(d, taskId, {
      from: ["running"],
      to: "error",
      error: message,
      abortSession: true,
      notifyParent: true,
    });
    throw err;
  }

  return task;
}
