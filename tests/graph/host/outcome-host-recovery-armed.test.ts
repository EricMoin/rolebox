/**
 * Behaviour tests for the OutcomeHost armed-attempt reconciliation loop:
 * execution binding reads, failure and settlement classification, and
 * per-attempt failure isolation.
 */
import { describe, expect, it, vi } from "vitest";
import {
  reconcileRecoveredArmedAttempts,
  type RecoveryArmedAttemptContext,
  type RecoveryReportAccumulator,
} from "../../../src/graph/host/outcome-host-recovery.ts";
import type {
  OutcomeHostAwaitingCompletion,
  OutcomeHostEffectRefusal,
  HostExecutionObservation,
  HostFinishedAttemptReport,
} from "../../../src/graph/host/outcome-host-types.ts";
import type { HostExecutionIdentity } from "../../../src/graph/host/execution-index.ts";
import type { RunControlRecord } from "../../../src/graph/ledger/types.ts";

const CONTROL: RunControlRecord = {
  graphId: "g",
  runId: "r",
  command: "cancel",
  reason: "user",
  decidedAt: 10,
};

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

  it("reports a failed execution whose durable failure decision was not applied", async () => {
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
  it("isolates a throwing observe step and continues to the next armed attempt", async () => {
    let calls = 0;
    const fixture = context({
      observe: vi.fn(() => {
        if (calls++ === 0) throw new Error("observe failed");
        return { kind: "completed" };
      }),
      bindingOf: vi.fn(({ attemptId }) => ({ executionId: "exec-" + attemptId })),
    });
    const armed = [
      { nodeId: "one", attemptId: "work#1" },
      { nodeId: "two", attemptId: "work#2" },
    ];
    expect(await reconcileRecoveredArmedAttempts("g", armed, fixture.context)).toBe(true);
    expect(fixture.context.observe).toHaveBeenCalledTimes(2);
    expect(fixture.context.settle).toHaveBeenCalledTimes(1);
    expect(fixture.context.settle).toHaveBeenCalledWith("g", "work#2");
    expect(fixture.recorded.order).toEqual([
      "recordEffectRefusal",
      "recordCompleted:g:work#2:accepted",
    ]);
    const refusal = fixture.recorded.effects[0]!;
    expect(refusal.code).toBe("completion-unsettled");
    expect(refusal.path).toBe("$.executionId");
    expect(refusal.message).toContain("recovery observe step");
    expect(refusal.message).toContain("observe failed");
    expect(Object.isFrozen(refusal)).toBe(true);
  });

  it("isolates a throwing fail step and continues to the next armed attempt", async () => {
    const fail = vi.fn(async () => { throw new Error("fail write failed"); });
    const fixture = context({
      observe: vi.fn(() => ({ kind: "failed", reason: "exit 1" })),
      fail,
    });
    const armed = [
      { nodeId: "one", attemptId: "work#1" },
      { nodeId: "two", attemptId: "work#2" },
    ];
    expect(await reconcileRecoveredArmedAttempts("g", armed, fixture.context)).toBe(false);
    expect(fail).toHaveBeenCalledTimes(2);
    expect(fixture.recorded.effects).toHaveLength(2);
    for (const refusal of fixture.recorded.effects) {
      expect(refusal.path).toBe("$.executionId");
      expect(refusal.message).toContain("recovery fail step");
      expect(refusal.message).toContain("fail write failed");
    }
  });

  it("isolates a throwing settle step and continues to the next armed attempt", async () => {
    const settle = vi.fn(async (_graphId: string, attemptId: string) => {
      if (attemptId === "work#1") throw new Error("settle failed");
      return {
        kind: "settled",
        attemptId,
        nodeId: "two",
        channel: "completion",
        settlement: { kind: "accepted" },
      } as unknown as HostFinishedAttemptReport;
    });
    const fixture = context({ settle });
    const armed = [
      { nodeId: "one", attemptId: "work#1" },
      { nodeId: "two", attemptId: "work#2" },
    ];
    expect(await reconcileRecoveredArmedAttempts("g", armed, fixture.context)).toBe(true);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(fixture.recorded.order).toEqual([
      "recordEffectRefusal",
      "recordCompleted:g:work#2:accepted",
    ]);
    const refusal = fixture.recorded.effects[0]!;
    expect(refusal.path).toBe("$.attemptId");
    expect(refusal.message).toContain("recovery settle step");
    expect(refusal.message).toContain("settle failed");
  });
});
