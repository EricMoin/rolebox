import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type { AcceptanceLedgerTx } from "../ledger/types.ts";
import type {
  AcceptedResultRecord,
  CredentialRecordIdentity,
  CredentialRetention,
  DefinitionWriteResult,
  ExecutionBindingRecord,
  ExecutionClaim,
  ExecutionConfirmation,
  ExecutionIdentity,
  ExecutionNotCreated,
  GraphDefinitionRecord,
  InvocationOriginRecord,
  RetainedCredential,
  StoreEffectKey,
} from "./records.ts";

// ── Store records handed across the store's surfaces ────────────────────────

/** One terminal observation recorded for a host execution. */
export interface TerminalExecutionObservation {
  readonly kind: "completed" | "failed";
  readonly reason: string;
  readonly observedAt: number;
}

export interface WorkerChannelRecord {
  readonly tokenDigest: string;
  readonly sessionId: string;
  readonly agent: string;
}

/**
 * One UNSETTLED notification effect, as the delivery drain addresses it.
 *
 * The `payload` is handed over as the stored TEXT, UNDECODED: the envelope is
 * the drain's own format, so the store does not assert a shape over it. A
 * payload column that is not text reads as `undefined` rather than throwing,
 * because the drain's contract is to complete a row it cannot read instead of
 * aborting delivery for the rest.
 */
export interface PendingNotificationEffect {
  /** The row's own `rowid`: the address that survives an unreadable payload. */
  readonly rowId: number;
  readonly graphId: string;
  readonly effectId: string;
  readonly payload: string | undefined;
}

/** One row of an arbitrary query result, as a field bag. */
export type Row = Readonly<Record<string, unknown>>;

/**
 * Everything one transaction may read and write.
 *
 * It EXTENDS the ledger port's own transaction surface, so a caller that
 * already holds an `AcceptanceLedgerTx` callback keeps working unchanged while
 * a caller that needs the host records gets them from the same object — one
 * interface, one commit, no second boundary to forget.
 */
export interface GraphStoreTx extends AcceptanceLedgerTx {
  rememberExecutionObservation(executionId: string, observation: TerminalExecutionObservation): void;
  readExecutionObservation(executionId: string): TerminalExecutionObservation | undefined;
  rememberWorkerChannel(record: WorkerChannelRecord): void;
  workerChannels(): readonly WorkerChannelRecord[];
  forgetWorkerChannels(sessionId: string): void;
  /** The persisted definition of one graph, or `undefined`. */
  readDefinition(graphId: string): GraphDefinitionRecord | undefined;
  /** Write one graph's definition, preserving an unchanged one; see the verdict. */
  writeDefinition(record: GraphDefinitionRecord): DefinitionWriteResult;
  /** The accepted result of one settled attempt, or `undefined`. */
  readAcceptedResult(graphId: string, attemptId: string): AcceptedResultRecord | undefined;
  /** Write one accepted result; an existing result for the attempt is never replaced. */
  writeAcceptedResult(record: AcceptedResultRecord): void;
  /** Take the create right for one effect, or learn that it is held. */
  claimExecution(effect: StoreEffectKey, ownerId: string, now: number, leaseMs: number): ExecutionClaim;
  /** Record that the create request is about to be handed to the platform. */
  markExecutionCreating(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): boolean;
  /** Record the execution the platform CONFIRMED, fenced by (ownerId, generation). */
  confirmExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    execution: ExecutionIdentity,
    now: number,
  ): ExecutionConfirmation;
  /** Drop this (owner, generation)'s claim, ONLY with a not-created proof. */
  releaseExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    proof: ExecutionNotCreated,
    now: number,
  ): boolean;
  /** Record a delivery failure that proved nothing; the claim is KEPT. */
  recordUnprovenFailure(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): void;
  /** One effect's binding row, or `undefined`. */
  readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined;
  /** Upsert one attempt's credential RECORD; the value only when retained. */
  rememberCredential(
    identity: CredentialRecordIdentity,
    retention: CredentialRetention,
    credential: string | null,
    now: number,
  ): void;
  /** What the durable record says about one attempt's value. Never the value. */
  readCredentialRetention(identity: CredentialRecordIdentity): CredentialRetention | undefined;
  /** Drop one attempt's credential record. Idempotent. */
  forgetCredential(identity: CredentialRecordIdentity): void;
  /** Every RETAINED credential row. Never a listing API on the vault itself. */
  retainedCredentials(): readonly RetainedCredential[];
  /** Record one graph's declaring invocation; returns whether it CHANGED. */
  recordInvocationOrigin(graphId: string, origin: InvocationOriginRecord, now: number): boolean;
  /** The invocation that declared one graph, or `undefined`. */
  readInvocationOrigin(graphId: string): InvocationOriginRecord | undefined;
  /** Every graph id the origin table holds, sorted. */
  invocationOriginGraphIds(): readonly string[];
  /** Every graph id the store holds an immutable definition for, sorted. */
  definitionGraphIds(): readonly string[];
}

