/**
 * Tests for the extracted re-execution preparation and successor mint:
 * refusal ordering/messages, terminal and blocking-effect rules, lazy state
 * verification, and the conditional successor transaction steps.
 */
import { describe, expect, it, vi } from "vitest";
import {
  mintSuccessorRunInTransaction,
  prepareReexecution,
  type ReexecutionPreparationInput,
} from "../../../src/graph/outcome/runtime-reexecution.ts";
import {
  ReexecutionRacedError,
  reexecutionRunIdentityOf,
} from "../../../src/graph/outcome/runtime-readings.ts";
import { StartGuardRefusedError, DispatchBudgetExhaustedError } from "../../../src/graph/outcome/runtime-internals.ts";
import { ledgerReadRefusal } from "../../../src/graph/outcome/runtime-refusals.ts";
import { CURRENT_OUTCOME_STATE_BODY } from "../../../src/graph/outcome/graph-state.ts";
import { attemptCredentialDigest } from "../../../src/graph/outcome/attempt-credential.ts";
import { dispatchEffectIdOf } from "../../../src/graph/outcome/dispatch-effects.ts";
import { buildDeclaredOutcomeGraph } from "../../../src/graph/tools/declare-graph.ts";
import type { CompiledPlan } from "../../../src/graph/compiler/plan.ts";
import type {
  AcceptanceLedger,
  AcceptanceLedgerTx,
  GraphStateRecord,
  PendingEffectRecord,
  RunIdentityRecord,
  StoredRunIdentity,
} from "../../../src/graph/ledger/types.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import type { OutcomeRuntimeRefusal } from "../../../src/graph/outcome/refusal.ts";
import type { OutcomeDispatchRecovery } from "../../../src/graph/outcome/runtime-recovery.ts";
import type { OutcomeRuntimeBudget } from "../../../src/graph/outcome/runtime-budget.ts";
import type { AttemptCredentialSource } from "../../../src/graph/outcome/attempt-credential.ts";
import type { RunMintContext } from "../../../src/graph/outcome/runtime-run-mint.ts";

const PLAN: CompiledPlan = buildDeclaredOutcomeGraph({
  declaration: {
    version: 3,
    name: "graph.reexecute",
    nodes: [{ id: "work", agent: "agent", prompt: "prompt", outcomes: [{ id: "done" }] }],
    edges: [],
  },
}).plan;

function stateRecord(
  options: {
    phase?: OutcomeGraphState["phase"];
    attemptSeq?: number;
    planRevision?: string;
    nodes?: OutcomeGraphState["nodes"];
    body?: unknown;
  } = {},
): GraphStateRecord {
  const phase = options.phase ?? "complete";
  const attemptSeq = options.attemptSeq ?? 1;
  const body = "body" in options ? options.body : {
    bodyVersion: CURRENT_OUTCOME_STATE_BODY,
    graphId: PLAN.graphId,
    planRevision: PLAN.planRevision,
    phase,
    nodes: options.nodes ?? [{
      nodeId: "work",
      status: "settled",
      attemptId: "work#1",
      attemptSeq: 1,
      attemptCredentialDigest: attemptCredentialDigest("credential"),
      outcomeId: "done",
      dispatchedAt: 1,
      settledAt: 2,
      arrivals: [],
    }],
    loopTraversals: {},
    attemptSeq,
    loopProgress: {},
  };
  return {
    graphId: PLAN.graphId,
    planRevision: options.planRevision ?? PLAN.planRevision,
    body,
    updatedAt: 5,
  } as GraphStateRecord;
}

function storedRun(overrides: Partial<StoredRunIdentity> = {}): StoredRunIdentity {
  return {
    graphId: PLAN.graphId,
    runId: "run-1",
    runSeq: 1,
    startedAt: 1,
    planRevision: PLAN.planRevision,
    ...overrides,
  };
}

