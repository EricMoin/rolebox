/**
 * Public types for the Antigravity shared per-conversation state store.
 *
 * The persistence, locking, and lifecycle domains live in focused sibling
 * modules; `state.ts` remains the compatible facade exported to consumers.
 */

export interface AntigravityWorkerGraphBinding {
  graphId: string;
  nodeId: string;
  attemptId: string;
  effectId: string;
}

export interface AntigravityConfirmedWorker {
  graphId: string;
  nodeId: string;
  attemptId: string;
  effectId: string;
  conversationId: string;
  workspaceDir: string;
  confirmedAt: number;
}

export interface AntigravityWorkerTerminal {
  graphId: string;
  nodeId: string;
  attemptId: string;
  conversationId: string;
  outcome: "completed" | "failed";
  reason?: string;
  stoppedAt: number;
}

export type WorkerLaunchInspection =
  | { readonly kind: "pending"; readonly expiresAt: number }
  | { readonly kind: "dispatched"; readonly dispatchedAt: number; readonly expiresAt: number }
  | { readonly kind: "expired"; readonly wasDispatched: boolean }
  | { readonly kind: "absent" };

export type ConsumeWorkerLaunchResult =
  | {
      readonly kind: "matched";
      readonly roleId: string;
      readonly workspaceDir: string;
      readonly workerGraph?: AntigravityWorkerGraphBinding;
    }
  | {
      readonly kind: "expired";
      readonly roleId: string;
      readonly workspaceDir: string;
      readonly workerGraph?: AntigravityWorkerGraphBinding;
    }
  | { readonly kind: "absent" };

export interface ConsumePendingToolCallOptions {
  /**
   * When true, refuse attribution (return `null`) if active matching entries
   * span more than one distinct conversationId.
   */
  failClosedOnAmbiguous?: boolean;
}

export interface AntigravitySessionState {
  conversationId: string;
  /** Currently active rolebox role ID for this conversation, or null when cleared. */
  activeRoleId: string | null;
  /** Last role ID whose system prompt was injected via a lifecycle hook. */
  injectedRoleId: string | null;
  /** True when this conversation was launched as a rolebox graph worker. */
  isWorker?: boolean;
  /** Graph attempt bound to this worker conversation, when launched for a graph node. */
  workerGraph?: AntigravityWorkerGraphBinding;
  /** True once a final Stop terminal record has been written for this worker conversation. */
  workerStopped?: boolean;
  /**
   * Non-empty when a worker launch marker was present but expired/invalid;
   * PreToolUse fails closed with this reason so the conversation cannot bypass
   * role boundaries or fall back to workspace `defaultRole`.
   */
  launchRejectedReason?: string;
  /** Workspace directory observed for this conversation. */
  workspaceDir?: string;
  /** Transcript JSONL path reported by Antigravity hooks. */
  transcriptPath?: string;
  /** Artifact directory path reported by Antigravity hooks. */
  artifactDirectoryPath?: string;
  /** Optional continuation prompt queued for the Stop hook (cleared once consumed). */
  pendingContinuation?: string;
  /** Epoch milliseconds of the last update. */
  updatedAt: number;
}

export interface AntigravitySessionStoreOptions {
  /** Override root directory for state files (defaults to `<dataDir>/antigravity/sessions`). */
  stateDir?: string;
  /** Maximum time to wait for the cross-process state lock before failing (default 1000ms). */
  lockWaitMs?: number;
  /** Age after which an abandoned lock file is considered stale (default 10000ms). */
  lockStaleMs?: number;
}
