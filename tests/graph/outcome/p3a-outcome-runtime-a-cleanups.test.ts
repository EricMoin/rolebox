/**
 * Phase 3A — outcome runtime P3 cleanups (first batch):
 *   - P3-12: redaction replaces longer credentials before their substrings;
 *   - P3-13: settlement identity delegates to the shared credential scan;
 *   - P3-14: raw run position phases derive from OutcomeGraphPhase, armedReading
 *     drops its dead refusal slot, submissionIdOf exhausts every source;
 *   - P3-16: approval refusal path matches the runtime path vocabulary and
 *     stopped/controlled in-flight refusals share one projection;
 *   - P3-17: free-form control reasons are quoted in refusal messages.
 */
import { describe, expect, it } from "vitest";

import type { AcceptanceDecision } from "../../../src/graph/outcome/acceptance.ts";
import type {
  ApprovalRequestRecord,
  CommitResult,
  ControlDecisionRecord,
  RunControlRecord,
} from "../../../src/graph/ledger/types.ts";
import type { OutcomeGraphState, OutcomeStop } from "../../../src/graph/outcome/graph-state.ts";
import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import {
  normalizeOutcomeDispatch,
  type OutcomeDispatchRequest,
} from "../../../src/graph/outcome/dispatch-effects.ts";
import { hostDerivedSubmissionId } from "../../../src/graph/outcome/host-derived.ts";
import { naturalCompletionSubmissionId } from "../../../src/graph/outcome/natural-completion.ts";
import { proposalDigest } from "../../../src/graph/outcome/proposal.ts";
import { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import {
  armedReading,
  rawRunPositionOf,
  submissionIdOf,
} from "../../../src/graph/outcome/runtime-readings.ts";
import {
  approvalBlockRefusal,
  attemptStopRefusal,
  controlledInFlightRefusals,
  controlStopRefusal,
  stoppedInFlightRefusals,
} from "../../../src/graph/outcome/runtime-refusals.ts";
import { classifySubmissionVerdict } from "../../../src/graph/outcome/runtime-settlement.ts";
import { resolveSettlementIdentity } from "../../../src/graph/outcome/settlement-identity.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";

const plan = buildDeclaredOutcomeGraph({
  declaration: {
    version: 3,
    name: "p3a.runtime-a",
    nodes: [{ id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] }],
    edges: [],
  },
}).plan;

const STOP: OutcomeStop = {
  reason: "loop-exhausted",
  loopGroupId: "loop",
  nodeId: "work",
  outcomeId: "done",
  attemptId: "work#1",
  traversals: 2,
  maxTraversals: 2,
  stoppedAt: 99,
};

const CONTROL: RunControlRecord = {
  graphId: "graph-1",
  runId: "run-1",
  command: "cancel",
  reason: "operator",
  decidedAt: 50,
  decidedBy: { sessionId: "session" },
};

function inFlightState(): OutcomeGraphState {
  return {
    bodyVersion: 1,
    graphId: "graph-1",
    planRevision: "rev-1",
    phase: "stopped",
    nodes: [{ nodeId: "work", status: "dispatched", attemptId: "work#1" }],
    loopTraversals: {},
    attemptSeq: 1,
    loopProgress: {},
    stop: STOP,
  } as unknown as OutcomeGraphState;
}

