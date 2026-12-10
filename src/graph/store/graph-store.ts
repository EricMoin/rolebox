import { createHash } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import {
  readArtifactById,
  type ArtifactObjectRead,
} from "./artifacts.ts";

import {
  createDatabase,
  createDatabaseSync,
  type DatabaseDriver,
} from "../../memory/db-driver.ts";
import { errorText } from "../../utils/error-text.ts";
import type {
  AcceptanceLedgerTx,
  AcceptedEventRecord,
  ApprovalDecideResult,
  ApprovalDecisionWrite,
  ApprovalLedger,
  ApprovalRaiseResult,
  ApprovalRequestRecord,
  ApprovalRequestStatus,
  BudgetLedger,
  BudgetReleaseInput,
  BudgetReleaseResult,
  BudgetReservationRecord,
  BudgetReserveInput,
  BudgetReserveResult,
  BudgetUsageInput,
  BudgetUsageResult,
  BudgetNodeUsage,
  CommitResult,
  ControlCommandName,
  ControlDecisionRecord,
  ControlPrincipalRecord,
  EffectTransition,
  GraphStateRecord,
  PendingEffectRecord,
  ReceiptRecord,
  RunControlLedger,
  RunControlRecord,
  RunControlWrite,
  RunControlWriteResult,
  RunIdentityRecord,
  RunReexecutionRecord,
  RunReexecutionWriteResult,
  StoredRunIdentity,
  SubmissionKey,
} from "../ledger/types.ts";
import {
  GraphStoreClosedError,
  GraphStoreFormatError,
  GraphStoreWriteError,
} from "./errors.ts";
import {
  emptyStoreRefusal,
  initializeStore,
  readStoreDirectory,
  retiredAuthorityRefusal,
  verifyStore,
} from "./format.ts";
import { readApprovalGrant } from "../domain/approval.ts";
import { BudgetTables } from "./budget-tables.ts";
import { identityRefusal, initializeStoreIdentity, readStoreIdentity } from "./identity.ts";
import { encodeJsonBody } from "./json.ts";
import { LedgerTables } from "./ledger-tables.ts";
import {
  GRAPH_STORE_FORMAT_VERSION,
  GRAPH_STORE_TABLES,
  STOPPING_CONTROL_COMMAND_SQL
} from "./schema.ts";
import {
  APPROVAL_DEADLINE_REASON,
  asStoreRow,
  readStoreText,
  readStoreEpoch,
  readStoreInteger,
  readStoreJson,
  readControlCommand,
  readDecidedBy,
  readControlDecisionRow,
  readApprovalRow,
  refuseMissingApprover,
  readDecidedApproval,
  readApprovalStatus,
  assertApprovalRequestShape,
  assertApprovalDecisionShape,
  readReexecutionRow,
  assertRunControlShape,
  assertRunShape,
  assertControlWriteShape,
  assertReexecutionShape,
  assertPrincipalShape,
  assertDefinitionShape,
  assertOriginShape,
  requireStoreIdentifier,
  requireStoreEpoch,
  decodeExecutionRow,
  readOptionalStoreText,
  resolvePath,
  sameOrigin,
  readStoredApprovalGrant,
} from "./store-rows.ts";
export { APPROVAL_DEADLINE_REASON };
import { dispatchEffectIdOf } from "../domain/dispatch-effect.ts";
import {
  assertConfirmableExecution,
  claimExecutionInTransaction,
  confirmExecutionInTransaction,
  recordExecutionRefusal,
} from "./execution-writes.ts";
import { writeControlDecisionInTransaction } from "./control-writes.ts";
import { decideApprovalRequestInTransaction } from "./approval-writes.ts";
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
  GraphAcceptanceBatch,
  GraphDefinitionFingerprint,
  GraphDefinitionRecord,
  InvocationOriginRecord,
  RetainedCredential,
  StoreEffectKey,
  HostExecutionRefusal,
} from "./records.ts";

// ── Transaction surface ─────────────────────────────────────────────────────

/**
 * Everything one transaction may read and write.
 *
 * It EXTENDS the ledger port's own transaction surface, so a caller that
 * already holds an `AcceptanceLedgerTx` callback keeps working unchanged while
 * a caller that needs the host records gets them from the same object — one
 * interface, one commit, no second boundary to forget.
 */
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
 * Whether one session id can be used as the channel route file's basename.
 *
 * One predicate for the store's durable row and the channel's route filename:
 * a value that can carry a path separator or a traversal segment never reaches
 * either a table or the filesystem.
 */
export function isWorkerChannelSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9._-]+$/.test(value);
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

/** One row of an arbitrary query result, as a field bag. */
type Row = Readonly<Record<string, unknown>>;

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
interface SharedConnection {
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

const DIRTY_GRAPHS = "rolebox_notification_dirty_graphs";
const NOTIFICATION_TABLES = [
  GRAPH_STORE_TABLES.definitions,
  GRAPH_STORE_TABLES.origins,
  GRAPH_STORE_TABLES.runs,
  GRAPH_STORE_TABLES.graphState,
  GRAPH_STORE_TABLES.acceptedEvents,
  GRAPH_STORE_TABLES.budgetReservations,
  GRAPH_STORE_TABLES.executions,
  GRAPH_STORE_TABLES.approvalRequests,
  GRAPH_STORE_TABLES.controlDecisions,
] as const;

function ensureDirtyGraphJournal(db: DatabaseDriver): void {
  // TEMP schema changes roll back too, including registration inside a transaction.
  if (db.query("SELECT 1 FROM sqlite_temp_master WHERE type = 'table' AND name = ?").get(DIRTY_GRAPHS) != null) return;
  db.exec(`CREATE TEMP TABLE ${DIRTY_GRAPHS} (graph_id TEXT PRIMARY KEY) WITHOUT ROWID`);
  for (const table of NOTIFICATION_TABLES) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
      db.exec(`CREATE TEMP TRIGGER rolebox_dirty_${table}_${operation}
        AFTER ${operation} ON main.${table} BEGIN
        ${rows.map(row => `INSERT INTO ${DIRTY_GRAPHS} VALUES (${row}.graph_id) ON CONFLICT(graph_id) DO NOTHING;`).join("\n")}
        END`);
    }
  }
  for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
    const rows = operation === "UPDATE" ? ["OLD", "NEW"] : [operation === "INSERT" ? "NEW" : "OLD"];
    db.exec(`CREATE TEMP TRIGGER rolebox_dirty_observations_${operation}
      AFTER ${operation} ON main.${GRAPH_STORE_TABLES.executionObservations} BEGIN
      ${rows.map(row => `INSERT INTO ${DIRTY_GRAPHS}
        SELECT graph_id FROM ${GRAPH_STORE_TABLES.executions} WHERE execution_id = ${row}.execution_id ON CONFLICT(graph_id) DO NOTHING;`).join("\n")}
      END`);
  }
}

function verifyConnectionFile(connection: SharedConnection, filePath: string): string | undefined {
  if (filePath === ":memory:") return undefined;
  if (connection.readSnapshotFenced) {
    throw identityRefusal(filePath, "the open read-only database changed outside a verified SQLite commit; close existing handles before restoring");
  }
  let stamp: string;
  let contentStamp: string;
  try {
    const stat = statSync(filePath, { bigint: true });
    stamp = `${stat.dev}:${stat.ino}`;
    contentStamp = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    throw identityRefusal(filePath, "the open database file has disappeared");
  }
  if (connection.fileStamp !== undefined && connection.fileStamp !== stamp) {
    throw identityRefusal(filePath, "the open database file has been replaced; close existing handles before restoring");
  }
  const bindingId = readStoreIdentity(filePath);
  if (connection.bindingId !== undefined && connection.bindingId !== bindingId) {
    throw identityRefusal(filePath, "the open database identity binding has changed");
  }
  connection.fileStamp = stamp;
  connection.bindingId = bindingId;
  return contentStamp;
}

/** The open connections of this process, by path and mode. */
const CONNECTIONS = new Map<string, SharedConnection>();

/** Whether a value can be awaited (a transaction callback must not be). */
function isThenable(value: unknown): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) {
    return false;
  }
  if (!("then" in value)) return false;
  return typeof (value as { readonly then?: unknown }).then === "function";
}

// ── The store ───────────────────────────────────────────────────────────────

/**
 * The authoritative store of one workspace.
 *
 * Construct it with {@link GraphStore.openFile} (or its async twin, used by the
 * acceptance ledger's own `create`): both run the SAME format gate, so the host
 * records and the acceptance records are always opened as one file.
 */
export class GraphStore {
  private readonly connection: SharedConnection;
  /** The registry key of this connection, or `undefined` for a private one. */
  private readonly connectionKey: string | undefined;
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ledger: LedgerTables;
  private readonly runsView: RunControlLedger;
  private readonly approvalsView: ApprovalLedger;
  private readonly budgetTables: BudgetTables;
  private readonly budgetView: BudgetLedger;
  private readonly txView: GraphStoreTx;
  private closed = false;
  private verifiedReadVersion: string | undefined;

