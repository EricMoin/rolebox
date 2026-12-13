/**
 * Resume report builders: unified object inputs, refusal wording and the
 * uniform report-array contract (every reported array is a frozen copy and
 * caller-owned inputs are neither mutated nor frozen).
 */
import { describe, expect, it } from "vitest";
import {
  controlledResumeReport,
  graphMismatchRefusal,
  missingStateAfterStartRefusal,
  reconciledResumeReport,
  startedResumeReport,
  stoppedResumeReport,
} from "../../../src/graph/outcome/runtime-resume.ts";
import {
  controlledInFlightRefusals,
  stoppedInFlightRefusals,
} from "../../../src/graph/outcome/runtime-refusals.ts";
import type { OutcomeGraphState, OutcomeStop } from "../../../src/graph/outcome/graph-state.ts";
import type { RunControlRecord, PendingEffectRecord } from "../../../src/graph/ledger/types.ts";
import type {
  OutcomeArmedNode,
  OutcomeEffectDivergence,
  OutcomeReconciledEffect,
  OutcomeRuntimeRefusal,
} from "../../../src/graph/outcome/runtime-contract.ts";
import type { OutcomeDispatchRequest } from "../../../src/graph/outcome/dispatch-effects.ts";

const STOP: OutcomeStop = {
  reason: "loop-exhausted",
  loopGroupId: "loop",
  nodeId: "node",
  outcomeId: "done",
  attemptId: "node#1",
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

function state(options: {
  nodes?: readonly Record<string, unknown>[];
  stop?: OutcomeStop;
  graphId?: string;
} = {}): OutcomeGraphState {
  return {
    bodyVersion: 1,
    graphId: options.graphId ?? "graph-1",
    planRevision: "rev-1",
    phase: options.stop === undefined ? "executing" : "stopped",
    nodes: options.nodes ?? [],
    loopTraversals: {},
    attemptSeq: 1,
    loopProgress: {},
    ...(options.stop === undefined ? {} : { stop: options.stop }),
  } as unknown as OutcomeGraphState;
}

function inFlight(nodeId: string, attemptId = nodeId + "#1"): Record<string, unknown> {
  return { nodeId, status: "dispatched", attemptId };
}

function effects(): PendingEffectRecord[] {
  return [{
    graphId: "graph-1",
    effectId: "dispatch:a#1",
    attemptId: "a#1",
    kind: "dispatch",
    payload: {},
    createdAt: 1,
    status: "pending",
  }];
}

function expectFrozenArrayCopies(
  report: Record<string, unknown>,
  keys: readonly string[],
  inputs: readonly unknown[],
): void {
  for (const [index, key] of keys.entries()) {
    const value = report[key];
    expect(Array.isArray(value), key).toBe(true);
    expect(Object.isFrozen(value), key).toBe(true);
    expect(value, key).not.toBe(inputs[index]);
  }
  for (const input of inputs) {
    if (Array.isArray(input)) expect(Object.isFrozen(input)).toBe(false);
  }
}

describe("resume refusals", () => {
  it("words graph mismatch and missing-state refusals exactly", () => {
    const mismatch = graphMismatchRefusal('graph"1', "other\n");
    expect(mismatch).toEqual({
      code: "graph-mismatch",
      path: "$.graphId",
      message:
        'outcome-runtime: the persisted state of "other\\n" was read for graph "graph\\"1" — ' +
        "the state names a different graph, so nothing was resumed",
    });

    const missing = missingStateAfterStartRefusal('graph"1');
    expect(missing).toEqual({
      code: "unreadable-state",
      message:
        'outcome-runtime: graph "graph\\"1" was reported already started, but the ledger ' +
        "holds no state snapshot for it — refusing to guess which state to continue",
    });
  });
});

describe("startedResumeReport", () => {
  it("takes one object input and reports frozen copies without touching caller arrays", () => {
    const stateValue = state();
    const dispatched = [{ marker: "request" }] as unknown as OutcomeDispatchRequest[];
    const effectValues = effects();
    const armed = [{ nodeId: "a", attemptId: "a#1" }] as unknown as OutcomeArmedNode[];
    const refusals = [{ code: "x", message: "y" }] as unknown as OutcomeRuntimeRefusal[];
    const report = startedResumeReport({
      state: stateValue,
      dispatched,
      effects: effectValues,
      armed,
      refusals,
    });
    expect(report.kind).toBe("started");
    if (report.kind !== "started") throw new Error("expected started");
    expect(report.state).toEqual(stateValue);
    expect(report.dispatched).toEqual(dispatched);
    expect(report.armed).toEqual(armed);
    expect(report.unsettledEffects).toEqual(effectValues);
    expect(report.refusals).toEqual(refusals);
    expect(report.reconciled).toEqual([]);
    expect(report.divergences).toEqual([]);
    expect("stop" in report).toBe(false);
    expect("control" in report).toBe(false);
    expectFrozenArrayCopies(
      report as unknown as Record<string, unknown>,
      ["dispatched", "reconciled", "divergences", "armed", "unsettledEffects", "refusals"],
      [dispatched, [], [], armed, effectValues, refusals],
    );
  });
});

describe("controlledResumeReport", () => {
  it("reports controlled in-flight refusals when the state has no stop", () => {
    const stateValue = state({ nodes: [inFlight("a", "a#1"), inFlight("b", "b#1")] });
    const effectValues = effects();
    const report = controlledResumeReport({
      state: stateValue,
      control: CONTROL,
      effects: effectValues,
    });
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(report.state).toEqual(stateValue);
    expect(report.control).toEqual(CONTROL);
    expect(report.unsettledEffects).toEqual(effectValues);
    expect(report.dispatched).toEqual([]);
    expect(report.reconciled).toEqual([]);
    expect(report.divergences).toEqual([]);
    expect(report.armed).toEqual([]);
    expect(report.refusals).toEqual(controlledInFlightRefusals(stateValue, CONTROL));
    expect(report.refusals.map((refusal) => refusal.code)).toEqual([
      "control-stopped",
      "control-stopped",
    ]);
    expect(report.refusals.map((refusal) => refusal.path)).toEqual([
      "$.nodes[0].status",
      "$.nodes[1].status",
    ]);
    expect("stop" in report).toBe(false);
    expectFrozenArrayCopies(
      report as unknown as Record<string, unknown>,
      ["dispatched", "reconciled", "divergences", "armed", "unsettledEffects"],
      [[], [], [], [], effectValues],
    );
    expect(Object.isFrozen(report.refusals)).toBe(true);
  });

  it("appends stopped in-flight refusals after controlled ones and keeps the stop", () => {
    const stateValue = state({
      nodes: [inFlight("a", "a#1"), { nodeId: "pending", status: "pending" }, inFlight("c", "c#1")],
      stop: STOP,
    });
    const report = controlledResumeReport({
      state: stateValue,
      control: CONTROL,
      effects: [],
    });
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(report.stop).toEqual(STOP);
    expect(report.control).toEqual(CONTROL);
    const expected = [
      ...controlledInFlightRefusals(stateValue, CONTROL),
      ...stoppedInFlightRefusals(stateValue),
    ];
    expect(report.refusals).toEqual(expected);
    expect(report.refusals.map((refusal) => refusal.code)).toEqual([
      "control-stopped",
      "control-stopped",
      "graph-stopped",
      "graph-stopped",
    ]);
    expect(report.refusals.map((refusal) => refusal.path)).toEqual([
      "$.nodes[0].status",
      "$.nodes[2].status",
      "$.nodes[0].status",
      "$.nodes[2].status",
    ]);
    expect(Object.isFrozen(report.refusals)).toBe(true);
  });

});

describe("stoppedResumeReport", () => {
  it("reports stopped in-flight refusals and the stop fact", () => {
    const stateValue = state({ nodes: [inFlight("a", "a#1")], stop: STOP });
    const effectValues = effects();
    const report = stoppedResumeReport({ state: stateValue, effects: effectValues });
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(report.state).toEqual(stateValue);
    expect(report.stop).toEqual(STOP);
    expect("control" in report).toBe(false);
    expect(report.unsettledEffects).toEqual(effectValues);
    expect(report.dispatched).toEqual([]);
    expect(report.reconciled).toEqual([]);
    expect(report.divergences).toEqual([]);
    expect(report.armed).toEqual([]);
    expect(report.refusals).toEqual(stoppedInFlightRefusals(stateValue));
    expect(report.refusals[0]).toMatchObject({
      code: "graph-stopped",
      path: "$.nodes[0].status",
    });
    expectFrozenArrayCopies(
      report as unknown as Record<string, unknown>,
      ["dispatched", "reconciled", "divergences", "armed", "unsettledEffects"],
      [[], [], [], [], effectValues],
    );
    expect(Object.isFrozen(report.refusals)).toBe(true);
  });

});

describe("reconciledResumeReport", () => {
  it("preserves content while freezing every report array as a fresh copy", () => {
    const stateValue = state();
    const launched = [{ marker: "launch" }] as unknown as OutcomeDispatchRequest[];
    const reconciled = [{ marker: "reconciled" }] as unknown as OutcomeReconciledEffect[];
    const divergences = [{ marker: "divergence" }] as unknown as OutcomeEffectDivergence[];
    const effectValues = effects();
    const armed = [{ marker: "armed" }] as unknown as OutcomeArmedNode[];
    const refusals = [{ code: "a", message: "one" }] as unknown as OutcomeRuntimeRefusal[];
    const report = reconciledResumeReport({
      state: stateValue,
      launched,
      reconciled,
      divergences,
      effects: effectValues,
      armed,
      refusals,
    });
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(report.state).toEqual(stateValue);
    expect(report.dispatched).toEqual(launched);
    expect(report.reconciled).toEqual(reconciled);
    expect(report.divergences).toEqual(divergences);
    expect(report.armed).toEqual(armed);
    expect(report.unsettledEffects).toEqual(effectValues);
    expect(report.refusals).toEqual(refusals);
    expect("stop" in report).toBe(false);
    expect("control" in report).toBe(false);
    expect("reexecuted" in report).toBe(false);
    expectFrozenArrayCopies(
      report as unknown as Record<string, unknown>,
      ["dispatched", "reconciled", "divergences", "armed", "unsettledEffects", "refusals"],
      [launched, reconciled, divergences, armed, effectValues, refusals],
    );
  });

});

describe("empty report arrays", () => {
  it("reports every array as a frozen empty list when there are no inputs", () => {
    const controlled = controlledResumeReport({ state: state(), control: CONTROL, effects: [] });
    const stopped = stoppedResumeReport({
      state: state({ stop: STOP, nodes: [{ nodeId: "a", status: "pending" }] }),
      effects: [],
    });
    const reconciled = reconciledResumeReport({
      state: state(),
      launched: [],
      reconciled: [],
      divergences: [],
      effects: [],
      armed: [],
      refusals: [],
    });
    for (const report of [controlled, stopped, reconciled]) {
      if (report.kind !== "resumed") throw new Error("expected resumed");
      for (const field of [
        report.dispatched,
        report.reconciled,
        report.divergences,
        report.armed,
        report.unsettledEffects,
        report.refusals,
      ]) {
        expect(field).toEqual([]);
        expect(Object.isFrozen(field)).toBe(true);
      }
    }
    if (controlled.kind !== "resumed" || stopped.kind !== "resumed") {
      throw new Error("expected resumed");
    }
    expect("stop" in controlled).toBe(false);
    expect(controlled.stop).toBeUndefined();
    expect(stopped.stop).toEqual(STOP);
  });
});