describe("P3-12 launch redaction replaces longest credentials first", () => {
  it("redacts a longer credential before a shorter substring", () => {
    const original = new Error("long-xx-tail");
    const recovery = new OutcomeDispatchRecovery({
      graphId: "graph-1",
      planRevision: "rev-1",
      plan: {} as never,
      ledger: {} as never,
      dispatch: normalizeOutcomeDispatch({
        create: () => {
          throw original;
        },
        lookup: () => ({ kind: "absent" as const }),
      }),
      reissueFence: undefined,
      credentialStore: undefined,
      credentialSource: () => "credential:unused",
    });
    const requests = [
      { attemptId: "a#1", credential: "long" },
      { attemptId: "b#1", credential: "long-xx" },
    ] as unknown as OutcomeDispatchRequest[];
    let thrown: unknown;
    try {
      recovery.launch(requests);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const reported = thrown as Error;
    expect(reported.message.endsWith("report: [redacted attempt credential]-tail")).toBe(true);
    expect(reported.message).not.toContain("-xx-tail");
    expect(reported.cause).toBe(original);
  });

  it("redacts a credential echoed by a host lookup reason", () => {
    const credential = "credential:top-secret";
    const digest = attemptCredentialDigest(credential);
    const state = {
      nodes: [{
        nodeId: "work",
        status: "dispatched",
        attemptId: "work#1",
        attemptCredentialDigest: digest,
      }],
    } as unknown as OutcomeGraphState;
    const effect = {
      graphId: plan.graphId,
      effectId: "dispatch:work#1",
      attemptId: "work#1",
      kind: "dispatch" as const,
      payload: {
        graphId: plan.graphId,
        planRevision: plan.planRevision,
        nodeId: "work",
        attemptId: "work#1",
        agent: "agent.work",
        prompt: "Do the work.",
      },
      createdAt: 1,
      status: "pending" as const,
    };
    const recovery = new OutcomeDispatchRecovery({
      graphId: plan.graphId,
      planRevision: plan.planRevision,
      plan,
      ledger: {
        pendingEffects: () => [effect],
      } as never,
      dispatch: normalizeOutcomeDispatch({
        create: () => {
          throw new Error("lookup must not create");
        },
        lookup: () => ({
          kind: "unknown" as const,
          reason: "host lookup echoed " + credential,
        }),
      }),
      reissueFence: undefined,
      credentialStore: {
        remember: () => undefined,
        resolve: () => credential,
      } as never,
      credentialSource: () => "credential:unused",
    });
    const result = recovery.reconcile(state, 100);
    if ("refusal" in result) throw new Error("expected a reconcile report");
    expect(result.refusals).toHaveLength(1);
    expect(result.refusals[0]?.code).toBe("dispatch-unreconciled");
    expect(result.refusals[0]?.message).toContain("[redacted attempt credential]");
    expect(result.refusals[0]?.message).not.toContain(credential);
  });
});

describe("P3-13 settlement identity uses the shared credential scan", () => {
  it("resolves a credential against a settled attempt entry", () => {
    const credential = "credential:settled";
    const state = {
      nodes: [{
        nodeId: "work",
        status: "settled",
        attemptId: "work#1",
        attemptCredentialDigest: attemptCredentialDigest(credential),
      }],
    } as unknown as OutcomeGraphState;
    const reading = resolveSettlementIdentity({
      context: { graphId: plan.graphId, plan, planRevision: plan.planRevision },
      proposal: { nodeId: "work", outcomeId: "done", credential },
      state,
      hostIdentity: { kind: "absent" },
      source: "submission",
    });
    expect(reading).toEqual({
      kind: "ok",
      value: {
        graphId: plan.graphId,
        attemptId: "work#1",
        submissionId: submissionIdOf(
          { nodeId: "work", outcomeId: "done", credential },
          "submission",
        ),
      },
    });
  });
});

describe("P3-14 runtime reading cleanups", () => {
  it.each(["ready", "executing", "complete", "stopped"] as const)(
    "accepts the %s phase",
    (phase) => {
      expect(rawRunPositionOf({ phase, attemptSeq: 3, ignored: true })).toEqual({
        phase,
        attemptSeq: 3,
      });
    },
  );

  it.each([
    { phase: "halted", attemptSeq: 0 },
    { phase: "ready" },
    { phase: "ready", attemptSeq: -1 },
    { phase: "ready", attemptSeq: 1.5 },
    { phase: "ready", attemptSeq: "1" },
    null,
    [],
  ])("rejects a malformed raw position %#", (body) => {
    expect(rawRunPositionOf(body)).toBeUndefined();
  });

  it("projects only dispatched armed entries, without a dead refusal slot", () => {
    const state = {
      nodes: [
        { nodeId: "pending", status: "pending", arrivals: [] },
        { nodeId: "work", status: "dispatched", attemptId: "work#1" },
        { nodeId: "done", status: "settled", attemptId: "done#1" },
      ],
    } as unknown as OutcomeGraphState;
    const armed = armedReading(state);
    expect(armed).toEqual([{ nodeId: "work", attemptId: "work#1" }]);
    expect(Object.isFrozen(armed)).toBe(true);
    expect(Object.isFrozen(armed[0])).toBe(true);
  });

  it("namespaces a submission id exhaustively by settlement source", () => {
    const proposal = { nodeId: "work", outcomeId: "done" };
    const digest = proposalDigest(proposal);
    expect(submissionIdOf(proposal, "submission")).toBe("submission:" + digest);
    expect(submissionIdOf(proposal, "natural-completion")).toBe(
      naturalCompletionSubmissionId(digest),
    );
    expect(submissionIdOf(proposal, "host-derived")).toBe(hostDerivedSubmissionId(digest));
    expect(submissionIdOf({ nodeId: "work" }, "submission")).toBe("unclaimed-submission");
  });
});

describe("P3-16 refusal construction consistency", () => {
  it.each([
    ["pending", "approval-pending", "is still PENDING"],
    ["rejected", "approval-rejected", "was REJECTED"],
    ["expired", "approval-expired", "EXPIRED"],
  ] as const)("maps a %s approval request with the camelCase path", (status, code, state) => {
    const request = {
      graphId: "graph-1",
      runId: "run-1",
      nodeId: "work",
      attemptId: "work#1",
      status,
      reason: "approval",
      requestedAt: 10,
      approverSessionId: "approver",
      expiresAt: 100,
    } as unknown as ApprovalRequestRecord;
    const refusal = approvalBlockRefusal(request);
    expect(refusal.code).toBe(code);
    expect(refusal.path).toBe("$.attemptId");
    expect(refusal.message).toContain(state);
  });

  it("shares one in-flight refusal projection across stopped and controlled reports", () => {
    const state = inFlightState();
    const stopped = stoppedInFlightRefusals(state);
    expect(stopped).toHaveLength(1);
    expect(stopped[0]).toMatchObject({
      code: "graph-stopped",
      path: "$.nodes[0].status",
    });
    expect(Object.isFrozen(stopped)).toBe(true);

    const controlled = controlledInFlightRefusals(state, CONTROL);
    expect(controlled).toHaveLength(1);
    expect(controlled[0]).toMatchObject({
      code: "control-stopped",
      path: "$.nodes[0].status",
    });
    expect(Object.isFrozen(controlled)).toBe(true);
  });
});

describe("P3-17 refusal messages quote free-form reasons", () => {
  const reason = 'operator said "stop"\nnow';

  it("quotes attempt and run control reasons", () => {
    const decision = {
      graphId: "graph-1",
      runId: "run-1",
      nodeId: "work",
      attemptId: "work#1",
      command: "failure",
      reason,
      decidedAt: 50,
    } as unknown as ControlDecisionRecord;
    const attemptRefusal = attemptStopRefusal("graph-1", decision);
    expect(attemptRefusal.message).toContain(JSON.stringify(reason));
    expect(attemptRefusal.message).not.toContain("\n");

    const runRefusal = controlStopRefusal("graph-1", { ...CONTROL, reason });
    expect(runRefusal.message).toContain(JSON.stringify(reason));
    expect(runRefusal.message).not.toContain("\n");

    const controlled = controlledInFlightRefusals(inFlightState(), { ...CONTROL, reason });
    expect(controlled[0]?.message).toContain(JSON.stringify(reason));
    expect(controlled[0]?.message).not.toContain("\n");
  });

  it("quotes the stopped reason and keeps the stop description", () => {
    const stopped = stoppedInFlightRefusals(inFlightState());
    expect(stopped[0]?.message).toContain('"loop-exhausted"');
    expect(stopped[0]?.message).toContain("loop group");
  });

  it("quotes the superseded retry reason", () => {
    const retry = {
      graphId: "graph-1",
      runId: "run-1",
      nodeId: "work",
      attemptId: "work#1",
      command: "retry",
      reason,
      decidedAt: 70,
      successorAttemptId: "work#2",
    } as unknown as ControlDecisionRecord;
    const classified = classifySubmissionVerdict({
      graphId: "graph-1",
      evaluated: {} as AcceptanceDecision,
      verdict: { kind: "superseded", decision: retry, reason: "lost" } as CommitResult,
      readRunControl: () => undefined,
    });
    if (classified.kind !== "result") throw new Error("expected a refused result");
    if (classified.result.kind !== "refused") throw new Error("expected refused");
    const message = classified.result.refusals[0]?.message ?? "";
    expect(message).toContain(JSON.stringify(reason));
    expect(message).not.toContain("\n");
  });
});