function prepareFixture(options: {
  runs?: Record<string, unknown> | null;
  order?: string[];
  run?: StoredRunIdentity;
  orderRecord?: { successorRunId?: string } | null;
  readState?: unknown;
  control?: unknown;
  effects?: readonly PendingEffectRecord[] | (() => readonly PendingEffectRecord[]);
  cancellations?: readonly string[] | (() => readonly string[]);
  at?: number;
} = {}) {
  const order = options.order ?? [];
  const readRun = vi.fn((graphId: string) => {
    order.push("readRun");
    return "run" in options ? options.run : storedRun();
  });
  const readReexecution = vi.fn((graphId: string, runId: string) => {
    order.push("readReexecution");
    if (options.orderRecord === null) return undefined;
    return options.orderRecord ?? { graphId, runId, reason: "retry", decidedAt: 1 };
  });
  const readRunControlOf = vi.fn((graphId: string, runId: string) => {
    order.push("readRunControlOf");
    return options.control;
  });
  const runs = options.runs === null ? undefined : {
    readRun,
    readReexecution,
    readRunControlOf,
    ...(options.runs ?? {}),
  };
  const pendingEffects = vi.fn((graphId: string, runId?: string) => {
    order.push("pendingEffects");
    if (typeof options.effects === "function") return options.effects();
    return options.effects ?? [];
  });
  const confirmedCancelAttempts = vi.fn((graphId: string, runId?: string) => {
    order.push("confirmedCancelAttempts");
    if (typeof options.cancellations === "function") return options.cancellations();
    return options.cancellations ?? [];
  });
  const ledger = {
    ...(runs === undefined ? {} : { runs }),
    pendingEffects,
    confirmedCancelAttempts,
  } as unknown as AcceptanceLedger;
  const readStateRecord = vi.fn(() => {
    order.push("readStateRecord");
    if (options.readState !== undefined) return options.readState as never;
    return { record: stateRecord() };
  });
  const input: ReexecutionPreparationInput = {
    graphId: PLAN.graphId,
    plan: PLAN,
    planRevision: PLAN.planRevision,
    at: options.at ?? 500,
    ledger,
    readStateRecord,
  };
  return {
    input,
    ledger,
    runs,
    readRun,
    readReexecution,
    readRunControlOf,
    pendingEffects,
    confirmedCancelAttempts,
    readStateRecord,
    order,
  };
}

function refusalOf(result: ReturnType<typeof prepareReexecution>) {
  expect(result.kind).toBe("refusal");
  if (result.kind !== "refusal") throw new Error("expected refusal");
  expect(result.result.kind).toBe("refused");
  if (result.result.kind !== "refused") throw new Error("expected refused result");
  expect(result.result.refusals).toHaveLength(1);
  const refusal = result.result.refusals[0]!;
  expect(Object.keys(refusal)).toEqual(
    refusal.path === undefined ? ["code", "message"] : ["code", "path", "message"],
  );
  return refusal;
}

