/**
 * P3A outcome-core cleanups with observable diagnostic/structural guarantees:
 * natural-completion unauthorized wording distinguishes policy vs authorization,
 * progress refusal paths escape ambiguous identifiers, input readers use the
 * shared value describer, budget capability refusals name the declared level,
 * and join arrivals deduplicate routing edges explicitly.
 */
import { describe, expect, it } from "vitest";

import type { GraphDeclarationV3 } from "../../../src/graph/compiler/declaration-v3.ts";
import type { CompiledPlan } from "../../../src/graph/compiler/plan.ts";
import type { AcceptanceLedger } from "../../../src/graph/ledger/types.ts";
import {
  naturalCompletionAuthorityOf,
} from "../../../src/graph/outcome/natural-completion.ts";
import {
  projectProgress,
} from "../../../src/graph/outcome/progress.ts";
import type { ValidationBinding } from "../../../src/graph/outcome/acceptance.ts";
import { readInputRefusals } from "../../../src/graph/outcome/inputs.ts";
import { OutcomeRuntimeBudget } from "../../../src/graph/outcome/runtime-budget.ts";
import { materializeArrivals } from "../../../src/graph/outcome/join-state.ts";
import type { OutcomeNodeState } from "../../../src/graph/outcome/state-model.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";

const NOW = 1_700_000_000_000;

function declaration(options: {
  name: string;
  nodeBudget?: { readonly max_input_tokens: number };
  runBudget?: { readonly max_executions: number };
}): GraphDeclarationV3 {
  return {
    version: 3,
    name: options.name,
    nodes: [
      {
        id: "work",
        agent: "agent.work",
        prompt: "Work.",
        outcomes: [{ id: "done" }],
        ...(options.nodeBudget === undefined ? {} : { budget: options.nodeBudget }),
      },
    ],
    edges: [],
    ...(options.runBudget === undefined ? {} : { budget: options.runBudget }),
  };
}

describe("naturalCompletionAuthorityOf refusal wording", () => {
  const policy = { id: "policy", revision: "1", digest: "digest" };
  const plan = {
    planRevision: "rev-1",
    nodes: [
      { id: "explicit", agent: "a", prompt: "p", outcomes: [], completion: { mode: "explicit" } },
      {
        id: "natural",
        agent: "a",
        prompt: "p",
        outcomes: [],
        completion: { mode: "natural", outcome: "done" },
      },
      { id: "open", agent: "a", prompt: "p", outcomes: [] },
    ],
    completionAuthorizations: [{ nodeId: "explicit", outcome: "done", policy }],
  } as unknown as CompiledPlan;

  it("does not claim authorization is missing when the node policy disagrees with a pinned authorization", () => {
    const answer = naturalCompletionAuthorityOf(plan, "rev-1", "explicit");
    if (!("refusal" in answer)) throw new Error("expected refusal");
    expect(answer.refusal.code).toBe("natural-completion-unauthorized");
    expect(answer.refusal.message).toContain("declares explicit completion");
    expect(answer.refusal.message).toContain("pins a natural-completion authorization");
    expect(answer.refusal.message).not.toContain("pins no natural-completion authorization");
  });

  it("reports the missing authorization for a natural node and the missing policy for an open node", () => {
    const natural = naturalCompletionAuthorityOf(plan, "rev-1", "natural");
    if (!("refusal" in natural)) throw new Error("expected refusal");
    expect(natural.refusal.message).toContain('declares natural completion of outcome "done"');
    expect(natural.refusal.message).toContain("pins no natural-completion authorization");

    const open = naturalCompletionAuthorityOf(plan, "rev-1", "open");
    if (!("refusal" in open)) throw new Error("expected refusal");
    expect(open.refusal.message).toContain("declares no completion policy");
    expect(open.refusal.message).toContain("pins no natural-completion authorization");
  });
});

