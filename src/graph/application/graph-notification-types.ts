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
  /**
   * Optional ownership filter. When provided, only graphs whose recorded
   * invocation origin session belongs to the set are captured and delivered.
   * A function is re-read on every check so a host can refresh its scope.
   * Omitted keeps the unfiltered behavior.
   */
  readonly ownedSessionIds?: ReadonlySet<string> | (() => ReadonlySet<string>);
  /** Alias for {@link ownedSessionIds} (matching the recovery-sweep filter name). */
  readonly sessionIds?: ReadonlySet<string> | (() => ReadonlySet<string>);
  /** Predicate form of {@link ownedSessionIds} (takes precedence when both are set). */
  readonly isOwnedSession?: (sessionId: string) => boolean;
}
