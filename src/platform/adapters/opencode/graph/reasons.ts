/**
 * Human-readable observation reasons shared by the opencode-family graph host.
 * These strings are part of the host observation surface (tests and platform
 * diagnostics assert them), so they stay in one place.
 */

/**
 * The reason for a session the platform itself recorded a failing terminal
 * outcome for. The platform's own word is quoted, and the reason never claims a
 * settlement: the failure of the EXECUTION is reported, and only the plan's own
 * acceptance decides what an attempt settles with.
 */
export function terminalOutcomeReason(executionId: string, outcome: "failed" | "interrupted"): string {
  return (
    "the platform recorded session " +
    JSON.stringify(executionId) +
    "'s own terminal outcome as " +
    JSON.stringify(outcome) +
    ": the execution that session carried ended with that outcome, so it is reported as a FAILED " +
    "execution — the platform's own word, never a settlement"
  );
}

/** The reason for a session whose turn is over with no declared outcome read. */
export function idleReason(executionId: string): string {
  return (
    "the platform reports session " +
    JSON.stringify(executionId) +
    " idle: its turn is over, which is NOT that the attempt reached a declared outcome — " +
    "only the plan's own acceptance of a submission settles it"
  );
}

/** The reason for a read that answered, and named neither a state nor an outcome. */
export function namesNoStatusReason(executionId: string): string {
  return (
    "the platform's session status read names no status for execution " +
    JSON.stringify(executionId) +
    " (an unknown session, a session whose read names neither a state nor a terminal outcome, or " +
    "a host whose status surface is degraded), so its state cannot be established"
  );
}

/** The reason for a host whose session port exposes no read at all. */
export function noSessionReadReason(executionId: string): string {
  return (
    "this opencode host installs no session status read (the session port it was handed exposes " +
    "no status call), so the state of execution " +
    JSON.stringify(executionId) +
    " cannot be established"
  );
}
