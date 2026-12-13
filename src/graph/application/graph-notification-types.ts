/** Public notification envelope types shared by notice derivation, rendering and delivery. */
export interface GraphNotification {
  readonly id: string;
  readonly graphId: string;
  readonly runId: string;
  readonly sessionId: string;
  readonly agent?: string;
  readonly kind: "complete" | "stopped" | "attention";
  readonly reason: string;
  readonly nodeId?: string;
  readonly attemptId?: string;
  readonly approvalStatus?: string;
}

export interface GraphNotificationOptions {
  /** True means the target session accepted a waking message; null/no-op is failure. */
  readonly send: (notification: GraphNotification) => Promise<boolean>;
  readonly retryMs?: number;
  readonly clock?: () => number;
}
