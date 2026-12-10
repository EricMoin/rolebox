import { describe, it, expect, vi } from "vitest";
import {
  ProcessShutdownCoordinator,
  type ProcessShutdownTarget,
} from "../../src/core/process-shutdown.ts";

function makeTarget() {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const on = vi.fn((event: string, listener: (...args: any[]) => void) => {
    const list = listeners.get(event) ?? [];
    list.push(listener);
    listeners.set(event, list);
  });
  const off = vi.fn((event: string, listener: (...args: any[]) => void) => {
    listeners.set(event, (listeners.get(event) ?? []).filter((l) => l !== listener));
  });
  const kill = vi.fn();
  const target: ProcessShutdownTarget = {
    pid: 4242,
    kill,
    on,
    off,
    listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
  };
  return { target, listeners, on, off, kill };
}

describe("ProcessShutdownCoordinator", () => {
  it("installs process listeners once and flushes/disposes every registered core once", async () => {
    const { target, listeners, on, kill } = makeTarget();
    const flush = vi.fn();
    const coordinator = new ProcessShutdownCoordinator({ flush, target });
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    coordinator.register(disposeA);
    coordinator.register(disposeB);
    coordinator.register(() => {});
    expect(on.mock.calls.map((call) => call[0]).sort()).toEqual(["SIGINT", "SIGTERM", "exit"]);

    coordinator.shutdown();
    coordinator.shutdown();
    await Promise.resolve();
    await Promise.resolve();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).toHaveBeenCalledTimes(1);

    listeners.get("exit")?.[0]();
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(disposeA).toHaveBeenCalledTimes(1);
  });

  it("re-raises a sole-owner signal instead of forcing process.exit", () => {
    const { target, listeners, on, kill } = makeTarget();
    const flush = vi.fn();
    const coordinator = new ProcessShutdownCoordinator({ flush, target });
    coordinator.register(() => {});
    expect(listeners.get("SIGINT")).toHaveLength(1);

    listeners.get("SIGINT")![0]();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(4242, "SIGINT");
    expect(listeners.get("SIGINT")).toHaveLength(0);
  });

  it("leaves signal termination to the host when another listener exists", () => {
    const { target, listeners, on, kill } = makeTarget();
    on("SIGTERM", () => {});
    const coordinator = new ProcessShutdownCoordinator({ flush: () => {}, target });
    coordinator.register(() => {});
    expect(listeners.get("SIGTERM")).toHaveLength(2);

    listeners.get("SIGTERM")![0]();

    expect(kill).not.toHaveBeenCalled();
    expect(listeners.get("SIGTERM")).toHaveLength(2);
  });

  it("disposes a core registered after shutdown and contains errors", async () => {
    const { target, listeners, on, kill } = makeTarget();
    const errors: string[] = [];
    const coordinator = new ProcessShutdownCoordinator({
      flush: () => { throw new Error("flush failed"); },
      target,
      onError: (message) => errors.push(message),
    });
    coordinator.shutdown();
    const late = vi.fn();
    coordinator.register(late);
    coordinator.register(() => { throw new Error("dispose failed"); });
    await Promise.resolve();
    await Promise.resolve();
    expect(late).toHaveBeenCalledTimes(1);
    expect(errors).toContain("flush failed");
  });
});
