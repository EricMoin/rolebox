/**
 * Tests for the extracted runtime settlement helpers: precondition ordering,
 * failure-to-refusal mapping, verdict classification and accepted-result
 * assembly.
 */
import { describe, expect, it, vi } from "vitest";
import {
  acceptedSubmissionResult,
  classifySubmissionVerdict,
  justAcceptedResultOf,
  resolveSettlementPreconditions,
  settlementFailureRefusals,
} from "../../../src/graph/outcome/runtime-settlement.ts";
import {
  ControlStoppedError,
  DispatchBudgetExhaustedError,
} from "../../../src/graph/outcome/runtime-internals.ts";
import {
  OutcomeAdvanceRefusedError,
  OutcomeStateError,
  CURRENT_OUTCOME_STATE_BODY,
} from "../../../src/graph/outcome/graph-state.ts";
import {
  approvalBlockRefusal,
  controlStopRefusal,
  stateRefusal,
} from "../../../src/graph/outcome/runtime-refusals.ts";
import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import type {
  AcceptanceDecision,
  AcceptedDecision,
  SubmissionValidation,
} from "../../../src/graph/outcome/acceptance.ts";
import type { OutcomeGraphState, OutcomeAdvance } from "../../../src/graph/outcome/graph-state.ts";
import type { OutcomeReading } from "../../../src/graph/outcome/runtime-readings.ts";
import type {
  PreflightReading,
  StateRecordReading,
} from "../../../src/graph/outcome/runtime-settlement.ts";
import type { OutcomeDispatchIntent } from "../../../src/graph/outcome/graph-state.ts";
import type {
  AcceptanceLedger,
  ApprovalRequestRecord,
  CommitResult,
  ControlDecisionRecord,
  GraphStateRecord,
  ReceiptRecord,
  RunControlRecord,
} from "../../../src/graph/ledger/types.ts";
import type { OutcomeRuntimeRefusal } from "../../../src/graph/outcome/refusal.ts";
import type { OutcomeResumeResult } from "../../../src/graph/outcome/runtime-contract.ts";
import type { ProgressReport } from "../../../src/graph/outcome/progress.ts";
import type { HostIdentityReading } from "../../../src/graph/outcome/host-identity.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/dispatch-effects.ts";

const PLAN = buildDeclaredOutcomeGraph({
  declaration: {
    version: 3,
    name: "settlement-test",
    nodes: [{ id: "node", agent: "agent", prompt: "prompt", outcomes: [{ id: "done" }] }],
    edges: [],
  },
}).plan;

const CREDENTIAL = "attempt-credential";
const GRAPH_ID = PLAN.graphId;
const REVISION = PLAN.planRevision;

function graphState(overrides: Record<string, unknown> = {}): OutcomeGraphState {
  return {
    bodyVersion: CURRENT_OUTCOME_STATE_BODY,
    graphId: GRAPH_ID,
    planRevision: REVISION,
    phase: "executing",
    nodes: [{
      nodeId: "node",
      status: "dispatched",
      attemptId: "node#1",
      attemptSeq: 1,
      attemptCredentialDigest: attemptCredentialDigest(CREDENTIAL),
      dispatchedAt: 1,
      arrivals: [],
    }],
    loopTraversals: {},
    attemptSeq: 1,
    loopProgress: {},
    ...overrides,
  } as unknown as OutcomeGraphState;
}

function recordOf(state: OutcomeGraphState): GraphStateRecord {
  return {
    graphId: state.graphId,
    planRevision: state.planRevision,
    body: state,
    updatedAt: 10,
  } as GraphStateRecord;
}

function decision(
  kind: "accepted" | "rejected",
  overrides: Record<string, unknown> = {},
): AcceptanceDecision {
  return {
    kind,
    identity: { graphId: GRAPH_ID, attemptId: "node#1", submissionId: "submission:x" },
    planRevision: REVISION,
    proposalDigest: "digest",
    nodeId: "node",
    outcomeId: "done",
    requirements: [],
    ...overrides,
  } as AcceptanceDecision;
}

function receipt(decision: "accepted" | "rejected"): ReceiptRecord {
  return {
    graphId: GRAPH_ID,
    attemptId: "node#1",
    submissionId: "submission:x",
    planRevision: REVISION,
    proposalDigest: "digest",
    decision,
    committedAt: 1,
  };
}

function runControl(overrides: Record<string, unknown> = {}): RunControlRecord {
  return {
    graphId: GRAPH_ID,
    runId: "run-1",
    command: "cancel",
    reason: "user cancelled",
    decidedAt: 50,
    decidedBy: { sessionId: "operator" },
    ...overrides,
  } as RunControlRecord;
}