describe("progress refusal paths escape ambiguous identifiers", () => {
  const binding: ValidationBinding = {
    graphId: "graph.p3a",
    attemptId: "work#1",
    submissionId: "submission-1",
    planRevision: "rev-1",
    proposalDigest: "digest-1",
  };

  it("quotes a loop group id containing a dot and keeps plain paths unchanged", () => {
    const refused = projectProgress({
      binding,
      loopGroupId: "loop.with.dot",
      nodeId: "review",
      outcomeId: "revise",
      policy: {
        evaluator: "unknown-evaluator",
        version: 1,
        subject: "revision",
        maxUnchanged: 2,
      },
      data: {},
    });
    expect(refused.kind).toBe("refused");
    if (refused.kind !== "refused") return;
    expect(refused.refusals[0]?.path).toBe(
      '$.plan.loopGroups["loop.with.dot"].progress.evaluator',
    );

    const plain = projectProgress({
      binding,
      loopGroupId: "revise-loop",
      nodeId: "review",
      outcomeId: "revise",
      policy: {
        evaluator: "revision-token",
        version: 1,
        subject: "revision",
        maxUnchanged: 2,
      },
      data: {},
    });
    expect(plain.kind).toBe("refused");
    if (plain.kind !== "refused") return;
    expect(plain.refusals[0]?.path).toBe("$.data.revision");
  });

  it("quotes a subject containing path syntax", () => {
    const refused = projectProgress({
      binding,
      loopGroupId: "loop",
      nodeId: "review",
      outcomeId: "revise",
      policy: {
        evaluator: "revision-token",
        version: 1,
        subject: "revision.value",
        maxUnchanged: 2,
      },
      data: {},
    });
    expect(refused.kind).toBe("refused");
    if (refused.kind !== "refused") return;
    expect(refused.refusals[0]?.path).toBe('$.data["revision.value"]');
  });
});

describe("inputs diagnostics use the shared value describer", () => {
  it("describes a bigint refusal code instead of falling back to its type", () => {
    const reading = readInputRefusals(
      [{ from: "a", outcome: "done", code: 1n, message: "why" }],
      "$.inputRefusals",
    );
    expect(reading.kind).toBe("malformed");
    if (reading.kind !== "malformed") return;
    expect(reading.message).toContain("1n");
  });
});

describe("OutcomeRuntimeBudget capability refusal accuracy", () => {
  const ledgerWithoutBudget = {} as unknown as AcceptanceLedger;

  it("names a run-level execution budget with the run-budget path", () => {
    const plan = buildDeclaredOutcomeGraph({
      declaration: declaration({ name: "graph.p3a.run-budget", runBudget: { max_executions: 1 } }),
    }).plan;
    const refusal = new OutcomeRuntimeBudget(plan, ledgerWithoutBudget, () => NOW).capabilityRefusal();
    expect(refusal).toEqual(
      expect.objectContaining({ code: "budget-unavailable", path: "$.budget" }),
    );
    expect(refusal?.message).toContain("run-level execution budget");
    expect(Object.isFrozen(refusal)).toBe(true);
  });

  it("keeps the per-node refusal path and wording for node budgets", () => {
    const plan = buildDeclaredOutcomeGraph({
      declaration: declaration({
        name: "graph.p3a.node-budget",
        nodeBudget: { max_input_tokens: 10 },
      }),
    }).plan;
    const refusal = new OutcomeRuntimeBudget(plan, ledgerWithoutBudget, () => NOW).capabilityRefusal();
    expect(refusal).toEqual(
      expect.objectContaining({ code: "budget-unavailable", path: "$.nodes" }),
    );
    expect(refusal?.message).toContain("per-node resource budget");
  });

  it("describes an unprintable constructor error through errorText", () => {
    const basePlan = buildDeclaredOutcomeGraph({
      declaration: declaration({ name: "graph.p3a.throwing-budget" }),
    }).plan;
    const throwingPlan = { ...basePlan } as CompiledPlan;
    Object.defineProperty(throwingPlan, "budget", {
      get(): never {
        throw Object.create(null);
      },
    });
    const refusal = new OutcomeRuntimeBudget(
      throwingPlan,
      ledgerWithoutBudget,
      () => NOW,
    ).capabilityRefusal();
    expect(refusal).toEqual(
      expect.objectContaining({ code: "budget-limit-unauthorized", path: "$.budget" }),
    );
    expect(refusal?.message).toContain("<unprintable thrown value>");
    expect(Object.isFrozen(refusal)).toBe(true);
  });
});

describe("materializeArrivals deduplication", () => {
  it("keeps one arrival per feeder even with duplicate routing edges", () => {
    const plan = {
      nodes: [{ id: "a" }, { id: "b" }],
      edges: [
        { from: "a", to: "b", outcome: "done" },
        { from: "a", to: "b", outcome: "done" },
      ],
      loopGroups: [],
    } as unknown as CompiledPlan;
    const nodes = [
      { nodeId: "a", status: "settled", outcomeId: "done", attemptId: "a#1" },
      { nodeId: "b", status: "pending", arrivals: [] },
    ] as unknown as readonly OutcomeNodeState[];
    const arrivals = materializeArrivals(plan, nodes);
    expect(arrivals.get("b")).toEqual([
      { from: "a", outcome: "done", attemptId: "a#1" },
    ]);
  });
});
