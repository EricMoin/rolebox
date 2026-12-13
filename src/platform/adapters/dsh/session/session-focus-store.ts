/**
 * Read-side lookup of the session-focus memory entry for one session.
 *
 * Kept separate from rendering so the prompt provider's fail-soft shell and
 * the synchronous store search can be reasoned about independently. Behavior
 * (including search doubling and its safety cap) is unchanged from the
 * original session-focus module.
 */

import type { MemoryEntry } from "../../../../memory/types.ts";
import { MemoryStore } from "../../../../memory/store.ts";
import { FOCUS_TITLE, isSessionFocusEntry } from "../memory/focus-entry.ts";

/** Initial page size for the focus-entry search; doubles until every scope is exhausted. */
const FOCUS_SEARCH_PAGE_SIZE = 50;

/** Safety cap on the growing search limit before failing soft. */
const FOCUS_SEARCH_LIMIT_CAP = 100_000;

/**
 * Find the most recently updated session-focus entry for a session, as
 * visible to the acting role. The store is opened and closed synchronously
 * (prompt assembly cannot await); a failure propagates to the fail-soft
 * renderer (which renders `''` instead of inviting a duplicate focus entry).
 *
 * @param directory - Absolute workspace directory.
 * @param sessionId - The dsh session the entry belongs to.
 * @param roleId - Acting role id; `''` restricts reads to workspace entries.
 * @returns The entry, or `undefined`.
 */
export function readFocusEntry(directory: string, sessionId: string, roleId: string): MemoryEntry | undefined {
  const store = MemoryStore.open(directory);
  try {
    const entries = searchFocusEntries(store, roleId);
    let best: MemoryEntry | undefined;
    let bestUpdated = Number.NEGATIVE_INFINITY;
    for (const entry of entries) {
      if (entry.session_id !== sessionId) continue;
      if (!isSessionFocusEntry(entry)) continue;
      if (best !== undefined && updatedAtMs(entry) <= bestUpdated) continue;
      best = entry;
      bestUpdated = updatedAtMs(entry);
    }
    return best;
  } finally {
    store.close();
  }
}

/**
 * Search every visible workspace focus candidate by growing the search limit
 * until each scope returns fewer rows than requested. The memory search ranks
 * by relevance rather than session, so a fixed small limit can omit the
 * current session's entry in a long-lived workspace.
 */
function searchFocusEntries(store: MemoryStore, roleId: string): MemoryEntry[] {
  const scopes = roleId
    ? (["workspace", "workspace_role"] as const)
    : (["workspace"] as const);
  let limit = FOCUS_SEARCH_PAGE_SIZE;
  for (;;) {
    const pages = scopes.map(scope =>
      store.search({ query: FOCUS_TITLE, roleId, scope, limit }),
    );
    if (pages.every(page => page.length < limit)) return pages.flat();
    if (limit >= FOCUS_SEARCH_LIMIT_CAP) {
      throw new Error(
        `Session focus search exceeded ${FOCUS_SEARCH_LIMIT_CAP} matching entries`,
      );
    }
    limit = Math.min(limit * 2, FOCUS_SEARCH_LIMIT_CAP);
  }
}

/** Parse an entry's `updated_at`, treating an unparseable stamp as oldest. */
export function updatedAtMs(entry: MemoryEntry): number {
  const parsed = Date.parse(entry.updated_at);
  return Number.isFinite(parsed) ? parsed : 0;
}