function stoppingDecision(command = "failure"): ControlDecisionRecord {
  return {
    graphId: GRAPH_ID,
    runId: "run-1",
    nodeId: "node",
    attemptId: "node#1",
    command,
    reason: "stopped",
    decidedAt: 40,
    decidedBy: { sessionId: "operator" },
  } as ControlDecisionRecord;
}

describe("justAcceptedResultOf", () => {
  it("returns a frozen facts record for an accepted validation only", () => {
    const payload = { kind: "value" as const, value: { answer: 42 } };
    const artifacts = [{ ref: "a", digest: "d", mediaType: "text/plain", size: 1 }] as never;
    const accepted = decision("accepted") as AcceptedDecision;
    const validation = {
      kind: "validated",
      decision: accepted,
      retained: { payload, artifacts },
    } as unknown as SubmissionValidation;
    const result = justAcceptedResultOf(validation);
    expect(result).toEqual({
      attemptId: "node#1",
      facts: {
        outcomeId: "done",
        payload,
        artifacts,
      },
    });
    expect(Object.keys(result!)).toEqual(["attemptId", "facts"]);
    expect(Object.keys(result!.facts)).toEqual(["outcomeId", "payload", "artifacts"]);
    expect(Object.isFrozen(result!.facts)).toBe(true);
    expect(result!.facts.payload).toBe(payload);
    expect(result!.facts.artifacts).toBe(artifacts);
    expect(justAcceptedResultOf({
      kind: "validated",
      decision: decision("rejected"),
    } as unknown as SubmissionValidation)).toBeUndefined();
    expect(justAcceptedResultOf({ kind: "malformed" } as unknown as SubmissionValidation))
      .toBeUndefined();
  });
});

function ledgerFixture(options: {
  runControls?: Array<RunControlRecord | undefined>;
  decisions?: ControlDecisionRecord[];
  approval?: ApprovalRequestRecord;
  withRuns?: boolean;
  withApprovals?: boolean;
} = {}) {
  const controls = [...(options.runControls ?? [])];
  const readRunControl = vi.fn(() => controls.shift());
  const controlDecisions = vi.fn(() => options.decisions ?? []);
  const blockingApproval = vi.fn(() => options.approval);
  const runs = { readRunControl, controlDecisions };
  const approvals = { blockingApproval };
  const ledger = {
    ...(options.withRuns === false ? {} : { runs }),
    ...(options.withApprovals === false ? {} : { approvals }),
  } as unknown as AcceptanceLedger;
  return { ledger, readRunControl, controlDecisions, blockingApproval };
}

function preconditionsFixture(options: {
  preflight?: PreflightReading;
  ledger?: ReturnType<typeof ledgerFixture>;
  state?: OutcomeGraphState;
  record?: GraphStateRecord | undefined;
  readStateRecord?: () => StateRecordReading;
  readPlanState?: (record: GraphStateRecord) => OutcomeReading<OutcomeGraphState>;
  proposal?: unknown;
  source?: "submission" | "natural-completion" | "host-derived";
  expectedAttemptId?: string;
  now?: number;
  invocation?: HostIdentityReading;
} = {}) {
  const order: string[] = [];
  const ledger = options.ledger ?? ledgerFixture();
  const hostIdentity: HostIdentityReading = { kind: "none" };
  const preflight: PreflightReading = options.preflight ?? {
    at: 1234,
    hostIdentity,
    dispatchIdentity: undefined,
  };
  const state = options.state ?? graphState();
  const record = "record" in options ? options.record : recordOf(state);
  const runPreflight = vi.fn((...args: [number | undefined, HostIdentityReading | undefined]): PreflightReading => {
    order.push("runPreflight");
    expect(args).toEqual([options.now, options.invocation]);
    return preflight;
  });
  const readStateRecord = vi.fn((): StateRecordReading => {
    order.push("readStateRecord");
    if (options.readStateRecord !== undefined) return options.readStateRecord();
    return { record };
  });
  const readPlanState = vi.fn((received: GraphStateRecord): OutcomeReading<OutcomeGraphState> => {
    order.push("readPlanState");
    if (options.readPlanState !== undefined) return options.readPlanState(received);
    return { kind: "ok", value: state } as OutcomeReading<OutcomeGraphState>;
  });
  return {
    order,
    ledger: ledger.ledger,
    mocks: ledger,
    runPreflight,
    readStateRecord,
    readPlanState,
    state,
    record,
    input: {
      graphId: GRAPH_ID,
      plan: PLAN,
      planRevision: REVISION,
      ledger: ledger.ledger,
      now: options.now,
      invocation: options.invocation,
      proposal: options.proposal ?? { nodeId: "node", outcomeId: "done", credential: CREDENTIAL },
      source: options.source ?? "submission" as const,
      ...(options.expectedAttemptId === undefined ? {} : { expectedAttemptId: options.expectedAttemptId }),
      runPreflight,
      readStateRecord,
      readPlanState,
    },
  };
}

