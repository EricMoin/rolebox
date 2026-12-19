/**
 * Shared definition of the memory entry the Pi session-focus block owns.
 *
 * Mirrors the DSH focus-entry contract so the Pi session-focus block and the
 * Pi turn-recall block agree on which entry the focus workflow owns.
 */

import type { MemoryEntry } from "../../../../memory/types.ts";

/** Tag every agent-curated session-focus entry carries. */
export const FOCUS_TAG = "session-focus";

/** Case-insensitive fallback title prefix for entries written without the tag. */
const FOCUS_TITLE_PREFIX = "session focus";

/** Canonical title prefix used when writing a new session-focus entry. */
export const FOCUS_TITLE = "Session focus";

/** True when the entry is owned by the session-focus block. */
export function isSessionFocusEntry(entry: Pick<MemoryEntry, "tags" | "title">): boolean {
  return (
    entry.tags.includes(FOCUS_TAG) ||
    entry.title.toLowerCase().startsWith(FOCUS_TITLE_PREFIX)
  );
}
