/**
 * Behaviour tests for the extracted OutcomeHost recovery phases: the report
 * accumulator (ordering, freeze, sweep log), the armed-attempt reconciliation
 * loop, and the unconfirmed-execution projection.
 */
import { describe, expect, it, vi } from "vitest";
import {
  createRecoveryReportAccumulator,
  reconcileRecoveredArmedAttempts,
  unconfirmedExecutionsOf,
  type RecoveryArmedAttemptContext,
  type RecoveryReportAccumulator,
} from "../../../src/graph/host/outcome-host-recovery.ts";
import type {
  OutcomeHostAwaitingCompletion,
  OutcomeHostEffectRefusal,
  OutcomeHostUnconfirmedExecution,
  HostExecutionObservation,
  HostFinishedAttemptReport,
} from "../../../src/graph/host/outcome-host-types.ts";
import type { HostExecutionIdentity } from "../../../src/graph/host/execution-index.ts";
import type { OutcomeResumeResult, OutcomeEffectDivergence } from "../../../src/graph/outcome/runtime-contract.ts";
import type { OutcomeGraphState } from "../../../src/graph/outcome/graph-state.ts";
import type { ControlDecisionRecord, PendingEffectRecord, RunControlRecord } from "../../../src/graph/ledger/types.ts";
import type { StoreEffectKey } from "../../../src/graph/store/records.ts";
import { dispatchEffectKeyOf } from "../../../src/graph/outcome/dispatch-effects.ts";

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
  "started", "resumed", "refused", "effectRefusals", "divergences", "completed",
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

const CONTROL: RunControlRecord = {
  graphId: "g",
  runId: "r",
  command: "cancel",
  reason: "user",
  decidedAt: 10,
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
    // A sweep that only re-executed records no sweep-log fields (the original
    // log condition does not include the reexecuted bucket).
    const onlyReexecuted = createRecoveryReportAccumulator();
    onlyReexecuted.recordGraphResult("g", result("resumed", {
      reexecuted: { runId: "r2", runSeq: 2, fromRunId: "r1", planRevision: "rev" },
    }));
    expect(onlyReexecuted.sweepLog()).toBeUndefined();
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

  it("freezes only the report arrays, not entries a recorder did not freeze", () => {
    const accumulator = createRecoveryReportAccumulator();
    const entry: OutcomeHostAwaitingCompletion = { ...AWAITING, taskId: "task-1" };
    const refusal: OutcomeHostEffectRefusal = {
      graphId: "g",
      code: "control-stopped",
      message: "controlled",
    };
    accumulator.recordAwaiting(entry);
    accumulator.recordEffectRefusal(refusal);
    const report = accumulator.report([]);
    expect(report.awaitingCompletion[0]).toBe(entry);
    expect(report.effectRefusals[0]).toBe(refusal);
    expect(Object.isFrozen(report.awaitingCompletion)).toBe(true);
    expect(Object.isFrozen(report.effectRefusals)).toBe(true);
    expect(Object.isFrozen(entry)).toBe(false);
    expect(Object.isFrozen(refusal)).toBe(false);
  });

  it("updates the stopped set with insertion order and invalidates the cached snapshot", () => {
    const accumulator = createRecoveryReportAccumulator();
    accumulator.recordGraphResult("first", result("started", {
      state: state({ stop: { reason: "loop-exhausted" } }),
    }));
    const before = accumulator.report([]).stopped;
    expect(before).toEqual(["first:loop-exhausted"]);
    accumulator.recordSettledRecoveryStop("second", "progress-stalled");
    const after = accumulator.report([]).stopped;
    expect(after).toEqual([
      "first:loop-exhausted",
      "second:progress-stalled",
    ]);
    expect(after).not.toBe(before);
    const log = accumulator.sweepLog()!;
    expect(log.fields.stopped).toEqual([
      "first:loop-exhausted",
      "second:progress-stalled",
    ]);
    accumulator.recordSettledRecoveryStop("first", "loop-exhausted");
    expect(accumulator.report([]).stopped).toHaveLength(2);
  });
});

