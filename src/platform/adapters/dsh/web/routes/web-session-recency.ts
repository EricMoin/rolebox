/** Shared session-recency projection for the dsh web routes. */

import type { DshSessionLike } from "../../session/session.ts";
import { isRecord } from "./web-route-http.ts";

/** Latest event timestamp for a session (best-effort, `0` when unknown). */
export function sessionLastActivity(session: DshSessionLike): number {
  let latest = 0;
  for (const evt of session.events ?? []) {
    const ts =
      typeof evt.timestamp === "number"
        ? evt.timestamp
        : typeof evt.at === "number"
          ? evt.at
          : isRecord(evt.time) && typeof evt.time.created === "number"
            ? evt.time.created
            : 0;
    if (ts > latest) latest = ts;
  }
  return latest;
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
    if (!best || at > best.at) best = { id: session.id, at };
  }
  return best?.id;
}
