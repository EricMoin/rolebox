import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { GraphStoreClosedError } from "./errors.ts";
import { BudgetTables } from "./budget-tables.ts";
import { LedgerTables } from "./ledger-tables.ts";
import { GRAPH_STORE_FORMAT_VERSION } from "./schema.ts";
import type {
  ApprovalDecideResult,
  ApprovalDecisionWrite,
  ApprovalLedger,
  ApprovalRaiseResult,
  ApprovalRequestRecord,
  BudgetLedger,
  AcceptedEventRecord,
  CommitResult,
  ControlCommandName,
  ControlDecisionRecord,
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
import type { ArtifactObjectRead } from "./artifacts.ts";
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
} from "./records.ts";
import {
  acquireReadOnlyConnection as acquireReadOnlyConnectionImpl,
  acquireReadOnlyConnectionAsync as acquireReadOnlyConnectionAsyncImpl,
  openMemoryStoreConnection,
  openStoreAsync,
  openStoreSync,
  releaseSharedConnection,
  verifyConnectionFile,
  verifyReadOnlyOpen,
} from "./store-connection.ts";
import { ApprovalStore } from "./store-approvals.ts";
import { DefinitionStore } from "./store-definitions.ts";
import { ExecutionBindingStore } from "./store-execution-bindings.ts";
import { HostRecordStore } from "./store-host-records.ts";
import { LedgerSurface } from "./store-ledger-surface.ts";
import { LowLevelAccess } from "./store-low-level.ts";
import { RunControlStore } from "./store-runs.ts";
import { StoreTransactions } from "./store-transactions.ts";
import {
  createApprovalsView,
  createBudgetView,
  createRunsView,
  createTransactionView,
} from "./store-views.ts";
import type {
  BorrowedConnection,
  GraphStoreTransactionObserver,
  GraphStoreTx,
  PendingNotificationEffect,
  Row,
  SharedConnection,
  StoreOperations,
  TerminalExecutionObservation,
  WorkerChannelRecord,
} from "./store-types.ts";

/**
 * The authoritative store of one workspace.
 *
 * Construct it with {@link GraphStore.openFile} (or its async twin, used by the
 * acceptance ledger's own `create`): both run the SAME format gate, so the host
 * records and the acceptance records are always opened as one file.
 *
 * This class is the composition facade: it keeps the public surface and wires
 * the focused store modules (connection/opening, transaction boundary,
 * low-level access, ledger surface, definitions, execution bindings, host
 * records, runs/control and approvals) onto ONE shared connection.
 */
export class GraphStore {
  private readonly connection: SharedConnection;
  /** The registry key of this connection, or `undefined` for a private one. */
  private readonly connectionKey: string | undefined;
  private readonly filePath: string;
  private readonly transactions: StoreTransactions;
  private readonly lowLevel: LowLevelAccess;
  private readonly ledger: LedgerTables;
  private readonly ledgerSurface: LedgerSurface;
  private readonly budgetTables: BudgetTables;
  private readonly definitions: DefinitionStore;
  private readonly executionBindings: ExecutionBindingStore;
  private readonly hostRecords: HostRecordStore;
  private readonly runsControl: RunControlStore;
  private readonly approvalsStore: ApprovalStore;
  private readonly runsView: RunControlLedger;
  private readonly approvalsView: ApprovalLedger;
  private readonly budgetView: BudgetLedger;
  private readonly txView: GraphStoreTx;
  private closed = false;

