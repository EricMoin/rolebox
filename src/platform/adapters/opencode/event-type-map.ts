/**
 * Shared own-property lookup and envelope normalization for the opencode
 * family's event bridges.
 *
 * Both bridges map host wire event names onto the canonical event union through
 * a `satisfies`-guarded literal table and normalize the raw wire envelope into
 * a {@link CanonicalEvent}. The raw type is an arbitrary value off the wire, so
 * inherited `Object.prototype` names such as `toString` or `__proto__` must
 * resolve to "unknown" instead of returning an inherited value, and a payload
 * that is not a plain record contributes an empty properties bag. Keeping these
 * steps in one place prevents the two bridges from drifting.
 */

import type {
  CanonicalEvent,
  CanonicalEventType,
} from "../../ports/event-bridge.ts";

/** Resolve one raw wire event type through `table`, defaulting to "unknown". */
export function lookupMappedEventType(
  table: Readonly<Partial<Record<string, CanonicalEventType>>>,
  rawType: string,
): CanonicalEventType {
  if (!Object.hasOwn(table, rawType)) return "unknown";
  return table[rawType] ?? "unknown";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface OpencodeEventEnvelopeShape {
  /** The field carrying the host's payload: v1 `properties`, v2 `data`. */
  readonly payloadField: "properties" | "data";
  /** The bridge's own event-type mapper. */
  readonly mapType: (rawType: string) => CanonicalEventType;
  /**
   * Optional post-copy payload normalization (for example v2's v1-shaped
   * `session.deleted` `info` alias). Mutates only the copied properties bag.
   */
  readonly extendProperties?: (
    rawType: string,
    properties: Record<string, unknown>,
  ) => void;
}

/**
 * Normalize a raw opencode-family envelope into a canonical event.
 *
 * A non-record envelope, a missing/non-string `type` and a non-record payload
 * all degrade to safe defaults instead of throwing: the raw type becomes
 * `"unknown"` and properties `{}`. The properties bag is always a shallow copy
 * so callers never alias the host payload.
 */
export function normalizeOpencodeEventEnvelope(
  rawEvent: unknown,
  shape: OpencodeEventEnvelopeShape,
): CanonicalEvent {
  const raw = isPlainRecord(rawEvent) ? rawEvent : {};
  const rawType = typeof raw["type"] === "string" ? raw["type"] : "unknown";
  const payload = raw[shape.payloadField];
  const properties = isPlainRecord(payload) ? { ...payload } : {};
  shape.extendProperties?.(rawType, properties);
  return {
    type: shape.mapType(rawType),
    rawType,
    properties,
  };
}