describe("resolveSettlementPreconditions", () => {
  it("runs preflight then state/identity checks and returns the resolved identity", () => {
    const invocation: HostIdentityReading = { kind: "none" };
    const fixture = preconditionsFixture({ now: 42, invocation });
    const result = resolveSettlementPreconditions(fixture.input);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.at).toBe(1234);
    expect(result.hostIdentity).toEqual({ kind: "none" });
    expect(result.state).toBe(fixture.state);
    expect(result.identity).toMatchObject({ graphId: GRAPH_ID, attemptId: "node#1" });
    expect(result.identity.submissionId.startsWith("submission:")).toBe(true);
    expect(fixture.runPreflight).toHaveBeenCalledTimes(1);
    expect(fixture.readStateRecord).toHaveBeenCalledTimes(1);
    expect(fixture.readPlanState).toHaveBeenCalledWith(fixture.record);
    expect(fixture.mocks.readRunControl).toHaveBeenCalledWith(GRAPH_ID);
    expect(fixture.mocks.controlDecisions).toHaveBeenCalledWith(GRAPH_ID);
    expect(fixture.mocks.blockingApproval).toHaveBeenCalledWith(GRAPH_ID, "node#1");
  });

  it.each([
    ["submission", "submission:"],
    ["natural-completion", "natural-completion:"],
    ["host-derived", "host-derived:"],
  ] as const)("labels the submission key for %s", (source, prefix) => {
    const fixture = preconditionsFixture({ source, expectedAttemptId: "node#1" });
    const result = resolveSettlementPreconditions(fixture.input);
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.identity.submissionId.startsWith(prefix)).toBe(true);
  });

  it("works over a substrate with no run or approval surface", () => {
    const fixture = preconditionsFixture({
      ledger: ledgerFixture({ withRuns: false, withApprovals: false }),
    });
    const result = resolveSettlementPreconditions(fixture.input);
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.at).toBe(1234);
    expect(result.hostIdentity).toEqual({ kind: "none" });
    expect(result.state).toBe(fixture.state);
    expect(result.identity).toMatchObject({ graphId: GRAPH_ID, attemptId: "node#1" });
    expect(fixture.mocks.blockingApproval).not.toHaveBeenCalled();
  });

  it("returns the preflight refusal without touching the ledger or state", () => {
    const refusal: OutcomeRuntimeRefusal = { code: "invalid-timestamp", message: "bad" };
    const fixture = preconditionsFixture({ preflight: { refusal } });
    const result = resolveSettlementPreconditions(fixture.input);
    expect(result).toEqual({ kind: "refusal", refusal });
    expect(result.kind === "refusal" && result.refusal).toBe(refusal);
    expect(fixture.order).toEqual(["runPreflight"]);
    expect(fixture.mocks.readRunControl).not.toHaveBeenCalled();
  });

  it("refuses a run-wide control stop before reading state", () => {
    const control = runControl();
    const fixture = preconditionsFixture({
      ledger: ledgerFixture({ runControls: [control] }),
    });
    const result = resolveSettlementPreconditions(fixture.input);
    expect(result).toEqual({ kind: "refusal", refusal: controlStopRefusal(GRAPH_ID, control) });
    expect(fixture.runPreflight).toHaveBeenCalled();
    expect(fixture.readStateRecord).not.toHaveBeenCalled();
    expect(fixture.mocks.controlDecisions).not.toHaveBeenCalled();
  });

  it("returns state-refusal and not-started refusals with their exact shapes", () => {
    const refusal: OutcomeRuntimeRefusal = { code: "unreadable-state", message: "state bad" };
    const stateRefusalFixture = preconditionsFixture({
      readStateRecord: () => ({ refusal }),
    });
    const first = resolveSettlementPreconditions(stateRefusalFixture.input);
    expect(first).toEqual({ kind: "refusal", refusal });
    expect(first.kind === "refusal" && first.refusal).toBe(refusal);
    expect(stateRefusalFixture.readPlanState).not.toHaveBeenCalled();
    expect(stateRefusalFixture.mocks.controlDecisions).not.toHaveBeenCalled();

    const notStarted = preconditionsFixture({ record: undefined });
    const second = resolveSettlementPreconditions(notStarted.input);
    expect(second).toEqual({
      kind: "refusal",
      refusal: {
        code: "graph-not-started",
        path: "$.graphId",
        message:
          'outcome-runtime: graph "settlement-test" has written no state snapshot, so it has ' +
          "no attempt for this submission to belong to — call start() first",
      },
    });
    expect(notStarted.readPlanState).not.toHaveBeenCalled();
  });

  it("returns a plan-state refusal by reference before identity resolution", () => {
    const refusal: OutcomeRuntimeRefusal = { code: "plan-revision-mismatch", message: "old" };
    const fixture = preconditionsFixture({
      readPlanState: () => ({ kind: "refused", refusal }),
    });
    const result = resolveSettlementPreconditions(fixture.input);
    expect(result).toEqual({ kind: "refusal", refusal });
    expect(result.kind === "refusal" && result.refusal).toBe(refusal);
    expect(fixture.readPlanState).toHaveBeenCalledWith(fixture.record);
    expect(fixture.mocks.controlDecisions).not.toHaveBeenCalled();
    expect(fixture.mocks.blockingApproval).not.toHaveBeenCalled();
  });

  it("returns identity refusals before stopping/approval checks", () => {
    const unknownNode = preconditionsFixture({
      proposal: { nodeId: "ghost", outcomeId: "done", credential: CREDENTIAL },
    });
    const first = resolveSettlementPreconditions(unknownNode.input);
    expect(first).toEqual({
      kind: "refusal",
      refusal: expect.objectContaining({ code: "unknown-node", path: "$.nodeId" }),
    });
    expect(unknownNode.mocks.controlDecisions).not.toHaveBeenCalled();

    const mismatchedAttempt = preconditionsFixture({ expectedAttemptId: "node#2" });
    const second = resolveSettlementPreconditions(mismatchedAttempt.input);
    expect(second).toEqual({
      kind: "refusal",
      refusal: expect.objectContaining({ code: "attempt-mismatch", path: "$.attemptId" }),
    });
    expect(mismatchedAttempt.mocks.blockingApproval).not.toHaveBeenCalled();
  });

  it("classifies a stopping decision against a control fact re-read after it", () => {
    const attemptOnly = preconditionsFixture({
      ledger: ledgerFixture({
        runControls: [undefined, undefined],
        decisions: [stoppingDecision("failure")],
      }),
    });
    const first = resolveSettlementPreconditions(attemptOnly.input);
    expect(first.kind).toBe("refusal");
    if (first.kind !== "refusal") throw new Error("expected refusal");
    expect(first.refusal).toMatchObject({ code: "attempt-stopped", path: "$.attemptId" });
    expect(first.refusal.message).toContain('"failure"');
    expect(attemptOnly.mocks.readRunControl).toHaveBeenCalledTimes(2);
    expect(attemptOnly.mocks.controlDecisions).toHaveBeenCalledWith(GRAPH_ID);
    expect(attemptOnly.mocks.blockingApproval).not.toHaveBeenCalled();

    const controlWon = runControl();
    const stoppedRun = preconditionsFixture({
      ledger: ledgerFixture({
        runControls: [undefined, controlWon],
        decisions: [stoppingDecision("timeout")],
      }),
    });
    const second = resolveSettlementPreconditions(stoppedRun.input);
    expect(second).toEqual({ kind: "refusal", refusal: controlStopRefusal(GRAPH_ID, controlWon) });
    expect(stoppedRun.mocks.readRunControl).toHaveBeenCalledTimes(2);
  });

  it("ignores non-stopping decisions and proceeds to the approval gate", () => {
    const retry = stoppingDecision("retry");
    const fixture = preconditionsFixture({
      ledger: ledgerFixture({ decisions: [retry] }),
    });
    const result = resolveSettlementPreconditions(fixture.input);
    expect(result.kind).toBe("ok");
    expect(fixture.mocks.blockingApproval).toHaveBeenCalledWith(GRAPH_ID, "node#1");
    expect(fixture.mocks.readRunControl).toHaveBeenCalledTimes(1);
  });

  it.each(["pending", "rejected", "expired"] as const)(
    "maps a %s approval request to its named refusal",
    (status) => {
      const request = {
        graphId: GRAPH_ID,
        runId: "run-1",
        nodeId: "node",
        attemptId: "node#1",
        status,
        reason: "approval",
        requestedAt: 10,
        approverSessionId: "approver",
        expiresAt: 100,
        authority: { policyId: "p", revision: "1", digest: "d", mode: "independent-review" },
        ...(status === "pending" ? {} : { decidedAt: 20, decisionReason: "done" }),
      } as unknown as ApprovalRequestRecord;
      const fixture = preconditionsFixture({
        ledger: ledgerFixture({ approval: request }),
      });
      const result = resolveSettlementPreconditions(fixture.input);
      expect(result).toEqual({ kind: "refusal", refusal: approvalBlockRefusal(request) });
      expect(result.kind === "refusal" && result.refusal.path).toBe("$.attemptId");
      expect(fixture.mocks.blockingApproval).toHaveBeenCalledWith(GRAPH_ID, "node#1");
    },
  );
});

