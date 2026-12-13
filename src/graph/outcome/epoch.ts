// ── Epoch timestamps ────────────────────────────────────────────────────────

/**
 * Whether a value is the epoch-milliseconds timestamp this protocol accepts.
 *
 * ONE RULE shared by every write and read boundary: an explicit clock input,
 * the runtime clock override, a usage report's `now` and the persisted state
 * reader all judge timestamps by the same definition. A value the reader
 * refuses must never be one the writer accepts, otherwise a call can persist
 * a state this build itself can no longer read back.
 */
export function isEpochMilliseconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