describe("prepareReexecution refusals", () => {
  it("refuses a substrate without a run surface", () => {
    const fixture = prepareFixture({ runs: null });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual({
      code: "reexecution-not-authorized",
      path: "$.graphId",
      message:
        "outcome-runtime: this substrate holds no run/control surface, so it can hold neither " +
        "a run identity nor the trusted order a re-execution requires — nothing was re-executed",
    });
    expect(fixture.readStateRecord).not.toHaveBeenCalled();
  });

  it("refuses an unstarted graph and a run without a trusted order", () => {
    const unstarted = prepareFixture({ run: undefined });
    const missingRun = refusalOf(prepareReexecution(unstarted.input));
    expect(missingRun).toEqual({
      code: "graph-not-started",
      path: "$.graphId",
      message:
        'outcome-runtime: graph "graph.reexecute" holds no run identity, so there is no ' +
        "terminal run to re-execute",
    });
    expect(unstarted.readReexecution).not.toHaveBeenCalled();
    expect(unstarted.readStateRecord).not.toHaveBeenCalled();

    const unordered = prepareFixture({ orderRecord: null });
    const noOrder = refusalOf(prepareReexecution(unordered.input));
    expect(noOrder).toEqual({
      code: "reexecution-not-authorized",
      path: "$.runId",
      message:
        'outcome-runtime: run "run-1" of graph "graph.reexecute" carries no trusted order to be ' +
        "re-executed, and a new run is a trusted decision rather than a side effect of reading " +
        "— apply the run-scoped \"retry\" control command first, and nothing was re-executed",
    });
    expect(unordered.readStateRecord).not.toHaveBeenCalled();
  });

  it("refuses a run recorded under a different plan revision", () => {
    const fixture = prepareFixture({
      run: storedRun({ planRevision: "other-plan-revision" }),
    });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual({
      code: "plan-revision-mismatch",
      path: "$.planRevision",
      message:
        'outcome-runtime: run "run-1" of graph "graph.reexecute" was recorded under plan ' +
        'revision "other-plan-revision", but this runtime carries plan revision "' +
        PLAN.planRevision +
        '" — a re-executed run may only repeat the plan revision its predecessor executed, ' +
        "because the durable store keeps no plan body per historical run; a changed plan is " +
        "refused rather than minting a run no reader could decode, and nothing was re-executed",
    });
    expect(fixture.readReexecution).not.toHaveBeenCalled();
    expect(fixture.readStateRecord).not.toHaveBeenCalled();
  });

  it("refuses an already-consumed order as a race before reading state", () => {
    const fixture = prepareFixture({ orderRecord: { successorRunId: "run-2" } });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual({
      code: "reexecution-raced",
      path: "$.runId",
      message:
        'outcome-runtime: run "run-1" was already re-executed as run "run-2" while this call ' +
        "saw it as current — nothing was written; re-read the graph to address the run that stands",
    });
    expect(fixture.readStateRecord).not.toHaveBeenCalled();
  });

  it("returns a state-read refusal by reference", () => {
    const refusal: OutcomeRuntimeRefusal = { code: "unreadable-state", message: "state bad" };
    const fixture = prepareFixture({ readState: { refusal } });
    const result = prepareReexecution(fixture.input);
    expect(result.kind).toBe("refusal");
    if (result.kind !== "refusal") throw new Error("expected refusal");
    if (result.result.kind !== "refused") throw new Error("expected refused result");
    expect(result.result).toEqual({ kind: "refused", refusals: [refusal] });
    expect(result.result.refusals[0]).toBe(refusal);
    expect(fixture.readRunControlOf).not.toHaveBeenCalled();
    expect(fixture.pendingEffects).not.toHaveBeenCalled();
  });

  it("refuses a missing snapshot and an unreadable raw position", () => {
    const missing = prepareFixture({ readState: { record: undefined } });
    const noRecord = refusalOf(prepareReexecution(missing.input));
    expect(noRecord).toEqual({
      code: "unreadable-state",
      path: "$.graphId",
      message:
        'outcome-runtime: run "run-1" of graph "graph.reexecute" holds no state snapshot, so ' +
        "neither its terminal position nor its attempt counter can be established — nothing " +
        "was re-executed",
    });
    expect(missing.readRunControlOf).not.toHaveBeenCalled();

    for (const body of [
      null,
      [],
      { phase: "executing" },
      { phase: "bogus", attemptSeq: 1 },
      { phase: "complete", attemptSeq: -1 },
      { phase: "complete", attemptSeq: 1.5 },
      { phase: "complete", attemptSeq: "1" },
    ]) {
      const fixture = prepareFixture({ readState: { record: stateRecord({ body }) } });
      const refusal = refusalOf(prepareReexecution(fixture.input));
      expect(refusal).toEqual({
        code: "unreadable-state",
        path: "$.body",
        message:
          'outcome-runtime: the state snapshot of run "run-1" does not carry a readable phase ' +
          "and attempt counter, so a successor run cannot continue its attempt sequence " +
          "without risking an attempt id collision — nothing was re-executed",
      });
      expect(fixture.readRunControlOf).not.toHaveBeenCalled();
    }
  });

  it("refuses a non-terminal run unless a control fact ends it", () => {
    const fixture = prepareFixture({
      readState: { record: stateRecord({ phase: "executing" }) },
    });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual({
      code: "reexecution-not-terminal",
      path: "$.runId",
      message:
        'outcome-runtime: run "run-1" of graph "graph.reexecute" is executing and carries no ' +
        "control fact, so it is still executing — re-executing the graph would run nodes this " +
        "run has not finished; a node-scoped \"retry\" is the command for a live run, and " +
        "nothing was re-executed",
    });
    expect(fixture.readRunControlOf).toHaveBeenCalledWith(PLAN.graphId, "run-1");
    expect(fixture.pendingEffects).not.toHaveBeenCalled();
    expect(fixture.confirmedCancelAttempts).not.toHaveBeenCalled();

    const controlled = prepareFixture({
      readState: { record: stateRecord({ phase: "executing" }) },
      control: { graphId: PLAN.graphId, runId: "run-1", command: "cancel" },
    });
    const prepared = prepareReexecution(controlled.input);
    expect(prepared.kind).toBe("prepared");
    expect(controlled.pendingEffects).toHaveBeenCalledWith(PLAN.graphId, "run-1");
  });

  it("maps a ledger effect read failure to unreadable-state and stops", () => {
    const error = new Error("effects exploded");
    const fixture = prepareFixture({ effects: () => { throw error; } });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual(ledgerReadRefusal(PLAN.graphId, error));
    expect(refusal.message).toContain("effects exploded");
    expect(fixture.confirmedCancelAttempts).not.toHaveBeenCalled();
  });

  it("maps a cancellation read failure after the effects read", () => {
    const error = new Error("cancellations exploded");
    const fixture = prepareFixture({ cancellations: () => { throw error; } });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual(ledgerReadRefusal(PLAN.graphId, error));
    expect(fixture.pendingEffects).toHaveBeenCalledTimes(1);
  });

  function effect(attemptId: string, options: {
    kind?: string;
    status?: PendingEffectRecord["status"];
    effectId?: string;
  } = {}): PendingEffectRecord {
    return {
      graphId: PLAN.graphId,
      effectId: options.effectId ?? "dispatch:" + attemptId,
      attemptId,
      kind: options.kind ?? "dispatch",
      payload: {},
      createdAt: 1,
      status: options.status ?? "pending",
    };
  }

  it("refuses effects whose external work is still live in an unverifiable state", () => {
    const fixture = prepareFixture({
      readState: { record: stateRecord({ planRevision: "old-revision" }) },
      effects: [
        effect("work#1", { status: "started" }),
        effect("other#2", { effectId: "dispatch:other#2" }),
        effect("notify", { kind: "notify" }),
      ],
    });
    const refusal = refusalOf(prepareReexecution(fixture.input));
    expect(refusal).toEqual({
      code: "reexecution-unsettled-effects",
      path: "$.runId",
      message:
        'outcome-runtime: run "run-1" of graph "graph.reexecute" still owes external work ' +
        "whose fate is unknown — dispatch:work#1 (attempt work#1, started), " +
        "dispatch:other#2 (attempt other#2, pending) — so re-executing the graph could run a " +
        "side effect that is still live; a platform-confirmed cancellation of those attempts " +
        "clears them, and nothing was re-executed",
    });
  });

  it("clears blocked effects with a confirmed cancellation or a verified settled state", () => {
    const cancelled = prepareFixture({
      readState: { record: stateRecord({ planRevision: "old-revision" }) },
      effects: [effect("work#1")],
      cancellations: ["work#1"],
    });
    expect(prepareReexecution(cancelled.input).kind).toBe("prepared");

    const settledState = prepareFixture({
      effects: [effect("work#1"), effect("ghost#5"), effect("notify", { kind: "notify" })],
    });
    expect(prepareReexecution(settledState.input).kind).toBe("prepared");

    const inFlightState = stateRecord({
      phase: "stopped",
      nodes: [{
        nodeId: "work",
        status: "dispatched",
        attemptId: "work#1",
        attemptSeq: 1,
        attemptCredentialDigest: attemptCredentialDigest("credential"),
        dispatchedAt: 1,
        arrivals: [],
      }],
    });
    const inFlight = prepareFixture({ readState: { record: inFlightState }, effects: [effect("work#1")] });
    const refusal = refusalOf(prepareReexecution(inFlight.input));
    expect(refusal.code).toBe("reexecution-unsettled-effects");

    // A CANCELLED node is still an in-flight attempt: a run-wide stop that the
    // platform never confirmed leaves the dispatch effect open, so the
    // re-execution is refused until the cancellation is confirmed.
    const cancelledState = stateRecord({
      body: {
        bodyVersion: CURRENT_OUTCOME_STATE_BODY,
        graphId: PLAN.graphId,
        planRevision: PLAN.planRevision,
        phase: "stopped",
        nodes: [{
          nodeId: "work",
          status: "cancelled",
          attemptId: "work#1",
          attemptSeq: 1,
          attemptCredentialDigest: attemptCredentialDigest("credential"),
          dispatchedAt: 1,
          cancelledAt: 2,
          arrivals: [],
        }],
        loopTraversals: {},
        attemptSeq: 1,
        stop: { reason: "control-stopped", command: "cancel", stoppedAt: 2 },
        loopProgress: {},
      },
    });
    const cancelledInFlight = prepareFixture({
      readState: { record: cancelledState },
      effects: [effect("work#1")],
    });
    const cancelledRefusal = refusalOf(prepareReexecution(cancelledInFlight.input));
    expect(cancelledRefusal.code).toBe("reexecution-unsettled-effects");
    expect(cancelledRefusal.message).toContain("dispatch:work#1");

    // A platform-CONFIRMED cancellation clears the same row.
    const confirmed = prepareFixture({
      readState: { record: cancelledState },
      effects: [effect("work#1")],
      cancellations: ["work#1"],
    });
    expect(prepareReexecution(confirmed.input).kind).toBe("prepared");
  });
});

