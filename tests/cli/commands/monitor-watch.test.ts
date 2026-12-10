import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { sleepInterruptible } from "../../../src/cli/commands/monitor/monitor-helpers.ts";

type Snapshot = {
  projectDir: string;
  timestamp: string;
  tasks: unknown[];
  activeFunctions: unknown[];
  loops: unknown[];
  graphSessions: unknown[];
  engineGraphs: unknown[];
  graphEvents: unknown[];
  dispatchSummary: Record<string, number>;
  concurrency: Record<string, number>;
};

const h = vi.hoisted(() => {
  const state = {
    readImpl: (): unknown => {
      throw new Error("readImpl not set");
    },
    renderHumanImpl: (..._args: unknown[]) => {},
    renderJsonImpl: (..._args: unknown[]) => {},
    readCalls: 0,
    renderHumanCalls: 0,
    renderJsonCalls: 0,
    beginFrames: 0,
    endFrames: [] as boolean[],
    disposeCount: 0,
  };
  return state;
});

const baseSnapshot: Snapshot = {
  projectDir: "/fake/project",
  timestamp: "2025-01-01T00:00:00.000Z",
  tasks: [],
  activeFunctions: [],
  loops: [],
  graphSessions: [],
  engineGraphs: [],
  graphEvents: [],
  dispatchSummary: { pending: 0, running: 0, completed: 0, error: 0, cancelled: 0 },
  concurrency: { active: 0, limit: 0, queued: 0 },
};

vi.mock("../../../src/cli/commands/monitor/monitor-reader.ts", () => ({
  readMonitorSnapshot: () => {
    h.readCalls++;
    return h.readImpl();
  },
  resolveProjectRoot: () => "/fake/project",
  readTaskDetail: () => null,
}));

vi.mock("../../../src/cli/commands/monitor/monitor-renderer.ts", () => ({
  DiffRenderer: class {
    beginFrame() {
      h.beginFrames++;
    }
    endFrame(_tasks: unknown, forced: boolean) {
      h.endFrames.push(forced);
    }
    dispose() {
      h.disposeCount++;
    }
  },
  renderHuman: (...args: unknown[]) => {
    h.renderHumanCalls++;
    h.renderHumanImpl(...args);
  },
  renderJson: (...args: unknown[]) => {
    h.renderJsonCalls++;
    h.renderJsonImpl(...args);
  },
  renderPrometheus: () => "",
  renderTaskDetail: () => {},
}));

async function importMonitorCommand() {
  return await import("../../../src/cli/commands/monitor.ts");
}

interface Harness {
  writes: string[];
  logs: string[];
  listenerBaseline: number;
  exitSpy: ReturnType<typeof vi.spyOn>;
}

function captureIO(): Harness {
  const writes: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  const logs: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });
  const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as unknown as typeof process.exit);
  return { writes, logs, listenerBaseline: process.listenerCount("SIGINT"), exitSpy };
}

function enterCount(writes: string[]): number {
  return writes.filter((chunk) => chunk.includes("\x1b[?1049h")).length;
}
function exitCount(writes: string[]): number {
  return writes.filter((chunk) => chunk.includes("\x1b[?1049l")).length;
}

beforeEach(() => {
  h.readCalls = 0;
  h.renderHumanCalls = 0;
  h.renderJsonCalls = 0;
  h.beginFrames = 0;
  h.endFrames = [];
  h.disposeCount = 0;
  h.readImpl = () => baseSnapshot;
  h.renderHumanImpl = () => {};
  h.renderJsonImpl = () => {};
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  // Never leak a SIGINT listener into another test, even after an assertion failure.
  expect(process.listenerCount("SIGINT")).toBe(0);
});

