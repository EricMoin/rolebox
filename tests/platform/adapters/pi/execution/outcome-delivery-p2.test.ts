/**
 * PI-P2-15 + lifecycle/error-boundary regressions for PiOutcomeDelivery:
 * callback failures never escape as unhandled rejections / uncaught timer
 * throws, close releases watches/listeners and refuses new deliveries.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiOutcomeDelivery } from "../../../../../src/platform/adapters/pi/execution/outcome-dispatch.ts";
import type { PiOutcomeDispatchPort } from "../../../../../src/platform/adapters/pi/execution/outcome-dispatch.ts";
import type { DispatchTask } from "../../../../../src/dispatch/types.ts";
import type {
  OutcomeDispatchEffectKey,
  OutcomeDispatchRequest,
} from "../../../../../src/graph/outcome/dispatch-effects.ts";
import type { HostDispatchInvocation } from "../../../../../src/graph/host/dispatch-host.ts";

const request: OutcomeDispatchRequest = {
  graphId: "graph.p2",
  planRevision: "revision",
  nodeId: "work",
  attemptId: "work#1",
  agent: "worker",
  outcomes: [{ id: "done", acceptance: [] }],
  prompt: "Do the work.",
  credential: "fixture-credential",
};
const effect: OutcomeDispatchEffectKey = {
  graphId: "graph.p2",
  effectId: "dispatch:work#1",
  attemptId: "work#1",
};
const invocation: HostDispatchInvocation = {
  sessionId: "session.parent",
  agent: "parent",
};

function makeTask(id = "task-1", status: DispatchTask["status"] = "running"): DispatchTask {
  return {
    id,
    sessionId: "session-" + id,
    parentSessionId: "session.parent",
    depth: 1,
    status,
    agent: "worker",
    prompt: "Do the work.",
    description: "graph.p2/dispatch:work#1",
    startedAt: new Date(0),
    progress: { toolCalls: 0, lastUpdate: new Date(0) },
    priority: 0,
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("PiOutcomeDelivery — callback error boundaries (PI-P2-15)", () => {
  it("reports onStarted throwing through onStartFailed instead of an unhandled rejection", async () => {
    const failures: string[] = [];
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      manager: {
        launch: async () => makeTask(),
        onTaskTerminated: () => undefined,
      },
      onStarted: () => {
        throw new Error("host confirmExecution exploded");
      },
      onSettled: () => {},
      onStartFailed: (_request, _effect, reason) => {
        failures.push(reason);
      },
    });
    delivery.deliver(request, effect, invocation);
    await flush();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("onStarted");
    expect(failures[0]).toContain("confirmExecution exploded");
    delivery.close();
  });

  it("turns onTaskTerminated registration throwing into onStartFailed", async () => {
    const failures: string[] = [];
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      manager: {
        launch: async () => makeTask(),
        onTaskTerminated: () => {
          throw new Error("manager listener registration failed");
        },
      },
      onSettled: () => {},
      onStartFailed: (_request, _effect, reason) => {
        failures.push(reason);
      },
    });
    delivery.deliver(request, effect, invocation);
    await flush();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("onTaskTerminated");
    delivery.close();
  });

  it("turns an observeWorker throw during settlement into a failed settlement", async () => {
    const settled: Array<{ kind: string; reason?: string }> = [];
    let terminate: ((taskId: string, status: string) => void) | undefined;
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      observeWorker: () => {
        throw new Error("native observation exploded");
      },
      manager: {
        launch: async () => makeTask(),
        onTaskTerminated: (_taskId, callback) => {
          terminate = callback;
          return callback;
        },
      },
      onSettled: (settlement) => {
        settled.push(
          settlement.kind === "failed"
            ? { kind: settlement.kind, reason: settlement.reason }
            : { kind: settlement.kind },
        );
      },
      onStartFailed: () => {},
    });
    delivery.deliver(request, effect, invocation);
    await flush();
    expect(terminate).toBeDefined();
    expect(() => terminate!("task-1", "completed")).not.toThrow();
    expect(settled).toHaveLength(1);
    expect(settled[0]!.kind).toBe("failed");
    expect(settled[0]!.reason).toContain("observeWorker failed");
    delivery.close();
  });

  it("swallows an onSettled throw after reporting the settlement", async () => {
    let terminate: ((taskId: string, status: string) => void) | undefined;
    let settledCalls = 0;
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      manager: {
        launch: async () => makeTask(),
        onTaskTerminated: (_taskId, callback) => {
          terminate = callback;
          return callback;
        },
      },
      onSettled: () => {
        settledCalls += 1;
        throw new Error("host onSettled exploded");
      },
      onStartFailed: () => {},
    });
    delivery.deliver(request, effect, invocation);
    await flush();
    expect(terminate).toBeDefined();
    expect(() => terminate!("task-1", "completed")).not.toThrow();
    expect(settledCalls).toBe(1);
    delivery.close();
  });

  it("catches a rejecting onStartFailed callback without leaking an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    let startFailedCalls = 0;
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      manager: {
        launch: async () => {
          throw new Error("launch rejected");
        },
        onTaskTerminated: () => undefined,
      },
      onSettled: () => {},
      onStartFailed: () => {
        startFailedCalls += 1;
        throw new Error("onStartFailed exploded");
      },
    });
    try {
      delivery.deliver(request, effect, invocation);
      await flush();
      await flush();
      expect(startFailedCalls).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      delivery.close();
    }
  });
});

describe("PiOutcomeDelivery — close/watch lifecycle and cancel boundary", () => {
  it("refuses deliver after close, unregisters listeners, and dedups native watches", async () => {
    vi.useFakeTimers();
    const removed: string[] = [];
    const ended: number[] = [];
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      observeWorker: () => ({ kind: "completed" }),
      manager: {
        launch: async () => makeTask(),
        onTaskTerminated: () => undefined,
        removeTaskTerminatedListener: (taskId) => {
          removed.push(taskId);
        },
      },
      onSettled: () => {},
      onStartFailed: () => {},
    });
    const entry = {
      graphId: "graph.p2",
      nodeId: "work",
      attemptId: "work#1",
      executionId: "native-1",
      taskId: "task-1",
      status: "running" as const,
      reason: "running",
    };
    expect(delivery.watchCompletion(entry, () => ended.push(1))).toBe("watching");
    expect(delivery.watchCompletion(entry, () => ended.push(2))).toBe("watching");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(ended.sort()).toEqual([1, 2]);
    expect(vi.getTimerCount()).toBe(0);

    delivery.deliver(request, effect, invocation);
    await vi.advanceTimersByTimeAsync(0);
    delivery.close();
    expect(() => delivery.deliver(request, effect, invocation)).toThrow(/closed/);
    expect(delivery.watchCompletion(entry, () => {})).toBe("unsupported");
  });

  it("removes registered manager listeners on close when the port supports removal", async () => {
    const removed: string[] = [];
    let terminate: ((taskId: string, status: string) => void) | undefined;
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      manager: {
        launch: async () => makeTask(),
        onTaskTerminated: (_taskId, callback) => {
          terminate = callback;
          return callback;
        },
        removeTaskTerminatedListener: (taskId) => {
          removed.push(taskId);
        },
      },
      onSettled: () => {},
      onStartFailed: () => {},
    });
    delivery.deliver(request, effect, invocation);
    await flush();
    expect(terminate).toBeDefined();
    delivery.close();
    expect(removed).toContain("task-1");
  });

  it("turns a throwing confirmWorkerStopped into a structured requested answer", async () => {
    const task = makeTask("task-1", "cancelled");
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      confirmWorkerStopped: async () => {
        throw new Error("process probe failed");
      },
      manager: {
        launch: async () => task,
        onTaskTerminated: () => undefined,
        getTask: () => task,
        cancelTask: async () => true,
      },
      onSettled: () => {},
      onStartFailed: () => {},
    });
    const answer = await delivery.cancelExecution.cancel({
      effect: { graphId: "graph.p2", effectId: "dispatch:work#1", attemptId: "work#1" },
      execution: { executionId: "session-task-1", taskId: "task-1" },
    } as never);
    expect(answer.kind).toBe("requested");
    expect(answer.reason).toContain("process probe failed");
  });

  it("explains a single key match with no native session id", () => {
    const task = { ...makeTask("task-1", "running"), sessionId: "" };
    const delivery = new PiOutcomeDelivery({
      directory: "/workspace",
      manager: {
        launch: async () => task,
        onTaskTerminated: () => undefined,
        getAllTasks: () => [task],
      },
      onSettled: () => {},
      onStartFailed: () => {},
    });
    const answer = delivery.executionQuery.lookup({
      effect,
    } as never);
    expect(answer.kind).toBe("unknown");
    if (answer.kind !== "unknown") throw new Error("expected unknown");
    expect(answer.reason).toContain("names no native session");
    delivery.close();
  });
});
