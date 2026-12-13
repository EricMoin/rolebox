// ── Result Utility ──────────────────────────────────────────────
//
// One discriminated result for rolebox-internal call sites that report a
// verdict instead of throwing: { ok: true; value } or { ok: false; error }.
//
// A shape belongs on Result only when the operation has exactly one success
// outcome and one failure outcome, the failure arm carries a reason rather than
// a distinct payload, and Result can express it without information loss.
// Multi-channel reports, acquired-resource handles, serialized wire contracts,
// multi-state machines, and lookups that return undefined ("no answer") stay in
// their own types. Canonical tool failures remain throws to mirror host tool
// contracts.

/** A value, or a reported reason there is none. E defaults to a plain message. */
export type Result<T = void, E = string> =
  | { ok: true; value: T }
  | { ok: false; error: E };

/** Success. Call with no argument for a unit result (Result<void, E>). */
export function ok(): Result<void, never>;
export function ok<T>(value: T): Result<T, never>;
export function ok<T>(value?: T): Result<T | undefined, never> {
  return { ok: true, value };
}

/** Failure carrying error. */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

/** Narrow to the success arm. */
export function isOk<T, E>(result: Result<T, E>): result is { ok: true; value: T } {
  return result.ok;
}

/** Narrow to the failure arm. */
export function isErr<T, E>(result: Result<T, E>): result is { ok: false; error: E } {
  return !result.ok;
}