describe("monitor watch alternate-screen lifecycle", () => {
  it("passes fullRedraw through to endFrame and restores the screen on SIGINT", async () => {
    const io = captureIO();
    h.renderHumanImpl = () => {
      process.emit("SIGINT");
    };
    const { monitor } = await importMonitorCommand();
    await monitor(true, false, false, 500, 0, { fullRedraw: true });

    expect(h.endFrames).toEqual([true]);
    expect(h.beginFrames).toBe(1);
    expect(h.renderHumanCalls).toBe(1);
    expect(io.exitSpy).not.toHaveBeenCalled();
    expect(io.listenerBaseline).toBe(0);
    expect(process.listenerCount("SIGINT")).toBe(0);
    expect(enterCount(io.writes)).toBe(1);
    expect(exitCount(io.writes)).toBe(1);
    const joined = io.writes.join("");
    expect(joined.indexOf("\x1b[?1049h")).toBeLessThan(joined.indexOf("\x1b[?1049l"));
    expect(h.disposeCount).toBe(1);
    expect(io.logs.filter((line) => line.includes("Monitor stopped."))).toHaveLength(1);
  });

  it("defaults fullRedraw to false and removes its listener after one signal", async () => {
    const io = captureIO();
    h.renderHumanImpl = () => {
      process.emit("SIGINT");
      process.emit("SIGINT");
    };
    const { monitor } = await importMonitorCommand();
    await monitor(true, false, false, 500);
    expect(h.endFrames).toEqual([false]);
    expect(process.listenerCount("SIGINT")).toBe(0);
    expect(io.logs.filter((line) => line.includes("Monitor stopped."))).toHaveLength(1);
    expect(exitCount(io.writes)).toBe(1);
  });

  it("restores the screen and rethrows when reading the snapshot throws", async () => {
    const io = captureIO();
    h.readImpl = () => {
      throw new Error("snapshot boom");
    };
    const { monitor } = await importMonitorCommand();
    await expect(monitor(true, false, false, 500)).rejects.toThrow("snapshot boom");

    expect(io.exitSpy).not.toHaveBeenCalled();
    expect(process.listenerCount("SIGINT")).toBe(0);
    expect(io.listenerBaseline).toBe(0);
    expect(enterCount(io.writes)).toBe(1);
    expect(exitCount(io.writes)).toBe(1);
    expect(h.disposeCount).toBe(1);
    expect(h.renderHumanCalls).toBe(0);
    expect(io.logs.some((line) => line.includes("Monitor stopped."))).toBe(false);
  });

  it("restores the screen when rendering throws mid-frame", async () => {
    const io = captureIO();
    h.renderHumanImpl = () => {
      throw new Error("render boom");
    };
    const { monitor } = await importMonitorCommand();
    await expect(monitor(true, false, true, 500, 10, { fullRedraw: true })).rejects.toThrow("render boom");

    expect(process.listenerCount("SIGINT")).toBe(0);
    expect(enterCount(io.writes)).toBe(1);
    expect(exitCount(io.writes)).toBe(1);
    expect(h.endFrames).toEqual([]);
    expect(h.disposeCount).toBe(1);
    expect(io.exitSpy).not.toHaveBeenCalled();
  });

  it("restores the screen for JSON watch failures and signals", async () => {
    const io = captureIO();
    h.readImpl = () => {
      throw new Error("json read boom");
    };
    const { monitor } = await importMonitorCommand();
    await expect(monitor(true, true, false, 500)).rejects.toThrow("json read boom");
    expect(enterCount(io.writes)).toBe(1);
    expect(exitCount(io.writes)).toBe(1);
    expect(h.disposeCount).toBe(1);

    io.writes.length = 0;
    h.readImpl = () => baseSnapshot;
    h.renderJsonImpl = () => {
      process.emit("SIGINT");
    };
    await monitor(true, true, false, 500);
    expect(h.renderJsonCalls).toBe(1);
    expect(h.endFrames).toEqual([]);
    expect(enterCount(io.writes)).toBe(1);
    expect(exitCount(io.writes)).toBe(1);
    expect(io.logs.filter((line) => line.includes("Monitor stopped."))).toHaveLength(1);
    expect(process.listenerCount("SIGINT")).toBe(0);
  });
});

describe("sleepInterruptible", () => {
  it("resolves immediately for an already-aborted signal without a timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    const add = vi.spyOn(controller.signal, "addEventListener");
    await sleepInterruptible(10_000, controller.signal);
    expect(vi.getTimerCount()).toBe(0);
    expect(add).not.toHaveBeenCalled();
  });

  it("wakes on abort, clears the timer and removes the abort listener", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = sleepInterruptible(60_000, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    const handler = add.mock.calls[0]![1];
    controller.abort();
    await pending;
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", handler);
  });

  it("resolves on timeout and removes its abort listener", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = sleepInterruptible(1000, controller.signal);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});
