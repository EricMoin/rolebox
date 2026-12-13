/**
 * Resolve a session's effective working directory from its event log.
 *
 * The newest VALID `working-directory/change` event (non-empty string `cwd`)
 * wins over older change events and the session header's creation `cwd`. A
 * malformed trailing change event does not erase an earlier valid change or
 * the header fallback.
 */

import { sessionEvents, type DshEventSource, type DshSessionEventShape } from "./session-events.ts";

interface SessionWithHeader extends DshEventSource {
  readonly header?: { readonly cwd?: string };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The directory a session is working in, or `undefined` when unknown. */
export function sessionWorkingDirectory(
  session: SessionWithHeader | undefined,
  events: readonly DshSessionEventShape[] = sessionEvents(session),
): string | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type !== "working-directory/change") continue;
    const data = event.data;
    const cwd = isRecord(data) ? nonEmptyString(data.cwd) : undefined;
    if (cwd !== undefined) return cwd;
  }
  return nonEmptyString(session?.header?.cwd);
}

