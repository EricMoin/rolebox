/**
 * Pure transcript projections for Pi native session messages: todo items,
 * structured diffs, in-flight tool detection and derived status.
 *
 * These operate on canonical `Message[]` regardless of whether they came from
 * a Pi v3 native session file or a retained sidecar replay.
 *
 * @module
 */

import type { FileDiff, Message, SessionStatus, Todo } from "../../../types.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectTodoItems(value: unknown, todos: Todo[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!isPlainObject(item) || typeof item.content !== "string") continue;
    todos.push({
      content: item.content,
      status: typeof item.status === "string" ? item.status : "pending",
      priority: typeof item.priority === "string" ? item.priority : "medium",
      id:
        typeof item.id === "string" && item.id.length > 0
          ? item.id
          : `todo-${todos.length}`,
    });
  }
}

/** Extract structured todo entries carried by message/tool payloads. */
export function extractTodosFromMessages(messages: readonly Message[]): Todo[] {
  const todos: Todo[] = [];
  for (const msg of messages) {
    for (const part of msg.parts ?? []) {
      const record = part as Record<string, unknown>;
      collectTodoItems(record.todos, todos);
      if (part.type !== "tool") continue;
      const state = (part as { state?: unknown }).state;
      if (!isPlainObject(state)) continue;
      if (isPlainObject(state.input)) {
        collectTodoItems(state.input.todos, todos);
      }
      if (isPlainObject(state.metadata)) {
        collectTodoItems(state.metadata.todos, todos);
      }
    }
  }
  return todos;
}

function collectStructuredDiffs(value: unknown, diffs: FileDiff[]): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (!isPlainObject(item) || !("file" in item)) continue;
    diffs.push({
      file: typeof item.file === "string" ? item.file : "",
      before: typeof item.before === "string" ? item.before : "",
      after: typeof item.after === "string" ? item.after : "",
      additions: typeof item.additions === "number" ? item.additions : 0,
      deletions: typeof item.deletions === "number" ? item.deletions : 0,
    });
  }
}

function tryParseJsonArray(text: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract file diffs from message parts. The first diff wins per file when
 * duplicates are present; an optional `messageID` filters to one message.
 */
export function extractDiffsFromMessages(
  messages: readonly Message[],
  messageID?: string,
): FileDiff[] {
  const diffs: FileDiff[] = [];
  for (const msg of messages) {
    if (messageID && msg.info?.id !== messageID) continue;
    for (const part of msg.parts ?? []) {
      if (part.type === "tool") {
        const state = (part as {
          state?: { output?: unknown; metadata?: unknown };
        }).state;
        const output = state?.output;
        if (typeof output === "string") {
          const parsed = tryParseJsonArray(output);
          if (parsed) collectStructuredDiffs(parsed, diffs);
        }
        if (isPlainObject(state?.metadata)) {
          collectStructuredDiffs(state.metadata.diffs, diffs);
        }
      }
      const record = part as Record<string, unknown>;
      collectStructuredDiffs(record.diffs, diffs);
    }
  }
  const seen = new Set<string>();
  return diffs.filter((diff) => {
    if (seen.has(diff.file)) return false;
    seen.add(diff.file);
    return true;
  });
}

/**
 * Return true when a message contains any tool part whose state is
 * 'pending' or 'running' — i.e. an active tool/shell command.
 *
 * Mirrors the tool-part state vocabulary in src/session/types.ts
 * (ToolPart.state.status: "pending" | "running" | "completed" | "error").
 * Used by status() methods to avoid deriving a false 'idle' while a node
 * executes shell commands, regardless of the message's `time.completed`.
 */
export function hasInFlightToolPart(msg?: Message): boolean {
  if (!msg?.parts) return false;
  return msg.parts.some((p) => {
    if (p.type !== "tool") return false;
    const tool = p as { state?: { status?: string } };
    const status = tool.state?.status;
    return status === "pending" || status === "running";
  });
}

/** Derive a SessionStatus from parsed messages (shared by status paths). */
export function deriveSessionStatus(messages: readonly Message[]): SessionStatus | null {
  if (messages.length === 0) return null;
  const lastMsg = messages[messages.length - 1];
  const lastInfo = lastMsg?.info;

  // If the last message still contains an in-flight tool/shell command, the
  // session is actively executing — report busy regardless of that message's
  // completed time. This removes the false 'idle' derivation while a node
  // runs shell commands.
  if (hasInFlightToolPart(lastMsg)) {
    return { type: "busy" };
  }

  // If the last message has completed time, session is likely finished.
  if (lastInfo?.time?.completed) {
    return { type: "idle" };
  }

  // If the last message is from the user and has no response,
  // the session is waiting for input (idle).
  if (lastInfo?.role === "user") {
    return { type: "idle" };
  }

  // Otherwise assume busy (assistant message in progress).
  return { type: "busy" };
}