// ── Shared connection and transaction internals ─────────────────────────────

/**
 * ONE CONNECTION PER STORE FILE PER PROCESS — and the transaction domain.
 *
 * WHY THIS EXISTS, AND WHY IT IS NOT A SECOND AUTHORITY. The workspace's host
 * records and its acceptance records are now in ONE database, and the run path
 * writes a host record INSIDE the acceptance transaction: the reducer mints an
 * attempt credential and remembers it while the state that records its digest is
 * being committed. Two connections to a rollback-journal SQLite file cannot do
 * that — the second connection's write waits on the first's transaction, which
 * cannot finish while the run path is still running its own JavaScript
 * synchronously. Sharing ONE connection per file makes the write land INSIDE the
 * caller's transaction, which is strictly what "one transaction boundary" means:
 * the credential record, the receipt, the accepted event, the effect and the run
 * state commit together, and they roll back together.
 *
 * `depth` lives HERE rather than on a store instance for the same reason: the
 * OPEN TRANSACTION belongs to the connection, so a second store object over the
 * same file must JOIN it rather than try to open its own. Cross-process
 * behaviour is unchanged — a separate process has its own map and its own real
 * SQLite transaction — and the read-only and read/write views take separate
 * entries because they are separate open modes.
 *
 * The map is reference counted: the connection closes when the last store over
 * it closes, so a test that opens and closes a store repeatedly does not leak.
 */
export interface SharedConnection {
  readonly db: DatabaseDriver;
  /** How many live stores address this connection. */
  refs: number;
  /** Transaction nesting depth on THIS connection. */
  depth: number;
  fileStamp?: string;
  bindingId?: string;
  readSnapshotStamp?: { readonly fileStamp: string | undefined; readonly dataVersion: number };
  readSnapshotFenced?: boolean;
  observers?: Set<GraphStoreTransactionObserver>;
}

export interface GraphStoreTransactionObserver {
  beforeCommit(graphIds: readonly string[]): void;
  afterCommit(): void;
}

/** One borrow of a shared connection: the entry and the registry key. */
export interface BorrowedConnection {
  readonly connection: SharedConnection;
  readonly key: string;
}

/**
 * The store-wide operations every split module addresses through the facade.
 *
 * Keeping these callbacks on the store instance (rather than reimplementing
 * them per module) preserves the open-store verification, closed-store refusal,
 * join-or-begin boundary and changed-row reading on ONE path.
 */
export interface StoreOperations {
  assertOpen(operation: string): void;
  verifiedFileStamp(operation: string): string | undefined;
  joinOrBegin<R>(work: () => R): R;
  changes(): number;
  transaction<R>(fn: (tx: GraphStoreTx) => R, mode?: "immediate"): R;
  lockWrite(): void;
}