  private constructor(
    connection: SharedConnection,
    connectionKey: string | undefined,
    filePath: string,
  ) {
    this.connection = connection;
    this.connectionKey = connectionKey;
    const db: DatabaseDriver = connection.db;
    this.filePath = filePath;
    const ops: StoreOperations = {
      assertOpen: (operation: string): void => this.assertOpen(operation),
      verifiedFileStamp: (operation: string): string | undefined =>
        this.verifiedFileStamp(operation),
      joinOrBegin: <R>(work: () => R): R => this.joinOrBegin(work),
      changes: (): number => this.changes(),
      transaction: <R>(fn: (tx: GraphStoreTx) => R, mode?: "immediate"): R =>
        this.transaction(fn, mode),
      lockWrite: (): void => this.transactions.lockWrite(),
    };
    this.transactions = new StoreTransactions(connection, connectionKey, db, filePath, ops);
    this.lowLevel = new LowLevelAccess(db, filePath, ops);
    this.ledger = new LedgerTables(
      db,
      filePath,
      (work) => this.joinOrBegin(work),
      // The run-control fact is read through THIS store: the acceptance rule
      // (a controlled run accepts nothing) is evaluated on the same connection
      // and inside the same transaction as the batch it refuses. It is the
      // CURRENT run's fact: a superseded run's stop refuses nothing in the run
      // that succeeded it.
      (graphId) => this.readRunControl(graphId),
      // Every effect and state row is filed under the graph's current run, and
      // the resolution happens inside the writing transaction.
      (graphId) => this.readRun(graphId)?.runId,
      // The inverse acceptance rule: an attempt a trusted retry SUPERSEDED
      // accepts nothing, checked in the same boundary as the batch.
      (graphId, attemptId) => this.readSupersedingRetry(graphId, attemptId),
      // The attempt-level stopping rule: an attempt a trusted `failure`,
      // `timeout`, `cancel` or `budget-stop` ended accepts nothing either — the
      // run itself continues — and the check lives in the same boundary as the
      // batch it refuses.
      (graphId, attemptId) => this.readStoppingDecision(graphId, attemptId),
      // THE APPROVAL GATE, in the same boundary: an attempt paused on a request
      // that is not `approved` accepts nothing. The read goes through THIS
      // store, so the gate sees the row a control command wrote in the very
      // transaction that is committing the batch.
      (graphId, attemptId) => this.blockingApproval(graphId, attemptId),
    );
    this.ledgerSurface = new LedgerSurface(this.ledger, filePath, ops);
    this.definitions = new DefinitionStore(db, filePath, ops);
    this.executionBindings = new ExecutionBindingStore(db, filePath, ops);
    this.hostRecords = new HostRecordStore(db, filePath, ops);
    this.runsControl = new RunControlStore(db, filePath, ops);
    // THE RUN/CONTROL SURFACE IS ONE OBJECT, bound to this store. It is built
    // before the transaction view because that view hands the SAME object out
    // (see `runs` below), so a caller inside a transaction and a caller holding
    // the store address one interface and one boundary.
    this.runsView = createRunsView(this);
    this.approvalsStore = new ApprovalStore(
      db,
      filePath,
      ops,
      (graphId) => this.readRun(graphId)?.runId,
    );
    // THE APPROVAL SURFACE IS ONE OBJECT TOO, built before the transaction
    // view because that view hands the SAME object out: a caller inside a
    // transaction and a caller holding the store address one interface and one
    // boundary, and the acceptance gate reads the request through the very rows
    // a raising command wrote in the same transaction.
    this.approvalsView = createApprovalsView(this);
    // THE BUDGET SURFACE. The dispatch reservations are ordinary rows of THIS
    // database, written through THIS connection and THIS boundary: the runtime
    // claims one inside the transaction that arms an attempt, so a dispatch
    // that committed without its claim does not exist, and a restart reads the
    // claims a previous process made.
    this.budgetTables = new BudgetTables(
      db,
      filePath,
      (work) => this.joinOrBegin(work),
      (graphId) => this.readRun(graphId)?.runId,
    );
    this.budgetView = createBudgetView(this.budgetTables);
    this.txView = createTransactionView(this, {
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
    return openStoreSync(root, (opened) =>
      new GraphStore(opened.connection, opened.connectionKey, opened.filePath));
  }

  /** Open (or initialize) the store inside `root` — the ASYNC twin. */
  static async openFileAsync(root: string): Promise<GraphStore> {
    return openStoreAsync(root, (opened) =>
      new GraphStore(opened.connection, opened.connectionKey, opened.filePath));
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
    verifyReadOnlyOpen(connection, connectionKey, filePath);
    return new GraphStore(connection, connectionKey, filePath);
  }

  /** Borrow the process's read-only connection for one store file, synchronously. */
  static acquireReadOnlyConnection(filePath: string): BorrowedConnection {
    return acquireReadOnlyConnectionImpl(filePath);
  }

  /** Borrow the process's read-only connection for one store file, asynchronously. */
  static async acquireReadOnlyConnectionAsync(
    filePath: string,
  ): Promise<BorrowedConnection> {
    return acquireReadOnlyConnectionAsyncImpl(filePath);
  }

  /**
   * Open a private in-memory store with the SAME schema (durability: "memory").
   *
   * Never shared: `":memory:"` names a DIFFERENT database per connection, so a
   * caller that wants several capabilities on one process-only store opens one
   * `openMemory()` and injects it (see `OutcomeHost`).
   */
  static openMemory(): GraphStore {
    const opened = openMemoryStoreConnection();
    return new GraphStore(opened.connection, opened.connectionKey, opened.filePath);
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

  // ── Low-level surface ─────────────────────────────────────────────────────

  /** Run one statement. */
  run(sql: string, ...params: unknown[]): void {
    this.lowLevel.run(sql, ...params);
  }

  /** One row, or `undefined`. */
  get(sql: string, ...params: unknown[]): Row | undefined {
    return this.lowLevel.get(sql, ...params);
  }

  /** Every row. */
  all(sql: string, ...params: unknown[]): Row[] {
    return this.lowLevel.all(sql, ...params);
  }

  /** SQLite's own count of rows the last statement changed on THIS connection. */
  changes(): number {
    return this.lowLevel.changes();
  }

  /** How many execution binding rows this store holds. A count, never a listing. */
  countExecutions(): number {
    return this.lowLevel.countExecutions();
  }

  /** The UNSETTLED effects of one `kind`, oldest first. */
  readPendingNotificationEffects(kind: string): readonly PendingNotificationEffect[] {
    return this.lowLevel.readPendingNotificationEffects(kind);
  }

  // ── The ONE transaction boundary ──────────────────────────────────────────

  /** Run `fn` inside ONE transaction and return its result after COMMIT. */
  transaction<R>(fn: (tx: GraphStoreTx) => R, mode?: "immediate"): R {
    return this.transactions.transaction(this.txView, fn, mode);
  }

  /** Read one committed revision on a retained read-only connection. */
  readOnlySnapshot<R>(read: (revision: string) => R): R {
    return this.transactions.readOnlySnapshot(read);
  }

  /** Run `work` inside the OPEN transaction when there is one, or beginning one. */
  joinOrBegin<R>(work: () => R): R {
    return this.transactions.joinOrBegin(work);
  }

  /** Observers share changed graph ids before commit; delivery waits for afterCommit. */
  observeTransactions(observer: GraphStoreTransactionObserver): () => void {
    return this.transactions.observeTransactions(observer);
  }

  /** Compare only on this connection; commits through other connections advance it. */
  externalDataVersion(): number {
    return this.transactions.externalDataVersion();
  }

  // ── Ledger records and accepted results ───────────────────────────────────

  commitAccepted(batch: GraphAcceptanceBatch): CommitResult {
    return this.ledgerSurface.commitAccepted(batch);
  }

  readGraphState(graphId: string): GraphStateRecord | undefined {
    return this.ledgerSurface.readGraphState(graphId);
  }

  readGraphStateOf(graphId: string, runId: string): GraphStateRecord | undefined {
    return this.ledgerSurface.readGraphStateOf(graphId, runId);
  }

  writeGraphState(record: GraphStateRecord): void {
    this.ledgerSurface.writeGraphState(record);
  }

  lookupReceipt(key: SubmissionKey): ReceiptRecord | undefined {
    return this.ledgerSurface.lookupReceipt(key);
  }

  acceptedEvents(graphId: string): readonly AcceptedEventRecord[] {
    return this.ledgerSurface.acceptedEvents(graphId);
  }

  pendingEffects(graphId: string, runId?: string): readonly PendingEffectRecord[] {
    return this.ledgerSurface.pendingEffects(graphId, runId);
  }

  confirmedCancelAttempts(graphId: string, runId?: string): readonly string[] {
    return this.ledgerSurface.confirmedCancelAttempts(graphId, runId);
  }

  writeEffect(record: PendingEffectRecord): void {
    this.ledgerSurface.writeEffect(record);
  }

  markEffectStarted(graphId: string, effectId: string): EffectTransition {
    return this.ledgerSurface.markEffectStarted(graphId, effectId);
  }

  markEffectDone(graphId: string, effectId: string): EffectTransition {
    return this.ledgerSurface.markEffectDone(graphId, effectId);
  }

  markEffectFailed(graphId: string, effectId: string): EffectTransition {
    return this.ledgerSurface.markEffectFailed(graphId, effectId);
  }

  writeAcceptedResult(record: AcceptedResultRecord): void {
    this.ledgerSurface.writeAcceptedResult(record);
  }

  readAcceptedResult(
    graphId: string,
    attemptId: string,
  ): AcceptedResultRecord | undefined {
    return this.ledgerSurface.readAcceptedResult(graphId, attemptId);
  }

  readAcceptedArtifact(
    graphId: string,
    attemptId: string,
    ref: string,
  ): ArtifactObjectRead {
    return this.ledgerSurface.readAcceptedArtifact(graphId, attemptId, ref);
  }

  // ── Graph definition ──────────────────────────────────────────────────────

  writeDefinition(record: GraphDefinitionRecord): DefinitionWriteResult {
    return this.definitions.writeDefinition(record);
  }

  readDefinitionFingerprint(graphId: string): GraphDefinitionFingerprint | undefined {
    return this.definitions.readDefinitionFingerprint(graphId);
  }

  readDefinition(graphId: string): GraphDefinitionRecord | undefined {
    return this.definitions.readDefinition(graphId);
  }

  definitionGraphIds(): readonly string[] {
    return this.definitions.definitionGraphIds();
  }

  // ── Host execution bindings ───────────────────────────────────────────────

  claimExecution(
    effect: StoreEffectKey,
    ownerId: string,
    now: number,
    leaseMs: number,
  ): ExecutionClaim {
    return this.executionBindings.claimExecution(effect, ownerId, now, leaseMs);
  }

  markExecutionCreating(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): boolean {
    return this.executionBindings.markExecutionCreating(effect, ownerId, generation, now);
  }

  confirmExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    execution: ExecutionIdentity,
    now: number,
  ): ExecutionConfirmation {
    return this.executionBindings.confirmExecution(
      effect,
      ownerId,
      generation,
      execution,
      now,
    );
  }

  recordUnprovenFailure(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): void {
    this.executionBindings.recordUnprovenFailure(effect, ownerId, generation, now);
  }

  releaseExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    proof: ExecutionNotCreated,
    now: number,
  ): boolean {
    return this.executionBindings.releaseExecution(effect, ownerId, generation, proof, now);
  }

  readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined {
    return this.executionBindings.readExecution(effect);
  }

  readWorkerExecutions(): readonly ExecutionBindingRecord[] {
    return this.executionBindings.readWorkerExecutions();
  }

  // ── Host records: credentials, observations, channels, origins ────────────

  rememberCredential(
    identity: CredentialRecordIdentity,
    retention: CredentialRetention,
    credential: string | null,
    now: number,
  ): void {
    this.hostRecords.rememberCredential(identity, retention, credential, now);
  }

  readCredentialRetention(
    identity: CredentialRecordIdentity,
  ): CredentialRetention | undefined {
    return this.hostRecords.readCredentialRetention(identity);
  }

  forgetCredential(identity: CredentialRecordIdentity): void {
    this.hostRecords.forgetCredential(identity);
  }

  retainedCredentials(): readonly RetainedCredential[] {
    return this.hostRecords.retainedCredentials();
  }

  rememberExecutionObservation(
    executionId: string,
    observation: TerminalExecutionObservation,
  ): void {
    this.hostRecords.rememberExecutionObservation(executionId, observation);
  }

  readExecutionObservation(executionId: string): TerminalExecutionObservation | undefined {
    return this.hostRecords.readExecutionObservation(executionId);
  }

  rememberWorkerChannel(record: WorkerChannelRecord): void {
    this.hostRecords.rememberWorkerChannel(record);
  }

  workerChannels(): readonly WorkerChannelRecord[] {
    return this.hostRecords.workerChannels();
  }

  forgetWorkerChannels(sessionId: string): void {
    this.hostRecords.forgetWorkerChannels(sessionId);
  }

  recordInvocationOrigin(
    graphId: string,
    origin: InvocationOriginRecord,
    now: number,
  ): boolean {
    return this.hostRecords.recordInvocationOrigin(graphId, origin, now);
  }

  readInvocationOrigin(graphId: string): InvocationOriginRecord | undefined {
    return this.hostRecords.readInvocationOrigin(graphId);
  }

  invocationOriginGraphIds(): readonly string[] {
    return this.hostRecords.invocationOriginGraphIds();
  }

  // ── Run identity and trusted control ───────────────────────────────────────

  get runs(): RunControlLedger {
    this.assertOpen("runs");
    return this.runsView;
  }

  get approvals(): ApprovalLedger {
    this.assertOpen("approvals");
    return this.approvalsView;
  }

  get budget(): BudgetLedger {
    this.assertOpen("budget");
    return this.budgetView;
  }

  mintRun(record: RunIdentityRecord): StoredRunIdentity {
    return this.runsControl.mintRun(record);
  }

  mintNextRun(
    record: RunIdentityRecord,
    afterRunId: string,
  ): StoredRunIdentity | undefined {
    return this.runsControl.mintNextRun(record, afterRunId);
  }

  readRun(graphId: string): StoredRunIdentity | undefined {
    return this.runsControl.readRun(graphId);
  }

  readRunOf(graphId: string, runId: string): StoredRunIdentity | undefined {
    return this.runsControl.readRunOf(graphId, runId);
  }

  runsOf(graphId: string): readonly StoredRunIdentity[] {
    return this.runsControl.runsOf(graphId);
  }

  readRunControl(graphId: string): RunControlRecord | undefined {
    return this.runsControl.readRunControl(graphId);
  }

  readRunControlOf(graphId: string, runId: string): RunControlRecord | undefined {
    return this.runsControl.readRunControlOf(graphId, runId);
  }

  readSupersedingRetry(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    return this.runsControl.readSupersedingRetry(graphId, attemptId);
  }

  readStoppingDecision(
    graphId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    return this.runsControl.readStoppingDecision(graphId, attemptId);
  }

  readControlDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
  ): ControlDecisionRecord | undefined {
    return this.runsControl.readControlDecision(graphId, runId, nodeId, attemptId);
  }

