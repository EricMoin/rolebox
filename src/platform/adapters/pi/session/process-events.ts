import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { Logger, ILogObj } from "../../../../logger.ts";
import type { PiJsonEventType } from "../hooks/event-bridge.ts";
import type { PiJsonEvent, ProcessRecord } from "./process-session-types.ts";
import { applyPiTranscriptEvent, isPiTranscriptEvent } from "./message-reducer.ts";
import { isFinalTurn } from "./process-session-helpers.ts";

export interface PiProcessEventContext {
  readonly log: Logger<ILogObj>;
  readonly eventBridge?: IEventBridge;
  readonly activityHeartbeatIntervalMs: number;
  completeTurn(record: ProcessRecord): void;
}

/**
 * Minimum interval (ms) between liveness activity heartbeats relayed to the
 * event bridge for one session. A streaming `pi --mode json -p` child can
 * emit dozens of events per second (one text_delta per token); the liveness
 * monitor only needs a heartbeat within its warn window (default 60 s), so
 * relaying every event would be pure bridge churn. The throttle guarantees a
 * fresh heartbeat at most once per interval — and, because it keys off the
 * last EMITTED timestamp, the first event after any silence longer than the
 * interval always emits immediately, so a long-running but active child keeps
 * refreshing its owning graph node's liveness.
 */
export const ACTIVITY_HEARTBEAT_INTERVAL_MS = 1_000;

/**
 * Raw `pi --mode json` event types that constitute genuine child-session
 * activity (a new tool part or message part being produced). Each such event
 * is relayed to the event bridge as a canonical `part.created` heartbeat so
 * the graph engine's node-liveness relay can refresh the owning node.
 *
 * Terminal / error / canonical event types are deliberately excluded:
 * - `turn_end` drives completion (`_completeTurn` emits the authoritative
 *   `session.idle`) — the turn is ending, not progressing;
 * - `error` / `session.*` / `message.created` / `message.completed` /
 *   `part.created` / `part.updated` are already canonical or non-activity —
 *   relaying them would risk feedback loops or duplicate completion signals.
 *
 * Every entry is checked against {@link PiJsonEventType}, so a name the installed
 * host cannot emit fails `tsc` here instead of sitting in the set unreachable.
 */
const PART_CREATE_ACTIVITY_EVENTS: ReadonlySet<string> = new Set([
  "tool_execution_start",
  "tool_call",
] satisfies PiJsonEventType[]);

const PART_UPDATE_ACTIVITY_EVENTS: ReadonlySet<string> = new Set([
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_update",
  "tool_execution_end",
  "text",
  "tool_result",
  "turn_start",
  "agent_start",
  "agent_end",
  "agent_settled",
] satisfies PiJsonEventType[]);

/** True when the raw event type represents genuine child-session activity. */
function isActivityEventType(type: string): boolean {
  return (
    PART_CREATE_ACTIVITY_EVENTS.has(type) || PART_UPDATE_ACTIVITY_EVENTS.has(type)
  );
}

function emitActivityHeartbeat(
  record: ProcessRecord,
  rawType: string,
  context: PiProcessEventContext,
): void {
  const now = Date.now();
  if (now - record.lastActivityEmittedAt < context.activityHeartbeatIntervalMs) {
    return; // throttled — a recent heartbeat already covers this activity
  }
  record.lastActivityEmittedAt = now;
  const canonicalType = PART_CREATE_ACTIVITY_EVENTS.has(rawType)
    ? "part.created"
    : "part.updated";
  void context.eventBridge!.emit({
    type: canonicalType,
    rawType: `pi.${rawType}`,
    properties: { sessionID: record.id },
  }).catch((err: unknown) => {
    context.log.debug("Failed to emit liveness activity heartbeat", {
      id: record.id,
      rawType,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}

/**
 * Handle a single parsed JSON event from the Pi CLI's JSON mode stdout.
 * Mutates the ProcessRecord's messages array in place.
 */
export function handlePiJsonEvent(
  event: PiJsonEvent,
  record: ProcessRecord,
  context: PiProcessEventContext,
): void {
  // Liveness activity relay: genuine child-session activity (message /
  // tool production) is forwarded to the event bridge as a canonical
  // `part.created` / `part.updated` heartbeat so the graph engine's
  // node-liveness relay can refresh the owning node's lastActivityAt.
  // Throttled per record — see ACTIVITY_HEARTBEAT_INTERVAL_MS.
  if (context.eventBridge && isActivityEventType(event.type)) {
    emitActivityHeartbeat(record, event.type, context);
  }

  // Shared transcript reducer — the same pure translation the retained
  // sidecar reader uses (message-reducer.ts), so live and recovery paths
  // observe one message representation.
  if (isPiTranscriptEvent(event.type) &&
    applyPiTranscriptEvent(record.messages, event as unknown as Record<string, unknown>)) {
    return;
  }

  switch (event.type) {
    case "turn_end": {
      if (isFinalTurn(record.messages)) {
        context.completeTurn(record);
      } else {
        context.log.debug(
          "turn_end after tool use — not completing; awaiting next turn",
          { id: record.id, turnIndex: event.turnIndex },
        );
      }
      break;
    }

    case "agent_end":
    case "agent_settled": {
      context.log.debug("Pi agent lifecycle event", {
        type: event.type,
        turnIndex: event.turnIndex,
      });
      if (isFinalTurn(record.messages)) {
        context.completeTurn(record);
      } else {
        context.log.debug(
          "agent_end/agent_settled after tool use — not completing; awaiting next turn",
          { id: record.id, type: event.type },
        );
      }
      break;
    }

    case "agent_start":
    case "turn_start":
      context.log.debug("Pi agent lifecycle event", {
        type: event.type,
        turnIndex: event.turnIndex,
      });
      break;

    case "session.idle":
    case "session.updated":
    case "message.updated":
    case "message.completed":
    case "part.created":
    case "part.updated":
      context.log.debug("Canonical event received from pi JSON mode", {
        type: event.type,
      });
      break;

    default:
      if (event.type) {
        context.log.debug("Unhandled pi JSON event type", {
          type: event.type,
        });
      }
      break;
  }
}
