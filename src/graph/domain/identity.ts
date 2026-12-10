// ── Identity leaves shared by the store, outcome and host layers ────────────

/**
 * The host invocation identity: the invoking session and agent, as the host
 * attributes them. Both are required together; a half identity is absent.
 */
export interface HostInvocationIdentity {
  readonly sessionId: string;
  readonly agentId: string;
}

/** One graph's declaring invocation, as the declaring call saw it. */
export interface HostInvocationOrigin {
  readonly sessionId: string;
  readonly agent?: string;
}

/** The attempt one stored credential belongs to. Runtime provenance only. */
export interface CredentialStoreIdentity {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
}

/** The platform's own name for one started execution. */
export interface OutcomeExecutionIdentity {
  readonly executionId: string;
  readonly taskId?: string;
}
