/**
 * Pure Pi JSON-event transcript reducer shared by the live child-process
 * adapter (`process-session.ts`) and the retained-sidecar reader
 * (`session.ts::_messagesFromSidecar`).
 *
 * Both paths consume the same `pi --mode json` event vocabulary and must build
 * identical canonical `Message[]` snapshots for the same event sequence.
 * Keeping the message/tool translation here makes recovery, `session_read` and
 * live dispatch observe one transcript representation.
 */

import type { Message } from "../../../types.ts";
import type { MessageInfo, Part } from "../../../../session/types.ts";

/** Structural subset of one Pi JSON event used by the transcript reducer. */
export interface PiTranscriptEvent {
  type?: string;
  id?: string;
  sessionID?: string;
  messageID?: string;
  role?: string;
  text?: string;
  tool?: string;
  callID?: string;
  state?: Record<string, unknown>;
  input?: Record<string, unknown>;
  output?: string;
  title?: string;
  metadata?: Record<string, unknown>;
  message?: {
    role?: string;
    timestamp?: number;
    content?: unknown;
    stopReason?: string;
    errorMessage?: string;
    [key: string]: unknown;
  };
  assistantMessageEvent?: {
    type?: string;
    contentIndex?: number;
    delta?: string;
    [key: string]: unknown;
  };
  toolCallId?: string;
  toolName?: string;
  args?: Record<string, unknown>;
  partialResult?: unknown;
  result?: unknown;
  isError?: boolean;
  timestamp?: number;
}

const TRANSCRIPT_EVENT_TYPES = new Set([
  "message_start",
  "message_update",
  "message_end",
  "text",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "tool_call",
  "tool_result",
]);

/** True when the event changes transcript messages (as opposed to lifecycle). */
export function isPiTranscriptEvent(type: unknown): boolean {
  return typeof type === "string" && TRANSCRIPT_EVENT_TYPES.has(type);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Find a tool part by call id, scanning accumulated messages backwards. */
export function findPiToolPart(messages: Message[], callID: string): Part | undefined {
  if (!callID) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j];
      if (
        part.type === "tool" &&
        "callID" in part &&
        (part as { callID?: string }).callID === callID
      ) {
        return part;
      }
    }
  }
  return undefined;
}

function roleOf(rawRole: unknown): MessageInfo["role"] {
  return rawRole === "user"
    ? "user"
    : rawRole === "assistant"
      ? "assistant"
      : typeof rawRole === "string" && rawRole.length > 0
        ? rawRole
        : "unknown";
}