describe("settlementFailureRefusals", () => {
  it("maps the four runtime error classes and ignores everything else", () => {
    const control = runControl();
    expect(settlementFailureRefusals(new ControlStoppedError(control), GRAPH_ID))
      .toEqual([controlStopRefusal(GRAPH_ID, control)]);
    expect(settlementFailureRefusals(
      new OutcomeAdvanceRefusedError("unknown-node", "advance refused"),
      GRAPH_ID,
    )).toEqual([{ code: "unknown-node", message: "advance refused" }]);
    const malformed = new OutcomeStateError("malformed-state", "state refused");
    expect(settlementFailureRefusals(malformed, GRAPH_ID)).toEqual([stateRefusal(GRAPH_ID, malformed)]);
    expect(stateRefusal(GRAPH_ID, malformed).code).toBe("unreadable-state");
    expect(settlementFailureRefusals(
      new OutcomeStateError("state-plan-mismatch", "revision refused"),
      GRAPH_ID,
    )?.[0]?.code).toBe("plan-revision-mismatch");
    expect(settlementFailureRefusals(
      new OutcomeStateError("unsupported-state-version", "version refused"),
      GRAPH_ID,
    )?.[0]?.code).toBe("unsupported-state-version");
    const refusal: OutcomeRuntimeRefusal = { code: "budget-exhausted", path: "$.nodes", message: "no" };
    const budget = new DispatchBudgetExhaustedError(refusal);
    const mapped = settlementFailureRefusals(budget, GRAPH_ID);
    expect(mapped).toHaveLength(1);
    expect(mapped![0]).toBe(refusal);
    expect(settlementFailureRefusals(new Error("other"), GRAPH_ID)).toBeUndefined();
    expect(settlementFailureRefusals("string", GRAPH_ID)).toBeUndefined();
    expect(settlementFailureRefusals(undefined, GRAPH_ID)).toBeUndefined();
  });
});

