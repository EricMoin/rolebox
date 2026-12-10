/**
 * Direct tests for the extracted acceptance reducer: state/ledger checks,
 * successor arming, effect projection, budget claim order and the settle
 * closure's write order.
 */
import { describe, expect, it, vi } from "vitest";
import {
  reduceInTransaction,
  type ReduceContext,
  type ReduceInput,
} from "../../../src/graph/outcome/runtime-reduce.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import {
  CURRENT_OUTCOME_STATE_BODY,
  OutcomeAdvanceRefusedError,
  OutcomeStateError,
} from "../../../src/graph/outcome/graph-state.ts";
import { DispatchBudgetExhaustedError } from "../../../src/graph/outcome/runtime-internals.ts";
import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import { dispatchEffectIdOf } from "../../../src/graph/outcome/dispatch-effects.ts";
import type { CompiledPlan } from "../../../src/graph/compiler/plan.ts";
import type { AcceptedDecision } from "../../../src/graph/outcome/acceptance.ts";
import type {
  AcceptanceLedgerTx,
  GraphStateRecord,
} from "../../../src/graph/ledger/types.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import type { OutcomeRuntimeBudget } from "../../../src/graph/outcome/runtime-budget.ts";
import type { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import type { AttemptCredentialSource } from "../../../src/graph/outcome/attempt-credential.ts";
import type { HostInvocationIdentity } from "../../../src/graph/outcome/host-identity.ts";
import type { JustAcceptedResult } from "../../../src/graph/outcome/inputs.ts";

function compile(
  name: string,
  nodes: readonly Record<string, unknown>[],
  edges: readonly Record<string, unknown>[] = [],
): CompiledPlan {
  return buildDeclaredOutcomeGraph({
    declaration: { version: 3, name, nodes, edges } as never,
  }).plan;
}

const TWO_NODE = compile(
  "graph.reduce",
  [
    { id: "work", agent: "agent-work", prompt: "do it", outcomes: [{ id: "done" }] },
    { id: "ship", agent: "agent-ship", prompt: "ship it", outcomes: [{ id: "delivered" }] },
  ],
  [{ from: "work", to: "ship", outcome: "done" }],
);

const SINGLE_NODE = compile(
  "graph.reduce-single",
  [{ id: "work", agent: "agent-work", prompt: "do it", outcomes: [{ id: "done" }] }],
);

const INPUT_NODE = compile(
  "graph.reduce-input",
  [
    { id: "work", agent: "agent-work", prompt: "do it", outcomes: [{ id: "done" }] },
    {
      id: "ship",
      agent: "agent-ship",
      prompt: "ship it",
      outcomes: [{ id: "delivered" }],
      inputs: [{ from: "work", outcome: "done" }],
    },
  ],
  [{ from: "work", to: "ship", outcome: "done" }],
);

function initialState(plan: CompiledPlan, dispatched: string, options: {
  attemptSeq?: number;
  settled?: string;
  outcomeId?: string;
  dispatchIdentity?: HostInvocationIdentity;
} = {}): OutcomeGraphState {
  const attemptSeq = options.attemptSeq ?? 1;
  const nodes = plan.nodes.map((node) => {
    if (node.id === dispatched) {
      if (options.settled === node.id) {
        return {
          nodeId: node.id,
          status: "settled",
          attemptId: `${node.id}#${attemptSeq}`,
          attemptSeq,
          attemptCredentialDigest: attemptCredentialDigest("credential-" + node.id),
          ...(options.dispatchIdentity === undefined
            ? {}
            : { dispatchIdentity: options.dispatchIdentity }),
          outcomeId: options.outcomeId ?? "done",
          dispatchedAt: 1,
          settledAt: 2,
          arrivals: [],
        };
      }
      return {
        nodeId: node.id,
        status: "dispatched",
        attemptId: `${node.id}#${attemptSeq}`,
        attemptSeq,
        attemptCredentialDigest: attemptCredentialDigest("credential-" + node.id),
        ...(options.dispatchIdentity === undefined
          ? {}
          : { dispatchIdentity: options.dispatchIdentity }),
        dispatchedAt: 1,
        arrivals: [],
      };
    }
    return { nodeId: node.id, status: "pending", arrivals: [] };
  });
  return {
    bodyVersion: CURRENT_OUTCOME_STATE_BODY,
    graphId: plan.graphId,
    planRevision: plan.planRevision,
    phase: "executing",
    nodes,
    loopTraversals: {},
    attemptSeq,
    loopProgress: {},
  } as unknown as OutcomeGraphState;
}

function record(state: OutcomeGraphState, options: {
  runId?: string;
  planRevision?: string;
  graphId?: string;
} = {}): GraphStateRecord {
  return {
    graphId: options.graphId ?? state.graphId,
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    planRevision: options.planRevision ?? state.planRevision,
    body: state,
    updatedAt: 5,
  } as GraphStateRecord;
}

function acceptedDecision(
  plan: CompiledPlan,
  nodeId = "work",
  attemptSeq = 1,
  outcomeId = "done",
): AcceptedDecision {
  return {
    kind: "accepted",
    identity: {
      graphId: plan.graphId,
      attemptId: `${nodeId}#${attemptSeq}`,
      submissionId: "submission:x",
    },
    planRevision: plan.planRevision,
    proposalDigest: "digest",
    nodeId,
    outcomeId,
    requirements: [],
  } as AcceptedDecision;
}

function contextFixture(plan: CompiledPlan, options: {
  order?: string[];
  reserve?: (intentAttemptId: string) => unknown;
  payload?: (intent: unknown) => unknown;
  releaseThrows?: boolean;
} = {}) {
  const order = options.order ?? [];
  const reserveDispatchIn = vi.fn((
    _tx: unknown,
    _runId: string,
    _nodeId: string,
    attemptId: string,
    _at: number,
  ) => {
    order.push(`reserve:${attemptId}`);
    return options.reserve?.(attemptId);
  });
  const releaseDispatchClaim = vi.fn(() => {
    order.push("release");
    if (options.releaseThrows === true) throw new Error("release failed");
  });
  const budget = {
    reserveDispatchIn,
    releaseDispatchClaim,
  } as unknown as OutcomeRuntimeBudget;
  const dispatchPayloadOf = vi.fn((intent: unknown) => {
    order.push("payload");
    return options.payload?.(intent) ?? { payloadFor: (intent as { attemptId: string }).attemptId };
  });
  const recovery = { dispatchPayloadOf } as unknown as OutcomeDispatchRecovery;
  const credentialSource = vi.fn((binding: { attemptId: string }) => {
    order.push(`credential:${binding.attemptId}`);
    return "credential-" + binding.attemptId;
  }) as AttemptCredentialSource & ReturnType<typeof vi.fn>;
  const context: ReduceContext = {
    graphId: plan.graphId,
    plan,
    planRevision: plan.planRevision,
    budget,
    recovery,
    credentialSource,
  };
  return { context, budget, recovery, credentialSource, reserveDispatchIn, releaseDispatchClaim, dispatchPayloadOf, order };
}

function txFixture(options: {
  record?: GraphStateRecord;
  acceptedEvents?: readonly { attemptId: string }[];
  order?: string[];
  readGraphState?: () => GraphStateRecord | undefined;
} = {}) {
  const order = options.order ?? [];
  const readGraphState = vi.fn(() => {
    order.push("readGraphState");
    return options.readGraphState === undefined ? options.record : options.readGraphState();
  });
  const acceptedEvents = vi.fn((_graphId: string) => {
    order.push("acceptedEvents");
    return options.acceptedEvents ?? [];
  });
  const tx = {
    readGraphState,
    acceptedEvents,
    readAcceptedResult: vi.fn(() => undefined),
  } as unknown as AcceptanceLedgerTx;
  return { tx, readGraphState, acceptedEvents };
}

function commitTxFixture(order: string[] = []) {
  const writeGraphState = vi.fn((record: GraphStateRecord) => {
    order.push("writeState");
    if (order.includes("throwWrite")) throw new Error("write failed");
  });
  const markEffectDone = vi.fn(() => {
    order.push("markEffectDone");
  });
  return {
    tx: { writeGraphState, markEffectDone } as unknown as AcceptanceLedgerTx,
    writeGraphState,
    markEffectDone,
  };
}

describe("reduceInTransaction success and successor arming", () => {
  it("advances the graph, mints the successor credential and projects one effect", () => {
    const order: string[] = [];
    const state = initialState(TWO_NODE, "work");
    const fixture = contextFixture(TWO_NODE, { order });
    const fixtureTx = txFixture({ record: record(state, { runId: "run-1" }), order });
    const decision = acceptedDecision(TWO_NODE);
    const input: ReduceInput = {
      decision,
      now: 200,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    };
    const joined = reduceInTransaction(fixture.context, fixtureTx.tx, input);
    expect(order).toEqual([
      "readGraphState",
      "credential:ship#2",
      "payload",
    ]);
    expect(fixtureTx.readGraphState).toHaveBeenCalledWith(TWO_NODE.graphId);
    expect(fixtureTx.acceptedEvents).not.toHaveBeenCalled();
    expect(fixture.credentialSource).toHaveBeenCalledTimes(1);
    const binding = fixture.credentialSource.mock.calls[0]![0];
    expect(binding).toEqual({
      graphId: TWO_NODE.graphId,
      nodeId: "ship",
      attemptId: "ship#2",
      planRevision: TWO_NODE.planRevision,
      permission: "submit-outcome",
    });
    expect(Object.isFrozen(binding)).toBe(true);

    expect(Object.keys(joined)).toEqual(["result", "advance"]);
    expect(Object.keys(joined.result)).toEqual(["effects", "settle"]);
    expect(joined.advance).toBeDefined();
    const advance = joined.advance!;
    expect(advance.dispatches).toHaveLength(1);
    const intent = advance.dispatches[0]!;
    expect(intent).toMatchObject({
      nodeId: "ship",
      attemptId: "ship#2",
      agent: "agent-ship",
      prompt: "ship it",
      credential: "credential-ship#2",
      inputs: [],
    });
    expect(Object.isFrozen(intent)).toBe(true);
    expect(fixture.dispatchPayloadOf).toHaveBeenCalledTimes(1);
    expect(fixture.dispatchPayloadOf.mock.calls[0]![0]).toBe(intent);

    const effects = joined.result.effects!;
    expect(effects).toEqual([{
      effectId: dispatchEffectIdOf("ship#2"),
      attemptId: "ship#2",
      kind: "dispatch",
      payload: { payloadFor: "ship#2" },
    }]);
    expect(Object.keys(effects[0]!)).toEqual(["effectId", "attemptId", "kind", "payload"]);
    expect(Object.isFrozen(effects)).toBe(true);
    expect(Object.isFrozen(effects[0])).toBe(false);

    const work = advance.state.nodes.find((node) => node.nodeId === "work")!;
    expect(work).toMatchObject({
      status: "settled",
      outcomeId: "done",
      settledAt: 200,
    });
    const ship = advance.state.nodes.find((node) => node.nodeId === "ship")!;
    expect(ship).toMatchObject({
      status: "dispatched",
      attemptId: "ship#2",
      attemptSeq: 2,
      dispatchedAt: 200,
    });
    expect(advance.state.attemptSeq).toBe(2);
  });

  it("records the dispatch identity on the successor attempt and omits it when absent", () => {
    const identity = { sessionId: "session-1", agentId: "agent-1" } as HostInvocationIdentity;
    for (const withIdentity of [true, false]) {
      const fixture = contextFixture(TWO_NODE);
      const fixtureTx = txFixture({ record: record(initialState(TWO_NODE, "work")) });
      const joined = reduceInTransaction(fixture.context, fixtureTx.tx, {
        decision: acceptedDecision(TWO_NODE),
        now: 10,
        progress: [],
        dispatchIdentity: withIdentity ? identity : undefined,
        justAccepted: undefined,
      });
      const ship = joined.advance!.state.nodes.find((node) => node.nodeId === "ship")!;
      if (withIdentity) {
        expect(ship.status).toBe("dispatched");
        expect((ship as unknown as { dispatchIdentity: unknown }).dispatchIdentity).toBe(identity);
        expect(Object.keys(ship)).toContain("dispatchIdentity");
      } else {
        expect(Object.keys(ship)).not.toContain("dispatchIdentity");
      }
    }
  });

  it("arms a successor input from the just-accepted result overlay", () => {
    const order: string[] = [];
    const state = initialState(INPUT_NODE, "work");
    const fixture = contextFixture(INPUT_NODE, { order });
    const fixtureTx = txFixture({ record: record(state), order });
    const justAccepted: JustAcceptedResult = {
      attemptId: "work#1",
      facts: {
        outcomeId: "done",
        payload: { kind: "value", value: { answer: 42 } },
        artifacts: [],
      },
    };
    const joined = reduceInTransaction(fixture.context, fixtureTx.tx, {
      decision: acceptedDecision(INPUT_NODE),
      now: 20,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted,
    });
    const intent = joined.advance!.dispatches[0]!;
    expect(intent.inputs).toEqual([{
      from: "work",
      outcome: "done",
      attemptId: "work#1",
      payload: { kind: "value", value: { answer: 42 } },
      artifacts: [],
    }]);
    expect(intent.inputs[0]).toMatchObject({ attemptId: "work#1" });
    expect(Object.isFrozen(intent.inputs)).toBe(true);
    expect(joined.result.effects![0]!.payload).toEqual({ payloadFor: "ship#2" });
    expect(fixtureTx.acceptedEvents).not.toHaveBeenCalled();
  });
});

describe("reduceInTransaction settled and failure branches", () => {
  it("short-circuits a settled node only when the ledger corroborates it", () => {
    const settledState = initialState(SINGLE_NODE, "work", { settled: "work" });
    const accepted = txFixture({
      record: record(settledState),
      acceptedEvents: [{ attemptId: "work#1" }],
    });
    const fixture = contextFixture(SINGLE_NODE);
    const joined = reduceInTransaction(fixture.context, accepted.tx, {
      decision: acceptedDecision(SINGLE_NODE),
      now: 30,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    });
    expect(joined).toEqual({ result: {} });
    expect(Object.keys(joined.result)).toEqual([]);
    expect(joined.advance).toBeUndefined();
    expect(accepted.acceptedEvents).toHaveBeenCalledWith(SINGLE_NODE.graphId);
    expect(fixture.credentialSource).not.toHaveBeenCalled();
    expect(fixture.dispatchPayloadOf).not.toHaveBeenCalled();

    const uncorroborated = txFixture({ record: record(settledState), acceptedEvents: [] });
    expect(() => reduceInTransaction(fixture.context, uncorroborated.tx, {
      decision: acceptedDecision(SINGLE_NODE),
      now: 30,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    })).toThrow(OutcomeAdvanceRefusedError);
    try {
      reduceInTransaction(fixture.context, uncorroborated.tx, {
        decision: acceptedDecision(SINGLE_NODE),
        now: 30,
        progress: [],
        dispatchIdentity: undefined,
        justAccepted: undefined,
      });
    } catch (error) {
      const typed = error as OutcomeAdvanceRefusedError;
      expect(typed.code).toBe("state-ledger-disagreement");
      expect(typed.message).toContain('ledger holds no accepted event for attempt "work#1"');
    }
  });

  it("refuses a missing state snapshot with the ledger-disagreement code", () => {
    const fixtureTx = txFixture({ readGraphState: () => undefined });
    const fixture = contextFixture(SINGLE_NODE);
    let thrown: unknown;
    try {
      reduceInTransaction(fixture.context, fixtureTx.tx, {
        decision: acceptedDecision(SINGLE_NODE),
        now: 1,
        progress: [],
        dispatchIdentity: undefined,
        justAccepted: undefined,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OutcomeAdvanceRefusedError);
    expect((thrown as OutcomeAdvanceRefusedError).code).toBe("state-ledger-disagreement");
    expect((thrown as OutcomeAdvanceRefusedError).message).toContain(
      'sees no state snapshot for graph "graph.reduce-single"',
    );
  });

  it("refuses an unknown node before touching the ledger corroboration", () => {
    const state = initialState(SINGLE_NODE, "work");
    const fixtureTx = txFixture({ record: record(state) });
    const fixture = contextFixture(SINGLE_NODE);
    let thrown: unknown;
    try {
      reduceInTransaction(fixture.context, fixtureTx.tx, {
        decision: acceptedDecision(SINGLE_NODE, "ghost"),
        now: 1,
        progress: [],
        dispatchIdentity: undefined,
        justAccepted: undefined,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OutcomeAdvanceRefusedError);
    expect((thrown as OutcomeAdvanceRefusedError).code).toBe("unknown-node");
    expect((thrown as OutcomeAdvanceRefusedError).message).toContain('names node "ghost"');
    expect(fixtureTx.acceptedEvents).not.toHaveBeenCalled();
  });

  it("propagates the strict state reader's plan mismatch", () => {
    const state = initialState(SINGLE_NODE, "work");
    const fixtureTx = txFixture({ record: record(state, { planRevision: "other" }) });
    const fixture = contextFixture(SINGLE_NODE);
    let thrown: unknown;
    try {
      reduceInTransaction(fixture.context, fixtureTx.tx, {
        decision: acceptedDecision(SINGLE_NODE),
        now: 1,
        progress: [],
        dispatchIdentity: undefined,
        justAccepted: undefined,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OutcomeStateError);
    expect((thrown as OutcomeStateError).problem).toBe("state-plan-mismatch");
  });

  it("propagates an advance refusal unchanged and writes no effects", () => {
    const state = initialState(SINGLE_NODE, "work");
    const fixtureTx = txFixture({ record: record(state) });
    const fixture = contextFixture(SINGLE_NODE);
    const mismatched: AcceptedDecision = {
      ...acceptedDecision(SINGLE_NODE),
      identity: {
        graphId: SINGLE_NODE.graphId,
        attemptId: "work#9",
        submissionId: "submission:x",
      },
    };
    let thrown: unknown;
    try {
      reduceInTransaction(fixture.context, fixtureTx.tx, {
        decision: mismatched,
        now: 1,
        progress: [],
        dispatchIdentity: undefined,
        justAccepted: undefined,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(OutcomeAdvanceRefusedError);
    expect((thrown as OutcomeAdvanceRefusedError).code).toBe("attempt-mismatch");
    expect(fixture.dispatchPayloadOf).not.toHaveBeenCalled();
  });
});

describe("reduceInTransaction settle closure", () => {
  function successFixture(options: {
    plan?: CompiledPlan;
    state?: OutcomeGraphState;
    runId?: string;
    reserve?: (attemptId: string) => unknown;
  } = {}) {
    const plan = options.plan ?? TWO_NODE;
    const order: string[] = [];
    const context = contextFixture(plan, { order, reserve: options.reserve });
    const recordValue = record(
      options.state ?? initialState(plan, "work"),
      options.runId === undefined ? { runId: "run-1" } : { runId: options.runId },
    );
    const tx = txFixture({ record: recordValue, order });
    const joined = reduceInTransaction(context.context, tx.tx, {
      decision: acceptedDecision(plan),
      now: 200,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    });
    const commit = commitTxFixture(order);
    return { plan, joined, context, commit, order };
  }

  it("releases the settled claim, claims successors, writes state, then marks the effect done", () => {
    const fixture = successFixture();
    fixture.joined.result.settle!(fixture.commit.tx);
    expect(fixture.order).toEqual([
      "readGraphState",
      "credential:ship#2",
      "payload",
      "release",
      "reserve:ship#2",
      "writeState",
      "markEffectDone",
    ]);
    expect(fixture.context.releaseDispatchClaim).toHaveBeenCalledWith(
      fixture.commit.tx,
      "run-1",
      "work",
      "work#1",
      200,
    );
    expect(fixture.context.reserveDispatchIn).toHaveBeenCalledWith(
      fixture.commit.tx,
      "run-1",
      "ship",
      "ship#2",
      200,
    );
    expect(fixture.commit.writeGraphState).toHaveBeenCalledTimes(1);
    const written = fixture.commit.writeGraphState.mock.calls[0]![0] as GraphStateRecord;
    expect(written.body).toBe(fixture.joined.advance!.state);
    expect(written.updatedAt).toBe(200);
    expect(written.runId).toBeUndefined();
    expect(Object.isFrozen(written)).toBe(true);
    expect(fixture.commit.markEffectDone).toHaveBeenCalledWith(
      fixture.plan.graphId,
      dispatchEffectIdOf("work#1"),
    );
  });

  it("skips budget movement when the state record carries no run", () => {
    const order: string[] = [];
    const context = contextFixture(TWO_NODE, { order });
    const tx = txFixture({ record: record(initialState(TWO_NODE, "work")), order });
    const joined = reduceInTransaction(context.context, tx.tx, {
      decision: acceptedDecision(TWO_NODE),
      now: 7,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    });
    const commit = commitTxFixture(order);
    joined.result.settle!(commit.tx);
    expect(context.releaseDispatchClaim).not.toHaveBeenCalled();
    expect(context.reserveDispatchIn).not.toHaveBeenCalled();
    expect(order).toEqual([
      "readGraphState",
      "credential:ship#2",
      "payload",
      "writeState",
      "markEffectDone",
    ]);
  });

  it("throws the budget refusal and writes nothing when a successor claim is refused", () => {
    const refusal = { code: "budget-exhausted", path: "$.nodes.ship.budget", message: "no" };
    const fixture = successFixture({ reserve: () => refusal });
    const orderLength = fixture.order.length;
    let thrown: unknown;
    try {
      fixture.joined.result.settle!(fixture.commit.tx);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DispatchBudgetExhaustedError);
    expect((thrown as DispatchBudgetExhaustedError).refusal).toBe(refusal);
    expect(fixture.context.releaseDispatchClaim).toHaveBeenCalledTimes(1);
    expect(fixture.context.reserveDispatchIn).toHaveBeenCalledTimes(1);
    expect(fixture.commit.writeGraphState).not.toHaveBeenCalled();
    expect(fixture.commit.markEffectDone).not.toHaveBeenCalled();
    expect(fixture.order.slice(orderLength)).toEqual([
      "release",
      "reserve:ship#2",
    ]);
  });

  it("propagates a release failure before claims or writes", () => {
    const order: string[] = [];
    const context = contextFixture(TWO_NODE, { order, releaseThrows: true });
    const tx = txFixture({ record: record(initialState(TWO_NODE, "work"), { runId: "run-1" }), order });
    const joined = reduceInTransaction(context.context, tx.tx, {
      decision: acceptedDecision(TWO_NODE),
      now: 1,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    });
    const commit = commitTxFixture(order);
    expect(() => joined.result.settle!(commit.tx)).toThrow("release failed");
    expect(context.reserveDispatchIn).not.toHaveBeenCalled();
    expect(commit.writeGraphState).not.toHaveBeenCalled();
    expect(commit.markEffectDone).not.toHaveBeenCalled();
  });

  it("propagates a state write failure before the effect transition", () => {
    const order: string[] = [];
    const context = contextFixture(TWO_NODE, { order });
    const tx = txFixture({ record: record(initialState(TWO_NODE, "work"), { runId: "run-1" }), order });
    const joined = reduceInTransaction(context.context, tx.tx, {
      decision: acceptedDecision(TWO_NODE),
      now: 1,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    });
    const commit = commitTxFixture(order);
    commit.writeGraphState.mockImplementation(() => {
      order.push("writeState");
      throw new Error("write failed");
    });
    expect(() => joined.result.settle!(commit.tx)).toThrow("write failed");
    expect(commit.markEffectDone).not.toHaveBeenCalled();
  });

  it("settles a terminal single-node outcome with no dispatch intents", () => {
    const order: string[] = [];
    const context = contextFixture(SINGLE_NODE, { order });
    const tx = txFixture({ record: record(initialState(SINGLE_NODE, "work")), order });
    const joined = reduceInTransaction(context.context, tx.tx, {
      decision: acceptedDecision(SINGLE_NODE),
      now: 9,
      progress: [],
      dispatchIdentity: undefined,
      justAccepted: undefined,
    });
    expect(joined.advance!.dispatches).toEqual([]);
    expect(joined.result.effects).toEqual([]);
    expect(Object.isFrozen(joined.result.effects)).toBe(true);
    expect(joined.advance!.state.phase).toBe("complete");
    const commit = commitTxFixture(order);
    joined.result.settle!(commit.tx);
    expect(context.credentialSource).not.toHaveBeenCalled();
    expect(context.dispatchPayloadOf).not.toHaveBeenCalled();
    expect(context.reserveDispatchIn).not.toHaveBeenCalled();
    expect(commit.markEffectDone).toHaveBeenCalledWith(
      SINGLE_NODE.graphId,
      dispatchEffectIdOf("work#1"),
    );
  });
});
