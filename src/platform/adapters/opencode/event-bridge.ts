/**
 * OpencodeEventBridge — event normalization for the opencode SDK platform.
 *
 * Translates opencode SDK native Event objects into CanonicalEvents.
 * Follows the same pattern as PiEventBridge on the Pi side.
 *
 * Opencode SDK events are NOT imported here — the normalization function
 * accepts { type: string; properties?: unknown } which is the structural
 * contract of every opencode Event variant. The host's own `Hooks` type IS
 * imported (type-only) to derive the wire event-name vocabulary below.
 *
 * @module
 */

import type { Hooks } from "@opencode-ai/plugin";

import type {
  CanonicalEvent,
  CanonicalEventType,
} from "../../ports/event-bridge.ts";
import {
  lookupMappedEventType,
  normalizeOpencodeEventEnvelope,
} from "./event-type-map.ts";

// ── Opencode-to-canonical event type mapping ────────────────────────────────

/** The opencode event names the host can actually deliver (from the host's own Hooks type). */
type OpencodeEventType = Parameters<NonNullable<Hooks["event"]>>[0]["event"]["type"];

/**
 * Mapping from opencode SDK event type strings to canonical event types.
 * Most opencode SDK event types match canonical names directly.
 * Unrecognised types resolve to "unknown".
 *
 * `Partial` is intentional: rolebox handles a subset of the host's ~32
 * events. The `satisfies` guard makes a key the host does not declare — or a
 * typo — a compile error instead of a dead mapping. Unmapped host events
 * (e.g. `message.part.removed`) resolve to "unknown" by design.
 */
export const OPENCODE_EVENT_TYPE_MAP = {
  // Session lifecycle
  "session.idle": "session.idle",
  "session.status": "session.status",
  "session.error": "session.error",
  "session.created": "session.created",
  "session.updated": "session.updated",
  "session.deleted": "session.deleted",
  // Message lifecycle
  "message.updated": "message.updated",
  // Part lifecycle (tool calls / results / streaming updates)
  "message.part.updated": "part.updated",
} satisfies Partial<Record<OpencodeEventType, CanonicalEventType>>;

/**
 * Map an opencode SDK event type string to a CanonicalEventType.
 * Unknown or unmapped types resolve to "unknown".
 */
export function mapOpencodeEventType(rawType: string): CanonicalEventType {
  return lookupMappedEventType(OPENCODE_EVENT_TYPE_MAP, rawType);
}

// ── Normalization ───────────────────────────────────────────────────────────

/**
 * Normalize a raw opencode SDK event into a CanonicalEvent.
 *
 * Uses the structural `{ type; properties? }` contract that every opencode
 * Event variant satisfies. Unknown event types are mapped to "unknown"
 * with the raw type preserved for debugging.
 *
 * @param rawEvent - The raw event from the opencode SDK.
 * @returns A normalized CanonicalEvent.
 */
export function normalizeOpencodeEvent(rawEvent: unknown): CanonicalEvent {
  return normalizeOpencodeEventEnvelope(rawEvent, {
    payloadField: "properties",
    mapType: mapOpencodeEventType,
  });
}
