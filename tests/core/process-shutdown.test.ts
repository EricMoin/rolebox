import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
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
    const { target, listeners, on } = makeTarget();
    const flush = vi.fn();
    const coordinator = new ProcessShutdownCoordinator({ flush, target });
    const disposeA = vi.fn();
    const disposeB = vi.fn();
    coordinator.register(disposeA);
    coordinator.register(disposeB);
    coordinator.register(() => {});
    expect(on.mock.calls.map((call) => call[0]).sort()).toEqual(["SIGINT", "SIGTERM", "exit"]);

    await coordinator.shutdown();
    await coordinator.shutdown();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).toHaveBeenCalledTimes(1);

    listeners.get("exit")?.[0]();
    await Promise.resolve();
    expect(flush).toHaveBeenCalledTimes(1);
    expect(disposeA).toHaveBeenCalledTimes(1);
  });

  it("exit path performs only the synchronous flush", async () => {
    const { target, listeners } = makeTarget();
    const flush = vi.fn();
    const coordinator = new ProcessShutdownCoordinator({ flush, target });
    const disposeA = vi.fn(async () => {});
    coordinator.register(disposeA);

    listeners.get("exit")?.[0]();
    await Promise.resolve();

    expect(flush).toHaveBeenCalledTimes(1);
    expect(disposeA).not.toHaveBeenCalled();
  });

  it("re-raises a sole-owner signal instead of forcing process.exit", async () => {
    const { target, listeners, kill } = makeTarget();
    const flush = vi.fn();
    const coordinator = new ProcessShutdownCoordinator({ flush, target });
    coordinator.register(() => {});
    expect(listeners.get("SIGINT")).toHaveLength(1);

    await (listeners.get("SIGINT")![0]() as unknown as Promise<void>);

    expect(flush).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(4242, "SIGINT");
    expect(listeners.get("SIGINT")).toHaveLength(0);
  });

  it("waits for async disposers before removing the listener and re-raising the signal", async () => {
    const { target, listeners, kill } = makeTarget();
    const flush = vi.fn();
    const coordinator = new ProcessShutdownCoordinator({ flush, target });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    coordinator.register(async () => {
      order.push("dispose-start");
      await gate;
      order.push("dispose-end");
    });

    const done = listeners.get("SIGINT")![0]() as unknown as Promise<void>;
    await Promise.resolve();
    expect(order).toEqual(["dispose-start"]);
    expect(kill).not.toHaveBeenCalled();
    expect(listeners.get("SIGINT")).toHaveLength(1);

    release();
    await done;

    expect(order).toEqual(["dispose-start", "dispose-end"]);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(4242, "SIGINT");
    expect(listeners.get("SIGINT")).toHaveLength(0);
  });

  it("still re-raises the signal after the disposal timeout", async () => {
    const { target, listeners, kill } = makeTarget();
    const errors: string[] = [];
    const coordinator = new ProcessShutdownCoordinator({
      flush: () => {},
      target,
      disposeTimeoutMs: 20,
      onError: (message) => errors.push(message),
    });
    coordinator.register(() => new Promise<void>(() => {}));

    await (listeners.get("SIGINT")![0]() as unknown as Promise<void>);

    expect(kill).toHaveBeenCalledWith(4242, "SIGINT");
    expect(listeners.get("SIGINT")).toHaveLength(0);
    expect(errors).toContain("dispose timed out");
  });

  it("leaves signal termination to the host when another listener exists", async () => {
    const { target, listeners, on, kill } = makeTarget();
    on("SIGTERM", () => {});
    const coordinator = new ProcessShutdownCoordinator({ flush: () => {}, target });
    coordinator.register(() => {});
    expect(listeners.get("SIGTERM")).toHaveLength(2);

    await (listeners.get("SIGTERM")![0]() as unknown as Promise<void>);

    expect(kill).not.toHaveBeenCalled();
    expect(listeners.get("SIGTERM")).toHaveLength(2);
  });

  it.each(["before", "after"])("does not re-raise a signal handled by a host once-listener registered %s rolebox", async order => {
    const kill = vi.fn();
    const target = Object.assign(new EventEmitter(), { pid: 4242, kill });
    const handleHostSignal = vi.fn();
    if (order === "before") target.once("SIGTERM", handleHostSignal);

    const coordinator = new ProcessShutdownCoordinator({ flush: () => {}, target });
    const dispose = vi.fn(async () => {});
    coordinator.register(dispose);
    if (order === "after") target.once("SIGTERM", handleHostSignal);

    target.emit("SIGTERM");
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(handleHostSignal).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
  });

  it("disposes a core registered after shutdown and contains errors", async () => {
    const { target } = makeTarget();
    const errors: string[] = [];
    const coordinator = new ProcessShutdownCoordinator({
      flush: () => { throw new Error("flush failed"); },
      target,
      onError: (message) => errors.push(message),
    });
    await coordinator.shutdown();
    const late = vi.fn();
    coordinator.register(late);
    coordinator.register(() => { throw new Error("dispose failed"); });
    await Promise.resolve();
    await Promise.resolve();
    expect(late).toHaveBeenCalledTimes(1);
    expect(errors).toContain("flush failed");
    expect(errors).toContain("dispose failed");
  });
});
