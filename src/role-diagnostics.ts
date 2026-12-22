/**
 * Scoped diagnostic capture for role loading and resolution.
 *
 * Runtime modules (loader, resolvers, notification parser) report validation
 * problems through their normal loggers. Diagnostic entry points such as the
 * CLI `doctor` and `info` commands need the same findings as structured data
 * without duplicating validation rules, so they install a sink for the duration
 * of one inspection. When a sink is active the reporting helper records the
 * finding and skips the human log line to avoid printing duplicates; outside a
 * capture the logger call is unchanged.
 *
 * @module
 */

export type RoleDiagnosticSeverity = "error" | "warning";

export interface RoleDiagnostic {
  readonly severity: RoleDiagnosticSeverity;
  /** Stable machine identity for the kind of finding (e.g. `skill-not-found`). */
  readonly code: string;
  /** Human-readable, actionable finding text. */
  readonly message: string;
  /** Optional affected asset (e.g. `role/function` or a reference entry). */
  readonly asset?: string;
}

export type RoleDiagnosticSink = (diagnostic: RoleDiagnostic) => void;

const sinks: RoleDiagnosticSink[] = [];

/** Run `fn` with `sink` receiving every diagnostic reported during the call. */
export async function withRoleDiagnostics<T>(
  sink: RoleDiagnosticSink,
  fn: () => Promise<T> | T,
): Promise<T> {
  sinks.push(sink);
  try {
    return await fn();
  } finally {
    sinks.pop();
  }
}

/**
 * Record one diagnostic into the active sink. Returns true when a sink consumed
 * it (so the caller can skip the duplicate logger line).
 */
export function recordRoleDiagnostic(diagnostic: RoleDiagnostic): boolean {
  const sink = sinks[sinks.length - 1];
  if (sink === undefined) return false;
  try {
    sink(diagnostic);
  } catch {
    // A diagnostic sink must never break the role operation it observes.
  }
  return true;
}
