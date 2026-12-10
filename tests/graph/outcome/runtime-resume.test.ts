/**
 * Resume report builders and refusal wording after the runtime resume phase was
 * extracted. These pin field/key order, frozen empty arrays, in-flight refusal
 * composition and reference/freeze semantics.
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
  OutcomeResumeResult,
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

function keys(value: object): string[] {
  return Object.keys(value);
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
    expect(keys(mismatch)).toEqual(["code", "path", "message"]);

    const missing = missingStateAfterStartRefusal('graph"1');
    expect(missing).toEqual({
      code: "unreadable-state",
      message:
        'outcome-runtime: graph "graph\\"1" was reported already started, but the ledger ' +
        "holds no state snapshot for it — refusing to guess which state to continue",
    });
    expect(keys(missing)).toEqual(["code", "message"]);
    expect("path" in missing).toBe(false);
  });
});

describe("startedResumeReport", () => {
  it("keeps caller arrays by reference and freezes only the empty reconciliation lists", () => {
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
    expect(Object.keys(report)).toEqual([
      "kind", "state", "dispatched", "reconciled", "divergences",
      "armed", "unsettledEffects", "refusals",
    ]);
    expect(report.state).toBe(stateValue);
    expect(report.dispatched).toBe(dispatched);
    expect(Object.isFrozen(dispatched)).toBe(false);
    expect(report.reconciled).toEqual([]);
    expect(report.divergences).toEqual([]);
    expect(Object.isFrozen(report.reconciled)).toBe(true);
    expect(Object.isFrozen(report.divergences)).toBe(true);
    expect(report.armed).toBe(armed);
    expect(report.unsettledEffects).toBe(effectValues);
    expect(report.refusals).toBe(refusals);
    expect("stop" in report).toBe(false);

    const second = startedResumeReport({
      state: stateValue,
      dispatched,
      effects: effectValues,
      armed,
      refusals,
    });
    expect(second.kind === "started" && second.reconciled).not.toBe(report.reconciled);
    if (second.kind === "started") {
      expect(Object.isFrozen(second.reconciled)).toBe(true);
      expect(Object.isFrozen(second.divergences)).toBe(true);
    }
  });
});

describe("controlledResumeReport", () => {
  it("reports only controlled in-flight refusals when the state has no stop", () => {
    const stateValue = state({ nodes: [inFlight("a", "a#1"), inFlight("b", "b#1")] });
    const effectValues = effects();
    const report = controlledResumeReport(stateValue, CONTROL, effectValues);
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(Object.keys(report)).toEqual([
      "kind", "state", "dispatched", "reconciled", "divergences",
      "armed", "unsettledEffects", "refusals", "control",
    ]);
    expect(report.state).toBe(stateValue);
    expect(report.control).toBe(CONTROL);
    expect(report.unsettledEffects).toBe(effectValues);
    expect(Object.isFrozen(report.dispatched)).toBe(true);
    expect(Object.isFrozen(report.reconciled)).toBe(true);
    expect(Object.isFrozen(report.divergences)).toBe(true);
    expect(Object.isFrozen(report.armed)).toBe(true);
    expect(report.dispatched).toEqual([]);
    expect(report.armed).toEqual([]);
    expect(Object.isFrozen(report.refusals)).toBe(true);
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
  });

  it("appends stopped in-flight refusals after controlled ones and keeps the stop", () => {
    const stateValue = state({
      nodes: [inFlight("a", "a#1"), { nodeId: "pending", status: "pending" }, inFlight("c", "c#1")],
      stop: STOP,
    });
    const report = controlledResumeReport(stateValue, CONTROL, []);
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(Object.keys(report)).toEqual([
      "kind", "state", "dispatched", "reconciled", "divergences",
      "armed", "unsettledEffects", "refusals", "stop", "control",
    ]);
    expect(report.stop).toBe(STOP);
    expect(report.control).toBe(CONTROL);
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

  it("freezes an empty refusal list distinctly", () => {
    const report = controlledResumeReport(state(), CONTROL, []);
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(report.refusals).toEqual([]);
    expect(Object.isFrozen(report.refusals)).toBe(true);
    expect(report.stop).toBeUndefined();
    expect("stop" in report).toBe(false);
  });
});

describe("stoppedResumeReport", () => {
  it("reports stopped in-flight refusals and the stop fact", () => {
    const stateValue = state({ nodes: [inFlight("a", "a#1")], stop: STOP });
    const effectValues = effects();
    const report = stoppedResumeReport(stateValue, effectValues);
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(Object.keys(report)).toEqual([
      "kind", "state", "dispatched", "reconciled", "divergences",
      "armed", "unsettledEffects", "refusals", "stop",
    ]);
    expect(report.state).toBe(stateValue);
    expect(report.stop).toBe(STOP);
    expect("control" in report).toBe(false);
    expect(report.unsettledEffects).toBe(effectValues);
    expect(Object.isFrozen(report.dispatched)).toBe(true);
    expect(Object.isFrozen(report.reconciled)).toBe(true);
    expect(Object.isFrozen(report.divergences)).toBe(true);
    expect(Object.isFrozen(report.armed)).toBe(true);
    expect(report.refusals).toEqual(stoppedInFlightRefusals(stateValue));
    expect(report.refusals[0]).toMatchObject({
      code: "graph-stopped",
      path: "$.nodes[0].status",
    });
    expect(Object.isFrozen(report.refusals)).toBe(true);
  });

  it("returns an empty frozen refusal list when no node is dispatched", () => {
    const stateValue = state({ stop: STOP, nodes: [{ nodeId: "a", status: "pending" }] });
    const report = stoppedResumeReport(stateValue, []);
    if (report.kind !== "resumed") throw new Error("expected resumed");
    expect(report.refusals).toEqual([]);
    expect(Object.isFrozen(report.refusals)).toBe(true);
    expect(report.stop).toBe(STOP);
  });
});

describe("reconciledResumeReport", () => {
  it("preserves references, freezes launched/refusals and copies the refusal list", () => {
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
    expect(Object.keys(report)).toEqual([
      "kind", "state", "dispatched", "reconciled", "divergences",
      "armed", "unsettledEffects", "refusals",
    ]);
    expect(report.state).toBe(stateValue);
    expect(report.dispatched).toBe(launched);
    expect(Object.isFrozen(launched)).toBe(true);
    expect(report.reconciled).toBe(reconciled);
    expect(report.divergences).toBe(divergences);
    expect(report.armed).toBe(armed);
    expect(report.unsettledEffects).toBe(effectValues);
    expect(report.refusals).not.toBe(refusals);
    expect(report.refusals).toEqual(refusals);
    expect(report.refusals[0]).toBe(refusals[0]);
    expect(Object.isFrozen(report.refusals)).toBe(true);
    expect(Object.isFrozen(refusals)).toBe(false);
    expect("stop" in report).toBe(false);
    expect("control" in report).toBe(false);
    expect("reexecuted" in report).toBe(false);
  });

  it("freezes empty launched/refusals arrays without sharing them", () => {
    const first = reconciledResumeReport({
      state: state(),
      launched: [],
      reconciled: [],
      divergences: [],
      effects: [],
      armed: [],
      refusals: [],
    });
    const second = reconciledResumeReport({
      state: state(),
      launched: [],
      reconciled: [],
      divergences: [],
      effects: [],
      armed: [],
      refusals: [],
    });
    for (const report of [first, second]) {
      if (report.kind !== "resumed") throw new Error("expected resumed");
      expect(report.dispatched).toEqual([]);
      expect(report.refusals).toEqual([]);
      expect(Object.isFrozen(report.dispatched)).toBe(true);
      expect(Object.isFrozen(report.refusals)).toBe(true);
    }
    if (first.kind === "resumed" && second.kind === "resumed") {
      expect(first.refusals).not.toBe(second.refusals);
    }
  });
});
