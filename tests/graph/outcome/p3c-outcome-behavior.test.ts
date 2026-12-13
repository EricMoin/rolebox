/**
 * Phase 3C — outcome runtime/readings behavior closeout.
 *
 * - residual `(plan §3.3)` wording is removed from refusal messages;
 * - `readDispatchRequest` stays extensible while refusing any carried
 *   `credential` key (own/inherited/accessor) and reading each field once;
 * - the lost-credential re-issue refusal does not quote a throwing host fence's
 *   own message.
 */
import { describe, expect, it } from "vitest";

import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import {
  normalizeOutcomeDispatch,
} from "../../../src/graph/outcome/dispatch-effects.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import { OutcomeCompletionChannels } from "../../../src/graph/outcome/runtime-completion-channels.ts";
import { readDispatchRequest } from "../../../src/graph/outcome/runtime-readings.ts";
import { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";

const plan = buildDeclaredOutcomeGraph({
  declaration: {
    version: 3,
    name: "p3c.outcome",
    nodes: [{ id: "work", agent: "agent.work", prompt: "Do the work.", outcomes: [{ id: "done" }] }],
    edges: [],
  },
}).plan;

const scope = { graphId: plan.graphId, planRevision: plan.planRevision };

const VALID_TARGET = {
  graphId: plan.graphId,
  planRevision: plan.planRevision,
  nodeId: "work",
  attemptId: "work#1",
  agent: "agent.work",
  prompt: "Do the work.",
  inputs: [],
};

describe("completion-channel unavailable wording", () => {
  const channels = new OutcomeCompletionChannels(
    {
      graphId: plan.graphId,
      planRevision: plan.planRevision,
      clock: () => 1,
      hostCompletions: undefined,
    } as never,
    {} as never,
  );

  it("omits the external plan section reference from the host-completion refusal", () => {
    const result = channels.settleHostCompletion(
      { nodeId: "work", attemptId: "work#1", executionId: "exec-1" },
      1,
    );
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") return;
    expect(result.refusals.map((refusal) => refusal.code)).toEqual([
      "host-completion-unavailable",
    ]);
    const message = result.refusals[0]?.message ?? "";
    expect(message).toContain("caller's word");
    expect(message).not.toContain("plan §");
  });

  it("omits the external plan section reference from the host-derived refusal", () => {
    const result = channels.settleHostDerivedCompletion(
      {
        nodeId: "work",
        attemptId: "work#1",
        executionId: "exec-1",
        outcomeId: "done",
      },
      1,
    );
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") return;
    expect(result.refusals.map((refusal) => refusal.code)).toEqual([
      "host-completion-unavailable",
    ]);
    const message = result.refusals[0]?.message ?? "";
    expect(message).toContain("caller's word");
    expect(message).not.toContain("plan §");
  });
});

describe("readDispatchRequest — extensible payload, strict credential-key rule", () => {
  it("accepts unknown extension keys on an otherwise valid payload", () => {
    const reading = readDispatchRequest(
      { ...VALID_TARGET, futureExtension: { version: 2 } },
      scope,
    );
    expect(reading.kind).toBe("ok");
  });

  it.each([
    ["own undefined", { ...VALID_TARGET, credential: undefined }],
    [
      "inherited",
      Object.assign(Object.create({ credential: "inherited-value" }), VALID_TARGET),
    ],
  ])("refuses a %s credential key by presence", (_name, payload) => {
    const reading = readDispatchRequest(payload, scope);
    expect(reading.kind).toBe("malformed");
    if (reading.kind !== "malformed") return;
    expect(reading.message).toContain("carries a credential");
  });

  it("refuses an accessor credential without invoking its getter", () => {
    let reads = 0;
    const payload: Record<string, unknown> = { ...VALID_TARGET };
    Object.defineProperty(payload, "credential", {
      enumerable: true,
      get() {
        reads += 1;
        return undefined;
      },
    });
    const reading = readDispatchRequest(payload, scope);
    expect(reading.kind).toBe("malformed");
    expect(reads).toBe(0);
  });

  it("reads a mismatched graph id exactly once for the diagnostic", () => {
    let reads = 0;
    const payload: Record<string, unknown> = { ...VALID_TARGET };
    Object.defineProperty(payload, "graphId", {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? "other-graph" : plan.graphId;
      },
    });
    const reading = readDispatchRequest(payload, scope);
    expect(reading.kind).toBe("malformed");
    expect(reads).toBe(1);
    if (reading.kind !== "malformed") return;
    expect(reading.message).toContain("other-graph");
  });
});

describe("credential re-issue refusal privacy", () => {
  it("does not quote a throwing create-right fence's own message", () => {
    const digest = attemptCredentialDigest("credential:lost");
    const state = {
      nodes: [
        {
          nodeId: "work",
          status: "dispatched",
          attemptId: "work#1",
          attemptCredentialDigest: digest,
        },
      ],
    } as unknown as OutcomeGraphState;
    const effect = {
      graphId: plan.graphId,
      effectId: "dispatch:work#1",
      attemptId: "work#1",
      kind: "dispatch" as const,
      payload: VALID_TARGET,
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
          throw new Error("create must not run");
        },
        lookup: () => ({ kind: "absent" as const }),
      }),
      reissueFence: {
        claim: () => {
          throw new Error("fence echoed secret-token");
        },
        abandon: () => undefined,
      },
      credentialStore: {
        remember: () => undefined,
        resolve: () => {
          throw new Error("store must not be quoted");
        },
      } as never,
      credentialSource: () => "credential:reissued",
    });
    const result = recovery.reconcile(state, 100);
    if ("refusal" in result) throw new Error("expected a reconcile report");
    expect(result.refusals.map((refusal) => refusal.code)).toEqual([
      "credential-reissue-forbidden",
    ]);
    const message = result.refusals[0]?.message ?? "";
    expect(message).toContain("create-right fence could not be read (Error)");
    expect(message).not.toContain("fence echoed secret-token");
    expect(message).not.toContain("store must not be quoted");
  });
});
