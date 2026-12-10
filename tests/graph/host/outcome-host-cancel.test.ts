/**
 * Pure/report tests for the extracted OutcomeHost cancel phases: target
 * decision classification, durable intent/request preparation, platform
 * delivery and the frozen report builders.
 */
import { describe, expect, it, vi } from "vitest";
import {
  blockedCancelDeliveryReport,
  cancelTargetDecisionsOf,
  completedCancelDeliveryReport,
  deliverPreparedCancels,
  emptyCancelDeliveryReport,
  prepareCancelDeliveries,
  type CancelDeliveryLedger,
} from "../../../src/graph/host/outcome-host-cancel.ts";
import { cancelEffectIdOf } from "../../../src/graph/outcome/cancel.ts";
import { dispatchEffectKeyOf } from "../../../src/graph/outcome/dispatch-effects.ts";
import type {
  ControlCommandName,
  ControlDecisionRecord,
  PendingEffectRecord,
} from "../../../src/graph/ledger/types.ts";
import type {
  OutcomeCancelRequestStep,
  OutcomeExecutionCancelAnswer,
  OutcomeExecutionCancellation,
} from "../../../src/graph/outcome/cancel.ts";
import type { HostExecutionIdentity } from "../../../src/graph/host/execution-index.ts";
import type { HostDispatchInvocation } from "../../../src/graph/host/dispatch-host.ts";
import type { PreparedCancelDelivery } from "../../../src/graph/host/outcome-host-types.ts";
import type { AcceptanceLedgerTx } from "../../../src/graph/ledger/types.ts";

function decision(
  command: ControlCommandName,
  attemptId = "work#1",
  overrides: Record<string, unknown> = {},
): ControlDecisionRecord {
  return {
    graphId: "graph-1",
    runId: "run-1",
    nodeId: "work",
    attemptId,
    command,
    reason: "operator requested",
    decidedAt: 50,
    decidedBy: { sessionId: "operator" },
    ...overrides,
  } as ControlDecisionRecord;
}

function execution(taskId?: string): HostExecutionIdentity {
  return { executionId: "exec-1", ...(taskId === undefined ? {} : { taskId }) };
}

const REQUESTED: OutcomeCancelRequestStep = { kind: "recorded" };

function ready(
  itemDecision: ControlDecisionRecord,
  overrides: Partial<Extract<PreparedCancelDelivery, { kind: "ready" }>> = {},
): Extract<PreparedCancelDelivery, { kind: "ready" }> {
  return {
    kind: "ready",
    decision: itemDecision,
    execution: execution("task-1"),
    step: REQUESTED,
    port: {
      cancel: vi.fn(async (): Promise<OutcomeExecutionCancelAnswer> => ({
        kind: "confirmed",
        reason: "platform done",
      })),
    },
    ...overrides,
  };
}

function ledgerSpy(
  order: string[] = [],
  options: {
    gate?: (call: number, invoke: () => unknown) => unknown;
    tx?: Record<string, unknown>;
  } = {},
): { ledger: CancelDeliveryLedger; calls: Array<() => unknown>; tx: Record<string, unknown> } {
  const calls: Array<() => unknown> = [];
  const tx = {
    writeEffect: vi.fn(() => { order.push("writeEffect"); }),
    markEffectStarted: vi.fn(() => {
      order.push("markEffectStarted");
      return { kind: "transitioned", effect: {} };
    }),
    markEffectDone: vi.fn(() => {
      order.push("markEffectDone");
      return { kind: "transitioned", effect: {} };
    }),
    ...options.tx,
  };
  const ledger = {
    runInTransaction<R>(fn: (transaction: AcceptanceLedgerTx) => R): R {
      order.push("transaction");
      calls.push(fn as () => unknown);
      const invoke = () => fn(tx as unknown as AcceptanceLedgerTx);
      if (options.gate !== undefined) return options.gate(calls.length, invoke) as R;
      return invoke();
    },
  } as CancelDeliveryLedger;
  return { ledger, calls, tx };
}

