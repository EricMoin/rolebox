import type { MaterializedResultRef, SessionMessageSnapshot } from "../types.ts";
import type { TaskLifecycleDeps } from "../core/lifecycle-shared.ts";
import {
  effectiveConfigFor,
  getInflightCount,
  isTerminalTaskStatus,
  notifyCompletion,
  scheduleSidecarGC,
} from "../core/lifecycle-shared.ts";
import { extractResultBlock, readResultSidecar, resultSidecarPath, writeResultSidecar } from "./result-extractor.ts";
import { withTimeout, TimeoutError } from "../core/with-timeout.ts";
import { recordObservedTranscript } from "../core/task-observation.ts";
import { MATERIALIZE_TIMEOUT_MS } from "../config.ts";
import { debugLog } from "../core/debug-log.ts";


/** Read a sidecar file, returning a structured failure for non-ENOENT IO errors. */
function safeReadSidecar(
  sidecarPath: string,
): { ok: true; text: string | null } | { ok: false; error: string } {
  try {
    return { ok: true, text: readResultSidecar(sidecarPath) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to read result sidecar: ${message}` };
  }
}

/**
 * Structured response returned by getResult and consumed by dispatch tools.
 * `incomplete` means the task is still active (pending/running/awaiting_approval)
 * and has no materialized result yet; `expired` is reserved for terminal or
 * cleaned-up tasks whose result is unavailable.
 */
export interface TaskResultResponse {
  kind: "ok" | "incomplete" | "expired" | "not_found" | "fetch_error";
  text: string;
  resultText: string;
  hadFence: boolean;
  totalChars: number;
  error?: string;
}

/**
 * Get materialized result for a task.
 * Checks: task.result cache → lazy backward-compat fetch → orphaned sidecar → expired/not_found.
 */
export async function getResult(
  d: TaskLifecycleDeps,
  taskId: string,
): Promise<TaskResultResponse> {
  const task = d.tasks.get(taskId);

  // Step 1: Check task.result (cache hit)
  if (task?.result) {
    if (task.result.fetchError) {
      return {
        kind: "fetch_error",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: task.result.fetchError,
      };
    }
    const read = safeReadSidecar(task.result.sidecarPath);
    if (!read.ok) {
      return {
        kind: "fetch_error",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: read.error,
      };
    }
    if (read.text !== null) {
      const extracted = extractResultBlock(read.text);
      return {
        kind: "ok",
        text: read.text,
        resultText: extracted.result,
        hadFence: extracted.hadFence,
        totalChars: task.result.totalChars,
      };
    }
  }

  // Step 2: Task completed but no result (lazy backward-compat fetch)
  if (task && task.status === "completed" && !task.result) {
    const epoch = d.notificationState.epoch(taskId);
    const ref = await materializeResult(d, taskId);
    if (
      d.tasks.get(taskId) !== task ||
      task.status !== "completed" ||
      d.notificationState.epoch(taskId) !== epoch
    ) {
      const currentTask = d.tasks.get(taskId);
      const active = currentTask !== undefined && !isTerminalTaskStatus(currentTask.status);
      return {
        kind: active ? "incomplete" : "expired",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: "Task state changed while materializing result",
      };
    }
    if (ref.fetchError) {
      // Do not pin a transient lazy-materialization failure onto task.result;
      // the next read may retry and succeed.
      return {
        kind: "fetch_error",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: ref.fetchError,
      };
    }
    task.result = ref;
    scheduleSidecarGC(d, taskId);
    d.persistState();

    const read = safeReadSidecar(ref.sidecarPath);
    if (!read.ok) {
      return {
        kind: "fetch_error",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: read.error,
      };
    }
    if (read.text !== null) {
      const extracted = extractResultBlock(read.text);
      return {
        kind: "ok",
        text: read.text,
        resultText: extracted.result,
        hadFence: extracted.hadFence,
        totalChars: ref.totalChars,
      };
    }
  }

  // Step 3: Task missing but sidecar exists
  if (!task) {
    const sidecarPath = resultSidecarPath(taskId, d.directory);
    const read = safeReadSidecar(sidecarPath);
    if (!read.ok) {
      return {
        kind: "fetch_error",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: read.error,
      };
    }
    if (read.text !== null) {
      const extracted = extractResultBlock(read.text);
      return {
        kind: "ok",
        text: read.text,
        resultText: extracted.result,
        hadFence: extracted.hadFence,
        totalChars: read.text.length,
      };
    }
  }

  // Step 4: Expired / Not found
  if (task) {
    if (!isTerminalTaskStatus(task.status)) {
      return {
        kind: "incomplete",
        text: "",
        resultText: "",
        hadFence: false,
        totalChars: 0,
        error: `Task status is '${task.status}' — result is not available until the task reaches a terminal state`,
      };
    }
    return {
      kind: "expired",
      text: "",
      resultText: "",
      hadFence: false,
      totalChars: 0,
      error: task.error ?? `Task status ${task.status} neither completed nor has materialized result`,
    };
  }
  if (d.cleanedUpTasks.has(taskId)) {
    return {
      kind: "expired",
      text: "",
      resultText: "",
      hadFence: false,
      totalChars: 0,
      error: "Task result no longer available (was cleaned up)",
    };
  }
  return {
    kind: "not_found",
    text: "",
    resultText: "",
    hadFence: false,
    totalChars: 0,
    error: "Task never existed",
  };
}

/**
 * Materialize a task's output by fetching session messages and writing a sidecar file.
 */
export async function materializeResult(
  d: TaskLifecycleDeps,
  taskId: string,
): Promise<MaterializedResultRef> {
  const task = d.tasks.get(taskId);
  if (!task) {
    return {
      sidecarPath: "",
      totalChars: 0,
      hadFence: false,
      fetchError: "task not found",
      materializedAt: Date.now(),
    };
  }

  const boundary = task.messageCountAtStart ?? 0;
  const agentConfig = effectiveConfigFor(d, task.agent);

  try {
    const msgs = await withTimeout(
      d.client.messages(task.sessionId),
      agentConfig.materializeTimeoutMs ?? MATERIALIZE_TIMEOUT_MS,
      "materializeResult:session.messages",
    );

    const allMessages = (msgs ?? []) as SessionMessageSnapshot[];
    if (d.tasks.get(taskId) === task) {
      recordObservedTranscript(task, d.eventState.get(taskId), allMessages);
    }
    const fullText = buildAssistantText(allMessages, boundary);
    const extracted = extractResultBlock(fullText);
    const path = writeResultSidecar(taskId, fullText, d.directory);

    return {
      sidecarPath: path,
      totalChars: fullText.length,
      hadFence: extracted.hadFence,
      materializedAt: Date.now(),
    };
  } catch (err: unknown) {
    if (err instanceof TimeoutError) {
      return {
        sidecarPath: "",
        totalChars: 0,
        hadFence: false,
        fetchError: "timeout",
        materializedAt: Date.now(),
      };
    }
    return {
      sidecarPath: "",
      totalChars: 0,
      hadFence: false,
      fetchError: String(err),
      materializedAt: Date.now(),
    };
  }
}

/**
 * Extract the final assistant answer from session messages,
 * starting from the given boundary index.
 *
 * Walks messages from `boundary` forward and returns the text of the LAST
 * assistant message that carries a non-empty text part. Messages whose parts
 * are only tool/reasoning content (no text) are ignored, so tool-result echo
 * that some adapters (e.g. Pi) misclassify as assistant text does not pollute
 * the answer.
 *
 * The returned text is the raw message text — any ```result fence inside it
 * is preserved verbatim, so the caller's existing `extractResultBlock` pass
 * still extracts the fence from the final answer.
 *
 * Returns `null` when no assistant message carries text; the caller falls
 * back to the legacy full-concatenation behavior in that case.
 */
export function extractFinalAssistantText(
  messages: readonly SessionMessageSnapshot[],
  boundary: number,
): string | null {
  let finalText: string | null = null;
  for (let i = boundary; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.info.role !== "assistant") continue;
    const textParts: string[] = [];
    for (const part of msg.parts) {
      if (part.type === "text" && part.text && part.text.length > 0) {
        textParts.push(part.text);
      }
    }
    if (textParts.length > 0) {
      finalText = textParts.join("");
    }
  }
  return finalText;
}

/**
 * Build the assistant output text from session messages,
 * starting from the given boundary index.
 *
 * Uses the LAST assistant message that carries a non-empty text part, so
 * intermediate tool-result echo (misclassified as assistant text by some
 * adapters) never pollutes the result. Falls back to concatenating all
 * assistant text parts only when no assistant text exists at all.
 */
export function buildAssistantText(
  messages: readonly SessionMessageSnapshot[],
  boundary: number,
): string {
  const finalText = extractFinalAssistantText(messages, boundary);
  if (finalText !== null) {
    return finalText;
  }
  // Fallback: no assistant text found — preserve the legacy
  // full-concatenation behavior.
  const textParts: string[] = [];
  for (let i = boundary; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.info.role !== "assistant") continue;
    for (const part of msg.parts) {
      if (part.type === "text" && typeof part.text === "string") {
        textParts.push(part.text);
      }
    }
  }
  return textParts.join("");
}

/**
 * Materialize result for a completed task and notify the parent.
 * Only adds to notifyOutbox for final notifications (remainingTasks === 0).
 */
export async function materializeAndNotify(
  d: TaskLifecycleDeps,
  taskId: string,
): Promise<void> {
  const t = d.tasks.get(taskId);
  if (!t || t.status !== "completed") return;
  const epoch = d.notificationState.epoch(taskId);

  // Materialization and parent notification are independent best-effort
  // stages: a sidecar/persistence failure must not suppress the parent
  // notification, and a notification failure must not reject the completion
  // path (which would be misclassified as a fetch failure upstream).
  try {
    const ref = await materializeResult(d, taskId);
    // The task may have been reopened while the disk/network work was in
    // flight. Never attach stale output or notify the old run after reopen.
    if (
      d.tasks.get(taskId) !== t ||
      t.status !== "completed" ||
      d.notificationState.epoch(taskId) !== epoch
    ) {
      debugLog("materialize", taskId, "discarded stale materialization after task reopen");
      return;
    }
    t.result = ref;
    scheduleSidecarGC(d, taskId);
    d.persistState();
  } catch (err) {
    debugLog(
      "materialize",
      taskId,
      `materialization failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let resultText: string | undefined;
  try {
    if (t.result?.sidecarPath && !t.result.fetchError) {
      const sidecarText = readResultSidecar(t.result.sidecarPath);
      if (sidecarText !== null) {
        resultText = extractResultBlock(sidecarText).result;
      }
    }
  } catch (err) {
    debugLog(
      "materialize",
      taskId,
      `sidecar read failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    d.tasks.get(taskId) !== t ||
    t.status !== "completed" ||
    d.notificationState.epoch(taskId) !== epoch
  ) {
    debugLog("materialize", taskId, "skipped stale parent notification");
    return;
  }

  try {
    const remaining = getInflightCount(d, t.parentSessionId);
    if (remaining === 0) {
      d.addToOutbox(taskId);
    }
    await notifyCompletion(d, t, remaining, resultText);
  } catch (err) {
    debugLog(
      "materialize",
      taskId,
      `parent notification failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
