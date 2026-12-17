/**
 * Behaviour tests for the OutcomeHost recovery report accumulator: ordering,
 * freezing and the sweep log.
 */
import { describe, expect, it } from "vitest";
import { createRecoveryReportAccumulator } from "../../../src/graph/host/outcome-host-recovery.ts";
import type {
  OutcomeHostAwaitingCompletion,
  OutcomeHostUnconfirmedExecution,
} from "../../../src/graph/host/outcome-host-types.ts";
import type { OutcomeResumeResult, OutcomeEffectDivergence } from "../../../src/graph/outcome/runtime-contract.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";

const REPORT_KEYS = [
  "started",
  "resumed",
  "refused",
  "effectRefusals",
  "divergences",
  "completed",
  "awaitingCompletion",
  "controlled",
  "stopped",
  "failedAttempts",
  "unconfirmedExecutions",
  "cancellations",
  "cancelBlocked",
  "expiredApprovals",
  "reexecuted",
] as const;

const SWEEP_FIELD_KEYS = [
  "started", "resumed", "reexecuted", "refused", "effectRefusals", "divergences", "completed",
  "awaiting", "controlled", "stopped", "failedAttempts", "cancellations",
  "cancelBlocked", "unconfirmed",
] as const;

function state(overrides: Record<string, unknown> = {}): OutcomeGraphState {
  return {
    planRevision: "rev-1",
    phase: "executing",
    graphId: "g",
    nodes: [],
    ...overrides,
  } as unknown as OutcomeGraphState;
}

function result(kind: OutcomeResumeResult["kind"], fields: Record<string, unknown> = {}): OutcomeResumeResult {
  return {
    kind,
    state: state(),
    dispatched: [],
    reconciled: [],
    divergences: [],
    armed: [],
    unsettledEffects: [],
    refusals: [],
    ...fields,
  } as unknown as OutcomeResumeResult;
}

const REFUSAL = Object.freeze({
  code: "credential-missing" as const,
  path: "$.credential",
  message: "credential missing",
});

const DIVERGENCE: OutcomeEffectDivergence = Object.freeze({
  effectId: "dispatch:work#1",
  attemptId: "work#1",
  local: "pending",
  host: "created",
  resolution: "reconciled-started",
});

const AWAITING: OutcomeHostAwaitingCompletion = {
  graphId: "g",
  nodeId: "work",
  attemptId: "work#1",
  executionId: "exec-1",
  status: "running",
  reason: "still running",
};

const UNCONFIRMED: OutcomeHostUnconfirmedExecution = {
  graphId: "g",
  nodeId: "work",
  attemptId: "work#1",
  effectId: "dispatch:work#1",
  state: "creating",
};

const CANCEL_ENTRY = {
  graphId: "g",
  nodeId: "work",
  attemptId: "work#1",
  effectId: "cancel:work#1",
  state: "confirmed" as const,
  reason: "confirmed",
};