describe("prepareReexecution prepared answer", () => {
  it("reads in the fixed order and returns run/position/successor identity", () => {
    const order: string[] = [];
    const run = storedRun({ runSeq: 4 });
    const fixture = prepareFixture({
      order,
      run,
      readState: { record: stateRecord({ phase: "complete", attemptSeq: 9 }) },
      effects: [],
      cancellations: [],
      at: 777,
    });
    const result = prepareReexecution(fixture.input);
    expect(result.kind).toBe("prepared");
    if (result.kind !== "prepared") throw new Error("expected prepared");
    expect(Object.keys(result)).toEqual(["kind", "run", "position", "successorRunId"]);
    expect(result.run).toBe(run);
    expect(result.position).toEqual({ phase: "complete", attemptSeq: 9 });
    expect(Object.keys(result.position)).toEqual(["phase", "attemptSeq"]);
    expect(Object.isFrozen(result.position)).toBe(true);
    expect(result.successorRunId).toBe(
      reexecutionRunIdentityOf(PLAN.graphId, 777, 5),
    );
    expect(result.successorRunId).toBe("graph.reexecute@777+5");
    expect(fixture.order).toEqual([
      "readRun",
      "readReexecution",
      "readStateRecord",
      "readRunControlOf",
      "pendingEffects",
      "confirmedCancelAttempts",
    ]);
    expect(fixture.readRun).toHaveBeenCalledWith(PLAN.graphId);
    expect(fixture.readReexecution).toHaveBeenCalledWith(PLAN.graphId, "run-1");
    expect(fixture.readRunControlOf).toHaveBeenCalledWith(PLAN.graphId, "run-1");
    expect(fixture.pendingEffects).toHaveBeenCalledWith(PLAN.graphId, "run-1");
    expect(fixture.confirmedCancelAttempts).toHaveBeenCalledWith(PLAN.graphId, "run-1");
  });

  it("treats stopped phase as terminal without reading a control fact being present", () => {
    const fixture = prepareFixture({
      readState: { record: stateRecord({ phase: "stopped" }) },
      control: undefined,
    });
    const result = prepareReexecution(fixture.input);
    expect(result.kind).toBe("prepared");
    if (result.kind !== "prepared") throw new Error("expected prepared");
    expect(result.position.phase).toBe("stopped");
    expect(fixture.readRunControlOf).toHaveBeenCalledTimes(1);
  });
});