describe("classifySubmissionVerdict", () => {
  function classify(
    verdict: CommitResult,
    evaluated: AcceptanceDecision = decision("accepted"),
    readRunControl: () => RunControlRecord | undefined =
      vi.fn((): RunControlRecord | undefined => undefined),
  ) {
    return {
      readRunControl,
      result: classifySubmissionVerdict({
        graphId: GRAPH_ID,
        evaluated,
        verdict,
        readRunControl,
      }),
    };
  }

  it("classifies a controlled verdict as control-stopped", () => {
    const control = runControl();
    const fixture = classify({ kind: "controlled", control, reason: "stop won" });
    expect(fixture.result.kind).toBe("result");
    if (fixture.result.kind !== "result") throw new Error("expected result");
    expect(fixture.result.result).toEqual({
      kind: "refused",
      refusals: [controlStopRefusal(GRAPH_ID, control)],
    });
    expect(Object.keys(fixture.result.result)).toEqual(["kind", "refusals"]);
    expect(fixture.readRunControl).not.toHaveBeenCalled();
  });

  it("re-reads the run control only for attempt-stopped verdicts", () => {
    const stopDecision = stoppingDecision("cancel");
    const attemptOnly = classify(
      { kind: "attempt-stopped", decision: stopDecision, reason: "lost" },
      decision("accepted"),
      vi.fn(() => undefined),
    );
    expect(attemptOnly.readRunControl).toHaveBeenCalledTimes(1);
    expect(attemptOnly.result.kind).toBe("result");
    if (attemptOnly.result.kind !== "result") throw new Error("expected result");
    expect(attemptOnly.result.result).toEqual({
      kind: "refused",
      refusals: [expect.objectContaining({ code: "attempt-stopped", path: "$.attemptId" })],
    });

    const control = runControl();
    const stoppedRun = classify(
      { kind: "attempt-stopped", decision: stopDecision, reason: "lost" },
      decision("accepted"),
      vi.fn(() => control),
    );
    expect(stoppedRun.readRunControl).toHaveBeenCalledTimes(1);
    if (stoppedRun.result.kind !== "result") throw new Error("expected result");
    expect(stoppedRun.result.result).toEqual({
      kind: "refused",
      refusals: [controlStopRefusal(GRAPH_ID, control)],
    });
  });

  it.each(["pending", "rejected", "expired"] as const)(
    "classifies a %s approval block by name",
    (status) => {
      const request = {
        graphId: GRAPH_ID,
        attemptId: "node#1",
        nodeId: "node",
        status,
        reason: "approval",
        requestedAt: 1,
        approverSessionId: "approver",
        expiresAt: 2,
      } as unknown as ApprovalRequestRecord;
      const fixture = classify({ kind: "approval-blocked", request, reason: "blocked" });
      expect(fixture.result.kind).toBe("result");
      if (fixture.result.kind !== "result") throw new Error("expected result");
      expect(fixture.result.result).toEqual({
        kind: "refused",
        refusals: [approvalBlockRefusal(request)],
      });
      expect(fixture.readRunControl).not.toHaveBeenCalled();
    },
  );

  it("reports superseded and run-superseded verdicts with the exact identity wording", () => {
    const retry = {
      graphId: GRAPH_ID,
      runId: "run-1",
      nodeId: "node",
      attemptId: "node#1",
      command: "retry",
      reason: "retry it",
      decidedAt: 70,
      successorAttemptId: "node#2",
    } as unknown as ControlDecisionRecord;
    const superseded = classify({ kind: "superseded", decision: retry, reason: "retry won" });
    if (superseded.result.kind !== "result") throw new Error("expected result");
    expect(superseded.result.result).toEqual({
      kind: "refused",
      refusals: [{
        code: "attempt-superseded",
        path: "$.attemptId",
        message:
          'outcome-runtime: attempt "node#1" of node "node" in graph "settlement-test" ' +
          'was SUPERSEDED by the trusted retry decided at 70 ("retry it") while this submission ' +
          "was being decided, so nothing was accepted: no receipt, no accepted event, no " +
          "state advance and no successor effect was written for it — the successor attempt " +
          '"node#2" carries the node forward',
      }],
    });

    const runSuperseded = classify({ kind: "run-superseded", runId: "run-old", reason: "closed" });
    if (runSuperseded.result.kind !== "result") throw new Error("expected result");
    const refusal = runSuperseded.result.result.kind === "refused"
      ? runSuperseded.result.result.refusals[0]!
      : undefined;
    expect(refusal).toMatchObject({ code: "run-superseded", path: "$.attemptId" });
    expect(refusal?.message).toContain('belongs to run "run-old"');
    expect(runSuperseded.readRunControl).not.toHaveBeenCalled();
  });

  it.each([
    ["conflict", { kind: "conflict", reason: "conflict" }],
    ["settled", { kind: "settled", reason: "settled" }],
  ] as const)("returns not-committed for a %s verdict", (_label, verdict) => {
    const evaluated = decision("rejected");
    const fixture = classify(verdict as CommitResult, evaluated);
    expect(fixture.result.kind).toBe("result");
    if (fixture.result.kind !== "result") throw new Error("expected result");
    expect(fixture.result.result).toEqual({
      kind: "not-committed",
      decision: evaluated,
      verdict,
    });
    expect(Object.keys(fixture.result.result)).toEqual(["kind", "decision", "verdict"]);
    if (fixture.result.result.kind !== "not-committed") throw new Error("expected not-committed");
    expect(fixture.result.result.decision).toBe(evaluated);
    expect(fixture.result.result.verdict).toBe(verdict);
    expect(fixture.readRunControl).not.toHaveBeenCalled();
  });

  it("replays the persisted decision variant and keeps this call's requirements", () => {
    const requirements = [{ test: "gate" }] as never;
    const evaluated = decision("accepted", { requirements });
    const receiptValue = receipt("rejected");
    const fixture = classify({ kind: "replayed", receipt: receiptValue }, evaluated);
    expect(fixture.result.kind).toBe("result");
    if (fixture.result.kind !== "result") throw new Error("expected result");
    expect(fixture.result.result).toEqual({
      kind: "rejected",
      decision: {
        kind: "rejected",
        identity: evaluated.identity,
        planRevision: REVISION,
        proposalDigest: "digest",
        nodeId: "node",
        outcomeId: "done",
        requirements,
      },
      receipt: receiptValue,
      replayed: true,
    });
    if (fixture.result.result.kind !== "rejected") throw new Error("expected rejected");
    expect(Object.isFrozen(fixture.result.result.decision)).toBe(true);
    expect(Object.keys(fixture.result.result.decision)).toEqual([
      "kind", "identity", "planRevision", "proposalDigest", "nodeId", "outcomeId", "requirements",
    ]);
    expect(fixture.result.result.decision).not.toBe(evaluated);
    expect(fixture.result.result.decision.requirements).toBe(requirements);
    expect(fixture.result.result.receipt).toBe(receiptValue);
  });

  it("keeps the evaluated decision when the replay matches its kind", () => {
    const evaluated = decision("accepted");
    const receiptValue = receipt("accepted");
    const fixture = classify({ kind: "replayed", receipt: receiptValue }, evaluated);
    expect(fixture.result).toEqual({
      kind: "accepted",
      decision: evaluated,
      receipt: receiptValue,
      committed: false,
    });
    if (fixture.result.kind !== "accepted") throw new Error("expected accepted");
    expect(fixture.result.decision).toBe(evaluated);
    expect(fixture.result.receipt).toBe(receiptValue);
    expect(fixture.readRunControl).not.toHaveBeenCalled();

    const rejected = classify({ kind: "replayed", receipt: receipt("rejected") }, decision("rejected"));
    expect(rejected.result).toEqual({
      kind: "result",
      result: {
        kind: "rejected",
        decision: decision("rejected"),
        receipt: receipt("rejected"),
        replayed: true,
      },
    });
  });

  it("marks a committed acceptance as committed and passes references through", () => {
    const evaluated = decision("accepted");
    const receiptValue = receipt("accepted");
    const fixture = classify({ kind: "committed", receipt: receiptValue }, evaluated);
    expect(fixture.result).toEqual({
      kind: "accepted",
      decision: evaluated,
      receipt: receiptValue,
      committed: true,
    });
    if (fixture.result.kind !== "accepted") throw new Error("expected accepted");
    expect(fixture.result.committed).toBe(true);
    expect(fixture.readRunControl).not.toHaveBeenCalled();
  });
});