describe("cancelTargetDecisionsOf", () => {
  function fakeRuns(options: {
    runId?: string;
    decisions: ControlDecisionRecord[];
  }) {
    const readRun = vi.fn(() => (options.runId === undefined ? undefined : { runId: options.runId }));
    const controlDecisions = vi.fn(() => options.decisions);
    return {
      readRun,
      controlDecisions,
      runs: { readRun, controlDecisions } as never,
    };
  }

  it("filters to the current run and classifies platform stops versus child reclaims", () => {
    const cancel = decision("cancel", "a1");
    const timeout = decision("timeout", "a2");
    const budget = decision("budget-stop", "a3");
    const failure = decision("failure", "a4");
    const retry = decision("retry", "a5");
    const approval = decision("approval-request", "a6");
    const otherRun = decision("cancel", "a7", { runId: "old-run" });
    const fixture = fakeRuns({
      runId: "run-1",
      decisions: [cancel, timeout, budget, failure, retry, approval, otherRun],
    });
    const ledger = { runInTransaction: vi.fn(), runs: fixture.runs } as unknown as CancelDeliveryLedger;
    const result = cancelTargetDecisionsOf(ledger, "graph-1");
    expect(fixture.readRun).toHaveBeenCalledWith("graph-1");
    expect(fixture.controlDecisions).toHaveBeenCalledWith("graph-1");
    expect(result.runId).toBe("run-1");
    expect(result.targets).toEqual([cancel, timeout, budget]);
    expect(result.targets[0]).toBe(cancel);
    expect(result.childReclaimDecisions).toEqual([cancel, timeout, budget, failure, retry]);
    expect(result.childReclaimDecisions[0]).toBe(cancel);
  });

  it("does not filter by run when no run identity exists yet", () => {
    const older = decision("cancel", "a1", { runId: "run-0" });
    const fresh = decision("failure", "a2", { runId: "run-1" });
    const fixture = fakeRuns({ decisions: [older, fresh] });
    const ledger = { runInTransaction: vi.fn(), runs: fixture.runs } as unknown as CancelDeliveryLedger;
    const result = cancelTargetDecisionsOf(ledger, "graph-1");
    expect(result.runId).toBeUndefined();
    expect(result.targets).toEqual([older]);
    expect(result.childReclaimDecisions).toEqual([older, fresh]);
  });
});

