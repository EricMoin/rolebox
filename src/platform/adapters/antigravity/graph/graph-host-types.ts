/**
 * Public and host-internal types for the Antigravity declared-graph host.
 */

import type { ResolvedRole } from "../../../../types.ts";
import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type { AntigravitySessionAdapter } from "../session.ts";

export type AntigravitySubagentModel = "inherit" | "flash_lite" | "flash" | "pro";

export interface AntigravityDefineSubagentSpec {
  readonly Name: string;
  readonly Description: string;
  readonly SystemPrompt: string;
  readonly EnableMCPTools: true;
  readonly EnableWriteTools: boolean;
  readonly EnableSubagentTools: boolean;
}

export interface AntigravityInvokeSubagentSpec {
  readonly TypeName: string;
  readonly Role: string;
  readonly Model: AntigravitySubagentModel;
  readonly Prompt: string;
}

export interface AntigravitySubagentDispatch {
  readonly graph_id: string;
  readonly node_id: string;
  readonly attempt_id: string;
  readonly agent: string;
  readonly role_name: string;
  readonly model: AntigravitySubagentModel;
  readonly launch_token: string;
  /**
   * Present for private nested roles that are not exported as global
   * `rolebox--<role>` agents. Call `define_subagent` once in this conversation
   * with these arguments before calling `invoke_subagent`.
   */
  readonly define_subagent?: AntigravityDefineSubagentSpec;
  /** Exact arguments to pass to Antigravity's native `invoke_subagent` tool. */
  readonly invoke_subagent: AntigravityInvokeSubagentSpec;
}

export interface AntigravityUnrecoverableDispatch {
  readonly graph_id: string;
  readonly node_id: string;
  readonly attempt_id: string;
  readonly reason: string;
}

export interface AntigravityGraphHostOptions {
  directory: string;
  storeRoot: string;
  roles: readonly ResolvedRole[];
  sessions: AntigravitySessionAdapter;
  env?: Readonly<Record<string, string | undefined>>;
  /** Poll interval in ms while syncing host-driven hook state during `graph_wait` (default 250). */
  pollIntervalMs?: number;
  /** Launch token TTL in ms for host-driven subagents (default 30 minutes). */
  launchTtlMs?: number;
}

export type HostDrivenEntryState =
  | "pending_launch"
  | "dispatched"
  | "confirmed"
  | "settled"
  | "expired"
  | "superseded";

export interface DeadlineHandle {
  cancel(): void;
}

export interface HostDrivenAttemptEntry {
  readonly request: OutcomeDispatchRequest;
  readonly effect: OutcomeDispatchEffectKey;
  readonly parentID?: string;
  readonly launchToken: string;
  readonly expiresAt: number;
  readonly dispatch: AntigravitySubagentDispatch;
  state: HostDrivenEntryState;
  confirmedConversationId?: string;
  timer?: DeadlineHandle;
}

export interface HostDrivenWaitEnvelopePayload {
  readonly status: "dispatch_required" | "attention";
  readonly reason: string;
  readonly pending_subagent_dispatches?: AntigravitySubagentDispatch[];
  readonly unrecoverable_dispatches?: AntigravityUnrecoverableDispatch[];
}
