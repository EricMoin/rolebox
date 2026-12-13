/** Shared session-recency projection for the dsh web routes. */

import type { DshSessionLike } from "../../session/session.ts";
import { sessionEvents } from "../../session/session-events.ts";
import { isRecord } from "./web-route-contract.ts";

/**
 * Latest event timestamp for a session (best-effort, `0` when unknown).
 *
 * Reads the pinned host's event log through `sessionEvents()` (prefers
 * `snapshotEvents()` over the legacy `events` property). The rc.5 envelope
 * carries `time: number`; legacy fixture aliases (`timestamp`, `at`,
 * nested `time.created`) stay supported only when no finite top-level
 * numeric `time` is present.
 */
export function sessionLastActivity(session: DshSessionLike): number {
  let latest = 0;
  for (const evt of sessionEvents(session)) {
    const ts = eventTimestamp(evt);
    if (ts > latest) latest = ts;
  }
  return latest;
}

function eventTimestamp(evt: Record<string, unknown>): number {
  const time = evt.time;
  if (typeof time === "number" && Number.isFinite(time)) return time;
  const timestamp = evt.timestamp;
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
  const at = evt.at;
  if (typeof at === "number" && Number.isFinite(at)) return at;
  if (isRecord(time) && typeof time.created === "number" && Number.isFinite(time.created)) {
    return time.created;
  }
  return 0;
}

/**
 * Find the most recently active session in an already-listed session array.
 * Callers pass their `store.list()` snapshot so the recency pass never
 * re-enumerates the store.
 */
export function mostRecentSessionId(sessions: readonly DshSessionLike[]): string | undefined {
  let best: { id: string; at: number } | undefined;
  for (const session of sessions) {
    const at = sessionLastActivity(session);
    // `store.list()` returns creation order (oldest first); on a score tie
    // the later-listed session wins so an empty-log fallback picks the newest.
    if (!best || at >= best.at) best = { id: session.id, at };
  }
  return best?.id;
}