function planFake(): CompiledPlan {
  return {
    graphId: PLAN.graphId,
    planRevision: PLAN.planRevision,
    nodes: [{
      id: "work",
      agent: "agent",
      prompt: "prompt",
      outcomes: [{ id: "done", acceptance: [] }],
    }],
    edges: [],
    loopGroups: [],
  } as unknown as CompiledPlan;
}

function mintFixture(options: {
  order?: string[];
  runs?: boolean;
  successor?: StoredRunIdentity | undefined;
  marked?: boolean | undefined;
  reserve?: unknown;
} = {}) {
  const order = options.order ?? [];
  const runs = options.runs === false ? undefined : {
    mintNextRun: vi.fn((record: RunIdentityRecord, afterRunId: string) => {
      order.push("mintNextRun");
      return "successor" in options ? options.successor : { ...record, runSeq: 2 };
    }),
    markReexecutionExecuted: vi.fn((graphId: string, runId: string, successor: string, at: number) => {
      order.push("markReexecutionExecuted");
      return "marked" in options ? options.marked : true;
    }),
    mintRun: vi.fn((record: RunIdentityRecord) => {
      order.push("mintRun");
      return { ...record, runSeq: 2 };
    }),
  };
  const budget = {
    reserveDispatchIn: vi.fn(() => {
      order.push("reserve");
      return options.reserve;
    }),
  } as unknown as OutcomeRuntimeBudget;
  const recovery = {
    dispatchRequestOf: vi.fn(() => {
      order.push("request");
      return { request: true };
    }),
    dispatchTargetOf: vi.fn(() => {
      order.push("target");
      return { target: true };
    }),
  } as unknown as OutcomeDispatchRecovery;
  const credentialSource = vi.fn(() => {
    order.push("credential");
    return "credential";
  }) as AttemptCredentialSource & ReturnType<typeof vi.fn>;
  const context: RunMintContext = {
    graphId: PLAN.graphId,
    planRevision: PLAN.planRevision,
    plan: planFake(),
    budget,
    credentialSource,
    recovery,
  };
  const writeGraphState = vi.fn((_record: GraphStateRecord) => {
    order.push("writeState");
  });
  const writeEffect = vi.fn(() => {
    order.push("writeEffect");
  });
  const tx = {
    ...(runs === undefined ? {} : { runs }),
    writeGraphState,
    writeEffect,
  } as unknown as AcceptanceLedgerTx;
  return {
    context,
    tx,
    runs,
    budget,
    recovery,
    credentialSource,
    writeGraphState,
    writeEffect,
    order,
  };
}

