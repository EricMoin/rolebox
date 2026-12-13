import { describe, expect, it, vi } from "vitest";
import {
  HostCancelCoordinator,
  type HostCancelCoordinatorOptions,
} from "../../../src/graph/host/outcome-host-cancel-coordinator.ts";
import type { ControlCommandName, ControlDecisionRecord } from "../../../src/graph/ledger/types.ts";
import type { RunningGraphRuntime } from "../../../src/graph/host/graph-runtimes.ts";
import type { HostInvocationOrigins } from "../../../src/graph/host/invocation-origins.ts";
import type { GraphStore } from "../../../src/graph/store/graph-store.ts";
import type { HostExecutionIdentity } from "../../../src/graph/host/execution-index.ts";

function decision(
  command: ControlCommandName,
  attemptId: string,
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
  } as ControlDecisionRecord;
}

function runningWith(decisions: readonly ControlDecisionRecord[]): RunningGraphRuntime {
  const ledger = {
    runs: {
      readRun: vi.fn(() => ({ runId: "run-1" })),
      controlDecisions: vi.fn(() => decisions),
    },
    runInTransaction: vi.fn(),
  };
  return {
    ledger,
    runtime: {},
    declarationDigest: "digest",
    planRevision: "rev-1",
  } as unknown as RunningGraphRuntime;
}

function coordinator(overrides: Partial<HostCancelCoordinatorOptions>): HostCancelCoordinator {
  const options: HostCancelCoordinatorOptions = {
    storeRoot: "/nonexistent-host-root",
    sharedStore: undefined,
    clock: () => 100,
    cancelExecution: undefined,
    origins: {} as unknown as HostInvocationOrigins,
    executionBindingOf: () => undefined,
    hasWorkerDerivation: () => false,
    workerSessionFor: () => undefined,
    runtimeFor: async () => { throw new Error("no runtime configured"); },
    releaseRuntime: () => {},
    releaseControlTerminatedAttempts: async () => {},
    originOf: () => undefined,
    ...overrides,
  };
  return new HostCancelCoordinator(options);
}

describe("HostCancelCoordinator error boundaries", () => {
  it("returns a blocked report when the runtime cannot open", async () => {
    const releaseRuntime = vi.fn((_running: RunningGraphRuntime) => {});
    const value = coordinator({
      runtimeFor: async () => { throw new Error("runtime open failed"); },
      releaseRuntime,
    });
    const report = await value.deliverCancelIntents("graph-1");
    expect(report).toEqual({
      graphId: "graph-1",
      entries: [],
      blocked: "runtime open failed",
    });
    expect(releaseRuntime).not.toHaveBeenCalled();
  });

  it("keeps per-attempt blocked entries when one execution binding read throws", async () => {
    const running = runningWith([decision("cancel", "a1"), decision("cancel", "a2")]);
    const releaseRuntime = vi.fn((_running: RunningGraphRuntime) => {});
    const execution: HostExecutionIdentity = { executionId: "exec-2" };
    const value = coordinator({
      runtimeFor: async () => running,
      releaseRuntime,
      executionBindingOf: (attempt) => {
        if (attempt.attemptId === "a1") throw new Error("binding failed");
        return execution;
      },
    });
    const report = await value.deliverCancelIntents("graph-1");
    expect(report.graphId).toBe("graph-1");
    expect(report.runId).toBe("run-1");
    expect(report.entries).toHaveLength(2);
    expect(report.entries[0]!.state).toBe("blocked");
    expect(report.entries[0]!.reason).toContain("binding failed");
    expect(report.entries[1]!.state).toBe("unsupported");
    expect(report.entries[1]!.executionId).toBe("exec-2");
    expect(releaseRuntime).toHaveBeenCalledTimes(1);
  });

  it("reports a blocked cascade when declared graph listing throws", async () => {
    const running = runningWith([decision("failure", "a1")]);
    const origins = {
      graphIds: () => { throw new Error("origin listing failed"); },
      get: () => undefined,
    } as unknown as HostInvocationOrigins;
    const value = coordinator({
      runtimeFor: async () => running,
      origins,
      sharedStore: {} as GraphStore,
      hasWorkerDerivation: () => true,
      workerSessionFor: () => "child-session",
      executionBindingOf: () => ({ executionId: "exec-1" }),
    });
    const report = await value.deliverCancelIntents("graph-1");
    expect(report.entries).toEqual([]);
    expect(report.blocked).toContain("could not list declared graphs");
    expect(report.blocked).toContain("origin listing failed");
  });

  it("keeps established cancel entries when the child-graph cascade fails afterwards", async () => {
    const tx = {
      writeEffect: vi.fn(),
      markEffectStarted: vi.fn(() => ({ kind: "transitioned" as const, effect: {} })),
      markEffectDone: vi.fn(() => ({ kind: "transitioned" as const, effect: {} })),
    };
    const ledger = {
      runs: {
        readRun: vi.fn(() => ({ runId: "run-1" })),
        controlDecisions: vi.fn(() => [decision("cancel", "a1")]),
      },
      runInTransaction: (fn: (transaction: typeof tx) => unknown) => fn(tx),
    };
    const running = {
      ledger,
      runtime: {},
      declarationDigest: "digest",
      planRevision: "rev-1",
    } as unknown as RunningGraphRuntime;
    const origins = {
      graphIds: () => { throw new Error("cascade listing failed"); },
      get: () => undefined,
    } as unknown as HostInvocationOrigins;
    const value = coordinator({
      runtimeFor: async () => running,
      origins,
      sharedStore: {} as GraphStore,
      cancelExecution: {
        cancel: async () => ({ kind: "confirmed", reason: "stopped" }),
      } as unknown as HostCancelCoordinatorOptions["cancelExecution"],
      executionBindingOf: () => ({ executionId: "exec-1" }),
      hasWorkerDerivation: () => true,
      workerSessionFor: () => "child-session",
    });
    const report = await value.deliverCancelIntents("graph-1");
    expect(report.entries).toHaveLength(1);
    expect(report.entries[0]!.state).toBe("confirmed");
    expect(report.blocked).toContain("cascade listing failed");
  });

  it("reports a blocked cascade when one reclaim execution binding read throws", async () => {
    const running = runningWith([decision("failure", "a1")]);
    const value = coordinator({
      runtimeFor: async () => running,
      executionBindingOf: () => { throw new Error("reclaim binding failed"); },
    });
    const report = await value.deliverCancelIntents("graph-1");
    expect(report.entries).toEqual([]);
    expect(report.blocked).toContain('"a1"');
    expect(report.blocked).toContain("child-graph cascade was skipped");
    expect(report.blocked).toContain("reclaim binding failed");
  });
});
