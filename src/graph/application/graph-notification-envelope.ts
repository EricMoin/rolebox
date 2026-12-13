/** Durable delivery envelope decode for graph notification effect payloads. */
import type { GraphNotification } from "./graph-notification-types.ts";

export interface Delivery {
  readonly notification: GraphNotification;
  readonly attempts: number;
  readonly retryAt: number;
  readonly owner?: string;
  readonly leaseUntil?: number;
}

/** Whether `value` is the non-empty text an identifier field of the envelope carries. */
function deliveryIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Whether `value` is a non-negative safe integer, as the envelope stores counts and instants. */
function deliveryNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * One JSON object's fields, or `undefined` when the value is not a JSON object.
 *
 * The cast is to an UNTYPED bag, never to a domain type: every field the
 * envelope reader below consumes is then read from `unknown` and checked by
 * name, which is exactly what `JSON.parse(...) as Delivery` skipped.
 */
function jsonFields(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * The DELIVERY ENVELOPE of one durable effect, decoded TOTALLY — or `undefined`.
 *
 * The payload is the ONLY durable record of a delivery's attempts and lease,
 * and `JSON.parse` answers an untyped value: reading it `as Delivery` let a
 * foreign or corrupt row throw a raw `TypeError` out of the drain, or compute
 * `now + NaN` backoff from `delivery.attempts + 1`, and handed the transport a
 * notice nobody had validated. Every field is therefore read from `unknown`,
 * refused by name, and the returned envelope is REBUILT from the checked
 * values — never spread from the parsed object — so no value a foreign row
 * carries can reach `send`. `undefined` means "not this build's envelope": the
 * caller completes the row and reports it instead of delivering it.
 */
export function readDelivery(payload: string): Delivery | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  const fields = jsonFields(parsed);
  if (fields === undefined) return undefined;
  const notice = jsonFields(fields["notification"]);
  if (notice === undefined) return undefined;
  const id = notice["id"];
  const graphId = notice["graphId"];
  const runId = notice["runId"];
  const sessionId = notice["sessionId"];
  const kind = notice["kind"];
  const reason = notice["reason"];
  if (!deliveryIdentifier(id) || !deliveryIdentifier(graphId) || !deliveryIdentifier(runId) || !deliveryIdentifier(sessionId)) {
    return undefined;
  }
  if (kind !== "complete" && kind !== "stopped" && kind !== "attention") return undefined;
  if (typeof reason !== "string") return undefined;
  const agent = notice["agent"];
  const nodeId = notice["nodeId"];
  const attemptId = notice["attemptId"];
  const approvalStatus = notice["approvalStatus"];
  if (agent !== undefined && typeof agent !== "string") return undefined;
  if (nodeId !== undefined && typeof nodeId !== "string") return undefined;
  if (attemptId !== undefined && typeof attemptId !== "string") return undefined;
  if (approvalStatus !== undefined && typeof approvalStatus !== "string") return undefined;
  const attempts = fields["attempts"];
  const retryAt = fields["retryAt"];
  if (!deliveryNumber(attempts) || !deliveryNumber(retryAt)) return undefined;
  const owner = fields["owner"];
  const leaseUntil = fields["leaseUntil"];
  if (owner !== undefined && typeof owner !== "string") return undefined;
  if (leaseUntil !== undefined && !deliveryNumber(leaseUntil)) return undefined;
  return {
    notification: {
      id, graphId, runId, sessionId, kind, reason,
      ...(agent === undefined ? {} : { agent }),
      ...(nodeId === undefined ? {} : { nodeId }),
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(approvalStatus === undefined ? {} : { approvalStatus }),
    },
    attempts,
    retryAt,
    ...(owner === undefined ? {} : { owner }),
    ...(leaseUntil === undefined ? {} : { leaseUntil }),
  };
}
