/**
 * Phase 3A — outcome runtime P3 cleanups (second batch):
 *   - P3-18: completion settlement result variants share one generic type;
 *   - P3-19: settlement identity takes a single input object and shares the
 *     malformed-proposal placeholder identities;
 *   - P3-20: the persisted outcome plan no longer carries the dead
 *     bindingRevision field;
 *   - P3-25: unreadable host-identity refusals keep their message after the
 *     dead fallback was removed, and missing dispatch recovery keeps its
 *     refusal message.
 */
import { describe, expect, it, expectTypeOf } from "vitest";

import { createPersistedCompiledPlan } from "../../../src/graph/compiler/plan.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import type { NaturalCompletionSettlement } from "../../../src/graph/outcome/natural-completion.ts";
import type { HostDerivedSettlement } from "../../../src/graph/outcome/host-derived.ts";
import { readPersistedOutcomePlan } from "../../../src/graph/outcome/recovery.ts";
import type {
  OutcomeCompletionSettlementResult,
  OutcomeHostDerivedSettlementResult,
  OutcomeNaturalSettlementResult,
} from "../../../src/graph/outcome/runtime-contract.ts";
import {
  hostIdentityRefusal,
  readCurrentHostIdentity,
} from "../../../src/graph/outcome/host-identity.ts";
import { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import {
  submissionIdOf,
  UNCLAIMED_ATTEMPT_ID,
  UNCLAIMED_SUBMISSION_ID,
  UNREPRESENTABLE_SUBMISSION_ID,
} from "../../../src/graph/outcome/runtime-readings.ts";
import { resolveSettlementIdentity } from "../../../src/graph/outcome/settlement-identity.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";

const plan = buildDeclaredOutcomeGraph({
  declaration: {
    version: 3,
    name: "p3a.runtime-b",
    nodes: [{ id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] }],
    edges: [],
  },
}).plan;

describe("P3-18 completion settlement result aliases share one generic shape", () => {
  it("keeps both channel result types structurally identical apart from completion", () => {
    expectTypeOf<OutcomeNaturalSettlementResult>().toEqualTypeOf<
      OutcomeCompletionSettlementResult<NaturalCompletionSettlement>
    >();
    expectTypeOf<OutcomeHostDerivedSettlementResult>().toEqualTypeOf<
      OutcomeCompletionSettlementResult<HostDerivedSettlement>
    >();
  });
});

describe("P3-19 settlement identity input object and shared placeholders", () => {
  it("names the malformed-proposal placeholder identities from shared constants", () => {
    expect(UNCLAIMED_ATTEMPT_ID).toBe("unclaimed-attempt");
    expect(UNCLAIMED_SUBMISSION_ID).toBe("unclaimed-submission");
    expect(UNREPRESENTABLE_SUBMISSION_ID).toBe("unrepresentable-submission");
    expect(submissionIdOf({ nodeId: "work" }, "submission")).toBe(UNCLAIMED_SUBMISSION_ID);
    expect(
      resolveSettlementIdentity({
        context: { graphId: plan.graphId, plan, planRevision: plan.planRevision },
        proposal: { nodeId: "work" },
        state: {} as OutcomeGraphState,
        hostIdentity: { kind: "absent" },
        source: "submission",
      }),
    ).toEqual({
      kind: "ok",
      value: {
        graphId: plan.graphId,
        attemptId: UNCLAIMED_ATTEMPT_ID,
        submissionId: UNCLAIMED_SUBMISSION_ID,
      },
    });
  });
});

describe("P3-20 persisted outcome plan drops the dead bindingRevision field", () => {
  it("returns only graphId, plan and planRevision", () => {
    const result = readPersistedOutcomePlan({
      graphId: plan.graphId,
      record: createPersistedCompiledPlan(plan),
      binding: { planRevision: plan.planRevision } as never,
    });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.plan.graphId).toBe(plan.graphId);
    expect(result.plan.planRevision).toBe(plan.planRevision);
    expect(Object.keys(result.plan).sort()).toEqual(["graphId", "plan", "planRevision"]);
  });
});

describe("P3-25 cleanup keeps observable refusal behavior", () => {
  it("reports an unreadable host identity capability with the gate's own refusal", () => {
    const capability = { version: 1, id: "host", current: "not-a-function" };
    const refusal = hostIdentityRefusal(capability);
    const reading = readCurrentHostIdentity(capability);
    expect(reading.kind).toBe("refused");
    if (reading.kind !== "refused") return;
    expect(reading.refusal).toEqual(refusal);
  });

  it("keeps the dispatch-unavailable refusal for a recovery with no dispatch adapter", () => {
    const recovery = new OutcomeDispatchRecovery({
      graphId: plan.graphId,
      planRevision: plan.planRevision,
      plan,
      ledger: { pendingEffects: () => [] } as never,
      dispatch: undefined,
      reissueFence: undefined,
      credentialStore: undefined,
      credentialSource: () => "credential:unused",
    });
    const refusal = recovery.dispatchCapabilityRefusal();
    expect(refusal?.code).toBe("dispatch-unavailable");
    expect(refusal?.message).toContain("was given no dispatch adapter");
    expect(recovery.reconcile({} as OutcomeGraphState, 10)).toEqual({ refusal });
    let thrown: unknown;
    try {
      recovery.launch([{ attemptId: "work#1", credential: "credential:any" } as never]);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(refusal?.message ?? "");
  });
});
