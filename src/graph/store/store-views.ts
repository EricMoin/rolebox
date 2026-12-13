import type {
  AcceptedEventRecord,
  ApprovalDecideResult,
  ApprovalDecisionWrite,
  ApprovalLedger,
  ApprovalRaiseResult,
  ApprovalRequestRecord,
  BudgetLedger,
  BudgetNodeUsage,
  BudgetReleaseInput,
  BudgetReleaseResult,
  BudgetReservationRecord,
  BudgetReserveInput,
  BudgetReserveResult,
  BudgetUsageInput,
  BudgetUsageResult,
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
  GraphDefinitionRecord,
  InvocationOriginRecord,
  RetainedCredential,
  StoreEffectKey,
} from "./records.ts";
import type {
  GraphStoreTx,
  TerminalExecutionObservation,
  WorkerChannelRecord,
} from "./store-types.ts";

/**
 * The facade surface the transaction view delegates to.
 *
 * The view keeps calling the store's public methods on EVERY invocation (not a
 * captured snapshot of bound functions), so prototype/instance instrumentation
 * — `vi.spyOn(store, "readDefinition")` or an attempt-scoped-stop prototype
 * window — observes the call exactly as it did before the view was extracted.
 */
export interface LedgerViewFacade {
  commitAccepted(batch: GraphAcceptanceBatch): CommitResult;
  readGraphState(graphId: string): GraphStateRecord | undefined;
  writeGraphState(record: GraphStateRecord): void;
  writeEffect(record: PendingEffectRecord): void;
  lookupReceipt(key: SubmissionKey): ReceiptRecord | undefined;
  acceptedEvents(graphId: string): readonly AcceptedEventRecord[];
  pendingEffects(graphId: string, runId?: string): readonly PendingEffectRecord[];
  confirmedCancelAttempts(graphId: string, runId?: string): readonly string[];
  markEffectStarted(graphId: string, effectId: string): EffectTransition;
  markEffectDone(graphId: string, effectId: string): EffectTransition;
  markEffectFailed(graphId: string, effectId: string): EffectTransition;
  readDefinition(graphId: string): GraphDefinitionRecord | undefined;
  writeDefinition(record: GraphDefinitionRecord): DefinitionWriteResult;
  readAcceptedResult(graphId: string, attemptId: string): AcceptedResultRecord | undefined;
  writeAcceptedResult(record: AcceptedResultRecord): void;
  claimExecution(
    effect: StoreEffectKey,
    ownerId: string,
    now: number,
    leaseMs: number,
  ): ExecutionClaim;
  markExecutionCreating(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): boolean;
  confirmExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    execution: ExecutionIdentity,
    now: number,
  ): ExecutionConfirmation;
  releaseExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    proof: ExecutionNotCreated,
    now: number,
  ): boolean;
  recordUnprovenFailure(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): void;
  readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined;
  rememberCredential(
    identity: CredentialRecordIdentity,
    retention: CredentialRetention,
    credential: string | null,
    now: number,
  ): void;
  readCredentialRetention(identity: CredentialRecordIdentity): CredentialRetention | undefined;
  forgetCredential(identity: CredentialRecordIdentity): void;
  retainedCredentials(): readonly RetainedCredential[];
  recordInvocationOrigin(
    graphId: string,
    origin: InvocationOriginRecord,
    now: number,
  ): boolean;
  readInvocationOrigin(graphId: string): InvocationOriginRecord | undefined;
  invocationOriginGraphIds(): readonly string[];
  definitionGraphIds(): readonly string[];
  rememberExecutionObservation(
    executionId: string,
    observation: TerminalExecutionObservation,
  ): void;
  readExecutionObservation(executionId: string): TerminalExecutionObservation | undefined;
  rememberWorkerChannel(record: WorkerChannelRecord): void;
  workerChannels(): readonly WorkerChannelRecord[];
  forgetWorkerChannels(sessionId: string): void;
}

/**
 * THE RUN/CONTROL SURFACE, bound to the store facade.
 *
 * Every method delegates on each call so a caller inside a transaction and a
 * caller holding the store address one boundary, and instrumentation on the
 * facade's public methods stays observable through the view.
 */
