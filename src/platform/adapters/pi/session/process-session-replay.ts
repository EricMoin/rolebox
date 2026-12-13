/**
 * Pure transcript replay shared by Pi sidecar recovery and `messages()`
 * rehydration. Never triggers completion, heartbeat or bridge emissions.
 *
 * @module
 */

import type { Logger, ILogObj } from "../../../../logger.ts";
import type { Message } from "../../../types.ts";
import { applyPiTranscriptEvent, isPiTranscriptEvent } from "./message-reducer.ts";
import { isPiJsonEvent, type ProcessRecord } from "./process-session-types.ts";

/**
 * Validate and apply one raw sidecar event to a canonical message list.
 * Malformed non-event values are skipped with a debug entry; non-transcript
 * events are ignored. Event handler exceptions propagate to the caller so
 * recovery/rehydration can isolate per-event failures.
 */
export function applyPiReplayTranscriptEvent(
  rawEvent: unknown,
  messages: Message[],
  id: string,
  log: Logger<ILogObj>,
): void {
  if (!isPiJsonEvent(rawEvent)) {
    log.debug("Skipping malformed Pi sidecar event", { id });
    return;
  }
  if (!isPiTranscriptEvent(rawEvent.type)) return;
  applyPiTranscriptEvent(messages, rawEvent as unknown as Record<string, unknown>);
}

/** Apply one raw sidecar event directly to a recovered record's messages. */
export function applyRecoveredTranscriptEvent(
  rawEvent: unknown,
  record: ProcessRecord,
  log: Logger<ILogObj>,
): void {
  applyPiReplayTranscriptEvent(rawEvent, record.messages, record.id, log);
}

/**
 * Replay a full sidecar event list into a fresh Message[] for `messages()`
 * rehydration. Per-event failures are isolated and logged.
 */
export function buildReplayedSidecarMessages(
  events: readonly unknown[],
  id: string,
  log: Logger<ILogObj>,
): Message[] {
  const replayed: Message[] = [];
  for (const event of events) {
    try {
      applyPiReplayTranscriptEvent(event, replayed, id, log);
    } catch (error) {
      log.debug("messages() — failed to replay sidecar event", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return replayed;
}