describe("reconcileRecoveredArmedAttempts", () => {
  function recorder(): {
    value: RecoveryReportAccumulator;
    order: string[];
    effects: OutcomeHostEffectRefusal[];
    awaiting: OutcomeHostAwaitingCompletion[];
  } {
    const order: string[] = [];
    const effects: OutcomeHostEffectRefusal[] = [];
    const awaiting: OutcomeHostAwaitingCompletion[] = [];
    const value = {
      recordEffectRefusal(entry: OutcomeHostEffectRefusal) {
        order.push("recordEffectRefusal");
        effects.push(entry);
      },
      recordAwaiting(entry: OutcomeHostAwaitingCompletion) {
        order.push("recordAwaiting");
        awaiting.push(entry);
      },
      recordCompleted(graphId: string, attemptId: string, verdict: string) {
        order.push(`recordCompleted:${graphId}:${attemptId}:${verdict}`);
      },
      recordFailedAttempt(graphId: string, nodeId: string, attemptId: string, command: string) {
        order.push(`recordFailedAttempt:${graphId}:${nodeId}:${attemptId}:${command}`);
      },
      recordControlled(graphId: string, command: string) {
        order.push(`recordControlled:${graphId}:${command}`);
      },
    } as unknown as RecoveryReportAccumulator;
    return { value, order, effects, awaiting };
  }

  function execution(taskId?: string): HostExecutionIdentity {
    return { executionId: "exec-1", ...(taskId === undefined ? {} : { taskId }) };
  }

  function context(overrides: Record<string, unknown> = {}) {
    const recorded = recorder();
    const context = {
      bindingOf: vi.fn(() => execution("task-1")),
      observe: vi.fn(() => ({ kind: "completed" })),
      fail: vi.fn(async () => undefined),
      settle: vi.fn(async () => ({
        kind: "settled",
        attemptId: "work#1",
        nodeId: "work",
        channel: "completion",
        settlement: { kind: "accepted" },
      } as unknown as HostFinishedAttemptReport)),
      recorder: recorded.value,
      ...overrides,
    } as unknown as RecoveryArmedAttemptContext;
    return { context, recorded };
  }

  const ARMED = [{ nodeId: "work", attemptId: "work#1" }];

  it("turns a binding read failure into a frozen completion-unsettled refusal", async () => {
    const failure = new Error("store read failed");
    const fixture = context({
      bindingOf: vi.fn(() => { throw failure; }),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, fixture.context)).toBe(false);
    expect(fixture.context.bindingOf).toHaveBeenCalledWith({ graphId: "g", attemptId: "work#1" });
    expect(fixture.context.observe).not.toHaveBeenCalled();
    expect(fixture.context.fail).not.toHaveBeenCalled();
    expect(fixture.context.settle).not.toHaveBeenCalled();
    expect(fixture.recorded.order).toEqual(["recordEffectRefusal"]);
    const entry = fixture.recorded.effects[0]!;
    expect(entry).toEqual({
      graphId: "g",
      code: "completion-unsettled",
      path: "$.attemptId",
      message:
        'outcome-host: the host\'s execution record for node "work" attempt "work#1" ' +
        "could not be read (store read failed), so whether that execution finished cannot be " +
        "established — the attempt stays in flight and is reported rather than silently stranded",
    });
    expect(Object.keys(entry)).toEqual(["graphId", "code", "path", "message"]);
    expect(Object.isFrozen(entry)).toBe(true);
  });

  it("skips an attempt no execution fact names", async () => {
    const fixture = context({ bindingOf: vi.fn(() => undefined) });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, fixture.context)).toBe(false);
    expect(fixture.context.observe).not.toHaveBeenCalled();
    expect(fixture.context.fail).not.toHaveBeenCalled();
    expect(fixture.context.settle).not.toHaveBeenCalled();
    expect(fixture.recorded.order).toEqual([]);
  });

  it("reports an attempt-scoped failure or a standing run control", async () => {
    const failedWithoutControl = context({
      observe: vi.fn(() => ({ kind: "failed", reason: "exit 1" })),
      fail: vi.fn(async () => ({ kind: "applied", command: "failure", runControl: undefined })),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, failedWithoutControl.context)).toBe(false);
    expect(failedWithoutControl.recorded.order).toEqual([
      "recordFailedAttempt:g:work:work#1:failure",
    ]);
    expect(failedWithoutControl.context.fail).toHaveBeenCalledWith("g", "work", "work#1");
    expect(failedWithoutControl.context.settle).not.toHaveBeenCalled();

    const failedWithControl = context({
      observe: vi.fn(() => ({ kind: "failed", reason: "exit 1" })),
      fail: vi.fn(async () => ({ kind: "applied", command: "cancel", runControl: CONTROL })),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, failedWithControl.context)).toBe(false);
    expect(failedWithControl.recorded.order).toEqual(["recordControlled:g:cancel"]);
  });

  it("leaves the failed-execution refusal object unfrozen", async () => {
    const fixture = context({
      observe: vi.fn(() => ({ kind: "failed", reason: "exit 1" })),
      fail: vi.fn(async () => undefined),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, fixture.context)).toBe(false);
    const entry = fixture.recorded.effects[0]!;
    expect(entry).toEqual({
      graphId: "g",
      code: "completion-unsettled",
      path: "$.executionId",
      message: "The failed execution has no confirmed binding for a durable failure decision",
    });
    expect(Object.isFrozen(entry)).toBe(false);
    expect(fixture.recorded.order).toEqual(["recordEffectRefusal"]);
  });

  it("names running executions as awaiting, preserving optional task ids", async () => {
    const withTask = context({ observe: vi.fn(() => ({ kind: "running" })) });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, withTask.context)).toBe(false);
    const entry = withTask.recorded.awaiting[0]!;
    expect(entry).toEqual({
      graphId: "g",
      nodeId: "work",
      attemptId: "work#1",
      executionId: "exec-1",
      taskId: "task-1",
      status: "running",
      reason:
        'the platform reports host execution "exec-1" still running, so its completion is ' +
        "awaited rather than settled",
    });
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.keys(entry)).toEqual([
      "graphId", "nodeId", "attemptId", "executionId", "taskId", "status", "reason",
    ]);
    expect(withTask.context.fail).not.toHaveBeenCalled();
    expect(withTask.context.settle).not.toHaveBeenCalled();

    const withoutTask = context({
      bindingOf: vi.fn(() => execution()),
      observe: vi.fn(() => ({ kind: "running" })),
    });
    await reconcileRecoveredArmedAttempts("g", ARMED, withoutTask.context);
    const noTask = withoutTask.recorded.awaiting[0]!;
    expect(noTask).not.toHaveProperty("taskId");
    expect(Object.keys(noTask)).not.toContain("taskId");
  });

  it("records unknown observations as awaiting plus a frozen refusal in that order", async () => {
    const fixture = context({
      observe: vi.fn(() => ({ kind: "unknown", reason: "control plane unreachable" })),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, fixture.context)).toBe(false);
    expect(fixture.recorded.order).toEqual(["recordAwaiting", "recordEffectRefusal"]);
    const awaiting = fixture.recorded.awaiting[0]!;
    expect(awaiting).toEqual({
      graphId: "g",
      nodeId: "work",
      attemptId: "work#1",
      executionId: "exec-1",
      taskId: "task-1",
      status: "unknown",
      reason: "control plane unreachable",
    });
    expect(Object.isFrozen(awaiting)).toBe(true);
    const refusal = fixture.recorded.effects[0]!;
    expect(refusal).toEqual({
      graphId: "g",
      code: "completion-unsettled",
      path: "$.executionId",
      message:
        'outcome-host: confirmed host execution "exec-1" for node "work" attempt "work#1" ' +
        "could not be observed (control plane unreachable) — whether it already finished is " +
        "UNKNOWN, so the attempt stays in flight and is reported instead of being settled on a guess",
    });
    expect(Object.isFrozen(refusal)).toBe(true);
  });

  it.each([
    ["completion accepted", { kind: "settled", channel: "completion", settlement: { kind: "accepted" } }, "accepted"],
    ["derived", { kind: "settled", channel: "derived", settlement: { kind: "accepted" } }, "derived"],
    ["already settled", { kind: "already-settled", submissionId: "submission:x" }, "already-settled"],
  ] as const)("records a terminal %s settlement", async (_label, report, verdict) => {
    const fixture = context({
      settle: vi.fn(async () => ({
        attemptId: "work#1",
        nodeId: "work",
        ...report,
      } as unknown as HostFinishedAttemptReport)),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, fixture.context)).toBe(true);
    expect(fixture.recorded.order).toEqual([
      `recordCompleted:g:work#1:${verdict}`,
    ]);
    expect(fixture.context.settle).toHaveBeenCalledWith("g", "work#1");
    expect(fixture.recorded.effects).toEqual([]);
  });

  it("reports an unsettled terminal execution with optional refusal codes", async () => {
    const withoutRefusals = context({
      settle: vi.fn(async () => ({
        kind: "unsettled",
        attemptId: "work#1",
        nodeId: "work",
        reason: "gates failed",
        refusals: [],
      } as unknown as HostFinishedAttemptReport)),
    });
    expect(await reconcileRecoveredArmedAttempts("g", ARMED, withoutRefusals.context)).toBe(false);
    expect(withoutRefusals.recorded.effects[0]!.message).toBe(
      'outcome-host: the platform reports host execution "exec-1" of node "work" attempt ' +
      '"work#1" TERMINAL, but this host could not settle it (gates failed) — the attempt stays ' +
      "unsettled and is reported",
    );
    expect(Object.isFrozen(withoutRefusals.recorded.effects[0])).toBe(true);

    const withRefusals = context({
      settle: vi.fn(async () => ({
        kind: "unsettled",
        attemptId: "work#1",
        nodeId: "work",
        reason: "blocked",
        refusals: [{ code: "a", message: "one" }, { code: "b", message: "two" }],
      } as unknown as HostFinishedAttemptReport)),
    });
    await reconcileRecoveredArmedAttempts("g", ARMED, withRefusals.context);
    expect(withRefusals.recorded.effects[0]!.message).toContain(
      "(blocked [refusals: a,b]) — the attempt stays unsettled and is reported",
    );
    expect(withRefusals.recorded.effects[0]!.path).toBe("$.attemptId");
  });

  it("awaits each attempt before touching the next (sequential lifecycle)", async () => {
    const order: string[] = [];
    const resolves: Array<(value: undefined) => void> = [];
    const fail = vi.fn(() => {
      order.push("fail");
      return new Promise<undefined>((resolve) => { resolves.push(resolve); });
    });
    const contextValue: RecoveryArmedAttemptContext = {
      bindingOf: vi.fn(({ attemptId }) => { order.push(`binding:${attemptId}`); return execution(); }),
      observe: vi.fn(() => { order.push("observe"); return { kind: "failed", reason: "x" } as HostExecutionObservation; }),
      fail,
      settle: vi.fn(async () => { throw new Error("not used"); }),
      recorder: {
        recordEffectRefusal: vi.fn(),
        recordAwaiting: vi.fn(),
        recordCompleted: vi.fn(),
        recordFailedAttempt: vi.fn(),
        recordControlled: vi.fn(),
      } as unknown as RecoveryReportAccumulator,
    };
    const running = reconcileRecoveredArmedAttempts("g", [
      { nodeId: "work", attemptId: "work#1" },
      { nodeId: "work", attemptId: "work#2" },
    ], contextValue);
    await Promise.resolve();
    expect(order).toEqual(["binding:work#1", "observe", "fail"]);
    expect(fail).toHaveBeenCalledTimes(1);
    resolves[0]!(undefined);
    await Promise.resolve();
    await Promise.resolve();
    expect(order).toEqual(["binding:work#1", "observe", "fail", "binding:work#2", "observe", "fail"]);
    expect(fail).toHaveBeenCalledTimes(2);
    resolves[1]!(undefined);
    await expect(running).resolves.toBe(false);
    expect(contextValue.settle).not.toHaveBeenCalled();
  });

  it("continues across multiple armed attempts and aggregates the settled flag", async () => {
    const fixture = context({
      bindingOf: vi.fn(({ attemptId }) => (attemptId === "work#2" ? undefined : execution())),
      observe: vi.fn(() => ({ kind: "completed" })),
    });
    const armed = [
      { nodeId: "one", attemptId: "work#1" },
      { nodeId: "two", attemptId: "work#2" },
      { nodeId: "three", attemptId: "work#3" },
    ];
    expect(await reconcileRecoveredArmedAttempts("g", armed, fixture.context)).toBe(true);
    expect(fixture.context.settle).toHaveBeenCalledTimes(2);
    expect(fixture.context.settle).toHaveBeenNthCalledWith(1, "g", "work#1");
    expect(fixture.context.settle).toHaveBeenNthCalledWith(2, "g", "work#3");
    expect(fixture.recorded.order).toEqual([
      "recordCompleted:g:work#1:accepted",
      "recordCompleted:g:work#3:accepted",
    ]);
  });
});

