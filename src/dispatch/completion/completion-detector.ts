/**
 * Pure-function completion detector.
 *
 * Determines whether a dispatched background task session has reached
 * a final state by inspecting the session status and message state.
 *
 * This module has NO side effects and NO SDK calls — it operates
 * exclusively on the structured snapshots provided by the caller.
 *
 * Detection strategy (aligned with oh-my-openagent):
 *   - Primary signal: session status (idle = potentially done, busy/retry = working)
 *   - Secondary signal: has assistant output + no tool parts on the last message
 *     (any tool part — settled or in-flight — means the model issued tool calls
 *     and the agentic loop must continue)
 *   - Non-terminal finish detection: ANY finish reason matching /tool/i
 *     ("tool_use" from Pi, "toolUse", "tool-calls", etc.) means the model
 *     expects tool execution → not ready. Other finish values ("end_turn" for
 *     Claude, "stop" for OpenAI, etc.) are NOT relied upon for terminality.
 */

import type { CompletionSignal, SessionMessageSnapshot, TaskEventState } from "../types.ts";
import { extractSessionErrorMessage } from "../core/error-utils.ts";

// ── Public Types ───────────────────────────────────────────────────────

/**
 * Finish reasons that definitively indicate the model is still working
 * and will produce more output (tool execution pending).
 *
 * Verified vocabulary across adapters: "tool-calls" (opencode-style),
 * "tool_use" (Pi adapter — `stopReason` copied verbatim to `info.finish`),
 * and "toolUse" (alternate Pi casing). The detector matches these via
 * /tool/i to stay robust to further variants.
 */
export type NonTerminalFinishReason = "tool-calls" | "tool_use" | "toolUse";

/**
 * True when a host finish reason means the model issued tool calls and expects
 * their execution, so the turn is NOT final.
 *
 * This is the single /tool/i rule: "tool-calls" (opencode-style), "tool_use"
 * (Pi adapter — `stopReason` copied verbatim) and "toolUse" (alternate Pi
 * casing) all match, and a further tool-related spelling cannot slip through.
 * Other reasons ("stop" for OpenAI, "end_turn" for Claude, …) are not tool
 * related and are answered `false`; terminality is never read from them here.
 *
 * Exported so every consumer of a host finish reason asks this one question
 * instead of hard-coding a spelling (see `src/team/runtime.ts`).
 */
export function isToolFinishReason(finish: string | undefined): boolean {
  return typeof finish === "string" && /tool/i.test(finish);
}

// ── Constants ─────────────────────────────────────────────────────────

/** Session status types that indicate active processing. */
const ACTIVE_SESSION_STATUSES: ReadonlySet<string> = new Set([
  "busy",
  "retry",
  "running",
]);

/** Session status types that are terminally done (not idle). */
const TERMINAL_SESSION_STATUSES: ReadonlySet<string> = new Set([
  "interrupted",
]);

// ── Tool In-Flight Helper ─────────────────────────────────────────────

/**
 * Normalize a tool part's state value, supporting both the string form
 * (`state: "pending"`) used by opencode snapshots and the object form
 * (`state: { status: "running" }`) produced by the Pi adapter, so an in-flight
 * tool is never missed across adapters.
 */
function partStateValue(state: string | { status?: string } | undefined): string | undefined {
  if (typeof state === "string") return state;
  return state?.status;
}

/**
 * True if any tool part is in-flight (state `pending` or `running`).
 *
 * The last assistant message carrying an in-flight tool means the model has
 * produced a tool call that is still executing — the session is NOT idle and
 * must not be reported complete (or error-latched) until the tool settles.
 */
export function hasInflightToolPart(
  parts: Array<{ type: string; state?: string | { status?: string } }>,
): boolean {
  for (const part of parts) {
    if (part.type !== "tool") continue;
    const status = partStateValue(part.state);
    if (status === "pending" || status === "running") return true;
  }
  return false;
}

/**
 * True if any tool part is present on the message — settled OR in-flight.
 *
 * Mirrors the Pi adapter's `_isFinalTurn` rule: any tool part means this turn
 * issued tool calls, and the agentic loop is expected to continue with a new
 * turn for the model's follow-up. Declaring the task complete while a tool
 * result still sits on the last assistant message can latch a truncated
 * (tool-echo) result as final — the "settled-tool completion" bug.
 */
export function hasToolPart(
  parts: Array<{ type: string; state?: string | { status?: string } }>,
): boolean {
  for (const part of parts) {
    if (part.type === "tool") return true;
  }
  return false;
}

// ── Core Detection ────────────────────────────────────────────────────

/** Return the last assistant message in chronological order, if any. */
export function findLastAssistantMessage(
  messages: readonly SessionMessageSnapshot[],
): SessionMessageSnapshot | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].info.role === "assistant") {
      return messages[i];
    }
  }
  return undefined;
}