  private constructor(
    connection: SharedConnection,
    connectionKey: string | undefined,
    filePath: string,
  ) {
    this.connection = connection;
    this.connectionKey = connectionKey;
    this.db = connection.db;
    this.filePath = filePath;
    this.ledger = new LedgerTables(
      connection.db,
      filePath,
      (work) => this.joinOrBegin(work),
      // The run-control fact is read through THIS store: the acceptance rule
      // (a controlled run accepts nothing) is evaluated on the same connection
      // and inside the same transaction as the batch it refuses. It is the
      // CURRENT run's fact (G3): a superseded run's stop refuses nothing in the
      // run that succeeded it.
      (graphId) => this.readRunControl(graphId),
      // Every effect and state row is filed under the graph's current run, and
      // the resolution happens inside the writing transaction.
      (graphId) => this.readRun(graphId)?.runId,
      // The inverse acceptance rule (P3 item 2): an attempt a trusted retry
      // SUPERSEDED accepts nothing, checked in the same boundary as the batch.
      (graphId, attemptId) => this.readSupersedingRetry(graphId, attemptId),
      // The attempt-level stopping rule (P3 item 1): an attempt a trusted
      // `failure`, `timeout`, `cancel` or `budget-stop` ended accepts nothing
      // either — the run itself continues — and the check lives in the same
      // boundary as the batch it refuses.
      (graphId, attemptId) => this.readStoppingDecision(graphId, attemptId),
      // THE APPROVAL GATE, in the same boundary (P3 item 3): an attempt paused
      // on a request that is not `approved` accepts nothing. The read goes
      // through THIS store, so the gate sees the row a control command wrote in
      // the very transaction that is committing the batch.
      (graphId, attemptId) => this.blockingApproval(graphId, attemptId),
    );
    // THE RUN/CONTROL SURFACE IS ONE OBJECT, bound to this store. It is built
    // before the transaction view because that view hands the SAME object out
    // (see `runs` below), so a caller inside a transaction and a caller holding
    // the store address one interface and one boundary.
    this.runsView = Object.freeze({
      readRun: (graphId: string): StoredRunIdentity | undefined => this.readRun(graphId),
      mintRun: (record: RunIdentityRecord): StoredRunIdentity => this.mintRun(record),
      readRunOf: (graphId: string, runId: string): StoredRunIdentity | undefined =>
        this.readRunOf(graphId, runId),
      runsOf: (graphId: string): readonly StoredRunIdentity[] => this.runsOf(graphId),
      mintNextRun: (
        record: RunIdentityRecord,
        afterRunId: string,
      ): StoredRunIdentity | undefined => this.mintNextRun(record, afterRunId),
      readRunControl: (graphId: string): RunControlRecord | undefined =>
        this.readRunControl(graphId),
      readRunControlOf: (graphId: string, runId: string): RunControlRecord | undefined =>
        this.readRunControlOf(graphId, runId),
      readReexecution: (graphId: string, runId: string): RunReexecutionRecord | undefined =>
        this.readReexecution(graphId, runId),
      recordReexecution: (record: RunReexecutionRecord): RunReexecutionWriteResult =>
        this.recordReexecution(record),
      markReexecutionExecuted: (
        graphId: string,
        runId: string,
        successorRunId: string,
        successorStartedAt: number,
      ): boolean =>
        this.markReexecutionExecuted(graphId, runId, successorRunId, successorStartedAt),
      readControlDecision: (
        graphId: string,
        runId: string,
        nodeId: string,
        attemptId: string,
      ): ControlDecisionRecord | undefined =>
        this.readControlDecision(graphId, runId, nodeId, attemptId),
      readControlCommandDecision: (
        graphId: string,
        runId: string,
        nodeId: string,
        attemptId: string,
        command: ControlCommandName,
      ): ControlDecisionRecord | undefined =>
        this.readControlCommandDecision(graphId, runId, nodeId, attemptId, command),
      readStoppingDecision: (
        graphId: string,
        attemptId: string,
      ): ControlDecisionRecord | undefined =>
        this.readStoppingDecision(graphId, attemptId),
      controlDecisions: (
        graphId: string,
        runId?: string,
      ): readonly ControlDecisionRecord[] => this.controlDecisions(graphId, runId),
      writeControlDecision: (write: RunControlWrite): RunControlWriteResult =>
        this.writeControlDecision(write),
      claimRunControl: (control: RunControlRecord): RunControlRecord | undefined =>
        this.claimRunControl(control),
      lockControlWrite: (graphId: string): void => this.lockControlWrite(graphId),
    });
    // THE APPROVAL SURFACE IS ONE OBJECT TOO (P3 item 3), built before the
    // transaction view because that view hands the SAME object out: a caller
    // inside a transaction and a caller holding the store address one interface
    // and one boundary, and the acceptance gate reads the request through the
    // very rows a raising command wrote in the same transaction.
    this.approvalsView = Object.freeze({
      readApprovalRequest: (graphId: string, attemptId: string): ApprovalRequestRecord | undefined =>
        this.readApprovalRequest(graphId, attemptId),
      approvalRequestsOf: (graphId: string, runId?: string): readonly ApprovalRequestRecord[] =>
        this.approvalRequestsOf(graphId, runId),
      blockingApproval: (graphId: string, attemptId: string): ApprovalRequestRecord | undefined =>
        this.blockingApproval(graphId, attemptId),
      raiseApprovalRequest: (record: ApprovalRequestRecord): ApprovalRaiseResult =>
        this.raiseApprovalRequest(record),
      decideApprovalRequest: (write: ApprovalDecisionWrite): ApprovalDecideResult =>
        this.decideApprovalRequest(write),
      expireDueApprovals: (graphId: string, at: number, reason: string): readonly ApprovalRequestRecord[] =>
        this.expireDueApprovals(graphId, at, reason),
      expireRunApprovals: (
        graphId: string,
        runId: string,
        at: number,
        reason: string,
      ): readonly ApprovalRequestRecord[] => this.expireRunApprovals(graphId, runId, at, reason),
    });
    // THE BUDGET SURFACE (P3 item 3). The dispatch reservations are ordinary
    // rows of THIS database, written through THIS connection and THIS boundary:
    // the runtime claims one inside the transaction that arms an attempt, so a
    // dispatch that committed without its claim does not exist, and a restart
    // reads the claims a previous process made.
    this.budgetTables = new BudgetTables(
      connection.db,
      filePath,
      (work) => this.joinOrBegin(work),
      (graphId) => this.readRun(graphId)?.runId,
    );
    this.budgetView = Object.freeze({
      reserveDispatch: (input: BudgetReserveInput): BudgetReserveResult =>
        this.budgetTables.reserveDispatch(input),
      reconcileUsage: (input: BudgetUsageInput): BudgetUsageResult =>
        this.budgetTables.reconcileUsage(input),
      releaseReservation: (input: BudgetReleaseInput): BudgetReleaseResult =>
        this.budgetTables.releaseReservation(input),
      readReservation: (
        graphId: string,
        attemptId: string,
        runId?: string,
      ): BudgetReservationRecord | undefined =>
        this.budgetTables.readReservation(graphId, attemptId, runId),
      reservationsOf: (
        graphId: string,
        runId?: string,
      ): readonly BudgetReservationRecord[] =>
        this.budgetTables.reservationsOf(graphId, runId),
      budgetUsageOf: (graphId: string, runId?: string): readonly BudgetNodeUsage[] =>
        this.budgetTables.budgetUsageOf(graphId, runId),
    });
    this.txView = Object.freeze({
      commitAccepted: (batch: GraphAcceptanceBatch): CommitResult =>
        this.commitAccepted(batch),
      readGraphState: (graphId: string): GraphStateRecord | undefined =>
        this.readGraphState(graphId),
      writeGraphState: (record: GraphStateRecord): void =>
        this.writeGraphState(record),
      writeEffect: (record: PendingEffectRecord): void =>
        this.writeEffect(record),
      lookupReceipt: (key: SubmissionKey): ReceiptRecord | undefined =>
        this.lookupReceipt(key),
      acceptedEvents: (graphId: string): readonly AcceptedEventRecord[] =>
        this.acceptedEvents(graphId),
      pendingEffects: (
        graphId: string,
        runId?: string,
      ): readonly PendingEffectRecord[] => this.pendingEffects(graphId, runId),
      confirmedCancelAttempts: (
        graphId: string,
        runId?: string,
      ): readonly string[] => this.confirmedCancelAttempts(graphId, runId),
      markEffectStarted: (graphId: string, effectId: string): EffectTransition =>
        this.markEffectStarted(graphId, effectId),
      markEffectDone: (graphId: string, effectId: string): EffectTransition =>
        this.markEffectDone(graphId, effectId),
      markEffectFailed: (graphId: string, effectId: string): EffectTransition =>
        this.markEffectFailed(graphId, effectId),
      readDefinition: (graphId: string): GraphDefinitionRecord | undefined =>
        this.readDefinition(graphId),
      writeDefinition: (record: GraphDefinitionRecord): DefinitionWriteResult =>
        this.writeDefinition(record),
      readAcceptedResult: (
        graphId: string,
        attemptId: string,
      ): AcceptedResultRecord | undefined =>
        this.readAcceptedResult(graphId, attemptId),
      writeAcceptedResult: (record: AcceptedResultRecord): void =>
        this.writeAcceptedResult(record),
      claimExecution: (
        effect: StoreEffectKey,
        ownerId: string,
        now: number,
        leaseMs: number,
      ): ExecutionClaim => this.claimExecution(effect, ownerId, now, leaseMs),
      markExecutionCreating: (
        effect: StoreEffectKey,
        ownerId: string,
        generation: number,
        now: number,
      ): boolean => this.markExecutionCreating(effect, ownerId, generation, now),
      confirmExecution: (
        effect: StoreEffectKey,
        ownerId: string,
        generation: number,
        execution: ExecutionIdentity,
        now: number,
      ): ExecutionConfirmation =>
        this.confirmExecution(effect, ownerId, generation, execution, now),
      releaseExecution: (
        effect: StoreEffectKey,
        ownerId: string,
        generation: number,
        proof: ExecutionNotCreated,
        now: number,
      ): boolean => this.releaseExecution(effect, ownerId, generation, proof, now),
      recordUnprovenFailure: (
        effect: StoreEffectKey,
        ownerId: string,
        generation: number,
        now: number,
      ): void => this.recordUnprovenFailure(effect, ownerId, generation, now),
      readExecution: (effect: StoreEffectKey): ExecutionBindingRecord | undefined =>
        this.readExecution(effect),
      rememberCredential: (
        identity: CredentialRecordIdentity,
        retention: CredentialRetention,
        credential: string | null,
        now: number,
      ): void => this.rememberCredential(identity, retention, credential, now),
      readCredentialRetention: (
        identity: CredentialRecordIdentity,
      ): CredentialRetention | undefined => this.readCredentialRetention(identity),
      forgetCredential: (identity: CredentialRecordIdentity): void =>
        this.forgetCredential(identity),
      retainedCredentials: (): readonly RetainedCredential[] =>
        this.retainedCredentials(),
      recordInvocationOrigin: (
        graphId: string,
        origin: InvocationOriginRecord,
        now: number,
      ): boolean => this.recordInvocationOrigin(graphId, origin, now),
      readInvocationOrigin: (
        graphId: string,
      ): InvocationOriginRecord | undefined => this.readInvocationOrigin(graphId),
      invocationOriginGraphIds: (): readonly string[] =>
        this.invocationOriginGraphIds(),
      definitionGraphIds: (): readonly string[] => this.definitionGraphIds(),
      rememberExecutionObservation: (executionId: string, observation: TerminalExecutionObservation) => this.rememberExecutionObservation(executionId, observation),
      readExecutionObservation: (executionId: string) => this.readExecutionObservation(executionId),
      rememberWorkerChannel: (record: WorkerChannelRecord) => this.rememberWorkerChannel(record),
      workerChannels: () => this.workerChannels(),
      forgetWorkerChannels: (sessionId: string) => this.forgetWorkerChannels(sessionId),
      runs: this.runsView,
      approvals: this.approvalsView,
      budget: this.budgetView,
    });
  }

  // ── Open ──────────────────────────────────────────────────────────────────

  /**
   * Open (or initialize) the store inside `root` — the SYNCHRONOUS twin.
   *
   * A host capability is constructed synchronously (an entry's own setup), so
   * this exists beside {@link openFileAsync} with identical behaviour: the
   * directory is created 0700 when absent, a genuinely absent store is
   * initialized in one transaction and VERIFIED afterwards, and an existing
   * file is verified and refused when it is not this build's store.
   *
   * A NON-EMPTY RETIRED AUTHORITY beside the path (`rolebox-host-store.sqlite`,
   * `host-invocation-origins.json`) is refused rather than initialized over:
   * this build does not convert those records, and answering "no execution
   * binding" for what they hold is what licenses a second execution for one
   * effect.
   */
  static openFile(root: string): GraphStore {
    return GraphStore.openAt(root, false);
  }

  /** Open (or initialize) the store inside `root` — the ASYNC twin. */
  static async openFileAsync(root: string): Promise<GraphStore> {
    return GraphStore.openAt(root, true);
  }

  /**
   * Verify an ALREADY OPEN, READ-ONLY connection and adopt it.
   *
   * The one caller is the read-only path (`load.ts` and the ledger's own
   * `openReadOnly`): both must run the SAME gate as the write path and must
   * never create, initialize or change the file, so the connection is opened
   * read-only by the caller and verified here. A refusal is thrown as the
   * store's format error; the caller closes the connection it still owns.
   */
  static openReadOnlyVerified(
    connection: SharedConnection,
    connectionKey: string,
    filePath: string,
  ): GraphStore {
    try {
      if (connection.fileStamp !== undefined) verifyConnectionFile(connection, filePath);
      connection.db.exec("PRAGMA busy_timeout = 5000");
      const verify = () => {
        verifyStore(connection.db, filePath);
        const version = asStoreRow(connection.db.query("PRAGMA data_version").get(), filePath, "data_version");
        const fileStamp = verifyConnectionFile(connection, filePath);
        connection.readSnapshotStamp ??= { fileStamp, dataVersion: readStoreEpoch(version, "data_version", filePath, "data_version") };
      };
      if (connection.depth > 0) verify();
      else connection.db.transaction(verify)();
    } catch (error) {
      // A refused read-only open must not leak the borrowed connection.
      connection.readSnapshotFenced = true;
      if (CONNECTIONS.get(connectionKey) === connection) CONNECTIONS.delete(connectionKey);
      GraphStore.releaseConnection(connection, connectionKey);
      throw error;
    }
    return new GraphStore(connection, connectionKey, filePath);
  }

  /** Borrow the process's read-only connection for one store file, synchronously. */
  static acquireReadOnlyConnection(filePath: string): BorrowedConnection {
    const key = "ro\u0000" + resolvePath(filePath);
    return {
      connection: GraphStore.acquireConnection(key, () =>
        createDatabaseSync(filePath, { readonly: true }),
      ),
      key,
    };
  }

  /** Borrow the process's read-only connection for one store file, asynchronously. */
  static async acquireReadOnlyConnectionAsync(
    filePath: string,
  ): Promise<BorrowedConnection> {
    const key = "ro\u0000" + resolvePath(filePath);
    const connection = await GraphStore.acquireConnectionAsync(key, () =>
      createDatabase(filePath, { readonly: true }),
    );
    return { connection, key };
  }

