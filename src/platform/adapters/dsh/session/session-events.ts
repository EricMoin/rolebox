/**
 * The session-event read seam for structural DSH sessions.
 *
 * The pinned `@deepseek-ai/dsh-session@0.2.2-rc.5` `Session` exposes
 * `snapshotEvents()` (plus `eventAt()`/`ownEvents()`); it has no public
 * `events` array. Older rolebox fixtures and legacy host shapes exposed an
 * `events` property, kept here only as a compatibility fallback so callers
 * have one typed access point instead of reading either field directly.
 */

export interface DshSessionEventShape {
  type: string;
  data?: unknown;
}

export interface DshEventSource<
  T extends DshSessionEventShape = DshSessionEventShape,
> {
  events?: readonly T[];
  snapshotEvents?(): readonly T[];
}

/** Read a session log, preferring the pinned host's `snapshotEvents()`. */
export function sessionEvents<T extends DshSessionEventShape>(
  session: DshEventSource<T> | undefined,
): readonly T[] {
  return session?.snapshotEvents?.() ?? session?.events ?? [];
}

/** Backwards-compatible alias for the shared {@link sessionEvents} helper. */
export const readDshSessionEvents = sessionEvents;