export function createRunsView(facade: RunControlLedger): RunControlLedger {
  return Object.freeze({
    readRun: (graphId: string): StoredRunIdentity | undefined => facade.readRun(graphId),
    mintRun: (record: RunIdentityRecord): StoredRunIdentity => facade.mintRun(record),
    readRunOf: (graphId: string, runId: string): StoredRunIdentity | undefined =>
      facade.readRunOf(graphId, runId),
    runsOf: (graphId: string): readonly StoredRunIdentity[] => facade.runsOf(graphId),
    mintNextRun: (
      record: RunIdentityRecord,
      afterRunId: string,
    ): StoredRunIdentity | undefined => facade.mintNextRun(record, afterRunId),
    readRunControl: (graphId: string): RunControlRecord | undefined =>
      facade.readRunControl(graphId),
    readRunControlOf: (graphId: string, runId: string): RunControlRecord | undefined =>
      facade.readRunControlOf(graphId, runId),
    readReexecution: (graphId: string, runId: string): RunReexecutionRecord | undefined =>
      facade.readReexecution(graphId, runId),
    recordReexecution: (record: RunReexecutionRecord): RunReexecutionWriteResult =>
      facade.recordReexecution(record),
    markReexecutionExecuted: (
      graphId: string,
      runId: string,
      successorRunId: string,
      successorStartedAt: number,
    ): boolean =>
      facade.markReexecutionExecuted(graphId, runId, successorRunId, successorStartedAt),
    readControlDecision: (
      graphId: string,
      runId: string,
      nodeId: string,
      attemptId: string,
    ): ControlDecisionRecord | undefined =>
      facade.readControlDecision(graphId, runId, nodeId, attemptId),
    readControlCommandDecision: (
      graphId: string,
      runId: string,
      nodeId: string,
      attemptId: string,
      command: ControlCommandName,
    ): ControlDecisionRecord | undefined =>
      facade.readControlCommandDecision(graphId, runId, nodeId, attemptId, command),
    readStoppingDecision: (
      graphId: string,
      attemptId: string,
    ): ControlDecisionRecord | undefined =>
      facade.readStoppingDecision(graphId, attemptId),
    controlDecisions: (
      graphId: string,
      runId?: string,
    ): readonly ControlDecisionRecord[] => facade.controlDecisions(graphId, runId),
    writeControlDecision: (write: RunControlWrite): RunControlWriteResult =>
      facade.writeControlDecision(write),
    claimRunControl: (control: RunControlRecord): RunControlRecord | undefined =>
      facade.claimRunControl(control),
    lockControlWrite: (graphId: string): void => facade.lockControlWrite(graphId),
  });
}

/**
 * THE APPROVAL SURFACE, bound to the store facade with the same per-call
 * delegation as {@link createRunsView}.
 */
export function createApprovalsView(facade: ApprovalLedger): ApprovalLedger {
  return Object.freeze({
    readApprovalRequest: (graphId: string, attemptId: string): ApprovalRequestRecord | undefined =>
      facade.readApprovalRequest(graphId, attemptId),
    approvalRequestsOf: (graphId: string, runId?: string): readonly ApprovalRequestRecord[] =>
      facade.approvalRequestsOf(graphId, runId),
    blockingApproval: (graphId: string, attemptId: string): ApprovalRequestRecord | undefined =>
      facade.blockingApproval(graphId, attemptId),
    raiseApprovalRequest: (record: ApprovalRequestRecord): ApprovalRaiseResult =>
      facade.raiseApprovalRequest(record),
    decideApprovalRequest: (write: ApprovalDecisionWrite): ApprovalDecideResult =>
      facade.decideApprovalRequest(write),
    expireDueApprovals: (
      graphId: string,
      at: number,
      reason: string,
    ): readonly ApprovalRequestRecord[] =>
      facade.expireDueApprovals(graphId, at, reason),
    expireRunApprovals: (
      graphId: string,
      runId: string,
      at: number,
      reason: string,
    ): readonly ApprovalRequestRecord[] =>
      facade.expireRunApprovals(graphId, runId, at, reason),
  });
}

/**
 * THE BUDGET SURFACE. The dispatch reservations are ordinary rows of the same
 * database, written through the same connection and transaction boundary; the
 * view delegates to the budget tables on every call.
 */
export function createBudgetView(tables: BudgetLedger): BudgetLedger {
  return Object.freeze({
    reserveDispatch: (input: BudgetReserveInput): BudgetReserveResult =>
      tables.reserveDispatch(input),
    reconcileUsage: (input: BudgetUsageInput): BudgetUsageResult =>
      tables.reconcileUsage(input),
    releaseReservation: (input: BudgetReleaseInput): BudgetReleaseResult =>
      tables.releaseReservation(input),
    readReservation: (
      graphId: string,
      attemptId: string,
      runId?: string,
    ): BudgetReservationRecord | undefined =>
      tables.readReservation(graphId, attemptId, runId),
    reservationsOf: (
      graphId: string,
      runId?: string,
    ): readonly BudgetReservationRecord[] =>
      tables.reservationsOf(graphId, runId),
    budgetUsageOf: (graphId: string, runId?: string): readonly BudgetNodeUsage[] =>
      tables.budgetUsageOf(graphId, runId),
  });
}

/**
 * THE TRANSACTION VIEW: the ledger/host methods plus the SAME shared run,
 * approval and budget surfaces the store getters expose, so a caller inside a
 * transaction and a caller holding the store address one interface and one
 * boundary.
 */
