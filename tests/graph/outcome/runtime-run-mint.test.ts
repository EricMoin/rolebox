/**
 * Pure tests for the extracted run-mint phase: loop-progress initialization and
 * the one-transaction first/successor run mint (node/effect/credential order,
 * freezes, refusals and failure rollback surface).
 */
import { describe, expect, it, vi } from "vitest";
import {
  initialLoopProgressOf,
  mintRunInTransaction,
  type RunMintContext,
} from "../../../src/graph/outcome/runtime-run-mint.ts";
import { DispatchBudgetExhaustedError, DispatchInputBlockedError } from "../../../src/graph/outcome/runtime-internals.ts";
import { CURRENT_OUTCOME_STATE_BODY } from "../../../src/graph/outcome/graph-state.ts";
import { dispatchEffectIdOf } from "../../../src/graph/outcome/dispatch-effects.ts";
import { attemptCredentialBinding, attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import type { CompiledPlan } from "../../../src/graph/compiler/plan.ts";
import type { AcceptanceLedgerTx, RunIdentityRecord } from "../../../src/graph/ledger/types.ts";
import type { OutcomeRuntimeBudget } from "../../../src/graph/outcome/runtime-budget.ts";
import type { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import type { AttemptCredentialSource } from "../../../src/graph/outcome/attempt-credential.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import type { HostInvocationIdentity } from "../../../src/graph/outcome/host-identity.ts";
import type { GraphStateRecord } from "../../../src/graph/ledger/types.ts";

interface NodeSpec {
  id: string;
  agent?: string;
  prompt?: string;
  inputs?: readonly { from: string; outcome: string; when?: "settled" | "triggered" }[];
}

function fakePlan(options: {
  nodes: readonly NodeSpec[];
  edges?: readonly { from: string; to: string; outcome: string }[];
  loopGroups?: readonly Record<string, unknown>[];
}): CompiledPlan {
  return {
    graphId: "graph-1",
    planRevision: "rev-1",
    nodes: options.nodes.map((node) => ({
      id: node.id,
      agent: node.agent ?? "agent-" + node.id,
      prompt: node.prompt ?? "prompt-" + node.id,
      outcomes: [{ id: "done", acceptance: [] }],
      ...(node.inputs === undefined ? {} : { inputs: node.inputs }),
    })),
    edges: options.edges ?? [],
    loopGroups: options.loopGroups ?? [],
  } as unknown as CompiledPlan;
}

function makeContext(options: {
  plan: CompiledPlan;
  order: string[];
  credentialSource?: AttemptCredentialSource;
  reserve?: (nodeId: string, attemptId: string) => unknown;
  requestOf?: (nodeId: string, attemptId: string, credential: string, inputs: unknown) => unknown;
  targetOf?: (nodeId: string, attemptId: string, inputs: unknown) => unknown;
  graphId?: string;
  planRevision?: string;
}) {
  const graphId = options.graphId ?? options.plan.graphId;
  const planRevision = options.planRevision ?? options.plan.planRevision;
  const budget = {
    reserveDispatchIn: vi.fn((
      _tx: unknown,
      _runId: string,
      nodeId: string,
      attemptId: string,
      _at: number,
    ) => {
      options.order.push(`budget:${attemptId}`);
      return options.reserve?.(nodeId, attemptId);
    }),
  } as unknown as OutcomeRuntimeBudget;
  const credentialSource = vi.fn(options.credentialSource ?? ((binding) => {
    options.order.push(`credential:${binding.attemptId}`);
    return "credential-" + binding.attemptId;
  })) as AttemptCredentialSource & ReturnType<typeof vi.fn>;
  const recovery = {
    dispatchRequestOf: vi.fn((
      nodeId: string,
      attemptId: string,
      agent: string,
      prompt: string,
      inputs: unknown,
      credential: string,
    ) => {
      options.order.push(`request:${attemptId}`);
      return options.requestOf?.(nodeId, attemptId, credential, inputs) ?? {
        requestFor: attemptId,
        credential,
        inputs,
      };
    }),
    dispatchTargetOf: vi.fn((
      nodeId: string,
      attemptId: string,
      agent: string,
      prompt: string,
      inputs: unknown,
    ) => {
      options.order.push(`target:${attemptId}`);
      return options.targetOf?.(nodeId, attemptId, inputs) ?? { targetFor: attemptId, inputs };
    }),
  } as unknown as OutcomeDispatchRecovery;
  const context: RunMintContext = {
    graphId,
    planRevision,
    plan: options.plan,
    budget,
    credentialSource,
    recovery,
  };
  return { context, budget, recovery, credentialSource };
}

function makeTx(order: string[], options: {
  runs?: boolean;
  mintRunResult?: unknown;
  writeState?: (record: GraphStateRecord) => void;
  writeEffect?: (effect: unknown) => void;
  txExtra?: Record<string, unknown>;
} = {}) {
  const runs = options.runs === false ? undefined : {
    mintRun: vi.fn((record: RunIdentityRecord) => {
      order.push("mintRun");
      return options.mintRunResult ?? { ...record, runSeq: 1 };
    }),
  };
  const writeGraphState = vi.fn((record: GraphStateRecord) => {
    order.push("writeState");
    options.writeState?.(record);
  });
  const writeEffect = vi.fn((effect: unknown) => {
    order.push("writeEffect");
    options.writeEffect?.(effect);
  });
  const tx = {
    ...(runs === undefined ? {} : { runs }),
    writeGraphState,
    writeEffect,
    ...options.txExtra,
  } as unknown as AcceptanceLedgerTx;
  return { tx, runs, writeGraphState, writeEffect };
}

function entryNodeState(state: OutcomeGraphState, id: string) {
  const node = state.nodes.find((candidate) => candidate.nodeId === id);
  if (node === undefined) throw new Error(`missing node ${id}`);
  return node;
}

describe("initialLoopProgressOf", () => {
  it("creates frozen entries only for groups with a progress policy, in plan order", () => {
    const plan = {
      loopGroups: [
        {
          id: "alpha",
          progress: { evaluator: "revision-token", version: 2, subject: "revision", maxUnchanged: 4 },
        },
        { id: "beta" },
        {
          id: "gamma",
          progress: { evaluator: "other", version: 1, subject: "s", maxUnchanged: 1 },
        },
      ],
    } as unknown as CompiledPlan;
    const progress = initialLoopProgressOf(plan);
    expect(Object.keys(progress)).toEqual(["alpha", "gamma"]);
    expect(progress["alpha"]).toEqual({
      loopGroupId: "alpha",
      evaluator: "revision-token",
      version: 2,
      subject: "revision",
      unchanged: 0,
    });
    expect(Object.keys(progress["alpha"]!)).toEqual([
      "loopGroupId", "evaluator", "version", "subject", "unchanged",
    ]);
    expect(Object.isFrozen(progress["alpha"])).toBe(true);
    expect(Object.isFrozen(progress["gamma"])).toBe(true);
    expect(initialLoopProgressOf(plan)["alpha"]).not.toBe(progress["alpha"]);
    expect(initialLoopProgressOf({ loopGroups: [] } as unknown as CompiledPlan)).toEqual({});
  });
});

describe("mintRunInTransaction successful mint", () => {
  /**
   * Shared fixture for the split success-mint cases: a three-entry plan whose
   * entry attempts are `a#1` and `c#2`, with one progress-policy loop group and
   * one unpolicied group. Every case owns a fresh fixture and runs the real
   * mint once over deterministic ledger/budget/recovery doubles.
   */
  function successfulMintFixture() {
    const order: string[] = [];
    const plan = fakePlan({
      nodes: [{ id: "a" }, { id: "b" }, { id: "c" }],
      edges: [{ from: "a", to: "b", outcome: "done" }],
      loopGroups: [{
        id: "loop",
        nodes: ["a", "b"],
        maxTraversals: 3,
        continuationOutcome: "redo",
        exitOutcome: "exit",
        progress: { evaluator: "revision-token", version: 1, subject: "revision", maxUnchanged: 2 },
      }, {
        id: "unpolicied",
        nodes: ["a", "c"],
        maxTraversals: 1,
        continuationOutcome: "again",
        exitOutcome: "done",
      }],
    });
    const fixture = makeContext({ plan, order });
    const dispatchIdentity = { sessionId: "session-1", agentId: "agent-1" } as HostInvocationIdentity;
    const { tx, runs, writeGraphState, writeEffect } = makeTx(order);
    const result = mintRunInTransaction(fixture.context, tx, 1_000, {
      runId: "run-1",
      dispatchIdentity,
      fromAttemptSeq: 0,
    });
    return { order, fixture, dispatchIdentity, tx, runs, writeGraphState, writeEffect, result };
  }

  it("mints the run and each entry's dispatch in one order before writing state and effects", () => {
    const { order, fixture, runs, tx } = successfulMintFixture();

    expect(order).toEqual([
      "mintRun",
      "budget:a#1",
      "credential:a#1",
      "request:a#1",
      "target:a#1",
      "budget:c#2",
      "credential:c#2",
      "request:c#2",
      "target:c#2",
      "writeState",
      "writeEffect",
      "writeEffect",
    ]);
    expect(runs!.mintRun).toHaveBeenCalledTimes(1);
    const runRecord = (runs!.mintRun as ReturnType<typeof vi.fn>).mock.calls[0]![0] as RunIdentityRecord;
    expect(runRecord).toEqual({
      graphId: "graph-1",
      runId: "run-1",
      startedAt: 1_000,
      planRevision: "rev-1",
    });

    const budget = fixture.budget as unknown as { reserveDispatchIn: ReturnType<typeof vi.fn> };
    expect(budget.reserveDispatchIn.mock.calls).toEqual([
      [tx, "run-1", "a", "a#1", 1_000],
      [tx, "run-1", "c", "c#2", 1_000],
    ]);
    const recovery = fixture.recovery as unknown as {
      dispatchRequestOf: ReturnType<typeof vi.fn>;
      dispatchTargetOf: ReturnType<typeof vi.fn>;
    };
    expect(recovery.dispatchRequestOf.mock.calls).toEqual([
      ["a", "a#1", "agent-a", "prompt-a", [], "credential-a#1"],
      ["c", "c#2", "agent-c", "prompt-c", [], "credential-c#2"],
    ]);
    expect(recovery.dispatchTargetOf.mock.calls).toEqual([
      ["a", "a#1", "agent-a", "prompt-a", []],
      ["c", "c#2", "agent-c", "prompt-c", []],
    ]);
    expect(fixture.credentialSource).toHaveBeenCalledTimes(2);
    const firstBinding = (fixture.credentialSource as ReturnType<typeof vi.fn>).mock.calls[0]![0];
    expect(firstBinding).toEqual(attemptCredentialBinding({
      graphId: "graph-1",
      nodeId: "a",
      attemptId: "a#1",
      planRevision: "rev-1",
    }));
    expect(Object.isFrozen(firstBinding)).toBe(true);
  });

  it("assembles the eager executing state with dispatched and pending node entries", () => {
    const { dispatchIdentity, result } = successfulMintFixture();
    const state = result.state;

    expect(state.bodyVersion).toBe(CURRENT_OUTCOME_STATE_BODY);
    expect(state.graphId).toBe("graph-1");
    expect(state.planRevision).toBe("rev-1");
    expect(state.phase).toBe("executing");
    expect(state.attemptSeq).toBe(2);
    expect(Object.keys(state.loopProgress)).toEqual(["loop"]);
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state.nodes)).toBe(true);
    expect(Object.isFrozen(state.loopTraversals)).toBe(true);
    expect(Object.isFrozen(state.loopProgress)).toBe(true);
    expect(state.nodes.map((node) => node.nodeId)).toEqual(["a", "b", "c"]);
    expect(Object.isFrozen(state.nodes[0])).toBe(true);

    const nodeA = entryNodeState(state, "a");
    expect(nodeA).toEqual({
      nodeId: "a",
      status: "dispatched",
      attemptId: "a#1",
      attemptSeq: 1,
      attemptCredentialDigest: attemptCredentialDigest("credential-a#1"),
      dispatchIdentity,
      dispatchedAt: 1_000,
      arrivals: [],
      inputs: [],
    });
    if (nodeA.status !== "dispatched") throw new Error("expected dispatched");
    expect(nodeA.dispatchIdentity).toBe(dispatchIdentity);
    expect(Object.isFrozen(nodeA.arrivals)).toBe(true);
    expect(Object.isFrozen(nodeA.inputs)).toBe(true);

    const nodeB = entryNodeState(state, "b");
    expect(nodeB).toEqual({ nodeId: "b", status: "pending", arrivals: [] });
    expect(Object.isFrozen(nodeB)).toBe(true);

    const nodeC = entryNodeState(state, "c");
    expect(nodeC).toMatchObject({ nodeId: "c", status: "dispatched", attemptId: "c#2", attemptSeq: 2 });
  });

  it("returns the dispatched requests frozen and writes the frozen state record", () => {
    const { result, writeGraphState } = successfulMintFixture();
    const dispatched = result.dispatched;
    expect(dispatched.map((request) => (request as { requestFor?: string }).requestFor))
      .toEqual(["a#1", "c#2"]);
    expect((dispatched[0] as { credential?: string }).credential).toBe("credential-a#1");
    expect(Object.isFrozen(dispatched)).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);

    expect(writeGraphState).toHaveBeenCalledTimes(1);
    const record = (writeGraphState as ReturnType<typeof vi.fn>).mock.calls[0]![0] as GraphStateRecord;
    expect(record.body).toBe(result.state);
    expect(record.graphId).toBe("graph-1");
    expect(record.planRevision).toBe("rev-1");
    expect(record.updatedAt).toBe(1_000);
    expect(Object.isFrozen(record)).toBe(true);
  });

  it("writes one frozen pending dispatch effect per dispatched entry", () => {
    const { writeEffect } = successfulMintFixture();
    expect(writeEffect).toHaveBeenCalledTimes(2);
    const effects = (writeEffect as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
    expect(effects).toEqual([
      {
        graphId: "graph-1",
        effectId: dispatchEffectIdOf("a#1"),
        attemptId: "a#1",
        kind: "dispatch",
        payload: { targetFor: "a#1", inputs: [] },
        createdAt: 1_000,
        status: "pending",
      },
      {
        graphId: "graph-1",
        effectId: dispatchEffectIdOf("c#2"),
        attemptId: "c#2",
        kind: "dispatch",
        payload: { targetFor: "c#2", inputs: [] },
        createdAt: 1_000,
        status: "pending",
      },
    ]);
    expect(effects.every((effect) => Object.isFrozen(effect))).toBe(true);
  });

  it("pins the success-mint contract key order for records, state and effects", () => {
    const { runs, result, writeGraphState, writeEffect } = successfulMintFixture();
    const runRecord = (runs!.mintRun as ReturnType<typeof vi.fn>).mock.calls[0]![0] as RunIdentityRecord;
    expect(Object.keys(runRecord)).toEqual(["graphId", "runId", "startedAt", "planRevision"]);

    const state = result.state;
    expect(Object.keys(state)).toEqual([
      "bodyVersion", "graphId", "planRevision", "phase", "nodes",
      "loopTraversals", "attemptSeq", "loopProgress",
    ]);
    expect(Object.keys(entryNodeState(state, "a"))).toEqual([
      "nodeId", "status", "attemptId", "attemptSeq", "attemptCredentialDigest",
      "dispatchIdentity", "dispatchedAt", "arrivals", "inputs",
    ]);
    expect(Object.keys(entryNodeState(state, "b"))).toEqual(["nodeId", "status", "arrivals"]);
    expect(Object.keys(result)).toEqual(["state", "dispatched"]);

    const record = (writeGraphState as ReturnType<typeof vi.fn>).mock.calls[0]![0] as GraphStateRecord;
    expect(Object.keys(record)).toEqual(["graphId", "planRevision", "body", "updatedAt"]);
    const effects = (writeEffect as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0]);
    expect(Object.keys(effects[0]!)).toEqual([
      "graphId", "effectId", "attemptId", "kind", "payload", "createdAt", "status",
    ]);
  });

  it("omits dispatchIdentity when none is declared and honors fromAttemptSeq", () => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({ plan, order });
    const { tx } = makeTx(order);
    const result = mintRunInTransaction(fixture.context, tx, 5, {
      runId: "run-9",
      dispatchIdentity: undefined,
      fromAttemptSeq: 7,
    });
    const node = result.state.nodes[0]!;
    expect(node.attemptId).toBe("a#8");
    expect(result.state.attemptSeq).toBe(8);
    expect("dispatchIdentity" in node).toBe(false);
    expect(Object.keys(node)).toEqual([
      "nodeId", "status", "attemptId", "attemptSeq", "attemptCredentialDigest",
      "dispatchedAt", "arrivals", "inputs",
    ]);
  });

  it("works without a run/control surface and calls no mintRun", () => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({ plan, order });
    const { tx, runs } = makeTx(order, { runs: false });
    expect(runs).toBeUndefined();
    const result = mintRunInTransaction(fixture.context, tx, 1, {
      runId: "run-1",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    });
    expect(result.state.nodes[0]!.status).toBe("dispatched");
    expect(order).not.toContain("mintRun");
  });

  it("adopts the run identity the ledger's mintRun answered for every budget claim", () => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({ plan, order });
    const existingRun = {
      graphId: "graph-1",
      runId: "run-existing",
      runSeq: 1,
      startedAt: 900,
      planRevision: "rev-1",
    };
    const { tx, writeGraphState } = makeTx(order, { mintRunResult: existingRun });
    mintRunInTransaction(fixture.context, tx, 1_000, {
      runId: "run-candidate",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    });
    expect(writeGraphState).toHaveBeenCalledTimes(1);
    const budget = fixture.budget as unknown as { reserveDispatchIn: ReturnType<typeof vi.fn> };
    expect(budget.reserveDispatchIn.mock.calls[0]![1]).toBe("run-existing");
  });

  it("refuses a mintRun answer that names another graph", () => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({ plan, order });
    const { tx, writeGraphState, writeEffect } = makeTx(order, {
      mintRunResult: {
        graphId: "other-graph",
        runId: "run-other",
        runSeq: 1,
        startedAt: 900,
        planRevision: "rev-1",
      },
    });
    expect(() => mintRunInTransaction(fixture.context, tx, 1_000, {
      runId: "run-candidate",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    })).toThrow(/mintRun answered/);
    expect(writeGraphState).not.toHaveBeenCalled();
    expect(writeEffect).not.toHaveBeenCalled();
  });
});

