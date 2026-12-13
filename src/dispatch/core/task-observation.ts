import type { DispatchTask, TaskEventState } from "../types.ts";

/** Minimal transcript shape shared by all session-client message snapshots. */
export interface ObservedMessage {
  info: { role: string };
  parts: ReadonlyArray<{ type: string; id?: unknown; callID?: unknown }>;
}

/**
 * Count distinct tool invocations observed on assistant messages.
 *
 * Adapters represent one invocation as a single `type: "tool"` part whose
 * state mutates in place across message updates. When the same call appears on
 * more than one snapshot (or is split by an adapter), dedupe by `callID`/part
 * id so streaming updates cannot inflate the count.
 */
export function countObservedToolCalls(messages: readonly ObservedMessage[]): number {
  if (!Array.isArray(messages)) return 0;
  const seen = new Set<string>();
  let fallbackIndex = 0;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.info?.role !== "assistant") continue;
    if (!Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (!part || part.type !== "tool") continue;
      const callID = typeof part.callID === "string" && part.callID.length > 0
        ? part.callID
        : typeof part.id === "string" && part.id.length > 0
          ? part.id
          : `part-${fallbackIndex}`;
      fallbackIndex++;
      seen.add(callID);
    }
  }
  return seen.size;
}

/**
 * Refresh the persisted liveness observations from a fetched transcript.
 *
 * `lastMessageCount` tracks the total session message count observed in the
 * latest transcript check. `toolCalls` is scoped to the current run: messages
 * before `messageCountAtStart` belong to a previous continuation run, whose
 * progress was reset when the task reopened.
 */
export function recordObservedTranscript(
  task: DispatchTask,
  eventState: TaskEventState | undefined,
  messages: readonly ObservedMessage[],
): void {
  if (!Array.isArray(messages)) return;
  if (eventState) {
    eventState.lastMessageCount = messages.length;
  }
  const boundary = task.messageCountAtStart ?? 0;
  const scoped = boundary > 0 ? messages.slice(boundary) : messages;
  task.progress.toolCalls = countObservedToolCalls(scoped);
}
