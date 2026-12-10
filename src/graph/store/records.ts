import type { GraphDeclarationV3 } from "../compiler/declaration-v3.ts";
import type { CompiledPlan } from "../compiler/plan.ts";
import type {
  CredentialStoreIdentity,
  HostInvocationOrigin,
  OutcomeExecutionIdentity,
} from "../domain/identity.ts";
import type { CommitResult } from "../ledger/types.ts";

export type { GraphAcceptanceBatch, AcceptedResultRecord } from "../ledger/types.ts";
export { ACCEPTED_DATA_MAX_BYTES } from "../domain/accepted.ts";

/** The DAO the store addresses host bindings and credentials by. */
export type StoreEffectKey = {
  readonly graphId: string;
  readonly effectId: string;
  readonly attemptId: string;
};

// ── Graph definition ────────────────────────────────────────────────────────

/** The immutable declaration and compiled plan of one logical graph. */
export interface GraphDefinition {
  readonly graphId: string;
  readonly declaration: GraphDeclarationV3;
  readonly declarationDigest: string;
  readonly plan: CompiledPlan;
}

/**
 * The persisted projection of the domain's definition: the immutable definition
 * content of one logical graph, as the store holds it.
 */
export interface GraphDefinitionRecord {
  readonly graphId: string;
  readonly declarationDigest: string;
  readonly planRevision: string;
  readonly declaration: unknown;
  readonly plan: unknown;
  readonly recordedAt: number;
}

/** What writing one definition did. */
export type DefinitionWriteResult =
  | { readonly kind: "recorded" }
  | { readonly kind: "preserved"; readonly definition: GraphDefinitionRecord }
  | { readonly kind: "changed"; readonly definition: GraphDefinitionRecord };

/** The domain shape one definition row hydrates. */
export type StoreGraphDefinition = GraphDefinition;

/** A cheap identity reading of one stored definition row. */
export interface GraphDefinitionFingerprint {
  readonly graphId: string;
  readonly declarationDigest: string;
  readonly planRevision: string;
  /** SHA-256 over the raw declaration and plan JSON columns. */
  readonly contentDigest: string;
}

// ── Host execution records (canonical declarations) ─────────────────────────

/** The three states one dispatch effect can be in. */
export type HostExecutionState = "pending" | "creating" | "created";

export type HostExecutionRefusalKind =
  | "stale-confirmation"
  | "conflicting-execution"
  | "unproven-failure";

/** The last write one row refused, as the row keeps it. */
export interface HostExecutionRefusal {
  readonly kind: HostExecutionRefusalKind;
  readonly ownerId: string;
  readonly generation: number;
  readonly executionId?: string;
  readonly at: number;
  readonly count: number;
}

/** The fields every registry row carries, whatever its state. */
export interface HostDispatchExecutionBase {
  readonly graphId: string;
  readonly effectId: string;
  readonly attemptId: string;
  readonly ownerId: string;
  readonly generation: number;
  readonly releasedAt?: number;
  readonly refused?: HostExecutionRefusal;
  readonly claimedAt: number;
  readonly updatedAt: number;
}

/**
 * One effect's registry row, as read back. `created` always names the
 * execution; the other states never do.
 */
export type HostDispatchExecution =
  | (HostDispatchExecutionBase & {
    readonly state: "created";
    readonly execution: OutcomeExecutionIdentity;
  })
  | (HostDispatchExecutionBase & {
    readonly state: "pending" | "creating";
    readonly execution?: never;
  });

/** A delivery's proof that no execution was created for one effect. */
export interface HostExecutionNotCreated {
  readonly kind: "not-created";
  readonly reason: string;
}

/** What recording one confirmation did. */
export type HostExecutionConfirmation =
  | { readonly kind: "confirmed"; readonly execution: OutcomeExecutionIdentity }
  | { readonly kind: "replayed"; readonly execution: OutcomeExecutionIdentity }
  | {
    readonly kind: "conflict";
    readonly recorded: OutcomeExecutionIdentity;
    readonly reported: OutcomeExecutionIdentity;
  }
  | {
    readonly kind: "fenced";
    readonly reason: string;
    readonly state: HostExecutionState;
    readonly ownerId: string;
    readonly generation: number;
    readonly attemptedOwnerId: string;
    readonly attemptedGeneration: number;
  }
  | { readonly kind: "absent" };

/** One execution-binding row, as read back. */
export type ExecutionBindingRecord = HostDispatchExecution;

/** What the host's platform named the execution it started. */
export type ExecutionIdentity = OutcomeExecutionIdentity;

export type ExecutionNotCreated = HostExecutionNotCreated;
export type ExecutionConfirmation = HostExecutionConfirmation;
export type ExecutionRefusalKind = HostExecutionRefusalKind;
export type ExecutionRefusal = HostExecutionRefusal;

/** The answer to "may THIS instance create the execution?". */
export type ExecutionClaim =
  | {
    readonly kind: "claimed";
    readonly ownerId: string;
    readonly generation: number;
  }
  | { readonly kind: "held"; readonly row: ExecutionBindingRecord };

/** One attempt's credential record, keyed by the runtime's attempt identity. */
export type CredentialRecordIdentity = CredentialStoreIdentity;

/** What a credential row records about the VALUE. Never the value itself. */
export type CredentialRetention = "retained" | "not-retained";

/** One RETAINED credential, as the vault loads it back. Never a listing API. */
export interface RetainedCredential {
  readonly identity: CredentialRecordIdentity;
  readonly credential: string;
}

/** The declaring invocation of one graph. */
export type InvocationOriginRecord = HostInvocationOrigin;

/** Re-exported so a store reader names the ledger's verdict through one import. */
export type StoreCommitResult = CommitResult;
