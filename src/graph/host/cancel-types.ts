// ── Cancel-delivery report vocabulary (host/tool-binding leaf) ──────────────

/**
 * ONE ATTEMPT'S CANCEL DELIVERY (P3 cancel).
 *
 * `requested` is not a cancellation and `confirmed` is the only state that may
 * be read as one; `unsupported` and `blocked` leave the execution visible.
 */
export interface OutcomeCancelDeliveryEntry {
  readonly graphId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly effectId: string;
  readonly state: "confirmed" | "requested" | "unsupported" | "blocked";
  readonly executionId?: string;
  readonly taskId?: string;
  readonly reason: string;
}

/** What delivering one graph's cancel intents did. */
export interface OutcomeCancelDeliveryReport {
  readonly graphId: string;
  readonly runId?: string;
  readonly entries: readonly OutcomeCancelDeliveryEntry[];
  readonly blocked?: string;
}