describe("prepareCancelDeliveries", () => {
  it("reports unsupported per attempt without a port and touches no ledger", () => {
    const decisions = [
      decision("cancel", "a1"),
      decision("timeout", "a2"),
    ];
    const executions: Record<string, HostExecutionIdentity | undefined> = {
      a1: execution("task-1"),
      a2: undefined,
    };
    const executionOf = vi.fn((attemptId: string) => executions[attemptId]);
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    const prepared = prepareCancelDeliveries({
      ledger,
      graphId: "graph-1",
      at: 99,
      port: undefined,
      targets: decisions,
      executionOf,
    });
    expect(executionOf.mock.calls.map(([attemptId]) => attemptId)).toEqual(["a1", "a2"]);
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
    expect(prepared).toHaveLength(2);
    expect(prepared[0]).toEqual({
      kind: "reported",
      entry: {
        graphId: "graph-1",
        nodeId: "work",
        attemptId: "a1",
        effectId: "cancel:a1",
        state: "unsupported",
        executionId: "exec-1",
        taskId: "task-1",
        reason:
          "this host installs no platform cancel port (OutcomeHostOptions.cancelExecution), " +
          "so the cancel intent was NOT handed to any platform and NO cancel effect was " +
          "recorded: the execution stays visible and is not reported as cancelled",
      },
    });
    expect(Object.keys(prepared[0]!)).toEqual(["kind", "entry"]);
    expect(Object.isFrozen(prepared[0])).toBe(true);
    if (prepared[0]!.kind !== "reported") throw new Error("expected reported");
    expect(Object.keys(prepared[0]!.entry)).toEqual([
      "graphId", "nodeId", "attemptId", "effectId", "state", "executionId", "taskId", "reason",
    ]);
    expect(Object.isFrozen(prepared[0]!.entry)).toBe(true);
    if (prepared[1]!.kind !== "reported") throw new Error("expected reported");
    expect(prepared[1]!.entry).not.toHaveProperty("executionId");
    expect(prepared[1]!.entry).not.toHaveProperty("taskId");
  });

  it("records the frozen intent and request step per target in order", () => {
    const order: string[] = [];
    const fixture = ledgerSpy(order);
    const decisions = [decision("cancel", "a1"), decision("timeout", "a2")];
    const executionOf = vi.fn((attemptId: string) => {
      order.push(`executionOf:${attemptId}`);
      return attemptId === "a1" ? execution("task-1") : undefined;
    });
    const port = { cancel: vi.fn() } as unknown as OutcomeExecutionCancellation;
    const prepared = prepareCancelDeliveries({
      ledger: fixture.ledger,
      graphId: "graph-1",
      at: 77,
      port,
      targets: decisions,
      executionOf,
    });
    expect(order).toEqual([
      "executionOf:a1", "transaction", "writeEffect", "transaction", "markEffectStarted",
      "executionOf:a2", "transaction", "writeEffect", "transaction", "markEffectStarted",
    ]);
    expect(fixture.calls).toHaveLength(4);
    const writeEffect = fixture.tx.writeEffect as ReturnType<typeof vi.fn>;
    expect(writeEffect).toHaveBeenCalledTimes(2);
    const firstEffect = writeEffect.mock.calls[0]![0] as PendingEffectRecord;
    expect(firstEffect).toEqual({
      graphId: "graph-1",
      effectId: "cancel:a1",
      attemptId: "a1",
      kind: "cancel",
      payload: {
        graphId: "graph-1",
        nodeId: "work",
        attemptId: "a1",
        reason: "operator requested",
        requestedAt: 77,
        executionId: "exec-1",
        taskId: "task-1",
      },
      createdAt: 77,
      status: "pending",
    });
    expect(Object.keys(firstEffect)).toEqual([
      "graphId", "effectId", "attemptId", "kind", "payload", "createdAt", "status",
    ]);
    expect(Object.isFrozen(firstEffect)).toBe(true);
    expect(Object.isFrozen(firstEffect.payload)).toBe(true);
    const secondEffect = writeEffect.mock.calls[1]![0] as PendingEffectRecord;
    expect(secondEffect.payload).toEqual({
      graphId: "graph-1",
      nodeId: "work",
      attemptId: "a2",
      reason: "operator requested",
      requestedAt: 77,
    });
    const markStarted = fixture.tx.markEffectStarted as ReturnType<typeof vi.fn>;
    expect(markStarted.mock.calls).toEqual([["graph-1", "cancel:a1"], ["graph-1", "cancel:a2"]]);
    expect(prepared).toHaveLength(2);
    prepared.forEach((item) => {
      expect(item.kind).toBe("ready");
      expect(Object.keys(item)).toEqual(["kind", "decision", "execution", "step", "port"]);
      expect(Object.isFrozen(item)).toBe(true);
    });
    if (prepared[0]!.kind !== "ready") throw new Error("expected ready");
    expect(prepared[0]!.decision).toBe(decisions[0]);
    expect(prepared[0]!.execution).toEqual(execution("task-1"));
    expect(prepared[0]!.port).toBe(port);
    expect(prepared[0]!.step).toEqual({ kind: "recorded" });
  });


  it.each([
    ["transitioned", { kind: "transitioned", effect: {} }, { kind: "recorded" }],
    ["unchanged", { kind: "unchanged", effect: {} }, { kind: "already-requested" }],
    ["refused-done", { kind: "refused", reason: "x", effect: { status: "done" } }, { kind: "already-confirmed" }],
    [
      "refused-failed",
      { kind: "refused", reason: "x", effect: { status: "failed" } },
      { kind: "unexpected-terminal", status: "failed" },
    ],
    ["missing", { kind: "missing", reason: "gone" }, { kind: "recorded" }],
  ])("maps the %s transition to its request step", (_label, transition, expectedStep) => {
    const order: string[] = [];
    const fixture = ledgerSpy(order, { tx: { markEffectStarted: vi.fn(() => transition) } });
    const item = prepareCancelDeliveries({
      ledger: fixture.ledger,
      graphId: "graph-1",
      at: 1,
      port: { cancel: vi.fn() } as unknown as OutcomeExecutionCancellation,
      targets: [decision("cancel", "a1")],
      executionOf: () => undefined,
    })[0]!;
    expect(item.kind).toBe("ready");
    if (item.kind !== "ready") throw new Error("expected ready");
    expect(item.step).toEqual(expectedStep);
    expect(Object.isFrozen(item.step)).toBe(true);
    if ("status" in expectedStep) expect(item.step).toHaveProperty("status", expectedStep.status);
  });

  it("reports a durable-intent failure and continues with the next target", () => {
    const order: string[] = [];
    const fixture = ledgerSpy(order, {
      gate(call, fn) {
        if (call === 1) throw new Error("intent write failed");
        return fn();
      },
    });
    const prepared = prepareCancelDeliveries({
      ledger: fixture.ledger,
      graphId: "graph-1",
      at: 5,
      port: { cancel: vi.fn() } as unknown as OutcomeExecutionCancellation,
      targets: [decision("cancel", "a1"), decision("cancel", "a2")],
      executionOf: (attemptId) => (attemptId === "a1" ? execution("task-1") : undefined),
    });
    expect(prepared[0]!.kind).toBe("reported");
    if (prepared[0]!.kind !== "reported") throw new Error("expected reported");
    expect(prepared[0]!.entry.state).toBe("blocked");
    expect(prepared[0]!.entry.reason).toBe(
      "the durable cancel intent could NOT be recorded, so nothing was handed to the platform " +
      "for this attempt and no cancellation was substantiated (intent write failed)",
    );
    expect(prepared[0]!.entry.executionId).toBe("exec-1");
    expect(prepared[0]!.entry.taskId).toBe("task-1");
    expect(Object.isFrozen(prepared[0]!.entry)).toBe(true);
    expect(prepared[1]!.kind).toBe("ready");
    expect(fixture.calls).toHaveLength(3);
    expect(order).toEqual([
      "transaction", "transaction", "writeEffect", "transaction", "markEffectStarted",
    ]);
  });

  it("reports a request-step failure using errorText for non-errors", () => {
    const order: string[] = [];
    let call = 0;
    const fixture = ledgerSpy(order, {
      gate(_call, fn) {
        call += 1;
        if (call === 2) throw "string failure";
        return fn();
      },
    });
    const prepared = prepareCancelDeliveries({
      ledger: fixture.ledger,
      graphId: "graph-1",
      at: 5,
      port: { cancel: vi.fn() } as unknown as OutcomeExecutionCancellation,
      targets: [decision("cancel", "a1")],
      executionOf: () => undefined,
    });
    expect(prepared[0]!.kind).toBe("reported");
    if (prepared[0]!.kind !== "reported") throw new Error("expected reported");
    expect(prepared[0]!.entry.state).toBe("blocked");
    expect(prepared[0]!.entry.reason).toBe(
      "the cancel intent could not be moved to its request step, so the platform was not asked " +
      "and nothing was substantiated (string failure)",
    );
    expect(fixture.calls).toHaveLength(2);
  });

  it("propagates an execution lookup failure before touching the ledger", () => {
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    expect(() => prepareCancelDeliveries({
      ledger,
      graphId: "graph-1",
      at: 1,
      port: { cancel: vi.fn() } as unknown as OutcomeExecutionCancellation,
      targets: [decision("cancel", "a1")],
      executionOf: () => { throw new Error("lookup failed"); },
    })).toThrow("lookup failed");
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
  });
});

