/**
 * TTL, live-session census, and newest-N cap pruning for ActiveRoleStore.
 *
 * @module
 */

import { formatError } from "../../../../logger.ts";
import type {
  ActiveRoleEntry,
  ActiveRoleLogger,
  ActiveRoleStoreOptions,
} from "./active-role-types.ts";

/** Constructor-level defaults combined with per-call prune overrides. */
export interface ActiveRolePruneDefaults {
  ttlMs: number;
  maxSessions: number;
  liveSessionIds?: ActiveRoleStoreOptions["liveSessionIds"];
}

/**
 * Resolve the live-session census for a prune call: the per-call override wins
 * over the constructor default, and a provider is invoked fresh. Returns
 * `undefined` when no census is configured (TTL-only eviction).
 */
function resolveLiveSessionIds(
  options: ActiveRoleStoreOptions,
  defaults: ActiveRolePruneDefaults,
  logger: ActiveRoleLogger,
): ReadonlySet<string> | undefined {
  const configured = options.liveSessionIds ?? defaults.liveSessionIds;
  if (configured === undefined) return undefined;
  try {
    const ids = typeof configured === "function" ? configured() : configured;
    return ids instanceof Set ? ids : new Set(ids);
  } catch (err) {
    // A throwing census provider/iterator must not fail a load — fall back
    // to TTL-only pruning.
    logger.warn("live-session census failed; pruning by TTL only", { error: formatError(err) });
    return undefined;
  }
}

/**
 * Bound a map at `maxSessions`, keeping the newest entries by `updatedAt`
 * (ties broken by `sessionId`, so the result is deterministic). Shared by
 * pruning and the write-time merge, which must not let a merge grow the file
 * past the same cap a load enforces.
 */
export function applySessionCap(
  sessions: Map<string, ActiveRoleEntry>,
  maxSessions: number,
): void {
  if (sessions.size <= maxSessions) return;
  const sorted = [...sessions.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId),
  );
  for (let i = Math.max(0, maxSessions); i < sorted.length; i++) {
    sessions.delete(sorted[i].sessionId);
  }
}

/**
 * Apply the TTL and session cap in place.
 *
 * An entry is dropped when it is older than `ttlMs` (strictly: kept when
 * `now - updatedAt <= ttlMs`). An `updatedAt` of `0` means "age unknown" (a
 * migrated row with no timestamp) and is never TTL-evicted — only the cap may
 * drop it, so migration stays meaningful. When a live-session census is
 * configured (constructor or per-call `liveSessionIds`), a stale entry whose
 * session is still present in the census is retained: eviction requires the
 * session to be ABSENT from the census AND older than the TTL. This is why a
 * `session/disposed` event must never delete state — a disposed session may
 * still be reloadable, so only the lazy census+TTL pass evicts it.
 *
 * If the survivors exceed `maxSessions`, only the newest `maxSessions` (by
 * `updatedAt`, ties broken by `sessionId`) are kept. Pruning is in-memory only
 * — a caller persists the result separately.
 *
 * @param sessions - Map to prune (mutated).
 * @param options  - Per-call overrides for the constructor defaults.
 * @param defaults - Constructor defaults.
 * @returns The same `sessions` reference, pruned.
 */
export function pruneActiveRoleEntries(
  sessions: Map<string, ActiveRoleEntry>,
  options: ActiveRoleStoreOptions,
  defaults: ActiveRolePruneDefaults,
  logger: ActiveRoleLogger,
): Map<string, ActiveRoleEntry> {
  const ttlMs = options.ttlMs ?? defaults.ttlMs;
  const maxSessions = options.maxSessions ?? defaults.maxSessions;
  const live = resolveLiveSessionIds(options, defaults, logger);
  const now = Date.now();

  for (const [sessionId, entry] of sessions) {
    // Age unknown (migrated row) → keep; the cap still bounds growth.
    if (entry.updatedAt <= 0) continue;
    if (now - entry.updatedAt <= ttlMs) continue;
    // Stale. With a census, a session that still exists is retained; without
    // one, TTL alone evicts (the pre-census behaviour).
    if (live !== undefined && live.has(sessionId)) continue;
    sessions.delete(sessionId);
  }

  applySessionCap(sessions, maxSessions);

  return sessions;
}