describe("mintRunInTransaction failure surface", () => {
  it("throws DispatchBudgetExhaustedError for a refused entry and writes nothing", () => {
    const order: string[] = [];
    const refusal = { code: "budget-exhausted", path: "$.nodes.c.budget", message: "no budget" };
    const plan = fakePlan({ nodes: [{ id: "a" }, { id: "c" }] });
    const fixture = makeContext({
      plan,
      order,
      reserve: (_nodeId, attemptId) => (attemptId === "c#2" ? refusal : undefined),
    });
    const { tx, writeGraphState, writeEffect } = makeTx(order);
    expect(() => mintRunInTransaction(fixture.context, tx, 1, {
      runId: "run-1",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    })).toThrow(DispatchBudgetExhaustedError);
    try {
      mintRunInTransaction(fixture.context, tx, 1, {
        runId: "run-1",
        dispatchIdentity: undefined,
        fromAttemptSeq: 0,
      });
    } catch (error) {
      const typed = error as DispatchBudgetExhaustedError;
      expect(typed.name).toBe("DispatchBudgetExhaustedError");
      expect(typed.refusal).toBe(refusal);
    }
    expect(writeGraphState).not.toHaveBeenCalled();
    expect(writeEffect).not.toHaveBeenCalled();
  });

  it("throws DispatchInputBlockedError for an unresolvable entry input before any claim", () => {
    const order: string[] = [];
    const plan = fakePlan({
      nodes: [{ id: "entry", inputs: [{ from: "ghost", outcome: "done" }] }],
    });
    const fixture = makeContext({ plan, order });
    const { tx, writeGraphState, writeEffect } = makeTx(order);
    let thrown: unknown;
    try {
      mintRunInTransaction(fixture.context, tx, 1, {
        runId: "run-1",
        dispatchIdentity: undefined,
        fromAttemptSeq: 0,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DispatchInputBlockedError);
    const typed = thrown as DispatchInputBlockedError;
    expect(typed.name).toBe("DispatchInputBlockedError");
    expect(typed.message).toContain("input-producer-unsettled");
    expect(typed.refusals).toHaveLength(1);
    expect(typed.refusals[0]).toMatchObject({
      from: "ghost",
      outcome: "done",
      code: "input-producer-unsettled",
    });
    expect(Object.isFrozen(typed.refusals)).toBe(true);
    expect(order).toEqual(["mintRun"]);
    expect(writeGraphState).not.toHaveBeenCalled();
    expect(writeEffect).not.toHaveBeenCalled();
  });

  it("propagates a bad credential without writing state or effects", () => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({ plan, order, credentialSource: () => "" });
    const { tx, writeGraphState, writeEffect } = makeTx(order);
    expect(() => mintRunInTransaction(fixture.context, tx, 1, {
      runId: "run-1",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    })).toThrow(/attempt credential is a non-empty string/);
    expect(writeGraphState).not.toHaveBeenCalled();
    expect(writeEffect).not.toHaveBeenCalled();
    expect(order).toEqual(["mintRun", "budget:a#1"]);
  });

  it.each([
    ["request", "requestOf"],
    ["target", "targetOf"],
  ] as const)("propagates a throwing %s builder before state writes", (step, option) => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({
      plan,
      order,
      [option]: () => { throw new Error(`${step} failed`); },
    });
    const { tx, writeGraphState, writeEffect } = makeTx(order);
    expect(() => mintRunInTransaction(fixture.context, tx, 1, {
      runId: "run-1",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    })).toThrow(`${step} failed`);
    expect(writeGraphState).not.toHaveBeenCalled();
    expect(writeEffect).not.toHaveBeenCalled();
  });

  it("propagates a state write failure before effects are written", () => {
    const order: string[] = [];
    const plan = fakePlan({ nodes: [{ id: "a" }] });
    const fixture = makeContext({ plan, order });
    const { tx, writeEffect } = makeTx(order, {
      writeState: () => { throw new Error("state write failed"); },
    });
    expect(() => mintRunInTransaction(fixture.context, tx, 1, {
      runId: "run-1",
      dispatchIdentity: undefined,
      fromAttemptSeq: 0,
    })).toThrow("state write failed");
    expect(writeEffect).not.toHaveBeenCalled();
  });
});