describe("createRecoveryReportAccumulator report and sweep log", () => {
  it("starts empty, freezes report arrays and conditionally appends storeBlocked", () => {
    const accumulator = createRecoveryReportAccumulator();
    expect(accumulator.sweepLog()).toBeUndefined();
    const expired = ["g:n:a"];
    const report = accumulator.report(expired);
    expect(Object.keys(report)).toEqual(REPORT_KEYS);
    expect(Object.isFrozen(report)).toBe(true);
    for (const key of REPORT_KEYS) {
      const value = (report as unknown as Record<string, unknown>)[key];
      expect(Array.isArray(value), key).toBe(true);
      expect(Object.isFrozen(value), key).toBe(true);
    }
    expect(report.expiredApprovals).toBe(expired);
    expect(expired).toEqual(["g:n:a"]);
    expect("storeBlocked" in report).toBe(false);
    const blocked = accumulator.report([], "format refused");
    expect(Object.keys(blocked)).toEqual([...REPORT_KEYS, "storeBlocked"]);
    expect(blocked.storeBlocked).toBe("format refused");
  });

  it("records refused graph results as code lists and reports failure text", () => {
    const accumulator = createRecoveryReportAccumulator();
    const accepted = accumulator.recordGraphResult("g", result("refused", {
      refusals: [{ code: "a", message: "one" }, { code: "b", path: "$.x", message: "two" }],
    }));
    expect(accepted).toBe(false);
    accumulator.recordGraphFailure("graph-2", new Error("exploded"));
    accumulator.recordGraphFailure("graph-3", "plain failure");
    accumulator.recordGraphFailure("graph-4", Symbol("symbolic"));
    const report = accumulator.report([]);
    expect(report.refused).toEqual([
      "g: a,b",
      "graph-2: exploded",
      "graph-3: plain failure",
      "graph-4: <unprintable thrown value>",
    ]);
    expect(report.started).toEqual([]);
    const sweep = accumulator.sweepLog()!;
    expect(sweep.event).toBe("sweep.attention");
    expect(Object.keys(sweep.fields)).toEqual(SWEEP_FIELD_KEYS);
    expect(sweep.fields.refused).toBe(report.refused);
  });

  it("records started graphs with stop, effect refusals and divergences in order", () => {
    const accumulator = createRecoveryReportAccumulator();
    expect(accumulator.recordGraphResult("graph-1", result("started", {
      state: state({ planRevision: "rev-9", stop: { reason: "loop-exhausted", stoppedAt: 3 } }),
      refusals: [REFUSAL],
      divergences: [DIVERGENCE],
    }))).toBe(true);
    const report = accumulator.report([]);
    expect(report.started).toEqual(["graph-1:rev-9"]);
    expect(report.resumed).toEqual([]);
    expect(report.stopped).toEqual(["graph-1:loop-exhausted"]);
    expect(report.effectRefusals).toEqual([{
      graphId: "graph-1",
      code: "credential-missing",
      path: "$.credential",
      message: "credential missing",
    }]);
    expect(Object.keys(report.effectRefusals[0]!)).toEqual(["graphId", "code", "path", "message"]);
    expect(Object.isFrozen(report.effectRefusals[0])).toBe(true);
    expect(report.divergences).toEqual([{ graphId: "graph-1", ...DIVERGENCE }]);
    expect(Object.keys(report.divergences[0]!)).toEqual([
      "graphId", "effectId", "attemptId", "local", "host", "resolution",
    ]);
    expect(Object.isFrozen(report.divergences[0])).toBe(true);
    const sweep = accumulator.sweepLog()!;
    expect(sweep.event).toBe("sweep.attention");
    expect(sweep.fields.started).toEqual(["graph-1:rev-9"]);
    expect(sweep.fields.stopped).toEqual(["graph-1:loop-exhausted"]);
    expect(sweep.fields.effectRefusals).toEqual(["graph-1:credential-missing"]);
    expect(sweep.fields.divergences).toEqual([
      "graph-1:dispatch:work#1:pending->created",
    ]);
  });

  it("treats only control-stopped effect refusals as non-attention", () => {
    const accumulator = createRecoveryReportAccumulator();
    accumulator.recordGraphResult("g", result("resumed", {
      state: state({ phase: "executing" }),
      refusals: [{ code: "control-stopped", path: "$.graphId", message: "controlled" }],
    }));
    const sweep = accumulator.sweepLog()!;
    expect(sweep.event).toBe("sweep.summary");
    expect(sweep.fields.resumed).toEqual(["g:executing"]);
    const report = accumulator.report([]);
    expect(report.effectRefusals[0]!.graphId).toBe("g");
    expect(report.effectRefusals[0]!.code).toBe("control-stopped");
  });

  it("distinguishes started, reexecuted, resumed-stop precedence and replayed phases", () => {
    const accumulator = createRecoveryReportAccumulator();
    accumulator.recordGraphResult("reexecuted", result("resumed", {
      state: state({ phase: "complete" }),
      reexecuted: { runId: "r2", runSeq: 2, fromRunId: "r1", planRevision: "rev-1" },
    }));
    accumulator.recordGraphResult("resumed-stop", result("resumed", {
      state: state({ phase: "complete", stop: { reason: "state-stop" } }),
      stop: { reason: "result-stop" },
    }));
    const report = accumulator.report([]);
    expect(report.resumed).toEqual(["resumed-stop:complete"]);
    expect(report.reexecuted).toEqual(["reexecuted:r1->r2"]);
    expect(report.stopped).toEqual(["resumed-stop:result-stop"]);
    expect(report.started).toEqual([]);
    // A sweep that only re-executed is still a sweep fact: it must produce a
    // summary log line carrying the reexecuted bucket.
    const onlyReexecuted = createRecoveryReportAccumulator();
    onlyReexecuted.recordGraphResult("g", result("resumed", {
      reexecuted: { runId: "r2", runSeq: 2, fromRunId: "r1", planRevision: "rev" },
    }));
    const onlyReexecutedSweep = onlyReexecuted.sweepLog();
    expect(onlyReexecutedSweep).toBeDefined();
    expect(onlyReexecutedSweep?.event).toBe("sweep.summary");
    expect(onlyReexecutedSweep?.fields.reexecuted).toEqual(["g:r1->r2"]);
    expect(onlyReexecuted.report([]).reexecuted).toEqual(["g:r1->r2"]);
  });

  it("aggregates control deliveries, unconfirmed executions and attention rules", () => {
    const confirmed = createRecoveryReportAccumulator();
    confirmed.recordControlDeliveries("g", {
      graphId: "g",
      entries: [CANCEL_ENTRY],
    });
    let sweep = confirmed.sweepLog()!;
    expect(sweep.event).toBe("sweep.summary");
    expect(sweep.fields.cancellations).toEqual(["g:work#1:confirmed"]);
    expect(sweep.fields.cancelBlocked).toEqual([]);

    const attention = createRecoveryReportAccumulator();
    attention.recordControlDeliveries("g", {
      graphId: "g",
      entries: [{ ...CANCEL_ENTRY, state: "requested" }],
      blocked: "store refused",
    });
    sweep = attention.sweepLog()!;
    expect(sweep.event).toBe("sweep.attention");
    expect(sweep.fields.cancellations).toEqual(["g:work#1:requested"]);
    expect(sweep.fields.cancelBlocked).toEqual(["g:store refused"]);

    const unconfirmed = createRecoveryReportAccumulator();
    unconfirmed.recordUnconfirmed([UNCONFIRMED]);
    sweep = unconfirmed.sweepLog()!;
    expect(sweep.event).toBe("sweep.attention");
    expect(sweep.fields.unconfirmed).toEqual(["g:work#1:creating"]);
    expect(unconfirmed.report([]).unconfirmedExecutions).toEqual([UNCONFIRMED]);
  });

  it("records completed/controlled/awaiting/failed/effect-refusal entries and formats the sweep", () => {
    const accumulator = createRecoveryReportAccumulator();
    accumulator.recordCompleted("g", "work#1", "accepted");
    accumulator.recordControlled("g", "cancel");
    accumulator.recordAwaiting(AWAITING);
    accumulator.recordFailedAttempt("g", "work", "work#1", "failure");
    accumulator.recordEffectRefusal({
      graphId: "g",
      code: "credential-missing",
      path: "$.credential",
      message: "missing",
    });
    const sweep = accumulator.sweepLog()!;
    expect(sweep.event).toBe("sweep.attention");
    expect(sweep.fields.completed).toEqual(["g:work#1:accepted"]);
    expect(sweep.fields.controlled).toEqual(["g:cancel"]);
    expect(sweep.fields.awaiting).toEqual(["g:work#1:running"]);
    expect(sweep.fields.failedAttempts).toEqual(["g:work:work#1:failure"]);
    expect(sweep.fields.effectRefusals).toEqual(["g:credential-missing"]);
    const report = accumulator.report([]);
    expect(report.awaitingCompletion[0]).toBe(AWAITING);
    expect(Object.isFrozen(report).valueOf()).toBe(true);

    const unknown = createRecoveryReportAccumulator();
    unknown.recordAwaiting({ ...AWAITING, status: "unknown", reason: "no answer" });
    expect(unknown.sweepLog()!.event).toBe("sweep.attention");

    const runningOnly = createRecoveryReportAccumulator();
    runningOnly.recordAwaiting(AWAITING);
    expect(runningOnly.sweepLog()!.event).toBe("sweep.summary");
  });

  it("records a controlled control-stopped resume once as controlled, never as a declaration-driven stop", () => {
    const control = {
      graphId: "controlled-graph", runId: "run-1", command: "cancel",
      reason: "operator stopped it", decidedAt: 5,
    };
    const stop = { reason: "control-stopped", command: "cancel", stoppedAt: 5 };

    const controlled = createRecoveryReportAccumulator();
    controlled.recordGraphResult("controlled-graph", result("resumed", {
      state: state({ phase: "stopped", stop }),
      control,
    }));
    // The host records the control fact it observed beside the resume result.
    controlled.recordControlled("controlled-graph", "cancel");
    expect(controlled.report([]).controlled).toEqual(["controlled-graph:cancel"]);
    expect(controlled.report([]).stopped).toEqual([]);
    // The same fact is NOT turned into an attention warning.
    expect(controlled.sweepLog()?.event).toBe("sweep.summary");

    // A control-stopped body with NO control fact (a legacy/manual record) is
    // still reported as a stop that needs attention.
    const legacy = createRecoveryReportAccumulator();
    legacy.recordGraphResult("legacy-graph", result("resumed", {
      state: state({ phase: "stopped", stop }),
    }));
    expect(legacy.report([]).stopped).toEqual(["legacy-graph:control-stopped"]);
    expect(legacy.sweepLog()?.event).toBe("sweep.attention");
  });

  it("updates the stopped set with insertion order and no duplicates", () => {
    const accumulator = createRecoveryReportAccumulator();
    accumulator.recordGraphResult("first", result("started", {
      state: state({ stop: { reason: "loop-exhausted" } }),
    }));
    expect(accumulator.report([]).stopped).toEqual(["first:loop-exhausted"]);
    accumulator.recordSettledRecoveryStop("second", "progress-stalled");
    expect(accumulator.report([]).stopped).toEqual([
      "first:loop-exhausted",
      "second:progress-stalled",
    ]);
    const log = accumulator.sweepLog()!;
    expect(log.fields.stopped).toEqual([
      "first:loop-exhausted",
      "second:progress-stalled",
    ]);
    accumulator.recordSettledRecoveryStop("first", "loop-exhausted");
    expect(accumulator.report([]).stopped).toHaveLength(2);
  });
});
