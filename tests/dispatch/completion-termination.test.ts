import { afterEach, describe, expect, it, vi } from "vitest";
import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import { createDispatchTestHarness } from "../helpers/dispatch.ts";
import { createMockClient, makeIdleStatus, makeMessage, parentContext } from "./helpers.ts";

const sidecarMock = vi.hoisted(() => ({ throwNextRead: false }));
vi.mock("../../src/dispatch/completion/result-extractor.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/dispatch/completion/result-extractor.ts")>();
  return {
    ...actual,
    readResultSidecar: (sidecarPath: string) => {
      if (sidecarMock.throwNextRead) {
        sidecarMock.throwNextRead = false;
        throw new Error("EISDIR: sidecar unreadable");
      }
      return actual.readResultSidecar(sidecarPath);
    },
  };
});

const harness = createDispatchTestHarness({ prefix: "dispatch-completion-" });
afterEach(async () => {
  vi.restoreAllMocks();
  await harness.disposeAll();
});

function makeManager(
  client: ISessionClient = createMockClient(),
  config: Record<string, unknown> = {},
): DispatchManager {
  return harness.newManager(client, { taskTtlMs: 60_000, ...config } as never);
}

describe("completed-task termination listener ordering and failure isolation", () => {
  it("handleTaskCompleted fires terminated listeners before materialization finishes", async () => {
    const client = createMockClient({
      sessionMessages: () => new Promise(() => {}),
    });
    const manager = makeManager(client, { materializeTimeoutMs: 20 });
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    const listener = vi.fn();
    manager.onTaskTerminated(task.id, listener);

    const completion = mgr.handleTaskCompleted(task.id) as Promise<void>;

    expect(task.status).toBe("completed");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(task.id, "completed");
    expect(task.result).toBeUndefined();

    await completion;
    expect(task.result?.fetchError).toBe("timeout");
  });

  it("handleTaskCompleted absorbs a parent-notification failure after firing listeners", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "done")]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    const listener = vi.fn();
    const notifySpy = vi.fn(async () => {
      throw new Error("parent notify failed");
    });
    mgr.notifyCompletion = notifySpy;
    manager.onTaskTerminated(task.id, listener);

    await expect(mgr.handleTaskCompleted(task.id)).resolves.toBeUndefined();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(task.id, "completed");
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(task.status).toBe("completed");
    expect(task.result).toBeDefined();
  });

  it("evaluateAndComplete completion fires listeners and does not count a notification error as a fetch failure", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "done")]),
      sessionStatus: () => Promise.resolve(makeIdleStatus()),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    const listener = vi.fn();
    const notifySpy = vi.fn(async () => {
      throw new Error("parent notify failed");
    });
    mgr.notifyCompletion = notifySpy;
    manager.onTaskTerminated(task.id, listener);

    await expect(
      mgr.evaluateAndComplete(task.id, "watchdog-reconcile"),
    ).resolves.toBeUndefined();

    expect(task.status).toBe("completed");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(task.id, "completed");
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(mgr.eventState.get(task.id)?.consecutiveFetchFailures).toBe(0);
  });

  it("materializeAndNotify catches a materialization-stage exception and still notifies the parent", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "final output")]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    expect(mgr.transition(task.id, ["running"], "completed")).toBe(true);

    const notifySpy = vi.fn(async () => true);
    mgr.notifyCompletion = notifySpy;
    const orchestrator = mgr.orchestrator;
    const originalPersistState = orchestrator.persistState;
    orchestrator.persistState = () => {
      throw new Error("persist failed");
    };
    try {
      await expect(mgr.materializeAndNotify(task.id)).resolves.toBeUndefined();
    } finally {
      orchestrator.persistState = originalPersistState;
    }

    expect(task.result).toBeDefined();
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });

  it("materializeAndNotify catches a sidecar read failure and still notifies the parent", async () => {
    const client = createMockClient({
      sessionMessages: () => Promise.resolve([makeMessage("assistant", "sidecar body")]),
    });
    const manager = makeManager(client);
    const task = await manager.launch(
      { subagent: "helper", prompt: "work", run_in_background: true },
      parentContext(),
    );
    const mgr = manager as any;
    expect(mgr.transition(task.id, ["running"], "completed")).toBe(true);

    const notifySpy = vi.fn(async () => true);
    mgr.notifyCompletion = notifySpy;
    sidecarMock.throwNextRead = true;
    try {
      await expect(mgr.materializeAndNotify(task.id)).resolves.toBeUndefined();
    } finally {
      sidecarMock.throwNextRead = false;
    }

    expect(task.result).toBeDefined();
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });
});