describe("acceptedSubmissionResult", () => {
  function view(overrides: Record<string, unknown> = {}): OutcomeGraphState {
    return { graphId: GRAPH_ID, planRevision: REVISION, phase: "complete", ...overrides } as unknown as OutcomeGraphState;
  }

  const intentA = { nodeId: "a", attemptId: "a#1" } as unknown as OutcomeDispatchIntent;
  const intentB = { nodeId: "b", attemptId: "b#2" } as unknown as OutcomeDispatchIntent;
  const requestA = { requestFor: "a#1" } as unknown as OutcomeDispatchRequest;
  const requestB = { requestFor: "b#2" } as unknown as OutcomeDispatchRequest;
  const progress = [{ loopGroupId: "loop" }] as unknown as readonly ProgressReport[];

  function planned(overrides: Record<string, unknown> = {}): OutcomeAdvance {
    return {
      state: view({ phase: "executing", planned: true }),
      dispatches: [intentA, intentB],
      progress,
      ...overrides,
    } as unknown as OutcomeAdvance;
  }

  /**
   * Shared fixture for the split accepted-result assembly cases: the real
   * acceptedSubmissionResult runs once over deterministic doubles, recording
   * the resolve → readState → launch order.
   */
  function acceptedResultFixture() {
    const order: string[] = [];
    const decisionValue = decision("accepted") as AcceptedDecision;
    const receiptValue = receipt("accepted");
    const launched: OutcomeDispatchRequest[][] = [];
    const readStateValue = view({ stop: { reason: "loop-exhausted" } });
    const result = acceptedSubmissionResult({
      decision: decisionValue,
      receipt: receiptValue,
      planned: planned(),
      state: view(),
      committed: true,
      requestOf: (intent) => {
        order.push(`request:${intent.attemptId}`);
        return intent === intentA ? requestA : requestB;
      },
      readState: () => {
        order.push("readState");
        return readStateValue;
      },
      launch: (requests) => {
        order.push("launch");
        launched.push([...requests]);
      },
    });
    return { order, decisionValue, receiptValue, launched, readStateValue, result };
  }

  it("resolves planned dispatch requests in order, re-reads state and launches once", () => {
    const { order, launched } = acceptedResultFixture();
    expect(order).toEqual(["request:a#1", "request:b#2", "readState", "launch"]);
    expect(launched[0]).toEqual([requestA, requestB]);
    expect(launched[0]![0]).toBe(requestA);
  });

  it("assembles the accepted result from the decision, receipt, re-read state and progress", () => {
    const { decisionValue, receiptValue, readStateValue, result } = acceptedResultFixture();
    expect(result.kind).toBe("accepted");
    expect(result.decision).toBe(decisionValue);
    expect(result.receipt).toBe(receiptValue);
    expect(result.state).toBe(readStateValue);
    expect(result.stop).toBe((readStateValue as unknown as { stop: unknown }).stop);
    expect(result.progress).toBe(progress);
    expect(result.replayed).toBe(false);
  });

  it("returns the resolved dispatch requests frozen", () => {
    const { result } = acceptedResultFixture();
    expect(result.dispatched).toEqual([requestA, requestB]);
    expect(Object.isFrozen(result.dispatched)).toBe(true);
  });

  it("falls back to the planned state when the re-read throws or returns undefined", () => {
    const plannedState = view({ phase: "complete", stop: { reason: "planned-stop" } });
    const decisionValue = decision("accepted") as AcceptedDecision;
    const receiptValue = receipt("accepted");
    for (const behavior of ["throw", "undefined"] as const) {
      const launches: Array<readonly unknown[]> = [];
      const result = acceptedSubmissionResult({
        decision: decisionValue,
        receipt: receiptValue,
        planned: planned({ state: plannedState, dispatches: [], progress: [] }),
        state: view(),
        committed: true,
        requestOf: () => { throw new Error("should not request"); },
        readState: () => {
          if (behavior === "throw") throw new Error("read failed");
          return undefined;
        },
        launch: (requests) => { launches.push(requests); },
      });
      expect(result.state).toBe(plannedState);
      expect(result.stop).toBe((plannedState as unknown as { stop: unknown }).stop);
      expect(result.progress).toBeUndefined();
      expect(result.dispatched).toEqual([]);
      expect(Object.isFrozen(result.dispatched)).toBe(true);
      expect(launches).toHaveLength(1);
      expect(launches[0]).toBe(result.dispatched);
      expect(result.replayed).toBe(false);
      expect(Object.keys(result)).not.toContain("progress");
    }
  });

  it("never uses planned dispatches or progress for a replay but re-reads state", () => {
    const order: string[] = [];
    const inputState = view({ phase: "executing", stop: { reason: "state-stop" } });
    const readStateValue = view({ phase: "complete", stop: { reason: "durable-stop" } });
    const launches: unknown[] = [];
    const result = acceptedSubmissionResult({
      decision: decision("accepted") as AcceptedDecision,
      receipt: receipt("rejected"),
      planned: planned(),
      state: inputState,
      committed: false,
      requestOf: () => { order.push("request"); return requestA; },
      readState: () => { order.push("readState"); return readStateValue; },
      launch: (requests) => { order.push("launch"); launches.push(requests); },
    });
    expect(order).toEqual(["readState", "launch"]);
    expect(result.state).toBe(readStateValue);
    expect(result.stop).toBe((readStateValue as unknown as { stop: unknown }).stop);
    expect(result.replayed).toBe(true);
    expect(result.dispatched).toEqual([]);
    expect(launches[0]).toBe(result.dispatched);
    expect(Object.keys(result)).not.toContain("progress");
    expect(result.progress).toBeUndefined();
  });

  it("uses the input state when a replay re-read answers nothing", () => {
    const inputState = view({ stop: { reason: "input-stop" } });
    const result = acceptedSubmissionResult({
      decision: decision("accepted") as AcceptedDecision,
      receipt: receipt("accepted"),
      planned: undefined,
      state: inputState,
      committed: false,
      requestOf: () => requestA,
      readState: () => undefined,
      launch: () => {},
    });
    expect(result.state).toBe(inputState);
    expect(result.stop).toBe((inputState as unknown as { stop: unknown }).stop);
    expect(result.replayed).toBe(true);
    expect(result.dispatched).toEqual([]);
    expect("progress" in result).toBe(false);
  });

  it("committed-without-planned writes no dispatch and reports the re-read stop", () => {
    const inputState = view();
    const readStateValue = view({ stop: { reason: "stop" } });
    const result = acceptedSubmissionResult({
      decision: decision("accepted") as AcceptedDecision,
      receipt: receipt("accepted"),
      planned: undefined,
      state: inputState,
      committed: true,
      requestOf: () => { throw new Error("unused"); },
      readState: () => readStateValue,
      launch: () => {},
    });
    expect(result.state).toBe(readStateValue);
    expect(result.stop).toBe((readStateValue as unknown as { stop: unknown }).stop);
    expect(result.replayed).toBe(false);
    expect(result.dispatched).toEqual([]);
    expect("progress" in result).toBe(false);
  });

  it("omits stop and progress when the persisted state has none", () => {
    const result = acceptedSubmissionResult({
      decision: decision("accepted") as AcceptedDecision,
      receipt: receipt("accepted"),
      planned: planned({ dispatches: [], progress: [] }),
      state: view(),
      committed: true,
      requestOf: () => requestA,
      readState: () => view(),
      launch: () => {},
    });
    expect(result).toMatchObject({ kind: "accepted", replayed: false });
    expect("stop" in result).toBe(false);
    expect("progress" in result).toBe(false);
  });

  it("propagates a dispatch request failure before reading state or launching", () => {
    const readState = vi.fn();
    const launch = vi.fn();
    expect(() => acceptedSubmissionResult({
      decision: decision("accepted") as AcceptedDecision,
      receipt: receipt("accepted"),
      planned: planned(),
      state: view(),
      committed: true,
      requestOf: () => { throw new Error("request failed"); },
      readState,
      launch,
    })).toThrow("request failed");
    expect(readState).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  });
});