  readControlCommandDecision(
    graphId: string,
    runId: string,
    nodeId: string,
    attemptId: string,
    command: ControlCommandName,
  ): ControlDecisionRecord | undefined {
    return this.runsControl.readControlCommandDecision(
      graphId,
      runId,
      nodeId,
      attemptId,
      command,
    );
  }

  controlDecisions(graphId: string, runId?: string): readonly ControlDecisionRecord[] {
    return this.runsControl.controlDecisions(graphId, runId);
  }

  writeControlDecision(write: RunControlWrite): RunControlWriteResult {
    return this.runsControl.writeControlDecision(write);
  }

  lockControlWrite(graphId: string): void {
    this.runsControl.lockControlWrite(graphId);
  }

  claimRunControl(control: RunControlRecord): RunControlRecord | undefined {
    return this.runsControl.claimRunControl(control);
  }

  // ── Terminal-run re-execution ──────────────────────────────────────────────

  readReexecution(graphId: string, runId: string): RunReexecutionRecord | undefined {
    return this.runsControl.readReexecution(graphId, runId);
  }

  recordReexecution(record: RunReexecutionRecord): RunReexecutionWriteResult {
    return this.runsControl.recordReexecution(record);
  }

  markReexecutionExecuted(
    graphId: string,
    runId: string,
    successorRunId: string,
    successorStartedAt: number,
  ): boolean {
    return this.runsControl.markReexecutionExecuted(
      graphId,
      runId,
      successorRunId,
      successorStartedAt,
    );
  }

