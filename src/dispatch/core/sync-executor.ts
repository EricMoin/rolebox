import type { DispatchInput } from "../types.ts";
import type { TaskLifecycleDeps } from "./lifecycle-shared.ts";
import {
  computeDepth,
  addToParentIndex,
  removeFromParentIndex,
  transition,
  effectiveConfigFor,
} from "./lifecycle-shared.ts";
import { debugLog } from "./debug-log.ts";
import { metrics } from "../persistence/metrics.ts";
import { sessionSignalLedger } from "../../signal/session-signal-ledger.ts";
import { withTimeout, TimeoutError } from "./with-timeout.ts";
import {
  SYNC_TIMEOUT_MS,
  MATERIALIZE_TIMEOUT_MS,
} from "../config.ts";

/**
 * Execute a dispatch synchronously (blocking the caller).
 * Only allowed at depth===0 (direct dispatch from the caller session).
 * Handles session creation/continuation and prompt timeout.
 */
export async function executeSync(
  d: TaskLifecycleDeps,
  input: DispatchInput,
  parentContext: { sessionID: string; agent: string; directory: string },
): Promise<string> {
  const agentConfig = effectiveConfigFor(d, input.subagent);
  const promptTimeoutMs = input.sync_timeout_ms
    ?? agentConfig.syncPromptTimeoutMs
    ?? agentConfig.syncTimeoutMs
    ?? SYNC_TIMEOUT_MS;

  const callerDepth = computeDepth(d, parentContext.sessionID);
  if (callerDepth > 0) {
    throw new Error(JSON.stringify({
      error: "Synchronous dispatch forbidden at depth>0",
      depth: callerDepth,
    }));
  }

  const budgetCheck = d.budgetTracker.isRequestBudgetExceeded(parentContext.sessionID, agentConfig);
  if (budgetCheck.exceeded) {
    throw new Error(JSON.stringify({
      error: `Request budget exhausted: ${budgetCheck.reason}`,
      phase: "budget",
    }));
  }

  let existingSessionId: string | undefined;
  let continuedSyncTaskId: string | undefined;
  if (input.session_id) {
    const prevTask = d.tasks.get(input.session_id);
    if (prevTask && prevTask.parentSessionId !== parentContext.sessionID) {
      throw new Error(JSON.stringify({
        error: `Session continuation: task '${input.session_id}' not found or has no session`,
        phase: "continuation",
      }));
    }
    if (prevTask && prevTask.sessionId) {
      existingSessionId = prevTask.sessionId;
    } else if (d.completedSyncSessions.has(input.session_id)) {
      const owner = d.completedSyncOwners.get(input.session_id);
      if (owner !== undefined && owner !== parentContext.sessionID) {
        throw new Error(JSON.stringify({
          error: `Session continuation: task '${input.session_id}' not found or has no session`,
          phase: "continuation",
        }));
      }
      existingSessionId = d.completedSyncSessions.get(input.session_id)!;
      continuedSyncTaskId = input.session_id;
    } else {
      throw new Error(JSON.stringify({
        error: `Session continuation: task '${input.session_id}' not found or has no session`,
        phase: "continuation",
      }));
    }
  }

  const previousSessionTaskId = existingSessionId
    ? d.sessionToTask.get(existingSessionId)
    : undefined;
  const taskId = `sync_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const task: import("../types.ts").DispatchTask = {
    id: taskId,
    sessionId: existingSessionId ?? "",
    parentSessionId: parentContext.sessionID,
    parentAgent: parentContext.agent,
    depth: computeDepth(d, parentContext.sessionID),
    status: "pending",
    agent: input.subagent,
    prompt: input.prompt,
    description: input.description,
    startedAt: new Date(),
    progress: { lastUpdate: new Date(), toolCalls: 0 },
    mode: "sync",
    continuationOf: existingSessionId ? input.session_id : undefined,
    priority: 0,
  };
  d.tasks.set(taskId, task);
  addToParentIndex(d.parentTasksIndex, task.parentSessionId, taskId);
  if (!transition(d, taskId, ["pending"], "running", { completedAt: undefined })) {
    d.tasks.delete(taskId);
    removeFromParentIndex(d.parentTasksIndex, task.parentSessionId, taskId);
    throw new Error("Sync task failed to enter running state");
  }

  const startTime = Date.now();

  try {
    metrics.counter("dispatch_total", { agent: input.subagent, mode: "sync" }).inc();

    if (existingSessionId) {
      task.sessionId = existingSessionId;
      d.sessionToTask.set(existingSessionId, taskId);
      debugLog("launch", taskId, `continuing session ${existingSessionId}`);
    } else {
      // session.create shares materializeTimeoutMs as the bounded timeout for
      // creating the sub-agent session; errors report it explicitly below.
      const createTimeoutMs = agentConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS;
      let session: Awaited<ReturnType<typeof d.client.create>>;
      try {
        session = await withTimeout(
          d.client.create({
            directory: parentContext.directory,
            agent: input.subagent,
            parentID: parentContext.sessionID,
          }),
          createTimeoutMs,
          "session.create",
        );
      } catch (e) {
        if (e instanceof TimeoutError) {
          const err = JSON.stringify({
            error: `Session create timed out after ${createTimeoutMs}ms`,
            phase: "session",
            timeout_ms: createTimeoutMs,
          });
          throw new Error(err);
        }
        throw e;
      }
      if (!session) {
        const err = JSON.stringify({
          error: "Failed to create session: empty response",
          phase: "session",
        });
        throw new Error(err);
      }

      task.sessionId = session.id;
      d.sessionToTask.set(session.id, taskId);
      d.completedSyncSessions.set(taskId, session.id);
      d.completedSyncSessionsSetAt.set(taskId, Date.now());
      d.completedSyncOwners.set(taskId, parentContext.sessionID);
    }

    const controller = new AbortController();
    d.syncControllers.set(taskId, controller);
    let promptTimer: ReturnType<typeof setTimeout> | undefined;
    const promptTimeout = new Promise<never>((_, rej) => {
      promptTimer = setTimeout(() => {
        controller.abort();
        void d.client.abort(task.sessionId).catch((abortErr) => {
          debugLog(
            "launch",
            taskId,
            `sync prompt-timeout abort failed (may already be gone): ${abortErr instanceof Error ? abortErr.message : String(abortErr)}`,
          );
        });
        const err = JSON.stringify({
          error: `Prompt timed out after ${promptTimeoutMs}ms`,
          phase: "prompt",
          timeout_ms: promptTimeoutMs,
        });
        rej(new Error(err));
      }, promptTimeoutMs);
    });

    try {
      const promptPromise = d.client.promptSync(task.sessionId, {
        agent: input.subagent,
        parts: [{ type: "text", text: input.prompt }],
        signal: controller.signal,
      });
      // The timeout may win the race; keep a late rejection observed without
      // swallowing a rejection that actually wins the race.
      void promptPromise.catch(() => {});
      const promptResult = await Promise.race([promptPromise, promptTimeout]);

      clearTimeout(promptTimer);

      if (!promptResult) {
        throw new Error(JSON.stringify({
          error: "Sync prompt failed: no response from sub-agent session",
          phase: "prompt",
        }));
      }
      const text = promptResult.parts
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("");
      transition(d, taskId, ["running"], "completed");
      metrics.counter("dispatch_completed_total", { mode: "sync" }).inc();
      metrics.histogram("task_duration_ms", { mode: "sync" }).observe(Date.now() - startTime);
      return text;
    } finally {
      clearTimeout(promptTimer);
    }
  } catch (err) {
    metrics.counter("dispatch_error_total", { mode: "sync" }).inc();
    const current = d.tasks.get(taskId);
    if (current && (current.status === "running" || current.status === "pending")) {
      transition(d, taskId, ["pending", "running"], "error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  } finally {
    const current = d.tasks.get(taskId);
    if (current && (current.status === "running" || current.status === "pending")) {
      transition(d, taskId, ["pending", "running"], "error", {
        error: "Sync task ended without a terminal status",
      });
    }
    if (d.completedSyncSessions.has(taskId)) {
      d.completedSyncSessionsSetAt.set(taskId, Date.now());
    }
    if (continuedSyncTaskId && d.completedSyncSessions.has(continuedSyncTaskId)) {
      d.completedSyncSessionsSetAt.set(continuedSyncTaskId, Date.now());
      d.completedSyncOwners.set(continuedSyncTaskId, parentContext.sessionID);
    }
    d.syncControllers.delete(taskId);
    if (task.sessionId && d.sessionToTask.get(task.sessionId) === taskId) {
      if (
        previousSessionTaskId !== undefined &&
        d.tasks.has(previousSessionTaskId) &&
        previousSessionTaskId !== taskId
      ) {
        d.sessionToTask.set(task.sessionId, previousSessionTaskId);
      } else {
        d.sessionToTask.delete(task.sessionId);
      }
    }
    // Only clear the signal ledger for a session this call created. A shared
    // continuation session is owned by its prior task; its signals must stay.
    if (task.sessionId && !existingSessionId) {
      sessionSignalLedger.clearSession(task.sessionId);
    }
    removeFromParentIndex(d.parentTasksIndex, task.parentSessionId, taskId);
    d.tasks.delete(taskId);
  }
}