describe("deliverPreparedCancels", () => {
  it("returns reported entries by reference and skips the port/origin/ledger", async () => {
    const entry = {
      graphId: "graph-1",
      nodeId: "work",
      attemptId: "a1",
      effectId: "cancel:a1",
      state: "unsupported" as const,
      reason: "unsupported",
    };
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    const originOf = vi.fn();
    const result = await deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared: [{ kind: "reported", entry }],
      originOf,
    });
    expect(result[0]).toBe(entry);
    expect(result).toHaveLength(1);
    expect(originOf).not.toHaveBeenCalled();
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
  });

  it("reports an already-confirmed durable row without asking again", async () => {
    const item = ready(decision("cancel", "a1"), {
      step: { kind: "already-confirmed" },
    });
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    const originOf = vi.fn();
    const result = await deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared: [item],
      originOf,
    });
    expect(result).toEqual([{
      graphId: "graph-1",
      nodeId: "work",
      attemptId: "a1",
      effectId: "cancel:a1",
      state: "confirmed",
      executionId: "exec-1",
      taskId: "task-1",
      reason:
        "the durable cancel effect is done: a previous delivery recorded the platform's " +
        "confirmation for this attempt, so the platform was not asked again and the fact " +
        "was not rewound",
    }]);
    expect(Object.keys(result[0]!)).toEqual([
      "graphId", "nodeId", "attemptId", "effectId", "state", "executionId", "taskId", "reason",
    ]);
    expect(Object.isFrozen(result[0])).toBe(true);
    expect(item.port.cancel).not.toHaveBeenCalled();
    expect(originOf).not.toHaveBeenCalled();
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["requested", "recorded", "the platform was handed the cancel and has NOT confirmed it: "],
    ["unsupported", "recorded", "the platform offers no cancellation surface for this execution: "],
  ] as const)("reports a %s platform answer with probe details", async (kind, stepKind, prefix) => {
    const invocation = { sessionId: "session", agent: "agent" } as unknown as HostDispatchInvocation;
    const item = ready(decision("cancel", "a1"), {
      step: REQUESTED,
      port: {
        cancel: vi.fn(async (): Promise<OutcomeExecutionCancelAnswer> => ({
          kind,
          reason: "platform reason",
        })),
      },
    });
    const originOf = vi.fn(() => invocation);
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    const [entry] = await deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared: [item],
      originOf,
    });
    expect(originOf).toHaveBeenCalledWith("graph-1");
    const probe = (item.port.cancel as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as Record<string, unknown>;
    expect(probe).toEqual({
      effect: dispatchEffectKeyOf("graph-1", "a1"),
      nodeId: "work",
      reason: "operator requested",
      invocation,
      execution: execution("task-1"),
    });
    expect(Object.keys(probe)).toEqual([
      "effect", "nodeId", "reason", "invocation", "execution",
    ]);
    expect(Object.isFrozen(probe)).toBe(true);
    expect(entry).toEqual({
      graphId: "graph-1",
      nodeId: "work",
      attemptId: "a1",
      effectId: "cancel:a1",
      state: kind,
      executionId: "exec-1",
      taskId: "task-1",
      reason: prefix + "platform reason" +
        (kind === "requested" ? "; the execution stays visible and unsettled" : ""),
    });
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
    expect(stepKind).toBe("recorded");
  });

  it("omits optional invocation/execution from the probe and appends the foreign-terminal warning", async () => {
    const item = ready(decision("timeout", "a1"), {
      execution: undefined,
      step: { kind: "unexpected-terminal", status: "failed" },
      port: {
        cancel: vi.fn(async (): Promise<OutcomeExecutionCancelAnswer> => ({
          kind: "requested",
          reason: "asked",
        })),
      },
    });
    const originOf = vi.fn(() => undefined);
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    const [entry] = await deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared: [item],
      originOf,
    });
    const probe = (item.port.cancel as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]![0] as Record<string, unknown>;
    expect(probe).toEqual({
      effect: dispatchEffectKeyOf("graph-1", "a1"),
      nodeId: "work",
      reason: "operator requested",
    });
    expect(Object.keys(probe)).toEqual(["effect", "nodeId", "reason"]);
    expect(entry.reason).toBe(
      "the platform was handed the cancel and has NOT confirmed it: asked " +
      "(the durable cancel effect is terminal 'failed', a state this build never writes for a " +
      "cancel — it is NOT read as a confirmation); the execution stays visible and unsettled",
    );
    expect(entry).not.toHaveProperty("executionId");
    expect(entry).not.toHaveProperty("taskId");
  });

  it.each([
    ["Error", new Error("port exploded"), "port exploded"],
    ["string", "port exploded", "port exploded"],
  ] as const)("turns a throwing port (%s) into an unsupported entry", async (_label, thrown, text) => {
    const item = ready(decision("cancel", "a1"), {
      port: { cancel: vi.fn(async () => { throw thrown; }) },
    });
    const ledger = { runInTransaction: vi.fn() } as unknown as CancelDeliveryLedger;
    const [entry] = await deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared: [item],
      originOf: () => undefined,
    });
    expect(entry.state).toBe("unsupported");
    expect(entry.reason).toBe(
      "the platform offers no cancellation surface for this execution: the platform cancel " +
      "port threw, so nothing was substantiated and the execution stays visible (" + text + ")",
    );
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ["transitioned", { kind: "transitioned", effect: {} }, ""],
    ["unchanged", { kind: "unchanged", effect: {} }, ""],
    ["refused", { kind: "refused", reason: "terminal", effect: {} }, " (the durable cancel effect answered 'refused' to the confirmation)"],
    ["missing", { kind: "missing", reason: "gone" }, " (the durable cancel effect answered 'missing' to the confirmation)"],
  ])("confirms a substantiated cancel for verdict %s", async (_label, verdict, suffix) => {
    const order: string[] = [];
    const fixture = ledgerSpy(order, {
      tx: {
        markEffectDone: vi.fn(() => {
          order.push("markEffectDone");
          return verdict;
        }),
      },
    });
    const item = ready(decision("cancel", "a1"), {
      port: {
        cancel: vi.fn(async (): Promise<OutcomeExecutionCancelAnswer> => {
          order.push("ask");
          return { kind: "confirmed", reason: "platform done" };
        }),
      },
    });
    const result = await deliverPreparedCancels({
      ledger: fixture.ledger,
      graphId: "graph-1",
      prepared: [item],
      originOf: () => undefined,
    });
    expect(order).toEqual(["ask", "transaction", "markEffectDone"]);
    expect(fixture.tx.markEffectDone).toHaveBeenCalledWith("graph-1", cancelEffectIdOf("a1"));
    expect(result[0]!.state).toBe("confirmed");
    expect(result[0]!.reason).toBe(
      "the platform substantiated the cancellation: platform done" + suffix,
    );
    expect(result[0]!.executionId).toBe("exec-1");
    expect(Object.isFrozen(result[0])).toBe(true);
  });

  it("still reports confirmed when the confirmation write throws", async () => {
    const item = ready(decision("cancel", "a1"));
    const ledger: CancelDeliveryLedger = {
      runInTransaction: () => { throw new Error("db closed"); },
    };
    const [entry] = await deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared: [item],
      originOf: () => undefined,
    });
    expect(entry.state).toBe("confirmed");
    expect(entry.reason).toBe(
      "the platform substantiated the cancellation: platform done " +
      "(recording the confirmation on the cancel effect failed: db closed)",
    );
  });

  it("asks every port concurrently and keeps entries in decision order", async () => {
    const order: string[] = [];
    const deferred = new Map<string, (answer: { kind: "requested"; reason: string }) => void>();
    const portFor = (attemptId: string) => ({
      cancel: vi.fn((probe: { effect: { effectId: string } }) => {
        order.push(`ask:${attemptId}`);
        expect(probe.effect.effectId).toBe(dispatchEffectKeyOf("graph-1", attemptId).effectId);
        return new Promise<{ kind: "requested"; reason: string }>((resolve) => {
          deferred.set(attemptId, resolve);
        });
      }),
    });
    const ledger: CancelDeliveryLedger = { runInTransaction: vi.fn() };
    const reportedEntry = {
      graphId: "graph-1", nodeId: "work", attemptId: "reported", effectId: "cancel:reported",
      state: "unsupported" as const, reason: "none",
    };
    const prepared: PreparedCancelDelivery[] = [
      { kind: "reported", entry: reportedEntry },
      ready(decision("cancel", "a1"), { port: portFor("a1") as never }),
      ready(decision("cancel", "a2"), { port: portFor("a2") as never }),
    ];
    const promise = deliverPreparedCancels({
      ledger,
      graphId: "graph-1",
      prepared,
      originOf: () => undefined,
    });
    await Promise.resolve();
    expect(order).toEqual(["ask:a1", "ask:a2"]);
    deferred.get("a2")!({ kind: "requested", reason: "second" });
    deferred.get("a1")!({ kind: "requested", reason: "first" });
    const entries = await promise;
    expect(entries.map((entry) => entry.attemptId)).toEqual(["reported", "a1", "a2"]);
    expect(entries[0]).toBe(reportedEntry);
    expect(entries[1]!.reason).toContain("first");
    expect(entries[2]!.reason).toContain("second");
    expect(ledger.runInTransaction).not.toHaveBeenCalled();
  });
});