  // ── Trusted approval ───────────────────────────────────────────────────────

  readApprovalRequest(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
    return this.approvalsStore.readApprovalRequest(graphId, attemptId);
  }

  approvalRequestsOf(graphId: string, runId?: string): readonly ApprovalRequestRecord[] {
    return this.approvalsStore.approvalRequestsOf(graphId, runId);
  }

  blockingApproval(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
    return this.approvalsStore.blockingApproval(graphId, attemptId);
  }

  raiseApprovalRequest(record: ApprovalRequestRecord): ApprovalRaiseResult {
    return this.approvalsStore.raiseApprovalRequest(record);
  }

  decideApprovalRequest(write: ApprovalDecisionWrite): ApprovalDecideResult {
    return this.approvalsStore.decideApprovalRequest(write);
  }

  expireDueApprovals(
    graphId: string,
    at: number,
    reason: string,
  ): readonly ApprovalRequestRecord[] {
    return this.approvalsStore.expireDueApprovals(graphId, at, reason);
  }

  expireRunApprovals(
    graphId: string,
    runId: string,
    at: number,
    reason: string,
  ): readonly ApprovalRequestRecord[] {
    return this.approvalsStore.expireRunApprovals(graphId, runId, at, reason);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Refuse any use of a closed store with a clear, typed error. */
  private assertOpen(operation: string): void {
    if (this.closed) throw new GraphStoreClosedError(operation);
    verifyConnectionFile(this.connection, this.filePath);
  }

  /** Assert open and return the verified file-content stamp for snapshot checks. */
  private verifiedFileStamp(operation: string): string | undefined {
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
    releaseSharedConnection(this.connection, this.connectionKey);
  }
}