/**
 * Evaluate whether a background task session has reached completion.
 *
 * The decision follows a fixed priority order:
 *   1. Tool-execution-in-progress guard — any tool part (settled or in-flight)
 *      on the last assistant message → not ready. Evaluated first so a
 *      transient error or a stale idle/terminal status never latches a terminal
 *      result while the model's tool call is still unresolved (a settled tool
 *      part likewise means the agentic loop must continue with a new turn).
 *   2. Session actively processing → not ready
 *   3. Session in terminal status (interrupted) → completed
 *   4. No assistant output → not ready
 *   5. Error detection on last assistant message
 *   6. finish matching /tool/i ("tool-calls" / "tool_use" / "toolUse") → not ready
 *   7. Stability gating (unless `skipStabilityGating` is true)
 *
 * @param messages  Chronological message snapshots from the sub-agent session
 * @param sessionStatus  Current session status (type field: "idle", "busy", "retry", etc.)
 * @param _pollState  Retained for call-site compatibility; detection is stateless
 * @param skipStabilityGating  When true, bypass stability gating (event-driven callers)
 * @returns A structured completion signal
 */
export function detectCompletion(
  messages: SessionMessageSnapshot[],
  sessionStatus: { type: string } | undefined,
  pollState: TaskEventState,
  skipStabilityGating: true,
): Exclude<CompletionSignal, { type: "stabilizing" }>;
export function detectCompletion(
  messages: SessionMessageSnapshot[],
  sessionStatus: { type: string } | undefined,
  pollState: TaskEventState,
  skipStabilityGating?: boolean,
): CompletionSignal;
export function detectCompletion(
  messages: SessionMessageSnapshot[],
  sessionStatus: { type: string } | undefined,
  _pollState: TaskEventState,
  skipStabilityGating?: boolean,
): CompletionSignal {
  const lastAssistant = findLastAssistantMessage(messages);

  // Tool-execution-in-progress guard — evaluated BEFORE the idle/error/
  // completed decisions so a transient error or a stale idle/terminal status
  // never latches a terminal result while the model's tool is still running.
  // Any tool part counts: an in-flight part means the tool is executing, and
  // a settled part means the model issued tool calls whose follow-up turn has
  // not been produced yet. Both are not_ready (Pi adapter `_isFinalTurn` rule).
  if (lastAssistant && hasToolPart(lastAssistant.parts)) {
    return { type: "not_ready" };
  }

  // Status-based gating applies ONLY when a status is present. An absent
  // status (undefined) means the session is missing from the directory-scoped
  // `session.status()` map — NOT that it is gone — so it is treated as
  // idle-equivalent and falls through to the message checks below. The caller
  // distinguishes truly-gone sessions via SessionMonitor.verifyExistence().
  if (sessionStatus) {
    if (ACTIVE_SESSION_STATUSES.has(sessionStatus.type)) {
      return { type: "not_ready" };
    }
    if (TERMINAL_SESSION_STATUSES.has(sessionStatus.type)) {
      return { type: "completed" };
    }
  }

  // No assistant message found — hasn't started generating
  if (!lastAssistant) {
    return { type: "not_ready" };
  }

  // Error on the last assistant message
  if (lastAssistant.info.error) {
    return { type: "error", message: extractAssistantError(lastAssistant.info.error) };
  }

  // If finish is a tool-related reason, the model expects tool execution →
  // not ready. The shared /tool/i rule ({@link isToolFinishReason}) covers
  // every adapter's vocabulary ("tool-calls", Pi's "tool_use", camelCase
  // "toolUse", etc.) instead of hard-coding one spelling.
  const finish = lastAssistant.info.finish;
  if (isToolFinishReason(finish)) {
    return { type: "not_ready" };
  }

  // Session is idle, has assistant output, no pending tools.
  // Apply stability gating to avoid premature completion detection.
  // When skipStabilityGating=true (event-driven evaluation), bypass stability.
  if (!skipStabilityGating) {
    return { type: "stabilizing" };
  }

  // All gates passed → task is complete
  return { type: "completed" };
}

// ── Error Extraction Helper ───────────────────────────────────────────

/**
 * Normalize an opaque error value into a human-readable message string.
 *
 * Handles the common shapes returned by the SDK's error types
 * (strings, Error instances, objects with `.message` or `.error` fields,
 * opencode-style `{ name, data: { message } }` payloads, and arbitrary
 * JSON-able values). Object shapes not handled here fall back to the shared
 * session-error normalizer instead of duplicating its extraction rules.
 *
 * @param error  The raw error from `SessionMessageSnapshot.info.error`
 * @returns A non-empty error message string
 */
export function extractAssistantError(error: unknown): string {
  if (!error) return "Unknown error";
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message || error.name || "Error";
  if (typeof error === "object" && error !== null) {
    const obj = error as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
    if (typeof obj.error === "string" && obj.error.trim()) return obj.error;
    const sharedMessage = extractSessionErrorMessage(error);
    if (sharedMessage && sharedMessage !== "[object Object]" && sharedMessage !== "Unknown session error") {
      return sharedMessage;
    }
    try {
      const json = JSON.stringify(error);
      if (json) return json;
    } catch {
      // Circular or non-serializable payloads fall through to the fallback.
    }
    return "Unknown error";
  }
  return String(error);
}