function finiteTime(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function eventTime(event: PiTranscriptEvent): number | undefined {
  return finiteTime(event.message?.timestamp) ?? finiteTime(event.timestamp);
}

function latestKnownTime(messages: Message[]): number {
  let latest = 0;
  for (const msg of messages) {
    latest = Math.max(
      latest,
      finiteTime(msg.info.time?.created) ?? 0,
      finiteTime(msg.info.time?.completed) ?? 0,
    );
    for (const part of msg.parts) {
      const time = (part as { time?: { start?: unknown; end?: unknown } }).time;
      latest = Math.max(latest, finiteTime(time?.start) ?? 0, finiteTime(time?.end) ?? 0);
    }
  }
  return latest;
}

/**
 * Deterministic logical time for events that carry no timestamp of their own:
 * replaying the same event sequence produces the same transcript snapshot.
 */
function logicalTime(messages: Message[], event: PiTranscriptEvent = {}): number {
  const explicit = eventTime(event);
  if (explicit !== undefined) return explicit;
  const latest = latestKnownTime(messages);
  return latest > 0 ? latest + 1 : 1;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Project assistant model/provider metadata from the Pi host message shape. */
function applyAssistantModelInfo(info: MessageInfo, message: PiTranscriptEvent["message"]): void {
  if (info.role !== "assistant" || !message) return;
  const provider = nonEmptyString(message.provider) ?? nonEmptyString(message.providerID);
  const model = nonEmptyString(message.model) ?? nonEmptyString(message.modelID);
  if (provider !== undefined) info.providerID = provider;
  if (model !== undefined) {
    info.modelID = model;
    if (provider !== undefined) info.model = { providerID: provider, modelID: model };
  }
}

function appendMessage(
  messages: Message[],
  event: PiTranscriptEvent,
  defaultRole: MessageInfo["role"] = "assistant",
): Message {
  const message: Message = {
    info: {
      id: nonEmptyString(event.messageID) ?? nonEmptyString(event.id) ?? `msg-${messages.length}`,
      sessionID: String(event.sessionID ?? ""),
      role: event.message?.role !== undefined ? roleOf(event.message.role) : defaultRole,
      time: { created: logicalTime(messages, event) },
    },
    parts: [],
  };
  messages.push(message);
  return message;
}

/** Create (or reuse the current) message container for an event without message_start. */
function ensureMessage(
  messages: Message[],
  event: PiTranscriptEvent,
  defaultRole: MessageInfo["role"] = "assistant",
): Message {
  return messages[messages.length - 1] ?? appendMessage(messages, event, defaultRole);
}

/**
 * Apply one transcript event to `messages` in place. Returns `true` when the
 * event type belongs to the transcript vocabulary (even if this particular
 * instance had no effect), `false` for lifecycle/non-transcript events.
 */
export function applyPiTranscriptEvent(messages: Message[], event: PiTranscriptEvent): boolean {
  const type = event.type;
  if (!isPiTranscriptEvent(type)) return false;

  switch (type) {
    case "message_start": {
      // pi 0.81.x payload: { type, message } — role comes from
      // event.message.role. Only exact "assistant"/"user" map to those roles;
      // tool results ("toolResult") must never surface as assistant text.
      const m = event.message;
      const role = roleOf(m?.role);
      const msgInfo: MessageInfo = {
        id: nonEmptyString(event.messageID) ?? nonEmptyString(event.id) ?? `msg-${messages.length}`,
        sessionID: String(event.sessionID ?? ""),
        role,
        time: { created: logicalTime(messages, event) },
      };
      applyAssistantModelInfo(msgInfo, m);
      const last = messages[messages.length - 1];
      if (last && last.parts.length === 0) {
        last.info = msgInfo;
      } else {
        messages.push({ info: msgInfo, parts: [] });
      }
      return true;
    }

    case "message_update": {
      const sub = event.assistantMessageEvent;
      const last = messages[messages.length - 1];
      if (!sub || !last) return true;
      const delta = typeof sub.delta === "string" ? sub.delta : "";
      const isText = sub.type === "text_delta";
      if ((!isText && sub.type !== "thinking_delta") || !delta) return true;
      const contentIndex = typeof sub.contentIndex === "number" ? sub.contentIndex : 0;
      const slotId = `${isText ? "text" : "reasoning"}-slot-${contentIndex}`;
      let part = last.parts.find((p) => p.id === slotId);
      if (!part) {
        part = {
          id: slotId,
          sessionID: String(event.sessionID ?? last.info.sessionID ?? ""),
          messageID: last.info.id,
          type: isText ? "text" : "reasoning",
          text: "",
          time: { start: logicalTime(messages, event) },
        } as Part;
        last.parts.push(part);
      }
      (part as { text: string }).text += delta;
      return true;
    }

    case "message_end": {
      const m = event.message;
      let last = messages[messages.length - 1];
      const eventMessageId = nonEmptyString(event.messageID) ?? nonEmptyString(event.id);
      if (
        last === undefined ||
        (last.parts.length > 0 && eventMessageId !== undefined && last.info.id !== eventMessageId)
      ) {
        // A finalized message without a preceding message_start (or carrying a
        // different id) is real transcript content and must neither be dropped
        // nor overwrite an earlier finalized message.
        last = appendMessage(messages, event);
      }
      if (m?.role === "user" || m?.role === "assistant") last.info.role = m.role;
      applyAssistantModelInfo(last.info, m);
      const completed = eventTime(event) ?? finiteTime(last.info.time?.created) ?? logicalTime(messages, event);
      last.info.time = { ...last.info.time, completed };
      const sessionID = String(event.sessionID ?? last.info.sessionID ?? "");
      const rebuilt: Part[] = [];
      if (typeof m?.content === "string") {
        rebuilt.push({
          id: `text-0-${last.info.id}`,
          sessionID,
          messageID: last.info.id,
          type: "text",
          text: m.content,
          time: { start: completed },
        });
      } else if (Array.isArray(m?.content)) {
        for (const entry of m.content) {
          if (!isPlainObject(entry)) continue;
          const partId = `p-${rebuilt.length}-${last.info.id}`;
          switch (entry.type) {
            case "text":
              rebuilt.push({
                id: partId,
                sessionID,
                messageID: last.info.id,
                type: "text",
                text: String(entry.text ?? ""),
                time: { start: completed },
              });
              break;
            case "thinking":
              rebuilt.push({
                id: partId,
                sessionID,
                messageID: last.info.id,
                type: "reasoning",
                text: String(entry.thinking ?? ""),
                time: { start: completed },
              });
              break;
            case "toolCall": {
              // Reuse the live tool part so completed/error state survives
              // the wholesale message_end content replacement.
              const tcId = String(entry.id ?? "");
              const live = findPiToolPart(messages, tcId);
              rebuilt.push(live ?? {
                id: partId,
                sessionID,
                messageID: last.info.id,
                type: "tool",
                callID: tcId || `call-${last.info.id}-${rebuilt.length}`,
                tool: String(entry.name ?? "unknown"),
                state: {
                  status: "running",
                  input: isPlainObject(entry.arguments) ? entry.arguments : {},
                },
              });
              break;
            }
            default:
              // Unknown content types pass through so finalized content is not dropped.
              rebuilt.push({
                ...entry,
                id: partId,
                sessionID,
                messageID: last.info.id,
                type: String(entry.type ?? "content"),
              } as unknown as Part);
              break;
          }
        }
      }
      if (rebuilt.length > 0) last.parts = rebuilt;
      if (typeof m?.stopReason === "string" && m.stopReason) {
        last.info.finish = m.stopReason;
      }
      if (m?.stopReason === "error") {
        last.info.error = typeof m.errorMessage === "string" && m.errorMessage
          ? m.errorMessage
          : "error";
      }
      return true;
    }

    case "tool_execution_start": {
      const callID = String(event.toolCallId ?? event.callID ?? "");
      const existing = findPiToolPart(messages, callID);
      if (existing) {
        const toolPart = existing as unknown as {
          tool: string;
          state: Record<string, unknown>;
        };
        if (event.toolName) toolPart.tool = event.toolName;
        toolPart.state = {
          status: "running",
          input: event.args ?? (toolPart.state.input as Record<string, unknown> | undefined) ?? {},
        };
        return true;
      }
      const target = ensureMessage(messages, event);
      const partIndex = target.parts.length;
      target.parts.push({
        id: nonEmptyString(event.id) ?? `tool-${partIndex}`,
        sessionID: String(event.sessionID ?? ""),
        messageID: target.info.id,
        type: "tool",
        callID: callID || `call-${target.info.id}-${partIndex}`,
        tool: event.toolName ?? "unknown",
        state: {
          status: "running",
          input: event.args ?? {},
          time: { start: logicalTime(messages, event) },
        },
      });
      return true;
    }

    case "tool_execution_update": {
      const callID = String(event.toolCallId ?? event.callID ?? "");
      const match = findPiToolPart(messages, callID);
      if (!match || event.partialResult === undefined) return true;
      const toolPart = match as unknown as { state: Record<string, unknown> };
      const prev = toolPart.state.partialResult;
      const pr = event.partialResult;
      if (typeof prev === "string" && typeof pr === "string") {
        toolPart.state.partialResult = prev + pr;
      } else if (isPlainObject(prev) && isPlainObject(pr)) {
        toolPart.state.partialResult = { ...prev, ...pr };
      } else {
        toolPart.state.partialResult = pr;
      }
      return true;
    }

    case "tool_execution_end": {
      const callID = String(event.toolCallId ?? event.callID ?? "");
      const match = findPiToolPart(messages, callID);
      if (!match) return true;
      const toolPart = match as unknown as { tool: string; state: Record<string, unknown> };
      if (event.toolName) toolPart.tool = event.toolName;
      const now = logicalTime(messages, event);
      const start = finiteTime((toolPart.state.time as { start?: unknown } | undefined)?.start) ?? now;
      const output = event.result === undefined
        ? ""
        : typeof event.result === "string"
          ? event.result
          : JSON.stringify(event.result);
      if (event.isError === true) {
        // Preserve the running state (input/partialResult) on failures too.
        toolPart.state = {
          ...toolPart.state,
          status: "error",
          error: output || "Tool execution failed",
          time: { start, end: now },
        };
      } else {
        toolPart.state = {
          ...toolPart.state,
          status: "completed",
          output,
          time: { start, end: now },
        };
      }
      return true;
    }

    case "text": {
      const last = ensureMessage(messages, event);
      const text = typeof event.text === "string" ? event.text : "";
      const existing = last.parts.find((p) => p.type === "text");
      if (existing) {
        (existing as { text: string }).text += text;
      } else {
        last.parts.push({
          id: nonEmptyString(event.id) ?? `text-${last.parts.length}`,
          sessionID: String(event.sessionID ?? last.info.sessionID ?? ""),
          messageID: String(event.messageID ?? last.info.id),
          type: "text",
          text,
          time: { start: logicalTime(messages, event) },
        });
      }
      return true;
    }

    case "tool_call": {
      const last = ensureMessage(messages, event);
      const partIndex = last.parts.length;
      last.parts.push({
        id: nonEmptyString(event.id) ?? `tool-${partIndex}`,
        sessionID: String(event.sessionID ?? ""),
        messageID: String(event.messageID ?? last.info.id),
        type: "tool",
        callID: String(event.callID ?? `call-${last.info.id}-${partIndex}`),
        tool: String(event.tool ?? "unknown"),
        state: {
          status: "running",
          input: event.input ?? {},
          time: { start: logicalTime(messages, event) },
        },
      });
      return true;
    }

    case "tool_result": {
      const callID = event.callID;
      if (!callID) return true;
      const match = findPiToolPart(messages, callID) as
        | (Part & { state?: Record<string, unknown> })
        | undefined;
      if (!match) return true;
      const now = logicalTime(messages, event);
      const existingState = match.state ?? {};
      const time = existingState.time as { start?: unknown } | undefined;
      const start = finiteTime(time?.start) ?? now;
      if (event.isError === true) {
        const output = typeof event.output === "string" ? event.output : "";
        match.state = {
          ...existingState,
          status: "error",
          error: output || "Tool execution failed",
          title: event.title ?? "",
          metadata: event.metadata ?? {},
          time: { start, end: now },
        };
      } else {
        match.state = {
          ...existingState,
          status: "completed",
          output: event.output ?? "",
          title: event.title ?? "",
          metadata: event.metadata ?? {},
          time: { start, end: now },
        };
      }
      return true;
    }

    default:
      return false;
  }
}