function mintInput(overrides: {
  beforeStart?: (tx: AcceptanceLedgerTx) => OutcomeRuntimeRefusal | undefined;
  dispatchIdentity?: { sessionId: string; agent: string };
  position?: { attemptSeq: number };
  run?: StoredRunIdentity;
} = {}) {
  return {
    at: 1_000,
    successorRunId: "graph.reexecute@1000+2",
    run: overrides.run ?? storedRun({ runSeq: 1 }),
    dispatchIdentity: overrides.dispatchIdentity as never,
    position: overrides.position ?? { attemptSeq: 3 },
    ...(overrides.beforeStart === undefined ? {} : { beforeStart: overrides.beforeStart }),
  };
}

describe("mintSuccessorRunInTransaction", () => {
  it("runs beforeStart first, mints the successor link and then mints the run", () => {
    const order: string[] = [];
    const fixture = mintFixture({ order });
    const beforeStart = vi.fn(() => {
      order.push("beforeStart");
      return undefined;
    });
    const result = mintSuccessorRunInTransaction(fixture.context, fixture.tx, mintInput({ beforeStart }));
    expect(order).toEqual([
      "beforeStart",
      "mintNextRun",
      "markReexecutionExecuted",
      "mintRun",
      "reserve",
      "credential",
      "request",
      "target",
      "writeState",
      "writeEffect",
    ]);
    expect(beforeStart).toHaveBeenCalledWith(fixture.tx);
    expect(fixture.runs!.mintNextRun).toHaveBeenCalledWith({
      graphId: PLAN.graphId,
      runId: "graph.reexecute@1000+2",
      startedAt: 1_000,
      planRevision: PLAN.planRevision,
    }, "run-1");
    const nextArgs = (fixture.runs!.mintNextRun as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(Object.keys(nextArgs[0] as RunIdentityRecord)).toEqual([
      "graphId", "runId", "startedAt", "planRevision",
    ]);
    expect(fixture.runs!.markReexecutionExecuted).toHaveBeenCalledWith(
      PLAN.graphId,
      "run-1",
      "graph.reexecute@1000+2",
      1_000,
    );
    expect(fixture.runs!.mintRun).toHaveBeenCalledWith({
      graphId: PLAN.graphId,
      runId: "graph.reexecute@1000+2",
      startedAt: 1_000,
      planRevision: PLAN.planRevision,
    });
    expect(fixture.budget.reserveDispatchIn).toHaveBeenCalledWith(
      fixture.tx,
      "graph.reexecute@1000+2",
      "work",
      "work#4",
      1_000,
    );
    expect(result.state.attemptSeq).toBe(4);
    expect(result.state.nodes[0]).toMatchObject({ attemptId: "work#4", attemptSeq: 4 });
    expect(fixture.writeGraphState).toHaveBeenCalledTimes(1);
    expect(fixture.writeEffect).toHaveBeenCalledWith(expect.objectContaining({
      effectId: dispatchEffectIdOf("work#4"),
      attemptId: "work#4",
    }));
  });

  it("propagates a beforeStart refusal without touching run state", () => {
    const order: string[] = [];
    const fixture = mintFixture({ order });
    const refusal: OutcomeRuntimeRefusal = { code: "dispatch-unavailable", message: "blocked" };
    const beforeStart = vi.fn(() => {
      order.push("beforeStart");
      return refusal;
    });
    let thrown: unknown;
    try {
      mintSuccessorRunInTransaction(fixture.context, fixture.tx, mintInput({ beforeStart }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(StartGuardRefusedError);
    expect((thrown as StartGuardRefusedError).refusal).toBe(refusal);
    expect(order).toEqual(["beforeStart"]);
    expect(fixture.runs!.mintNextRun).not.toHaveBeenCalled();
    expect(fixture.writeGraphState).not.toHaveBeenCalled();
  });

  it("propagates a beforeStart throw without any successor write", () => {
    const order: string[] = [];
    const fixture = mintFixture({ order });
    expect(() => mintSuccessorRunInTransaction(fixture.context, fixture.tx, mintInput({
      beforeStart: () => { throw new Error("guard exploded"); },
    }))).toThrow("guard exploded");
    expect(fixture.runs!.mintNextRun).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it("reports a moved current run and an already-consumed order", () => {
    const noRuns = mintFixture({ runs: false });
    let missingPort: unknown;
    try {
      mintSuccessorRunInTransaction(noRuns.context, noRuns.tx, mintInput());
    } catch (error) {
      missingPort = error;
    }
    // A missing run port is a contract failure, not a lost race (P3-23).
    expect(missingPort).toBeInstanceOf(Error);
    expect(missingPort).not.toBeInstanceOf(ReexecutionRacedError);
    expect((missingPort as Error).message).toContain("no run surface");

    const moved = mintFixture({ successor: undefined });
    let thrown: unknown;
    try {
      mintSuccessorRunInTransaction(moved.context, moved.tx, mintInput());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ReexecutionRacedError);
    expect((thrown as ReexecutionRacedError).step).toBe("current-run-moved");
    expect(moved.runs!.markReexecutionExecuted).not.toHaveBeenCalled();
    expect(moved.runs!.mintRun).not.toHaveBeenCalled();
    expect(moved.writeGraphState).not.toHaveBeenCalled();

    for (const marked of [false, undefined]) {
      const consumed = mintFixture({ marked });
      let error: unknown;
      try {
        mintSuccessorRunInTransaction(consumed.context, consumed.tx, mintInput());
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ReexecutionRacedError);
      expect((error as ReexecutionRacedError).step).toBe("order-already-consumed");
      expect(consumed.runs!.mintRun).not.toHaveBeenCalled();
      expect(consumed.writeGraphState).not.toHaveBeenCalled();
      expect(consumed.writeEffect).not.toHaveBeenCalled();
    }
  });

  it("propagates a budget refusal after the successor order was linked", () => {
    const order: string[] = [];
    const refusal = { code: "budget-exhausted", path: "$.nodes", message: "no budget" };
    const fixture = mintFixture({ order, reserve: refusal });
    let thrown: unknown;
    try {
      mintSuccessorRunInTransaction(fixture.context, fixture.tx, mintInput());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DispatchBudgetExhaustedError);
    expect((thrown as DispatchBudgetExhaustedError).refusal).toBe(refusal);
    expect(fixture.runs!.markReexecutionExecuted).toHaveBeenCalledTimes(1);
    expect(fixture.runs!.mintRun).toHaveBeenCalledTimes(1);
    expect(fixture.writeGraphState).not.toHaveBeenCalled();
    expect(fixture.writeEffect).not.toHaveBeenCalled();
    expect(order.slice(0, 3)).toEqual([
      "mintNextRun", "markReexecutionExecuted", "mintRun",
    ]);
  });

  it("passes the dispatch identity and attempt counter through to the successor state", () => {
    const order: string[] = [];
    const fixture = mintFixture({ order });
    const identity = { sessionId: "session", agent: "agent" };
    const result = mintSuccessorRunInTransaction(fixture.context, fixture.tx, mintInput({
      dispatchIdentity: identity,
      position: { attemptSeq: 7 },
      run: storedRun({ runSeq: 2 }),
    }));
    expect(result.state.attemptSeq).toBe(8);
    const node = result.state.nodes[0]!;
    expect(node).toMatchObject({
      attemptId: "work#8",
      attemptSeq: 8,
      dispatchIdentity: identity,
    });
    expect(Object.isFrozen(result.state)).toBe(true);
    expect(Object.isFrozen(result.dispatched)).toBe(true);
  });
});