describe("cancel delivery report builders", () => {
  it("builds a frozen blocked report from any thrown value", () => {
    for (const [value, text] of [
      [new Error("broken"), "broken"],
      ["plain", "plain"],
      [Symbol("x"), "<unprintable thrown value>"],
      [new RangeError(), "RangeError"],
    ] as const) {
      const report = blockedCancelDeliveryReport("graph-1", value);
      expect(report).toEqual({
        graphId: "graph-1",
        entries: [],
        blocked: text,
      });
      expect(Object.keys(report)).toEqual(["graphId", "entries", "blocked"]);
      expect(Object.isFrozen(report)).toBe(true);
      expect(Object.isFrozen(report.entries)).toBe(true);
    }
  });

  it("omits runId when unknown and freezes empty entries", () => {
    const first = emptyCancelDeliveryReport("graph-1", undefined);
    expect(first).toEqual({ graphId: "graph-1", entries: [] });
    expect(Object.keys(first)).toEqual(["graphId", "entries"]);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.entries)).toBe(true);
    const second = emptyCancelDeliveryReport("graph-1", "run-1");
    expect(second).toEqual({ graphId: "graph-1", runId: "run-1", entries: [] });
    expect(Object.keys(second)).toEqual(["graphId", "runId", "entries"]);
    expect(second.entries).not.toBe(first.entries);
  });

  it("freezes the supplied entries array in place for a completed report", () => {
    const entries = [{
      graphId: "graph-1", nodeId: "work", attemptId: "a", effectId: "cancel:a",
      state: "confirmed" as const, reason: "ok",
    }];
    const report = completedCancelDeliveryReport("graph-1", "run-1", entries);
    expect(report.entries).toBe(entries);
    expect(Object.isFrozen(entries)).toBe(true);
    expect(Object.isFrozen(report)).toBe(true);
    expect(Object.keys(report)).toEqual(["graphId", "runId", "entries"]);
    const withoutRun = completedCancelDeliveryReport("graph-1", undefined, []);
    expect(Object.keys(withoutRun)).toEqual(["graphId", "entries"]);
    expect(Object.isFrozen(withoutRun.entries)).toBe(true);
  });
});