describe("unconfirmedExecutionsOf", () => {
  function target(attemptId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      graphId: "g",
      planRevision: "rev",
      nodeId: "node-" + attemptId,
      attemptId,
      agent: "agent",
      prompt: "prompt",
      inputs: [],
      ...overrides,
    };
  }

  function effect(
    attemptId: string,
    overrides: Partial<PendingEffectRecord> = {},
  ): PendingEffectRecord {
    return {
      graphId: "g",
      effectId: "dispatch:" + attemptId,
      attemptId,
      kind: "dispatch",
      payload: target(attemptId),
      createdAt: 1,
      status: "pending",
      ...overrides,
    };
  }

  function row(state: "pending" | "creating" | "created", attemptId: string): unknown {
    return {
      graphId: "g",
      effectId: "dispatch:" + attemptId,
      attemptId,
      state,
      ownerId: "owner",
      generation: 1,
      claimedAt: 1,
      updatedAt: 2,
      ...(state === "created" ? { execution: { executionId: "exec-" + attemptId } } : {}),
    };
  }

  it("filters effects and preserves order, payload node extraction and key order", () => {
    const effects = [
      { ...effect("non-dispatch"), kind: "cancel" },
      effect("created"),
      effect("missing"),
      effect("throws"),
      effect("pending"),
      effect("creating-malformed", {
        payload: target("creating-malformed", { graphId: "other-graph" }),
        effectId: "custom-effect-id",
      }),
      effect("pending-malformed", { payload: { graphId: "g" } }),
    ];
    const reads: StoreEffectKey[] = [];
    const readExecution = vi.fn((key: StoreEffectKey) => {
      reads.push(key);
      switch (key.attemptId) {
        case "created": return row("created", "created") as never;
        case "missing": return undefined;
        case "throws": throw new Error("read failed");
        case "pending": return row("pending", "pending") as never;
        case "creating-malformed": return row("creating", "creating-malformed") as never;
        case "pending-malformed": return row("pending", "pending-malformed") as never;
        default: throw new Error("unexpected read");
      }
    });
    const unconfirmed = unconfirmedExecutionsOf({
      graphId: "g",
      planRevision: "rev",
      unsettledEffects: effects,
      readExecution,
    });
    expect(reads).toEqual([
      dispatchEffectKeyOf("g", "created"),
      dispatchEffectKeyOf("g", "missing"),
      dispatchEffectKeyOf("g", "throws"),
      dispatchEffectKeyOf("g", "pending"),
      dispatchEffectKeyOf("g", "creating-malformed"),
      dispatchEffectKeyOf("g", "pending-malformed"),
    ]);
    expect(unconfirmed).toEqual([
      {
        graphId: "g",
        nodeId: "node-pending",
        attemptId: "pending",
        effectId: "dispatch:pending",
        state: "pending",
      },
      {
        graphId: "g",
        attemptId: "creating-malformed",
        effectId: "custom-effect-id",
        state: "creating",
      },
      {
        graphId: "g",
        attemptId: "pending-malformed",
        effectId: "dispatch:pending-malformed",
        state: "pending",
      },
    ]);
    // The malformed payload is actually missing everything but graphId, so no
    // node is derived from the attempt id.
    expect(unconfirmed[2]!.nodeId).toBeUndefined();
    expect(Object.keys(unconfirmed[2]!)).toEqual([
      "graphId", "attemptId", "effectId", "state",
    ]);
    expect(Object.keys(unconfirmed[0]!)).toEqual([
      "graphId", "nodeId", "attemptId", "effectId", "state",
    ]);
    expect(Object.keys(unconfirmed[1]!)).toEqual([
      "graphId", "attemptId", "effectId", "state",
    ]);
    expect(unconfirmed.every((entry) => Object.isFrozen(entry))).toBe(true);
  });

  it("propagates a throwing dispatch-request reader and stops processing", () => {
    const throwsOnRead = new Proxy({}, {
      get(_target, property) {
        if (property === "graphId") throw new Error("payload exploded");
        return undefined;
      },
    });
    const later = effect("later");
    const readExecution = vi.fn(() => row("pending", "payload-throws") as never);
    expect(() => unconfirmedExecutionsOf({
      graphId: "g",
      planRevision: "rev",
      unsettledEffects: [
        effect("payload-throws", { payload: throwsOnRead }),
        later,
      ],
      readExecution,
    })).toThrow("payload exploded");
    expect(readExecution).toHaveBeenCalledTimes(1);
  });

  it("returns an empty list when nothing is unconfirmed", () => {
    const readExecution = vi.fn(() => undefined);
    expect(unconfirmedExecutionsOf({
      graphId: "g",
      planRevision: "rev",
      unsettledEffects: [effect("a"), effect("b", { kind: "notify" })],
      readExecution,
    })).toEqual([]);
    expect(readExecution).toHaveBeenCalledTimes(1);
  });
});
