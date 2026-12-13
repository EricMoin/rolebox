/**
 * Pure event-log parsing helpers for the structural dsh session adapter.
 *
 * Every helper here reads the pinned host's rc.6 session shapes defensively:
 * malformed blocks/events are skipped rather than throwing, and the log stays
 * the single source for titles, timestamps, todo snapshots, tool pairing and
 * diffs.
 */

import type { FileDiff, Todo } from "../../../types.ts";
import type {
  DshMessageLike,
  DshSessionEventLike,
  DshToolOutcome,
} from "./session-types.ts";

/** Structural record guard. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Strip trailing path separators for directory comparison. */
export function stripTrailingSep(p: string): string {
  return p.replace(/[\\/]+$/, "");
}

/**
 * The message id carried by one event-log entry, from the rc.6 event data
 * shapes (`types/types.d.ts:262,278,306`):
 *
 *   - `user/message`      → `data.id`
 *   - `assistant/message` → `data.message.id`
 *   - `tool/result`       → `data.message.id`
 *
 * Returns `undefined` for every other event type or malformed payload.
 */
export function eventMessageId(evt: DshSessionEventLike): unknown {
  if (evt.type === "user/message") {
    return isRecord(evt.data) ? evt.data.id : undefined;
  }
  if (evt.type === "assistant/message" || evt.type === "tool/result") {
    const data = isRecord(evt.data) ? evt.data : {};
    const message = isRecord(data.message) ? data.message : {};
    return message.id;
  }
  return undefined;
}

/**
 * Derive a session title from the first user message text in the event log.
 * Mirrors the Pi adapter's title heuristic (slice 80 chars, newlines → space).
 *
 * rc.6 `user/message` data IS the `UserMessage` — `content` is TOP-LEVEL on
 * `data` (`dsh-session/lib/types/types.d.ts:262`; `dsh-llm/lib/types/
 * message.d.ts:120-137`), NOT nested under `data.message`. (Only
 * `assistant/message` and `tool/result` nest the message under `data.message`.)
 */
export function deriveTitle(
  events: readonly DshSessionEventLike[],
): string | undefined {
  for (const evt of events) {
    if (evt.type !== "user/message") continue;
    const data = isRecord(evt.data) ? evt.data : {};
    const content = data.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        isRecord(block) &&
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.trim().length > 0
      ) {
        const text = block.text.replace(/\n/g, " ").trim().slice(0, 80);
        if (text) return text;
      }
    }
  }
  return undefined;
}

/**
 * The session's created/updated timestamps — the min and max event `time` in
 * the log. rc.6 `SessionEvent.time` is a required top-level Unix-epoch-
 * millisecond `number` (`dsh-session/lib/types/types.d.ts:426`) stamped by
 * `append()` (`lib/index.js:1456`), so the log is authoritative. Only a
 * genuinely empty (or otherwise unusable) log falls back to the current time.
 */
export function deriveTimes(
  events: readonly DshSessionEventLike[],
): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const evt of events) {
    const time = evt.time;
    if (typeof time !== "number" || !Number.isFinite(time)) continue;
    if (time < min) min = time;
    if (time > max) max = time;
  }
  if (min === Infinity) {
    const now = Date.now();
    return [now, now];
  }
  return [min, max];
}

/**
 * Map each dsh message id to the `time` of the session event that owns it, so
 * message mapping can stamp a real timestamp (rc.6 `Message` has no timestamp
 * of its own). The first event wins when a message id appears more than once.
 * Ids absent from the log are simply not present in the returned map.
 */
export function buildMessageTimes(
  events: readonly DshSessionEventLike[],
): Map<string, number> {
  const times = new Map<string, number>();
  for (const evt of events) {
    const id = eventMessageId(evt);
    if (typeof id === "string" && !times.has(id)) {
      times.set(id, evt.time);
    }
  }
  return times;
}

/**
 * Build a `toolCallId → tool name` map from every `tool-call` block across the
 * derived message set. rc.6 `ToolResultBlock` carries only `toolCallId` and no
 * `name` (`dsh-llm/lib/types/types.d.ts:68-74`), so message mapping uses this
 * to label a `tool-result` part with the name of the tool call it answers. The
 * first name wins when a call id appears more than once; calls without a
 * string id are skipped.
 */
export function buildToolCallNames(
  messages: readonly DshMessageLike[],
): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.content ?? []) {
      if (block.type === "tool-call" && typeof block.id === "string" && !names.has(block.id)) {
        names.set(block.id, typeof block.name === "string" ? block.name : "unknown");
      }
    }
  }
  return names;
}

/**
 * Build a `toolCallId → outcome` map from every result across the derived
 * message set. Handles both the tool-result content-block shape and the
 * pinned host's `role: "tool"` message shape (top-level `toolCallId`/`isError`,
 * content blocks directly). The first result wins when a call id appears more
 * than once; the tool-call part merges this result into its own state.
 */
export function buildToolResults(
  messages: readonly DshMessageLike[],
): Map<string, DshToolOutcome> {
  const results = new Map<string, DshToolOutcome>();
  for (const message of messages) {
    if (
      message.role === "tool" &&
      typeof message.toolCallId === "string" &&
      !results.has(message.toolCallId)
    ) {
      results.set(message.toolCallId, {
        content: message.content,
        isError: message.isError === true,
      });
    }
    for (const block of message.content ?? []) {
      if (
        block.type === "tool-result" &&
        typeof block.toolCallId === "string" &&
        !results.has(block.toolCallId)
      ) {
        results.set(block.toolCallId, {
          content: block.content,
          isError: block.isError === true,
        });
      }
    }
  }
  return results;
}

/** Extract plain text from a ContentBlock `content` bag (string or blocks). */
export function extractBlockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (isRecord(b) && typeof b.text === "string" ? b.text : ""))
      .join("");
  }
  return "";
}

/** Map an unknown todo-ish value into a rolebox Todo, or undefined. */
export function toTodo(value: unknown, fallbackIndex: number): Todo | undefined {
  if (!isRecord(value) || typeof value.content !== "string") return undefined;
  return {
    content: value.content,
    status: typeof value.status === "string" ? value.status : "pending",
    priority: typeof value.priority === "string" ? value.priority : "medium",
    id:
      typeof value.id === "string" && value.id.length > 0
        ? value.id
        : typeof value.todoId === "string" && value.todoId.length > 0
          ? value.todoId
          : `todo-${fallbackIndex}`,
  };
}

/**
 * Parse tool-result text for JSON `{ file, before, after, additions,
 * deletions }` entries and record them by file path; the newest diff wins.
 */
export function collectDiffsFromText(
  text: string,
  diffs: Map<string, FileDiff>,
): void {
  if (!text) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return; // Not JSON — not a structured diff.
  }
  if (!Array.isArray(parsed)) return;
  for (const item of parsed) {
    if (!isRecord(item) || typeof item.file !== "string") continue;
    diffs.set(item.file, {
      file: item.file,
      before: typeof item.before === "string" ? item.before : "",
      after: typeof item.after === "string" ? item.after : "",
      additions: typeof item.additions === "number" ? item.additions : 0,
      deletions: typeof item.deletions === "number" ? item.deletions : 0,
    });
  }
}
