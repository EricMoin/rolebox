/**
 * Shared definition of the memory entry the session-focus block owns.
 *
 * `session-focus.ts`, `memory-recall.ts` and `memory-scout.ts` all need to
 * recognize the same entry: the block owns it, recall must not repeat it, and
 * the scout must not count it as a strong recall hit. Keeping the predicate in
 * one place prevents the three callers from drifting on tag/title matching.
 */

import type { MemoryEntry } from "../../../../memory/types.ts";

/** Tag every agent-curated session-focus entry carries. */
export const FOCUS_TAG = "session-focus";

/** Case-insensitive fallback title prefix for entries written without the tag. */
export const FOCUS_TITLE_PREFIX = "session focus";

/** Canonical title prefix used when writing a new session-focus entry. */
export const FOCUS_TITLE = "Session focus";

/** True when the entry is owned by the session-focus block. */
export function isSessionFocusEntry(entry: Pick<MemoryEntry, "tags" | "title">): boolean {
  return (
    entry.tags.includes(FOCUS_TAG) ||
    entry.title.toLowerCase().startsWith(FOCUS_TITLE_PREFIX)
  );
}
