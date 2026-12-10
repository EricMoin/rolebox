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
        id: String(event.messageID ?? event.id ?? `msg-${messages.length}-${Date.now()}`),
        sessionID: String(event.sessionID ?? ""),
        role,
        time: { created: typeof m?.timestamp === "number" ? m.timestamp : Date.now() },
      };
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
          time: { start: Date.now() },
        } as Part;
        last.parts.push(part);
      }
      (part as { text: string }).text += delta;
      return true;
    }

    case "message_end": {
      const m = event.message;
      const last = messages[messages.length - 1];
      if (!last) return true;
      if (m?.role === "user" || m?.role === "assistant") last.info.role = m.role;
      last.info.time = { ...last.info.time, completed: Date.now() };
      const sessionID = String(event.sessionID ?? last.info.sessionID ?? "");
      const rebuilt: Part[] = [];
      if (typeof m?.content === "string") {
        rebuilt.push({
          id: `text-0-${Date.now()}`,
          sessionID,
          messageID: last.info.id,
          type: "text",
          text: m.content,
          time: { start: Date.now() },
        });
      } else if (Array.isArray(m?.content)) {
        for (const entry of m.content) {
          if (!isPlainObject(entry)) continue;
          const partId = `p-${rebuilt.length}-${Date.now()}`;
          switch (entry.type) {
            case "text":
              rebuilt.push({
                id: partId,
                sessionID,
                messageID: last.info.id,
                type: "text",
                text: String(entry.text ?? ""),
                time: { start: Date.now() },
              });
              break;
            case "thinking":
              rebuilt.push({
                id: partId,
                sessionID,
                messageID: last.info.id,
                type: "reasoning",
                text: String(entry.thinking ?? ""),
                time: { start: Date.now() },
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
                callID: tcId || `call-${Date.now()}`,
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
      if (messages.length === 0) {
        messages.push({
          info: {
            id: `msg-${messages.length}-${Date.now()}`,
            sessionID: String(event.sessionID ?? ""),
            role: "assistant",
            time: { created: Date.now() },
          },
          parts: [],
        });
      }
      const target = messages[messages.length - 1];
      target.parts.push({
        id: String(event.id ?? `tool-${Date.now()}`),
        sessionID: String(event.sessionID ?? ""),
        messageID: target.info.id,
        type: "tool",
        callID: callID || `call-${Date.now()}`,
        tool: event.toolName ?? "unknown",
        state: {
          status: "running",
          input: event.args ?? {},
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
      const start = (toolPart.state.time as { start?: number } | undefined)?.start ?? Date.now();
      const output = event.result === undefined
        ? ""
        : typeof event.result === "string"
          ? event.result
          : JSON.stringify(event.result);
      if (event.isError === true) {
        toolPart.state = {
          status: "error",
          error: output || "Tool execution failed",
          time: { start, end: Date.now() },
        };
      } else {
        toolPart.state = {
          ...toolPart.state,
          status: "completed",
          output,
          time: { start, end: Date.now() },
        };
      }
      return true;
    }

    case "text": {
      const last = messages[messages.length - 1];
      if (!last) return true;
      const text = typeof event.text === "string" ? event.text : "";
      const existing = last.parts.find((p) => p.type === "text");
      if (existing) {
        (existing as { text: string }).text += text;
      } else {
        last.parts.push({
          id: String(event.id ?? `text-${Date.now()}`),
          sessionID: String(event.sessionID ?? last.info.sessionID ?? ""),
          messageID: String(event.messageID ?? last.info.id),
          type: "text",
          text,
          time: { start: Date.now() },
        });
      }
      return true;
    }

    case "tool_call": {
      const last = messages[messages.length - 1];
      if (!last) return true;
      last.parts.push({
        id: String(event.id ?? `tool-${Date.now()}`),
        sessionID: String(event.sessionID ?? ""),
        messageID: String(event.messageID ?? last.info.id),
        type: "tool",
        callID: String(event.callID ?? `call-${Date.now()}`),
        tool: String(event.tool ?? "unknown"),
        state: {
          status: "running",
          input: event.input ?? {},
        },
      });
      return true;
    }

    case "tool_result": {
      const last = messages[messages.length - 1];
      if (!last) return true;
      const callID = event.callID;
      if (!callID) return true;
      const match = last.parts.find(
        (p): boolean =>
          p.type === "tool" &&
          "callID" in p &&
          (p as Record<string, unknown>).callID === callID,
      ) as (Part & { state?: Record<string, unknown> }) | undefined;
      if (!match) return true;
      match.state = {
        ...match.state,
        status: "completed",
        output: event.output ?? "",
        title: event.title ?? "",
        metadata: event.metadata ?? {},
        time: {
          start: (match.state?.time as { start?: number } | undefined)?.start ?? Date.now(),
          end: Date.now(),
        },
      };
      return true;
    }

    default:
      return false;
  }
}