  /**
   * Open a private in-memory store with the SAME schema (durability: "memory").
   *
   * Never shared: `":memory:"` names a DIFFERENT database per connection, so a
   * caller that wants several capabilities on one process-only store opens one
   * `openMemory()` and injects it (see `OutcomeHost`).
   */
  static openMemory(): GraphStore {
    const connection: SharedConnection = {
      db: createDatabaseSync(":memory:"),
      refs: 1,
      depth: 0,
    };
    try {
      connection.db.exec("PRAGMA busy_timeout = 5000");
      initializeStore(connection.db, ":memory:");
      verifyStore(connection.db, ":memory:");
    } catch (error) {
      connection.db.close();
      if (error instanceof GraphStoreFormatError) throw error;
      throw new GraphStoreFormatError(
        "incomplete-store",
        ":memory:",
        "graph-store: the in-memory store could not be initialized (" +
        errorText(error) +
        ")",
        undefined,
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
    return new GraphStore(connection, undefined, ":memory:");
  }

  /** Shared open path for the sync and async factories. */
  private static openAt(root: string, async: true): Promise<GraphStore>;
  private static openAt(root: string, async: false): GraphStore;
  private static openAt(root: string, async: boolean): GraphStore | Promise<GraphStore> {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const reading = readStoreDirectory(root);
    if (reading.kind === "retired") throw retiredAuthorityRefusal(reading);
    if (reading.kind === "missing-bound-store") {
      throw identityRefusal(reading.filePath, "the bound database is missing or initialization was interrupted");
    }
    const filePath = reading.filePath;
    // A ZERO-BYTE authoritative file is refused BEFORE the connection exists:
    // opening it with SQLite writes a fresh database header into it, which
    // would silently convert "damaged store" into "initialized store".
    if (reading.kind === "store" && reading.empty) {
      throw emptyStoreRefusal(filePath);
    }
    // A file that is already there is NEVER initialized, whatever it holds: the
    // gate below refuses a foreign or reshaped store.
    const initialize = reading.kind === "absent";
    const storeId = initialize ? initializeStoreIdentity(filePath) : undefined;
    const key = "rw\u0000" + resolvePath(filePath);
    if (async) {
      return GraphStore.acquireConnectionAsync(key, () => createDatabase(filePath)).then(
        (connection) => GraphStore.openVerified(connection, key, filePath, initialize, storeId),
      );
    }
    return GraphStore.openVerified(
      GraphStore.acquireConnection(key, () => createDatabaseSync(filePath)),
      key,
      filePath,
      initialize,
      storeId,
    );
  }

  /** The open-time gate, shared by every opener: verify, or create then verify. */
  private static openVerified(
    connection: SharedConnection,
    connectionKey: string | undefined,
    filePath: string,
    initialize: boolean,
    storeId?: string,
  ): GraphStore {
    const db = connection.db;
    try {
      // Two hosts may sweep and raise approvals in the same workspace. On a
      // loaded runner, a writer can hold or repeatedly reacquire SQLite's
      // single write lock beyond five seconds; wait for the committed turn.
      db.exec("PRAGMA busy_timeout = 20000");
      if (initialize) initializeStore(db, filePath, storeId);
      verifyStore(db, filePath);
      verifyConnectionFile(connection, filePath);
    } catch (error) {
      GraphStore.releaseConnection(connection, connectionKey);
      if (error instanceof GraphStoreFormatError) throw error;
      throw new GraphStoreFormatError(
        "incomplete-store",
        filePath,
        "graph-store: " +
        filePath +
        " could not be opened as this build's graph store (" +
        errorText(error) +
        ") — refusing to treat a file this build cannot read as a new store",
        undefined,
        GRAPH_STORE_FORMAT_VERSION,
      );
    }
    return new GraphStore(connection, connectionKey, filePath);
  }

  /**
   * Borrow the process's connection for `key`, opening one when it is the
   * first. The borrow is reference counted; {@link releaseConnection} returns
   * it.
   */
  private static acquireConnection(
    key: string,
    open: () => DatabaseDriver,
  ): SharedConnection {
    const existing = CONNECTIONS.get(key);
    if (existing !== undefined) {
      existing.refs += 1;
      return existing;
    }
    const connection: SharedConnection = { db: open(), refs: 1, depth: 0 };
    CONNECTIONS.set(key, connection);
    return connection;
  }

  private static async acquireConnectionAsync(
    key: string,
    open: () => Promise<DatabaseDriver>,
  ): Promise<SharedConnection> {
    const existing = CONNECTIONS.get(key);
    if (existing !== undefined) {
      existing.refs += 1;
      return existing;
    }
    const db = await open();
    // A sync or async opener may have published the connection while we awaited the driver.
    const raced = CONNECTIONS.get(key);
    if (raced !== undefined) {
      db.close();
      raced.refs += 1;
      return raced;
    }
    const connection: SharedConnection = { db, refs: 1, depth: 0 };
    CONNECTIONS.set(key, connection);
    return connection;
  }

  /** Return one borrow; the LAST one closes the connection. */
  private static releaseConnection(
    connection: SharedConnection,
    key: string | undefined,
  ): void {
    if (key === undefined) {
      try {
        connection.db.close();
      } catch {
        // A release failure cannot replace the caller's own outcome.
      }
      return;
    }
    connection.refs -= 1;
    if (connection.refs > 0) return;
    if (CONNECTIONS.get(key) === connection) CONNECTIONS.delete(key);
    try {
      connection.db.close();
    } catch {
      // A release failure cannot replace the caller's own outcome.
    }
  }

  /** The file this store owns, or `":memory:"`. */
  get path(): string {
    return this.filePath;
  }

  /** Whether this store outlives the process. */
  get durable(): boolean {
    return this.filePath !== ":memory:";
  }

  /** The format this store writes and verifies. */
  get formatVersion(): number {
    return GRAPH_STORE_FORMAT_VERSION;
  }

  // ── Low-level surface (the host facades and focused probes) ───────────────

  /** Run one statement. */
  run(sql: string, ...params: unknown[]): void {
    this.assertOpen("run");
    this.db.run(sql, ...params);
  }

  /** One row, or `undefined`. */
  get(sql: string, ...params: unknown[]): Row | undefined {
    this.assertOpen("get");
    const row = this.db.query(sql).get(...params);
    return typeof row === "object" && row !== null && !Array.isArray(row)
      ? (row as Row)
      : undefined;
  }

  /** Every row. */
  all(sql: string, ...params: unknown[]): Row[] {
    this.assertOpen("all");
    const rows = this.db.query(sql).all(...params);
    const out: Row[] = [];
    for (const row of rows) {
      if (typeof row === "object" && row !== null && !Array.isArray(row)) {
        out.push(row as Row);
      }
    }
    return out;
  }

  /**
   * SQLite's own count of rows the last statement changed on THIS connection.
   * The conditional transitions depend on it, so the driver's `run` (which
   * discards the count) is not used for them.
   */
  changes(): number {
    this.assertOpen("changes");
    const row = this.get("SELECT changes() AS changed");
    const changed = row?.["changed"];
    return typeof changed === "number" ? changed : 0;
  }

  // ── Typed accessors for the two surfaces the raw bag used to serve ────────

  /**
   * How many execution binding rows this store holds. A count, never a listing.
   *
   * The host index used to read this off the raw `Row` bag and decide what a
   * missing or non-numeric `total` meant; here the column is read by name and a
   * value that is not a safe integer is refused like every other row.
   */
  countExecutions(): number {
    this.assertOpen("countExecutions");
    const table = GRAPH_STORE_TABLES.executions;
    const row = this.db.query(`SELECT COUNT(*) AS total FROM ${table}`).get();
    return readStoreInteger(asStoreRow(row, this.filePath, table), "total", this.filePath, table);
  }

  /**
   * The UNSETTLED effects of one `kind`, oldest first.
   *
   * The drain is the ONE reader that needs its own kind's pending rows across
   * graphs, and it needs the `payload` as the stored TEXT: the envelope belongs
   * to the drain, so the store hands the bytes over undecoded instead of
   * asserting a shape over `unknown`. A `payload` column that is not text is
   * REPORTED as `undefined` — never coerced, never thrown — so the caller can
   * complete a row it cannot read instead of aborting delivery for the rest.
   */
  readPendingNotificationEffects(kind: string): readonly PendingNotificationEffect[] {
    this.assertOpen("readPendingNotificationEffects");
    const table = GRAPH_STORE_TABLES.pendingEffects;
    const rows = this.db
      .query(
        `SELECT rowid AS row_id, graph_id, effect_id, payload
           FROM ${table}
           WHERE kind = ? AND status IN ('pending', 'started')
           ORDER BY created_at, rowid`,
      )
      .all(kind);
    const effects: PendingNotificationEffect[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, table);
      const payload = entry["payload"];
      effects.push({
        rowId: readStoreInteger(entry, "row_id", this.filePath, table),
        graphId: readStoreText(entry, "graph_id", this.filePath, table),
        effectId: readStoreText(entry, "effect_id", this.filePath, table),
        payload: typeof payload === "string" ? payload : undefined,
      });
    }
    return effects;
  }

  // ── The ONE transaction boundary ──────────────────────────────────────────

  /**
   * Run `fn` inside ONE transaction and return its result after COMMIT.
   *
   * This is the protocol's single atomic boundary, and the ONLY way a caller
   * obtains the store's write surface: the receipt, the accepted event, the
   * accepted result, the run-state change, the pending effects, the graph
   * definition and every host record commit together or not at all. The
   * callback MUST be synchronous — a promise would run its writes outside the
   * transaction — and a nested call is REFUSED rather than silently becoming a
   * savepoint whose rollback scope differs.
   */
  transaction<R>(fn: (tx: GraphStoreTx) => R, mode?: "immediate"): R {
    this.assertOpen("runInTransaction");
    if (this.connection.depth > 0) {
      throw new GraphStoreWriteError(
        "nested-transaction",
        "graph-store: runInTransaction is not re-entrant — the store boundary is ONE transaction, and a nested call is refused rather than silently becoming a savepoint whose rollback scope differs",
      );
    }
    return this.inTransaction(() => {
      const result = fn(this.txView);
      if (isThenable(result)) {
        throw new GraphStoreWriteError(
          "async-transaction",
          "graph-store: the runInTransaction callback returned a promise — the transaction commits synchronously, so an async callback would run its writes OUTSIDE the atomic boundary; pass a synchronous callback",
        );
      }
      return result;
    }, mode);
  }

  /**
   * Read one committed revision on a retained read-only connection.
   * The revision is comparable only between calls on this store. Format changes
   * are verified before the callback, and failed reads invalidate that verification.
   */
  readOnlySnapshot<R>(read: (revision: string) => R): R {
    if (!this.connectionKey?.startsWith("ro\u0000")) {
      throw new GraphStoreWriteError("invalid-record", "graph-store: revision snapshots require a read-only connection");
    }
    try {
      const result = this.transaction(() => {
        const identity = asStoreRow(
          this.db.query(`SELECT store_id FROM ${GRAPH_STORE_TABLES.meta} WHERE id = 1`).get(),
          this.filePath,
          GRAPH_STORE_TABLES.meta,
        );
        if (identity["store_id"] !== this.connection.bindingId) {
          throw identityRefusal(this.filePath, "the open database identity no longer matches its binding");
        }
        const row = asStoreRow(this.db.query("PRAGMA data_version").get(), this.filePath, "data_version");
        const dataVersion = readStoreEpoch(row, "data_version", this.filePath, "data_version");
        const fileStamp = this.assertOpen("readOnlySnapshot");
        const previous = this.connection.readSnapshotStamp;
        // In-place restores can preserve SQLite's counter and leave its pager serving old pages.
        if (previous !== undefined && previous.fileStamp !== fileStamp && previous.dataVersion === dataVersion) {
          this.connection.readSnapshotFenced = true;
          throw identityRefusal(this.filePath, "the database file changed without a SQLite revision change");
        }
        const revision = `${dataVersion}:${fileStamp}`;
        if (this.verifiedReadVersion !== revision) verifyStore(this.db, this.filePath);
        const value = read(revision);
        if (this.assertOpen("readOnlySnapshot") !== fileStamp) {
          throw identityRefusal(this.filePath, "the database file changed during its read snapshot");
        }
        this.verifiedReadVersion = revision;
        this.connection.readSnapshotStamp = { fileStamp, dataVersion };
        return value;
      });
      this.assertOpen("readOnlySnapshot");
      return result;
    } catch (error) {
      this.verifiedReadVersion = undefined;
      this.connection.readSnapshotFenced = true;
      if (CONNECTIONS.get(this.connectionKey) === this.connection) CONNECTIONS.delete(this.connectionKey);
      throw error;
    }
  }

  /**
   * Run `work` inside the OPEN transaction when there is one, and inside the
   * single transaction otherwise.
   *
   * A compound store operation (an acceptance commit, a create-right claim, a
   * definition write) is atomic on its own AND joins a caller's boundary
   * instead of opening a second one — the rule the ledger's `commitAccepted`
   * already applied, now shared by every table this store owns.
   */
  joinOrBegin<R>(work: () => R): R {
    this.assertOpen("joinOrBegin");
    if (this.connection.depth > 0) return work();
    return this.inTransaction(work);
  }

  /**
   * Wrap one synchronous callback in the driver's transaction.
   *
   * The depth lives on the CONNECTION, so a store object that borrowed the same
   * connection sees the open transaction and joins it instead of opening a
   * second one over the same file.
   */
  private inTransaction<R>(work: () => R, mode?: "immediate"): R {
    if ((this.connection.observers?.size ?? 0) > 0) ensureDirtyGraphJournal(this.db);
    this.connection.depth += 1;
    let committed = false;
    let observers: readonly GraphStoreTransactionObserver[] = [];
    try {
      const result = this.db.transaction(() => {
        const result = work();
        if ((this.connection.observers?.size ?? 0) > 0) {
          const graphIds = Object.freeze(this.db.query(`SELECT graph_id FROM ${DIRTY_GRAPHS} ORDER BY graph_id`).all()
            .map(value => readStoreText(asStoreRow(value, this.filePath, DIRTY_GRAPHS), "graph_id", this.filePath, DIRTY_GRAPHS)));
          if (graphIds.length > 0) {
            observers = [...this.connection.observers!];
            for (const observer of observers) observer.beforeCommit(graphIds);
            for (const graphId of graphIds) this.db.run(`DELETE FROM ${DIRTY_GRAPHS} WHERE graph_id = ?`, graphId);
          }
        }
        return result;
      }, mode)();
      committed = true;
      return result;
    } finally {
      this.connection.depth -= 1;
      if (committed) {
        for (const observer of observers) observer.afterCommit();
      }
    }
  }

  /** Observers share changed graph ids before commit; delivery must wait for afterCommit. */
  observeTransactions(observer: GraphStoreTransactionObserver): () => void {
    this.assertOpen("observeTransactions");
    if (this.connectionKey?.startsWith("ro\0")) throw new Error("Transaction observers require a writable graph store");
    ensureDirtyGraphJournal(this.db);
    const observers = this.connection.observers ??= new Set();
    observers.add(observer);
    return () => { observers.delete(observer); };
  }

  /** Compare only on this connection; commits through other connections advance it. */
  externalDataVersion(): number {
    this.assertOpen("externalDataVersion");
    const row = asStoreRow(this.db.query("PRAGMA data_version").get(), this.filePath, "data_version");
    return readStoreEpoch(row, "data_version", this.filePath, "data_version");
  }

  // ── Ledger records (the port's own surface, delegated) ────────────────────

  /** Commit one acceptance batch atomically; see {@link CommitResult}. */
  commitAccepted(batch: GraphAcceptanceBatch): CommitResult {
    this.assertOpen("commitAccepted");
    return this.ledger.commitAccepted(batch);
  }

  /** The persisted state snapshot of one graph, or `undefined`. */
  readGraphState(graphId: string): GraphStateRecord | undefined {
    this.assertOpen("readGraphState");
    return this.ledger.readGraphState(graphId);
  }

  /** ONE run's state snapshot, by its own id. */
  readGraphStateOf(graphId: string, runId: string): GraphStateRecord | undefined {
    this.assertOpen("readGraphStateOf");
    return this.ledger.readGraphStateOf(graphId, runId);
  }

  /** Write (or replace) one graph's state snapshot. */
  writeGraphState(record: GraphStateRecord): void {
    this.assertOpen("writeGraphState");
    this.ledger.writeGraphState(record);
  }

  /** The persisted receipt for a submission key, or `undefined`. */
  lookupReceipt(key: SubmissionKey): ReceiptRecord | undefined {
    this.assertOpen("lookupReceipt");
    return this.ledger.lookupReceipt(key);
  }

  /** Every accepted event of one graph, in accepted order. */
  acceptedEvents(graphId: string): readonly AcceptedEventRecord[] {
    this.assertOpen("acceptedEvents");
    return this.ledger.acceptedEvents(graphId);
  }

  /** The UNSETTLED effects of one graph — rows still `pending` or `started`. */
  pendingEffects(graphId: string, runId?: string): readonly PendingEffectRecord[] {
    this.assertOpen("pendingEffects");
    return this.ledger.pendingEffects(graphId, runId);
  }

  /** The attempts of one run whose cancellation the PLATFORM CONFIRMED. */
  confirmedCancelAttempts(graphId: string, runId?: string): readonly string[] {
    this.assertOpen("confirmedCancelAttempts");
    return this.ledger.confirmedCancelAttempts(graphId, runId);
  }

  /** Write one NEW effect as the durable INTENT of work about to be done. */
  writeEffect(record: PendingEffectRecord): void {
    this.assertOpen("writeEffect");
    this.ledger.writeEffect(record);
  }

  markEffectStarted(graphId: string, effectId: string): EffectTransition {
    this.assertOpen("markEffectStarted");
    return this.ledger.markEffectStarted(graphId, effectId);
  }

  markEffectDone(graphId: string, effectId: string): EffectTransition {
    this.assertOpen("markEffectDone");
    return this.ledger.markEffectDone(graphId, effectId);
  }

  markEffectFailed(graphId: string, effectId: string): EffectTransition {
    this.assertOpen("markEffectFailed");
    return this.ledger.markEffectFailed(graphId, effectId);
  }

  // ── Accepted result ───────────────────────────────────────────────────────

  /** Write one accepted result; an existing result for the attempt is never replaced. */
  writeAcceptedResult(record: AcceptedResultRecord): void {
    this.assertOpen("writeAcceptedResult");
    this.ledger.writeAcceptedResult(record);
  }

  /** The accepted result of one settled attempt, or `undefined`. */
  readAcceptedResult(
    graphId: string,
    attemptId: string,
  ): AcceptedResultRecord | undefined {
    this.assertOpen("readAcceptedResult");
    return this.ledger.readAcceptedResult(graphId, attemptId);
  }

  /**
   * The BYTES of one artifact revision an accepted result retained (P4 item 5 /
   * A17).
   *
   * SQLite names which revision was accepted; the immutable store holds its
   * bytes. Every way this can fail is a PROBLEM — the attempt has no accepted
   * result, the reference was not retained by that acceptance, or the object is
   * gone or no longer hashes to its identity. The mutable path the reference
   * names is NEVER read as a substitute: by the time a consumer asks, that path
   * may hold a different revision, and delivering it would be the very
   * "validated A, consumed B" defect this record exists to make impossible.
   */
  readAcceptedArtifact(
    graphId: string,
    attemptId: string,
    ref: string,
  ): ArtifactObjectRead {
    this.assertOpen("readAcceptedArtifact");
    const record = this.ledger.readAcceptedResult(graphId, attemptId);
    if (record === undefined) {
      return {
        kind: "problem",
        reason:
          "attempt " +
          JSON.stringify(attemptId) +
          " of graph " +
          JSON.stringify(graphId) +
          " has no accepted result, so no artifact revision was accepted for it — a reference is not resolved without an acceptance",
      };
    }
    const retained = (record.artifacts ?? []).find(
      (artifact) => artifact.ref === ref,
    );
    if (retained === undefined) {
      return {
        kind: "problem",
        reason:
          "the accepted result of attempt " +
          JSON.stringify(attemptId) +
          " retained no artifact for reference " +
          JSON.stringify(ref) +
          " — a reference the acceptance did not retain is REFUSED, never resolved from the path",
      };
    }
    return readArtifactById(dirname(this.filePath), retained.artifactId);
  }

  // ── Graph definition ──────────────────────────────────────────────────────

  /**
   * Write one graph's immutable definition, or preserve/refuse the stored one.
   *
   * The rule is the declaration path's own (`declaration-changed`): an
   * unchanged digest with the same plan revision is PRESERVED without a write,
   * and a different one is refused WITHOUT a write — a definition a run may be
   * executing is never replaced in place.
   */
  writeDefinition(record: GraphDefinitionRecord): DefinitionWriteResult {
    this.assertOpen("writeDefinition");
    assertDefinitionShape(record);
    return this.joinOrBegin(() => {
      const current = this.readDefinition(record.graphId);
      if (current !== undefined) {
        return current.declarationDigest === record.declarationDigest &&
          current.planRevision === record.planRevision
          ? { kind: "preserved", definition: current }
          : { kind: "changed", definition: current };
      }
      try {
        this.db.run(
          `INSERT INTO ${GRAPH_STORE_TABLES.definitions}
             (graph_id, declaration_digest, plan_revision, declaration, plan, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          record.graphId,
          record.declarationDigest,
          record.planRevision,
          encodeJsonBody(
            record.declaration,
            `the declaration of graph ${record.graphId}`,
            "unrepresentable-record",
          ),
          encodeJsonBody(
            record.plan,
            `the compiled plan of graph ${record.graphId}`,
            "unrepresentable-record",
          ),
          record.recordedAt,
        );
      } catch (error) {
        if (error instanceof GraphStoreWriteError) throw error;
        throw new GraphStoreWriteError(
          "write-rejected",
          `graph-store: the store rejected the definition of graph ${record.graphId} (${errorText(error)}) — the transaction rolled back, so nothing from it was committed`,
        );
      }
      return { kind: "recorded" as const };
    });
  }

  /**
   * The cheap identity of one stored definition row.
   *
   * Reads the two identity columns and hashes the raw JSON bodies without
   * parsing either: a cached runtime can be corroborated against the row it was
   * opened from on every use without repeating the full plan decode/verify.
   */
  readDefinitionFingerprint(graphId: string): GraphDefinitionFingerprint | undefined {
    this.assertOpen("readDefinitionFingerprint");
    const row = this.db
      .query(
        `SELECT graph_id, declaration_digest, plan_revision, declaration, plan
         FROM ${GRAPH_STORE_TABLES.definitions}
         WHERE graph_id = ?`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.definitions);
    const declaration = readStoreText(entry, "declaration", this.filePath, GRAPH_STORE_TABLES.definitions);
    const plan = readStoreText(entry, "plan", this.filePath, GRAPH_STORE_TABLES.definitions);
    return {
      graphId: readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.definitions),
      declarationDigest: readStoreText(entry, "declaration_digest", this.filePath, GRAPH_STORE_TABLES.definitions),
      planRevision: readStoreText(entry, "plan_revision", this.filePath, GRAPH_STORE_TABLES.definitions),
      contentDigest: createHash("sha256")
        .update(declaration, "utf8")
        .update("\u0000", "utf8")
        .update(plan, "utf8")
        .digest("hex"),
    };
  }

  /** The persisted definition of one graph, or `undefined`. */
  readDefinition(graphId: string): GraphDefinitionRecord | undefined {
    this.assertOpen("readDefinition");
    const row = this.db
      .query(
        `SELECT graph_id, declaration_digest, plan_revision, declaration, plan, recorded_at
         FROM ${GRAPH_STORE_TABLES.definitions}
         WHERE graph_id = ?`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.definitions);
    return {
      graphId: readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.definitions),
      declarationDigest: readStoreText(
        entry,
        "declaration_digest",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
      planRevision: readStoreText(
        entry,
        "plan_revision",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
      declaration: readStoreJson(
        entry,
        "declaration",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
      plan: readStoreJson(entry, "plan", this.filePath, GRAPH_STORE_TABLES.definitions),
      recordedAt: readStoreEpoch(
        entry,
        "recorded_at",
        this.filePath,
        GRAPH_STORE_TABLES.definitions,
      ),
    };
  }

  /**
   * Every graph id this store holds an immutable DEFINITION for, sorted.
   *
   * The declared-graph read paths enumerate through this: a graph this build
   * can run is one whose definition is in the store, so the listing is the
   * "which graphs exist" answer the retired per-graph container used to give by
   * its file names. It reads the primary key only — a caller that needs the
   * definition calls {@link readDefinition}.
   */
  definitionGraphIds(): readonly string[] {
    this.assertOpen("definitionGraphIds");
    const rows = this.db
      .query(`SELECT graph_id FROM ${GRAPH_STORE_TABLES.definitions}`)
      .all();
    const ids: string[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.definitions);
      ids.push(
        readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.definitions),
      );
    }
    return Object.freeze(ids.sort());
  }

  // ── Host execution bindings ───────────────────────────────────────────────

  /**
   * Take the right to create this effect's execution, or be told it is held.
   *
   * ONE transaction, THREE outcomes: the effect is new (`claimed`), this
   * instance already holds it (`claimed`, idempotent), or another
   * claim/execution owns it (`held`). A `pending` claim whose lease expired is
   * taken over INSIDE the transaction with a conditional update, so two
   * instances racing for the same stale claim cannot both win. The primary key
   * `(graph_id, effect_id)` is the cross-instance uniqueness the create-once
   * rule needs.
   *
   * THE CLAIM GENERATION IS MINTED HERE (P2 item 3). A fresh row starts at 1 and
   * every ownership transition raises it by one, so the generation identifies
   * the CLAIM rather than the owner: a process restarted under the same owner id
   * presents a generation the row has moved past, and every later conditional
   * write it attempts is refused. The claimed answer reports it; the store never
   * hands out a claim without one.
   *
   * A RELEASED CLAIM IS FREE IMMEDIATELY. A claim released after a PROVEN
   * not-created (`released_at` set) can be taken over by the next claimant
   * without waiting for the lease: by the proof that released it, no execution
   * exists and nobody is mid-handoff. A live claim is still taken over only once
   * its lease has lapsed.
   */
  claimExecution(
    effect: StoreEffectKey,
    ownerId: string,
    now: number,
    leaseMs: number,
  ): ExecutionClaim {
    this.assertOpen("claimExecution");
    return this.joinOrBegin(() => claimExecutionInTransaction(
      this.db,
      { changes: () => this.changes(), readExecution: (target) => this.readExecution(target) },
      effect,
      ownerId,
      now,
      leaseMs,
    ));
  }

  /**
   * Record that the create request is ABOUT TO BE handed to the platform.
   *
   * Called BEFORE the delivery, never after: the row must say `creating` for
   * the whole window in which the platform may have received the request, so a
   * crash inside that window leaves `unknown` rather than a claim that looks
   * safely retryable.
   *
   * FENCED BY THE CLAIM. The row must be THIS `(owner_id, owner_generation)`'s
   * pending claim: a superseded claim cannot hand anything over, and the
   * conditional update is what decides. A claim that was released is re-armed
   * here too (`released_at` is cleared in the same statement), because handing a
   * request over is exactly what a released claim has not done yet.
   */
  markExecutionCreating(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): boolean {
    this.assertOpen("markExecutionCreating");
    this.db.run(
      `UPDATE ${GRAPH_STORE_TABLES.executions}
          SET state = 'creating', released_at = NULL, updated_at = ?
        WHERE graph_id = ? AND effect_id = ? AND owner_id = ? AND owner_generation = ? AND state = 'pending'`,
      now,
      effect.graphId,
      effect.effectId,
      ownerId,
      generation,
    );
    return this.changes() === 1;
  }

  /**
   * Record the host execution the platform CONFIRMED.
   *
   * The execution id is required and non-empty: `created` is the one state a
   * lookup reports as a fact, so it may only be written with the fact — the
   * store's own CHECK makes the alternative unrepresentable.
   *
   * FENCED, AND THE REFUSAL IS KEPT (P2 item 3). The conditional update names
   * the CLAIM that is confirming — `(owner_id, owner_generation)` — and the row
   * must be that claim's `creating` row. A confirmation from an owner whose
   * claim was taken over, or from a process that never held one, writes NOTHING;
   * the attempt (kind, owner, generation, execution id, instant) is recorded on
   * the row with `refused_count` raised, so a stale write is diagnosable after
   * the fact instead of being dropped on the floor.
   *
   * The verdict distinguishes the idempotent re-report (`replayed`: the same
   * execution the row already records) from a DIVERGENT execution (`conflict`:
   * two executions for one stable effect id, reported and recorded rather than
   * overwritten).
   */
  confirmExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    execution: ExecutionIdentity,
    now: number,
  ): ExecutionConfirmation {
    this.assertOpen("confirmExecution");
    assertConfirmableExecution(effect, execution);
    return this.joinOrBegin(() => confirmExecutionInTransaction(
      this.db,
      { changes: () => this.changes(), readExecution: (target) => this.readExecution(target) },
      effect,
      ownerId,
      generation,
      execution,
      now,
    ));
  }

  /**
   * Record a delivery failure that proved NOTHING about whether an execution
   * exists, WITHOUT touching the claim (P2 item 4).
   *
   * The row stays exactly as it was — `creating`, every lookup answering
   * `unknown` — and the failure is recorded as an `unproven-failure` refusal so
   * the reason a re-dispatch did not happen is durable rather than inferred. An
   * asynchronous rejection and a timeout take this path; only a proven
   * not-created releases the claim (see {@link releaseExecution}).
   */
  recordUnprovenFailure(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): void {
    this.assertOpen("recordUnprovenFailure");
    recordExecutionRefusal(
      this.db,
      effect,
      "unproven-failure",
      ownerId,
      generation,
      undefined,
      now,
    );
  }

  /**
   * Drop this claim after a delivery that PROVED no execution was created.
   *
   * THE PROOF IS AN ARGUMENT, NOT A CONVENTION (P2 item 4). There is no
   * overload without it and this method refuses one at runtime, so a caller
   * cannot drop a create right on an unproven failure: an asynchronous rejection
   * or a timeout has to report itself with {@link recordUnprovenFailure}, which
   * keeps the claim.
   *
   * THE ROW IS KEPT, NOT DELETED. Its identity, its confirmed-execution history
   * and its refusal record stay readable, the claim becomes `pending` with
   * `released_at` set (every reader answers `absent`), and the generation moves
   * on. Keeping the row is what fences a LATE confirmation from the claim this
   * release ended: it presents the old generation, the store finds a newer one,
   * and the write is refused and recorded rather than binding a second
   * execution. A `created` row is never released — that execution exists.
   */
  releaseExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    proof: ExecutionNotCreated,
    now: number,
  ): boolean {
    this.assertOpen("releaseExecution");
    if (proof === undefined || proof.kind !== "not-created") {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: refusing to release the create right of effect " +
        JSON.stringify(effect.effectId) +
        " without a not-created proof — 'the create failed' and 'no execution exists' are " +
        "different facts, and only the second one licenses a later create",
      );
    }
    this.db.run(
      `UPDATE ${GRAPH_STORE_TABLES.executions}
          SET state = 'pending', released_at = ?, owner_generation = owner_generation + 1, execution_id = NULL, task_id = NULL, updated_at = ?
        WHERE graph_id = ? AND effect_id = ? AND owner_id = ? AND owner_generation = ? AND state IN ('pending', 'creating')`,
      now,
      now,
      effect.graphId,
      effect.effectId,
      ownerId,
      generation,
    );
    return this.changes() === 1;
  }

  /** One effect's binding row, or `undefined`. */
  readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined {
    this.assertOpen("readExecution");
    const row = this.db
      .query(
        `SELECT graph_id, effect_id, attempt_id, state, owner_id, owner_generation, execution_id, task_id, claimed_at, updated_at,
                released_at, refused_kind, refused_owner_id, refused_generation, refused_execution_id, refused_at, refused_count
         FROM ${GRAPH_STORE_TABLES.executions} WHERE graph_id = ? AND effect_id = ?`,
      )
      .get(effect.graphId, effect.effectId);
    if (row === undefined || row === null) return undefined;
    return decodeExecutionRow(row, this.filePath);
  }

  /** Eligible worker bindings in graph order, with pending dispatches before accepted attempts. */
  readWorkerExecutions(): readonly ExecutionBindingRecord[] {
    this.assertOpen("readWorkerExecutions");
    const tables = GRAPH_STORE_TABLES;
    const rows = this.db.query(`
      WITH candidates AS (
        SELECT p.graph_id, p.effect_id, 0 AS source, p.created_at AS instant, p.effect_id AS ordering
        FROM ${tables.pendingEffects} p
        WHERE p.status IN ('pending', 'started') AND (
          p.run_id = (SELECT r.run_id FROM ${tables.runs} r WHERE r.graph_id = p.graph_id ORDER BY r.run_seq DESC LIMIT 1)
          OR NOT EXISTS (SELECT 1 FROM ${tables.runs} r WHERE r.graph_id = p.graph_id)
        )
        UNION ALL
        SELECT a.graph_id, ? || a.attempt_id, 1, a.accepted_at, a.attempt_id
        FROM ${tables.acceptedEvents} a
      )
      SELECT e.* FROM candidates c
      INNER JOIN ${tables.definitions} d ON d.graph_id = c.graph_id
      INNER JOIN ${tables.executions} e ON e.graph_id = c.graph_id AND e.effect_id = c.effect_id
      ORDER BY c.graph_id, c.source, c.instant, c.ordering
    `).all(dispatchEffectIdOf(""));
    const records = rows.map(row => decodeExecutionRow(row, this.filePath));
    records.sort((left, right) => left.graphId < right.graphId ? -1 : left.graphId > right.graphId ? 1 : 0);
    return Object.freeze(records);
  }

  // ── Credential records ────────────────────────────────────────────────────

  /**
   * Upsert one attempt's credential RECORD.
   *
   * The row is keyed by `(graphId, nodeId, attemptId)` — the runtime's own
   * attempt identity — and the store's CHECK makes `retained` without a value
   * unrepresentable. The DEFAULT deployment passes `"not-retained"` with a
   * NULL value: the binding is durable, the credential is not, which is what
   * lets a recovery say "this attempt's credential was not retained" instead of
   * inventing one.
   */
  rememberCredential(
    identity: CredentialRecordIdentity,
    retention: CredentialRetention,
    credential: string | null,
    now: number,
  ): void {
    this.assertOpen("rememberCredential");
    requireStoreIdentifier(identity.graphId, "credential.graphId");
    requireStoreIdentifier(identity.nodeId, "credential.nodeId");
    requireStoreIdentifier(identity.attemptId, "credential.attemptId");
    if (retention === "retained" && (typeof credential !== "string" || credential.length === 0)) {
      throw new GraphStoreWriteError(
        "invalid-record",
        `graph-store: refusing to record attempt ${JSON.stringify(identity.attemptId)} as retained without a credential value — the CHECK would reject the row, and a retained record that holds nothing reads as a deliverable attempt`,
      );
    }
    this.db.run(
      `INSERT INTO ${GRAPH_STORE_TABLES.credentials}
         (graph_id, node_id, attempt_id, retention, credential, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (graph_id, node_id, attempt_id) DO UPDATE SET
         retention = excluded.retention,
         credential = excluded.credential,
         updated_at = excluded.updated_at`,
      identity.graphId,
      identity.nodeId,
      identity.attemptId,
      retention,
      retention === "retained" ? credential : null,
      now,
    );
  }

  /**
   * What the durable store records for one attempt: `"retained"` (the value is
   * on disk), `"not-retained"` (the attempt is recorded, the value is not), or
   * `undefined` (no record at all). A DIAGNOSTIC: it never returns the value.
   */
  readCredentialRetention(
    identity: CredentialRecordIdentity,
  ): CredentialRetention | undefined {
    this.assertOpen("readCredentialRetention");
    const row = this.db
      .query(
        `SELECT retention FROM ${GRAPH_STORE_TABLES.credentials}
         WHERE graph_id = ? AND node_id = ? AND attempt_id = ?`,
      )
      .get(identity.graphId, identity.nodeId, identity.attemptId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.credentials);
    const retention = entry["retention"];
    return retention === "retained" || retention === "not-retained"
      ? retention
      : undefined;
  }

  /** Drop one attempt's credential record. Idempotent. */
  forgetCredential(identity: CredentialRecordIdentity): void {
    this.assertOpen("forgetCredential");
    this.db.run(
      `DELETE FROM ${GRAPH_STORE_TABLES.credentials} WHERE graph_id = ? AND node_id = ? AND attempt_id = ?`,
      identity.graphId,
      identity.nodeId,
      identity.attemptId,
    );
  }

  /**
   * Read every RETAINED credential back.
   *
   * A row whose value is not a usable credential is refused as a whole rather
   * than dropped: an attempt silently missing from the vault is exactly the
   * state a recovery must not see.
   */
  retainedCredentials(): readonly RetainedCredential[] {
    this.assertOpen("retainedCredentials");
    const rows = this.db
      .query(
        `SELECT graph_id, node_id, attempt_id, credential FROM ${GRAPH_STORE_TABLES.credentials}
         WHERE retention = 'retained'`,
      )
      .all();
    const out: RetainedCredential[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.credentials);
      const credential = entry["credential"];
      if (typeof credential !== "string" || credential.length === 0) {
        throw new GraphStoreFormatError(
          "malformed-row",
          this.filePath,
          "graph-store: the credential table holds a retained row with no usable value — refusing the whole table rather than dropping one attempt's credential",
          credential,
          GRAPH_STORE_FORMAT_VERSION,
        );
      }
      out.push(
        Object.freeze({
          identity: Object.freeze({
            graphId: readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.credentials),
            nodeId: readStoreText(entry, "node_id", this.filePath, GRAPH_STORE_TABLES.credentials),
            attemptId: readStoreText(
              entry,
              "attempt_id",
              this.filePath,
              GRAPH_STORE_TABLES.credentials,
            ),
          }),
          credential,
        }),
      );
    }
    return Object.freeze(out);
  }

  rememberExecutionObservation(executionId: string, observation: TerminalExecutionObservation): void {
    this.assertOpen("rememberExecutionObservation");
    if (!executionId || !["completed", "failed"].includes(observation.kind) || !Number.isSafeInteger(observation.observedAt) || observation.observedAt < 0) {
      throw new Error("Invalid execution observation");
    }
    this.joinOrBegin(() => {
      const existing = this.readExecutionObservation(executionId);
      if (existing) {
        if (existing.kind !== observation.kind) throw new Error("Conflicting terminal execution observation");
        return;
      }
      this.db.run(`INSERT INTO ${GRAPH_STORE_TABLES.executionObservations} (execution_id, outcome, reason, observed_at) VALUES (?, ?, ?, ?)`,
        executionId, observation.kind, observation.reason, observation.observedAt);
    });
  }

  readExecutionObservation(executionId: string): TerminalExecutionObservation | undefined {
    this.assertOpen("readExecutionObservation");
    const row = this.db.query(`SELECT outcome, reason, observed_at FROM ${GRAPH_STORE_TABLES.executionObservations} WHERE execution_id = ?`).get(executionId);
    if (!row) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.executionObservations);
    if ((entry.outcome !== "completed" && entry.outcome !== "failed") || typeof entry.reason !== "string" || !Number.isSafeInteger(entry.observed_at)) {
      throw new GraphStoreFormatError("malformed-row", this.filePath, "Invalid persisted execution observation", undefined, GRAPH_STORE_FORMAT_VERSION);
    }
    return { kind: entry.outcome, reason: entry.reason, observedAt: entry.observed_at as number };
  }

  rememberWorkerChannel(record: WorkerChannelRecord): void {
    this.assertOpen("rememberWorkerChannel");
    if (!/^[a-f0-9]{64}$/.test(record.tokenDigest) || !isWorkerChannelSessionId(record.sessionId)) {
      throw new Error("Invalid worker channel identity");
    }
    this.joinOrBegin(() => this.db.run(
      `INSERT INTO ${GRAPH_STORE_TABLES.workerChannels} (token_digest, session_id, agent) VALUES (?, ?, ?)`,
      record.tokenDigest, record.sessionId, record.agent,
    ));
  }

  workerChannels(): readonly WorkerChannelRecord[] {
    this.assertOpen("workerChannels");
    return this.db.query(`SELECT token_digest, session_id, agent FROM ${GRAPH_STORE_TABLES.workerChannels}`).all().map(row => {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.workerChannels);
      const tokenDigest = readStoreText(entry, "token_digest", this.filePath, GRAPH_STORE_TABLES.workerChannels);
      const sessionId = readStoreText(entry, "session_id", this.filePath, GRAPH_STORE_TABLES.workerChannels);
      if (!/^[a-f0-9]{64}$/.test(tokenDigest) || !isWorkerChannelSessionId(sessionId) || typeof entry.agent !== "string") {
        throw new GraphStoreFormatError("malformed-row", this.filePath, "Invalid persisted worker channel identity", undefined, GRAPH_STORE_FORMAT_VERSION);
      }
      return { tokenDigest, sessionId, agent: entry.agent };
    });
  }

  forgetWorkerChannels(sessionId: string): void {
    this.assertOpen("forgetWorkerChannels");
    this.joinOrBegin(() => this.db.run(`DELETE FROM ${GRAPH_STORE_TABLES.workerChannels} WHERE session_id = ?`, sessionId));
  }

  // ── Declaring invocation ──────────────────────────────────────────────────

  /**
   * Record one graph's declaring invocation; returns whether the record
   * CHANGED.
   *
   * One entry per graph id: recording the same attribution again changes
   * nothing, and a DIFFERENT attribution REPLACES it — a re-declaration from a
   * new session is the newer invocation, and a later dispatch must be
   * attributed to the session that is actually running the graph. The module
   * that owns the vocabulary validates the origin before calling; the store
   * enforces the shape the table declares.
   */
  recordInvocationOrigin(
    graphId: string,
    origin: InvocationOriginRecord,
    now: number,
  ): boolean {
    this.assertOpen("recordInvocationOrigin");
    assertOriginShape(graphId, origin, now);
    return this.joinOrBegin(() => {
      const current = this.readInvocationOrigin(graphId);
      if (current !== undefined && sameOrigin(current, origin)) return false;
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.origins} (graph_id, session_id, agent, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (graph_id) DO UPDATE SET
           session_id = excluded.session_id,
           agent = excluded.agent,
           updated_at = excluded.updated_at`,
        graphId,
        origin.sessionId,
        origin.agent ?? null,
        now,
      );
      return true;
    });
  }

  /** The invocation that declared this graph, or `undefined`. */
  readInvocationOrigin(graphId: string): InvocationOriginRecord | undefined {
    this.assertOpen("readInvocationOrigin");
    const row = this.db
      .query(
        `SELECT graph_id, session_id, agent FROM ${GRAPH_STORE_TABLES.origins} WHERE graph_id = ?`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.origins);
    const sessionId = readStoreText(
      entry,
      "session_id",
      this.filePath,
      GRAPH_STORE_TABLES.origins,
    );
    // THE AGENT IS READ THROUGH THE STORE'S REFUSING READER: a value that is
    // neither NULL nor a non-empty string is a malformed row and is refused by
    // name, never read as "the host attributed no agent".
    const agent = readOptionalStoreText(entry, "agent", this.filePath, GRAPH_STORE_TABLES.origins);
    return Object.freeze(agent === undefined ? { sessionId } : { sessionId, agent });
  }

  /** Every graph id this table holds an origin for, sorted. */
  invocationOriginGraphIds(): readonly string[] {
    this.assertOpen("invocationOriginGraphIds");
    const rows = this.db
      .query(`SELECT graph_id FROM ${GRAPH_STORE_TABLES.origins}`)
      .all();
    const ids: string[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.origins);
      ids.push(readStoreText(entry, "graph_id", this.filePath, GRAPH_STORE_TABLES.origins));
    }
    return Object.freeze(ids.sort());
  }

  // ── Run identity and trusted control (P3 item 1) ───────────────────────────

  /**
   * The run identity and control surface, as the ledger port exposes it.
   *
   * The SAME object the transaction surface hands out, so a caller inside a
   * transaction and a caller holding the store write through one interface and
   * one boundary.
   */
  get runs(): RunControlLedger {
    this.assertOpen("runs");
    return this.runsView;
  }

  /**
   * The trusted-approval surface, as the ledger port exposes it (P3 item 3).
   *
   * The SAME object the transaction surface hands out, so the acceptance gate, a
   * control command and a reader all address one boundary — and the gate reads a
   * row a raising command wrote in the very transaction that is committing.
   */
  get approvals(): ApprovalLedger {
    this.assertOpen("approvals");
    return this.approvalsView;
  }

  /**
   * The dispatch BUDGET surface, as the ledger port exposes it (P3 item 3).
   *
   * The SAME object the transaction surface hands out, so the claim a dispatch
   * is authorized by, the reconciliation against real usage and the read a
   * report is built from all address one interface and one boundary. Exposed on
   * the STORE (not only inside a transaction) because the read side — a report,
   * a query — must stay available without opening a write boundary.
   */
  get budget(): BudgetLedger {
    this.assertOpen("budget");
    return this.budgetView;
  }

  /**
   * Record one run identity, or return the one already recorded.
   *
   * IDEMPOTENT BY CONSTRUCTION: `ON CONFLICT DO NOTHING` then a read, so two
   * processes that raced the same graph's first execution agree on ONE run id —
   * the first writer's — instead of each minting its own. The caller mints the
   * candidate id; the store decides which one is the run's.
   */
  mintRun(record: RunIdentityRecord): StoredRunIdentity {
    this.assertOpen("mintRun");
    assertRunShape(record);
    return this.joinOrBegin(() => {
      // FIRST-WINS ON THE FIRST RUN, and ONLY on the first: the insert lands
      // only while the graph has NO run at all, so two processes that raced this
      // graph's first execution agree on ONE run id instead of each minting its
      // own — while a mint issued after a re-execution is answered the CURRENT
      // run rather than appending a third identity. A successor run is minted
      // exclusively through `mintNextRun`, which is conditional on the run it
      // supersedes.
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.runs}
           (graph_id, run_id, run_seq, plan_revision, started_at)
         SELECT ?, ?, 1, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM ${GRAPH_STORE_TABLES.runs} WHERE graph_id = ?
         )`,
        record.graphId,
        record.runId,
        record.planRevision,
        record.startedAt,
        record.graphId,
      );
      const stored = this.readRun(record.graphId);
      if (stored === undefined) {
        throw new GraphStoreWriteError(
          "invalid-record",
          "graph-store: run identity of graph " +
          JSON.stringify(record.graphId) +
          " disappeared between the mint and the read — the run was not recorded",
        );
      }
      return stored;
    });
  }

  /**
   * Mint the SUCCESSOR of one run, conditional on that run still being current.
   *
   * ONE row per `(graph, run_seq)` makes two successors for one run
   * unrepresentable, and the `WHERE` makes the winner the process that observed
   * the run it supersedes: a racer whose `afterRunId` is no longer the graph's
   * current run writes NOTHING and is answered `undefined` — never a second
   * run, and never a silent adoption of the winner's. The sequence is read and
   * incremented INSIDE this transaction, whose first statement takes the write
   * lock, so the read cannot be stale.
   */
  mintNextRun(
    record: RunIdentityRecord,
    afterRunId: string,
  ): StoredRunIdentity | undefined {
    this.assertOpen("mintNextRun");
    assertRunShape(record);
    return this.joinOrBegin(() => {
      // THE WRITE LOCK FIRST, exactly as the control path does: this operation
      // reads the current run and then writes, and SQLite refuses a
      // shared-to-reserved PROMOTION immediately when another connection holds
      // the write lock. The statement changes no value.
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runs}
         SET started_at = started_at
         WHERE graph_id = ?`,
        record.graphId,
      );
      const current = this.readRun(record.graphId);
      if (current === undefined || current.runId !== afterRunId) return undefined;
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.runs}
           (graph_id, run_id, run_seq, plan_revision, started_at)
         VALUES (?, ?, ?, ?, ?)`,
        record.graphId,
        record.runId,
        current.runSeq + 1,
        record.planRevision,
        record.startedAt,
      );
      return this.readRunOf(record.graphId, record.runId);
    });
  }

  /** The CURRENT run identity of one graph, or `undefined`. */
  readRun(graphId: string): StoredRunIdentity | undefined {
    this.assertOpen("readRun");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, run_seq, plan_revision, started_at
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ?
         ORDER BY run_seq DESC LIMIT 1`,
      )
      .get(graphId);
    if (row === undefined || row === null) return undefined;
    return this.runIdentityOfRow(row);
  }

  /** One SUPERSEDED run, by its own id, or `undefined`. */
  readRunOf(graphId: string, runId: string): StoredRunIdentity | undefined {
    this.assertOpen("readRunOf");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, run_seq, plan_revision, started_at
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ? AND run_id = ?`,
      )
      .get(graphId, runId);
    if (row === undefined || row === null) return undefined;
    return this.runIdentityOfRow(row);
  }

  /** Every run of one graph, oldest first. */
  runsOf(graphId: string): readonly StoredRunIdentity[] {
    this.assertOpen("runsOf");
    const rows = this.db
      .query(
        `SELECT graph_id, run_id, run_seq, plan_revision, started_at
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ?
         ORDER BY run_seq`,
      )
      .all(graphId);
    const runs: StoredRunIdentity[] = [];
    for (const row of rows) {
      runs.push(this.runIdentityOfRow(row));
    }
    return Object.freeze(runs);
  }

  /** Project one `graph_runs` row onto the run identity. */
  private runIdentityOfRow(row: unknown): StoredRunIdentity {
    const table = GRAPH_STORE_TABLES.runs;
    const entry = asStoreRow(row, this.filePath, table);
    return Object.freeze({
      graphId: readStoreText(entry, "graph_id", this.filePath, table),
      runId: readStoreText(entry, "run_id", this.filePath, table),
      runSeq: readStoreInteger(entry, "run_seq", this.filePath, table),
      planRevision: readStoreText(entry, "plan_revision", this.filePath, table),
      startedAt: readStoreEpoch(entry, "started_at", this.filePath, table),
    });
  }

  /** The run-level control fact of one graph's CURRENT run, or `undefined`. */
  readRunControl(graphId: string): RunControlRecord | undefined {
    this.assertOpen("readRunControl");
    const run = this.readRun(graphId);
    if (run === undefined) return undefined;
    return this.readRunControlOf(graphId, run.runId);
  }

  /**
   * The run-level control fact of ONE named run, or `undefined`.
   *
   * The read that keeps a superseded run's stop addressable (G3): a run's
   * control fact belongs to that run, never to the graph, so a later run is not
   * answered with the command that stopped the earlier one.
   */
  readRunControlOf(graphId: string, runId: string): RunControlRecord | undefined {
    this.assertOpen("readRunControlOf");
    const row = this.db
      .query(
        `SELECT run_id, control_command, control_reason, control_decided_at,
                control_decided_by_session, control_decided_by_agent
         FROM ${GRAPH_STORE_TABLES.runs}
         WHERE graph_id = ? AND run_id = ? AND control_command IS NOT NULL`,
      )
      .get(graphId, runId);
    if (row === undefined || row === null) return undefined;
    const table = GRAPH_STORE_TABLES.runs;
    const entry = asStoreRow(row, this.filePath, table);
    return Object.freeze({
      graphId,
      runId: readStoreText(entry, "run_id", this.filePath, table),
      command: readControlCommand(entry, "control_command", this.filePath, table),
      reason: readStoreText(entry, "control_reason", this.filePath, table),
      decidedAt: readStoreEpoch(entry, "control_decided_at", this.filePath, table),
      ...readDecidedBy(
        entry,
        "control_decided_by_session",
        "control_decided_by_agent",
        this.filePath,
        table,
      ),
    });
  }

  /**
   * The `retry` decision that superseded ONE attempt, or `undefined`.
   *
   * An attempt is retried at most once, so this is a single row and the
   * acceptance core asks it inside the transaction that would otherwise settle
   * the superseded attempt.
   */
  readSupersedingRetry(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    this.assertOpen("readSupersedingRetry");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND attempt_id = ? AND command = 'retry'
         ORDER BY decided_at DESC LIMIT 1`,
      )
      .get(graphId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * The STOPPING control decision ONE attempt carries, or `undefined`.
   *
   * An attempt carries at most one stopping decision (`failure`, `timeout`,
   * `cancel`, `budget-stop`; the store refuses a competing one), and the
   * decision is never cleared, so this is a single row and the acceptance core
   * asks it inside the transaction that would otherwise settle the attempt. It
   * is the attempt-level twin of {@link readSupersedingRetry}: a stopped
   * attempt accepts nothing, while the RUN it belongs to keeps executing.
   */
  readStoppingDecision(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    this.assertOpen("readStoppingDecision");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND attempt_id = ?
           AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
         ORDER BY decided_at LIMIT 1`,
      )
      .get(graphId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /** The control decision one attempt carries, or `undefined`. */
  readControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    this.assertOpen("readControlDecision");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ?
         ORDER BY decided_at, rowid LIMIT 1`,
      )
      .get(graphId, runId, nodeId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * The control decision ONE ATTEMPT carries FOR ONE COMMAND, or `undefined`.
   *
   * The retry's idempotency key is exactly this triple: a repeated retry of the
   * same attempt must REPLAY the decision that minted its successor instead of
   * minting another.
   */
  readControlCommandDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    command: ControlCommandName,
  ): ControlDecisionRecord | undefined {
    this.assertOpen("readControlCommandDecision");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ? AND command = ?`,
      )
      .get(graphId, runId, nodeId, attemptId, command);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * The control decisions of ONE RUN, in decision order.
   *
   * RUN-SCOPED (G3): `runId` omitted means the graph's CURRENT run, and a graph
   * with no run row has exactly one implicit run and is answered in full.
   */
  controlDecisions(graphId: string, runId?: string): readonly ControlDecisionRecord[] {
    this.assertOpen("controlDecisions");
    const scope = runId ?? this.readRun(graphId)?.runId;
    const rows =
      scope === undefined
        ? this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                      decided_by_session, decided_by_agent, successor_attempt_id
               FROM ${GRAPH_STORE_TABLES.controlDecisions}
               WHERE graph_id = ? ORDER BY decided_at, rowid`,
          )
          .all(graphId)
        : this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                      decided_by_session, decided_by_agent, successor_attempt_id
               FROM ${GRAPH_STORE_TABLES.controlDecisions}
               WHERE graph_id = ? AND run_id = ? ORDER BY decided_at, rowid`,
          )
          .all(graphId, scope);
    const decisions: ControlDecisionRecord[] = [];
    for (const row of rows) {
      decisions.push(
        readControlDecisionRow(
          asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
          this.filePath,
        ),
      );
    }
    return Object.freeze(decisions);
  }

  /**
   * Record one control decision, and the run's control fact when it is
   * unclaimed — in ONE boundary (`joinOrBegin`), so the decision and the run
   * fact a reader combines them from commit together.
   *
   * THREE CONDITIONAL RULES, all structural:
   * - THE ATTEMPT: a row already exists under the decision's key. The SAME
   *   command is a REPLAY (the persisted decision is returned, nothing is
   *   written); a DIFFERENT command is a CONFLICT and nothing is written. An
   *   attempt therefore never carries two control facts.
   * - THE ACCEPTANCE: the INSERT carries its own `WHERE NOT EXISTS (accepted
   *   event for this attempt)`, so an attempt that settled through the
   *   acceptance core is reported `settled` and NOTHING is written — decided
   *   against the committed store at the moment of the write, not against a
   *   value read earlier in the transaction. That is what makes a control
   *   command race an acceptance deterministically, and the acceptance side
   *   carries the SYMMETRIC rule: `commitAccepted` refuses a batch whose run
   *   already has a control fact (verdict `controlled`, nothing written), and
   *   the run path refuses the same fact by name before it settles. Whichever
   *   COMMITS first is the fact that stands, the loser writes nothing, and one
   *   attempt can never carry both an accepted event and a control decision.
   * - THE RUN: the control fact is claimed by `WHERE control_command IS NULL`.
   *   A second command — an identical repeat after an unrelated decision, or a
   *   different command for another attempt — never replaces the first; the
   *   caller is handed the run fact that actually stands. The claim runs ONLY
   *   after the decision itself landed, so a refused command never stops a run.
   */
  writeControlDecision(write: RunControlWrite): RunControlWriteResult {
    this.assertOpen("writeControlDecision");
    assertControlWriteShape(write);
    return this.joinOrBegin(() => writeControlDecisionInTransaction({
      db: this.db,
      changes: () => this.changes(),
      readControlCommandDecision: (graphId, runId, nodeId, attemptId, command) =>
        this.readControlCommandDecision(graphId, runId, nodeId, attemptId, command),
      readStoppingControlDecision: (graphId, runId, nodeId, attemptId, except) =>
        this.readStoppingControlDecision(graphId, runId, nodeId, attemptId, except),
      readRunControl: (graphId) => this.readRunControl(graphId),
    }, write));
  }

  /**
   * One attempt's STOPPING control decision for a command OTHER than `except`.
   *
   * The `conflict` half of "one attempt, one stopping fact": a failure, a
   * cancellation, a timeout and a budget stop are competing terminal decisions
   * about one attempt, while a `retry` is a SUCCESSOR command recorded beside
   * them and never a competitor.
   */
  private readStoppingControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    except: ControlCommandName,
  ): ControlDecisionRecord | undefined {
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, command, reason, decided_at,
                decided_by_session, decided_by_agent, successor_attempt_id
         FROM ${GRAPH_STORE_TABLES.controlDecisions}
         WHERE graph_id = ? AND run_id = ? AND node_id = ? AND attempt_id = ?
           AND command IN (${STOPPING_CONTROL_COMMAND_SQL})
           AND command <> ?
         ORDER BY decided_at, rowid LIMIT 1`,
      )
      .get(graphId, runId, nodeId, attemptId, except);
    if (row === undefined || row === null) return undefined;
    return readControlDecisionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.controlDecisions),
      this.filePath,
    );
  }

  /**
   * Take the store's WRITE LOCK for one graph's control path, and record
   * nothing.
   *
   * A control command reads before it writes, and SQLite refuses a
   * shared-to-reserved lock PROMOTION immediately when another connection holds
   * the write lock (it does not wait on `busy_timeout`) — the
   * `database is locked` failure two racing commands produced cross-process
   * before this method existed. The UPDATE below is the transaction's FIRST
   * write, so RESERVED is taken before any read; it writes the value that is
   * already there, so a transaction that rolls back leaves no trace, and a
   * missing run row (the graph has no run yet) still takes the lock: the
   * statement is a write whether or not it matches a row.
   */
  lockControlWrite(graphId: string): void {
    this.assertOpen("lockControlWrite");
    requireStoreIdentifier(graphId, "control.graphId");
    this.joinOrBegin(() => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runs}
         SET started_at = started_at
         WHERE graph_id = ?`,
        graphId,
      );
    });
  }

  /**
   * Claim one run's control fact when the run is unclaimed, and answer with the
   * fact that stands.
   *
   * The conditional UPDATE is the whole rule: a second command never replaces
   * the first, and a caller always learns which command actually stopped the
   * run. `undefined` means the run row is not there at all — a caller mints a
   * run identity before it controls one, so that is an inconsistency to report,
   * not a claim to record.
   */
  claimRunControl(control: RunControlRecord): RunControlRecord | undefined {
    this.assertOpen("claimRunControl");
    assertRunControlShape(control);
    return this.joinOrBegin(() => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runs}
         SET control_command = ?, control_reason = ?, control_decided_at = ?,
             control_decided_by_session = ?, control_decided_by_agent = ?
         WHERE graph_id = ? AND run_id = ? AND control_command IS NULL`,
        control.command,
        control.reason,
        control.decidedAt,
        control.decidedBy?.sessionId ?? null,
        control.decidedBy?.agentId ?? null,
        control.graphId,
        control.runId,
      );
      return this.readRunControlOf(control.graphId, control.runId);
    });
  }

  // ── Terminal-run re-execution (P3 item 2) ──────────────────────────────────

  /**
   * One run's trusted re-execution decision, or `undefined`.
   *
   * The read that makes an ORDER durable independently of the run it produced:
   * a process that dies between the decision and the mint leaves this row, and
   * the next window (the tool call's own follow-up, the boot sweep) HONOURS it
   * instead of a command nothing would finish.
   */
  readReexecution(graphId: string, runId: string): RunReexecutionRecord | undefined {
    this.assertOpen("readReexecution");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, reason, decided_at, decided_by_session,
                decided_by_agent, successor_run_id, successor_started_at
         FROM ${GRAPH_STORE_TABLES.runReexecutions}
         WHERE graph_id = ? AND run_id = ?`,
      )
      .get(graphId, runId);
    if (row === undefined || row === null) return undefined;
    return readReexecutionRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.runReexecutions),
      this.filePath,
    );
  }

  /**
   * Record one trusted order to re-execute a run, or replay the one recorded.
   *
   * IDEMPOTENT ON `(graph, run)`: the primary key makes two orders for one run
   * unrepresentable, so a repeated order REPLAYS the persisted decision —
   * including the successor it already minted — and writes nothing. That is what
   * makes a repeated run-scoped retry safe: it cannot become a second new run.
   */
  recordReexecution(record: RunReexecutionRecord): RunReexecutionWriteResult {
    this.assertOpen("recordReexecution");
    assertReexecutionShape(record);
    return this.joinOrBegin(() => {
      const existing = this.readReexecution(record.graphId, record.runId);
      if (existing !== undefined) {
        return Object.freeze({ kind: "replayed" as const, reexecution: existing });
      }
      this.db.run(
        `INSERT INTO ${GRAPH_STORE_TABLES.runReexecutions}
           (graph_id, run_id, reason, decided_at, decided_by_session, decided_by_agent,
            successor_run_id, successor_started_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
        record.graphId,
        record.runId,
        record.reason,
        record.decidedAt,
        record.decidedBy?.sessionId ?? null,
        record.decidedBy?.agentId ?? null,
      );
      const stored = this.readReexecution(record.graphId, record.runId);
      if (stored === undefined) {
        throw new GraphStoreWriteError(
          "invalid-record",
          "graph-store: the re-execution decision of run " +
          JSON.stringify(record.runId) +
          " disappeared between the write and the read — nothing was recorded",
        );
      }
      return Object.freeze({ kind: "recorded" as const, reexecution: stored });
    });
  }

  /**
   * Link the successor run to the order that authorized it, ONCE.
   *
   * Conditional on the order still being OWED (`successor_run_id IS NULL`), so a
   * racing second executor's link lands nothing and it must roll back the run it
   * tried to mint. Called INSIDE the transaction that mints the successor, so an
   * order is never marked executed without the run it names.
   */
  markReexecutionExecuted(
    graphId: string,
    runId: string,
    successorRunId: string,
    successorStartedAt: number,
  ): boolean {
    this.assertOpen("markReexecutionExecuted");
    requireStoreIdentifier(successorRunId, "reexecution.successorRunId");
    requireStoreEpoch(successorStartedAt, "reexecution.successorStartedAt");
    return this.joinOrBegin(() => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.runReexecutions}
         SET successor_run_id = ?, successor_started_at = ?
         WHERE graph_id = ? AND run_id = ? AND successor_run_id IS NULL`,
        successorRunId,
        successorStartedAt,
        graphId,
        runId,
      );
      return this.changes() === 1;
    });
  }

  // ── Trusted approval (P3 item 3) ───────────────────────────────────────────

  /**
   * ONE ATTEMPT'S approval request, or `undefined`. Inside a transaction it
   * reads that transaction's own uncommitted row, which is what makes a
   * decision and the gate that reads it one boundary.
   */
  readApprovalRequest(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
    this.assertOpen("readApprovalRequest");
    const row = this.db
      .query(
        `SELECT graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
                requested_by_session, requested_by_agent, approver_session_id, authority, expires_at,
                decided_by_session, decided_by_agent, decided_at, decision_reason
         FROM ${GRAPH_STORE_TABLES.approvalRequests}
         WHERE graph_id = ? AND attempt_id = ?
         ORDER BY requested_at, rowid LIMIT 1`,
      )
      .get(graphId, attemptId);
    if (row === undefined || row === null) return undefined;
    return readApprovalRow(
      asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.approvalRequests),
      this.filePath,
    );
  }

  /**
   * Every request of ONE RUN — the graph's CURRENT run when `runId` is omitted,
   * exactly like {@link controlDecisions} — in raise order.
   */
  approvalRequestsOf(graphId: string, runId?: string): readonly ApprovalRequestRecord[] {
    this.assertOpen("approvalRequestsOf");
    const scope = runId ?? this.readRun(graphId)?.runId;
    const rows =
      scope === undefined
        ? this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
                      requested_by_session, requested_by_agent, approver_session_id, authority, expires_at,
                      decided_by_session, decided_by_agent, decided_at, decision_reason
               FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? ORDER BY requested_at, rowid`,
          )
          .all(graphId)
        : this.db
          .query(
            `SELECT graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
                      requested_by_session, requested_by_agent, approver_session_id, authority, expires_at,
                      decided_by_session, decided_by_agent, decided_at, decision_reason
               FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND run_id = ? ORDER BY requested_at, rowid`,
          )
          .all(graphId, scope);
    const requests: ApprovalRequestRecord[] = [];
    for (const row of rows) {
      requests.push(
        readApprovalRow(
          asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.approvalRequests),
          this.filePath,
        ),
      );
    }
    return Object.freeze(requests);
  }

  /**
   * The request that BLOCKS one attempt's acceptance, or `undefined`.
   *
   * The gate is a PURE FUNCTION OF THE PERSISTED STATUS: `approved` opens it,
   * and `pending` / `rejected` / `expired` hold it. Time is deliberately NOT
   * part of this read — a deadline that has passed does not open a gate by
   * itself; only a recorded decision can, and the sweep (or a decision attempt)
   * is what records the expiry. An attempt with no request is not gated, which
   * is the shipped behavior for every graph that raises none.
   */
  blockingApproval(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
    const request = this.readApprovalRequest(graphId, attemptId);
    if (request === undefined || request.status === "approved") return undefined;
    return request;
  }

  /**
   * Raise one PENDING approval request — the durable pause.
   *
   * TWO CONDITIONAL RULES IN THE ONE INSERT, both decided against the COMMITTED
   * store rather than a value read earlier: the row lands only when the attempt
   * has NO ACCEPTED EVENT (a settled attempt cannot be paused, and a request and
   * an acceptance can therefore never both land for one attempt, whichever
   * commits first) and only when no request exists under the attempt's key (a
   * repeated raise REPLAYS the persisted request instead of writing a second
   * one). Being the first statement also takes SQLite's RESERVED lock
   * immediately, so a racing acceptance WAITS rather than failing a lock
   * promotion. A row that does not land is CLASSIFIED from the committed store
   * by the re-read below, never assumed.
   */
  raiseApprovalRequest(record: ApprovalRequestRecord): ApprovalRaiseResult {
    this.assertOpen("raiseApprovalRequest");
    assertApprovalRequestShape(record);
    return this.joinOrBegin(() => {
      this.db.run(
        `INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.approvalRequests}
           (graph_id, run_id, node_id, attempt_id, status, reason, requested_at,
            requested_by_session, requested_by_agent, approver_session_id, authority, expires_at)
         SELECT ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM ${GRAPH_STORE_TABLES.acceptedEvents}
           WHERE graph_id = ? AND attempt_id = ?
         )`,
        record.graphId,
        record.runId,
        record.nodeId,
        record.attemptId,
        record.reason,
        record.requestedAt,
        record.requestedBy?.sessionId ?? null,
        record.requestedBy?.agentId ?? null,
        record.approverSessionId,
        JSON.stringify(record.authority),
        record.expiresAt,
        record.graphId,
        record.attemptId,
      );
      const stored = this.readApprovalRequest(record.graphId, record.attemptId);
      if (stored === undefined) {
        // NOTHING LANDED AND NO ROW EXISTS: the guard found an accepted event,
        // so the attempt had already settled when this statement ran.
        return Object.freeze({ kind: "settled" as const, attemptId: record.attemptId });
      }
      if (this.changes() === 0) {
        return Object.freeze({ kind: "replayed" as const, request: stored });
      }
      return Object.freeze({ kind: "raised" as const, request: stored });
    });
  }

  /**
   * Apply one trusted decision to a PENDING request — one conditional UPDATE.
   *
   * THE CONDITION IS THE RULE: `WHERE status = 'pending'` makes the FIRST
   * decision the only one (a decided request is never re-decided), and the
   * verdict is classified from the row as it stands afterwards: the same
   * decision replayed, a different terminal status (`conflict`), or a deadline
   * that had already passed when the decision arrived (`expired`, materialized
   * by THIS statement so the expiry is durable even though the approval was
   * refused). An `expired` row is terminal like the other two.
   */
  decideApprovalRequest(write: ApprovalDecisionWrite): ApprovalDecideResult {
    this.assertOpen("decideApprovalRequest");
    assertApprovalDecisionShape(write);
    return this.joinOrBegin(() => decideApprovalRequestInTransaction(
      this.db,
      (graphId, attemptId) => this.readApprovalRequest(graphId, attemptId),
      write,
    ));
  }

  /**
   * Take the APPROVAL table's write lock for one graph, and record nothing.
   *
   * THE FIRST STATEMENT OF EVERY SWEEP. Both sweeps read the due rows and then
   * update them, and a transaction that reads before it writes must PROMOTE its
   * shared lock to reserved — which SQLite refuses IMMEDIATELY while another
   * connection holds the write lock ("database is locked", with no
   * `busy_timeout` wait), so two hosts booting one workspace while a request
   * was due could reject the boot with a raw driver error instead of recording
   * the expiry. The UPDATE below is a write whether or not it matches a row: it
   * sets the value that is already there, so a transaction that rolls back
   * leaves no trace, and RESERVED is taken before the first read.
   */
  private lockApprovalWrite(graphId: string): void {
    this.db.run(
      `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
       SET status = status
       WHERE graph_id = ?`,
      graphId,
    );
  }

  /**
   * Materialize the expiry of every pending request of one GRAPH whose deadline
   * has passed at `at`, and answer the rows this call expired.
   *
   * IDEMPOTENT AND TERMINAL: a request is expired at most once (the conditional
   * UPDATE only touches `pending` rows), and a request whose deadline has not
   * passed is untouched. The `at` is the caller's explicit input, so expiry is
   * reproducible from the call alone and a test drives it by moving `at`, never
   * by waiting on a clock.
   */
  expireDueApprovals(graphId: string, at: number, reason: string): readonly ApprovalRequestRecord[] {
    this.assertOpen("expireDueApprovals");
    requireStoreEpoch(at, "approval.at");
    requireStoreIdentifier(reason, "approval.reason");
    return this.joinOrBegin(() => {
      this.lockApprovalWrite(graphId);
      const due = this.approvalRows(graphId, "pending", at);
      if (due.length === 0) return Object.freeze([]);
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
         SET status = 'expired', decided_at = ?, decision_reason = ?
         WHERE graph_id = ? AND status = 'pending' AND expires_at <= ?`,
        at,
        reason,
        graphId,
        at,
      );
      const expired: ApprovalRequestRecord[] = [];
      for (const request of due) {
        const row = this.readApprovalRequest(graphId, request.attemptId);
        if (row !== undefined) expired.push(row);
      }
      return Object.freeze(expired);
    });
  }

  /**
   * Expire every still-PENDING request of ONE RUN, whatever its deadline.
   *
   * The run-stopping commands call this INSIDE their own transaction: a stopped
   * run's pause can never be answered into a settlement (the run is controlled),
   * so leaving the row `pending` would let a later approval read as a live
   * decision about work that can no longer proceed. The expiry writes ONLY the
   * status, the decision time and the reason: the stopping principal is NOT
   * recorded on this row (`decided_by_session` is written by
   * `decideApprovalRequest` alone), and WHO stopped the run is recoverable from
   * the control-decision stream, not from the request row.
   */
  expireRunApprovals(
    graphId: string,
    runId: string,
    at: number,
    reason: string,
  ): readonly ApprovalRequestRecord[] {
    this.assertOpen("expireRunApprovals");
    requireStoreIdentifier(runId, "approval.runId");
    requireStoreEpoch(at, "approval.at");
    requireStoreIdentifier(reason, "approval.reason");
    return this.joinOrBegin(() => {
      this.lockApprovalWrite(graphId);
      const due = this.approvalRows(graphId, "pending", undefined, runId);
      if (due.length === 0) return Object.freeze([]);
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.approvalRequests}
         SET status = 'expired', decided_at = ?, decision_reason = ?
         WHERE graph_id = ? AND run_id = ? AND status = 'pending'`,
        at,
        reason,
        graphId,
        runId,
      );
      const expired: ApprovalRequestRecord[] = [];
      for (const request of due) {
        const row = this.readApprovalRequest(graphId, request.attemptId);
        if (row !== undefined) expired.push(row);
      }
      return Object.freeze(expired);
    });
  }

  /** Pending (and optionally already-due) request rows of one graph. */
  private approvalRows(
    graphId: string,
    status: ApprovalRequestStatus,
    dueAt?: number,
    runId?: string,
  ): readonly ApprovalRequestRecord[] {
    const rows =
      dueAt === undefined
        ? this.db
          .query(
            `SELECT attempt_id FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND status = ?${runId === undefined ? "" : " AND run_id = ?"}
               ORDER BY requested_at, rowid`,
          )
          .all(...(runId === undefined ? [graphId, status] : [graphId, status, runId]))
        : this.db
          .query(
            `SELECT attempt_id FROM ${GRAPH_STORE_TABLES.approvalRequests}
               WHERE graph_id = ? AND status = ? AND expires_at <= ?${runId === undefined ? "" : " AND run_id = ?"}
               ORDER BY requested_at, rowid`,
          )
          .all(
            ...(runId === undefined
              ? [graphId, status, dueAt]
              : [graphId, status, dueAt, runId]),
          );
    const requests: ApprovalRequestRecord[] = [];
    for (const row of rows) {
      const entry = asStoreRow(row, this.filePath, GRAPH_STORE_TABLES.approvalRequests);
      const attemptId = readStoreText(entry, "attempt_id", this.filePath, GRAPH_STORE_TABLES.approvalRequests);
      const request = this.readApprovalRequest(graphId, attemptId);
      if (request !== undefined) requests.push(request);
    }
    return Object.freeze(requests);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Refuse any use of a closed store with a clear, typed error. */
  private assertOpen(operation: string): string | undefined {
    if (this.closed) throw new GraphStoreClosedError(operation);
    return verifyConnectionFile(this.connection, this.filePath);
  }

  /**
   * Release this store's borrow of the connection. Idempotent.
   *
   * The connection closes when the LAST store over it closes, so a caller may
   * hold one store per graph and one per host capability over one file without
   * any of them pulling the connection out from under another.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    GraphStore.releaseConnection(this.connection, this.connectionKey);
  }
}

/** One borrow of a shared connection: the entry and the registry key. */
export interface BorrowedConnection {
  readonly connection: SharedConnection;
  readonly key: string;
}