export function createTransactionView(
  facade: LedgerViewFacade,
  shared: {
    readonly runs: RunControlLedger;
    readonly approvals: ApprovalLedger;
    readonly budget: BudgetLedger;
  },
): GraphStoreTx {
  return Object.freeze({
    commitAccepted: (batch: GraphAcceptanceBatch): CommitResult =>
      facade.commitAccepted(batch),
    readGraphState: (graphId: string): GraphStateRecord | undefined =>
      facade.readGraphState(graphId),
    writeGraphState: (record: GraphStateRecord): void =>
      facade.writeGraphState(record),
    writeEffect: (record: PendingEffectRecord): void =>
      facade.writeEffect(record),
    lookupReceipt: (key: SubmissionKey): ReceiptRecord | undefined =>
      facade.lookupReceipt(key),
    acceptedEvents: (graphId: string): readonly AcceptedEventRecord[] =>
      facade.acceptedEvents(graphId),
    pendingEffects: (
      graphId: string,
      runId?: string,
    ): readonly PendingEffectRecord[] => facade.pendingEffects(graphId, runId),
    confirmedCancelAttempts: (
      graphId: string,
      runId?: string,
    ): readonly string[] => facade.confirmedCancelAttempts(graphId, runId),
    markEffectStarted: (graphId: string, effectId: string): EffectTransition =>
      facade.markEffectStarted(graphId, effectId),
    markEffectDone: (graphId: string, effectId: string): EffectTransition =>
      facade.markEffectDone(graphId, effectId),
    markEffectFailed: (graphId: string, effectId: string): EffectTransition =>
      facade.markEffectFailed(graphId, effectId),
    readDefinition: (graphId: string): GraphDefinitionRecord | undefined =>
      facade.readDefinition(graphId),
    writeDefinition: (record: GraphDefinitionRecord): DefinitionWriteResult =>
      facade.writeDefinition(record),
    readAcceptedResult: (
      graphId: string,
      attemptId: string,
    ): AcceptedResultRecord | undefined =>
      facade.readAcceptedResult(graphId, attemptId),
    writeAcceptedResult: (record: AcceptedResultRecord): void =>
      facade.writeAcceptedResult(record),
    claimExecution: (
      effect: StoreEffectKey,
      ownerId: string,
      now: number,
      leaseMs: number,
    ): ExecutionClaim => facade.claimExecution(effect, ownerId, now, leaseMs),
    markExecutionCreating: (
      effect: StoreEffectKey,
      ownerId: string,
      generation: number,
      now: number,
    ): boolean => facade.markExecutionCreating(effect, ownerId, generation, now),
    confirmExecution: (
      effect: StoreEffectKey,
      ownerId: string,
      generation: number,
      execution: ExecutionIdentity,
      now: number,
    ): ExecutionConfirmation =>
      facade.confirmExecution(effect, ownerId, generation, execution, now),
    releaseExecution: (
      effect: StoreEffectKey,
      ownerId: string,
      generation: number,
      proof: ExecutionNotCreated,
      now: number,
    ): boolean => facade.releaseExecution(effect, ownerId, generation, proof, now),
    recordUnprovenFailure: (
      effect: StoreEffectKey,
      ownerId: string,
      generation: number,
      now: number,
    ): void => facade.recordUnprovenFailure(effect, ownerId, generation, now),
    readExecution: (effect: StoreEffectKey): ExecutionBindingRecord | undefined =>
      facade.readExecution(effect),
    rememberCredential: (
      identity: CredentialRecordIdentity,
      retention: CredentialRetention,
      credential: string | null,
      now: number,
    ): void => facade.rememberCredential(identity, retention, credential, now),
    readCredentialRetention: (
      identity: CredentialRecordIdentity,
    ): CredentialRetention | undefined => facade.readCredentialRetention(identity),
    forgetCredential: (identity: CredentialRecordIdentity): void =>
      facade.forgetCredential(identity),
    retainedCredentials: (): readonly RetainedCredential[] =>
      facade.retainedCredentials(),
    recordInvocationOrigin: (
      graphId: string,
      origin: InvocationOriginRecord,
      now: number,
    ): boolean => facade.recordInvocationOrigin(graphId, origin, now),
    readInvocationOrigin: (
      graphId: string,
    ): InvocationOriginRecord | undefined => facade.readInvocationOrigin(graphId),
    invocationOriginGraphIds: (): readonly string[] =>
      facade.invocationOriginGraphIds(),
    definitionGraphIds: (): readonly string[] =>
      facade.definitionGraphIds(),
    rememberExecutionObservation: (
      executionId: string,
      observation: TerminalExecutionObservation,
    ) => facade.rememberExecutionObservation(executionId, observation),
    readExecutionObservation: (executionId: string) =>
      facade.readExecutionObservation(executionId),
    rememberWorkerChannel: (record: WorkerChannelRecord) =>
      facade.rememberWorkerChannel(record),
    workerChannels: () => facade.workerChannels(),
    forgetWorkerChannels: (sessionId: string) => facade.forgetWorkerChannels(sessionId),
    runs: shared.runs,
    approvals: shared.approvals,
    budget: shared.budget,
  });
}
