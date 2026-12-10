import type { HostInvocationIdentity } from "./identity.ts";

/**
 * Graph domain's trusted-control declarations.
 *
 * The accepted-result vocabulary lives in `./accepted.ts` (a dependency leaf)
 * and is re-exported here for callers that import the domain barrel; this
 * module imports no compiler, store, ledger, outcome or host module.
 */
export type {
  AcceptedArtifact,
  AcceptedData,
  AcceptedResult,
  JsonValue,
} from "./accepted.ts";

// ── Trusted control ─────────────────────────────────────────────────────────

/**
 * The lifecycle/control commands a TRUSTED principal may apply to a run.
 *
 * None of these is a business outcome: failure, cancellation, timeout, retry, a
 * budget stop and an approval are decided by the trusted lifecycle path, and a
 * worker cannot manufacture one by submitting a payload.
 */
export type ControlCommand =
  | "failure"
  | "cancel"
  | "timeout"
  | "retry"
  | "budget-stop"
  | "approval-request"
  | "approve"
  | "reject";

/** A trusted lifecycle decision targeting one run and node. */
export interface ControlDecision {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  /** The attempt the command applies to, when the command names one. */
  readonly attemptId?: string;
  readonly command: ControlCommand;
  readonly reason: string;
  /** Epoch milliseconds, supplied by the caller. */
  readonly decidedAt: number;
  /** The trusted invocation that decided, when the host attributes one (D9). */
  readonly decidedBy?: HostInvocationIdentity;
}

/**
 * One durable principal-approval request and its trusted decision.
 *
 * A worker's own `approved` field is not an approval; only the named approver's
 * trusted decision resolves the pause.
 */
export interface ApprovalRequest {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly status: "pending" | "approved" | "rejected" | "expired";
  /** Why the pause was raised. Never overwritten by the decision. */
  readonly reason: string;
  /** Epoch milliseconds the pause was recorded at. */
  readonly requestedAt: number;
  readonly requestedBy?: HostInvocationIdentity;
  /** The ONE session whose decision resolves this request. */
  readonly approverSessionId: string;
  /** Epoch milliseconds this request stops being answerable at. */
  readonly expiresAt: number;
  /** The approver that decided, present exactly when a principal decided it. */
  readonly decidedBy?: HostInvocationIdentity;
  /** Epoch milliseconds the decision was taken at, when decided. */
  readonly decidedAt?: number;
  /** Why the request was approved, rejected or expired. */
  readonly decisionReason?: string;
}
