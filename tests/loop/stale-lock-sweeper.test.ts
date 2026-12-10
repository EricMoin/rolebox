import { describe, expect, it, afterEach, vi } from "vitest";
import { LoopCoordinator } from "../../src/loop/coordinator.ts";
import { ADVANCING_LOCK_TIMEOUT_MS } from "../../src/loop/constants.ts";
import type { IDispatchAdapter } from "../../src/loop/dispatch-adapter.ts";
import { createStatefulAdapter, settle } from "./helpers/stateful-adapter.ts";

const BASE_TIME = 1_000_000_000;

function createFakeAdapter(): IDispatchAdapter {
  let taskCounter = 0;
  return {
    dispatchRound: vi.fn(async () => {
      taskCounter += 1;
      return { workerTaskId: `task-${taskCounter}`, workerSessionId: `session-${taskCounter}` };
    }),
    getRoundResult: vi.fn(async () => ({ text: "worker output", hadError: false })),
    cancelRound: vi.fn(async () => {}),
    readOriginSummary: vi.fn(async () => "Round summary"),
    getLastMessageId: vi.fn(async () => "msg-boundary"),
    injectNote: vi.fn(async () => {}),
    registerTerminatedListener: vi.fn((_taskId, callback) => callback),
    removeTerminatedListener: vi.fn(() => {}),
    getTaskStatus: vi.fn(async () => "completed"),
  };
}

interface LockEntry { token: number; acquiredAt: number; staleReported: boolean }

function internals(c: LoopCoordinator) {
  return c as unknown as {
    _advancing: Map<string, LockEntry>;
    _pendingCompletions: Map<string, string[]>;
    _staleLockCount: number;
    _sweepStaleLocks: () => void;
    _acquireAdvancing: (id: string) => number | null;
    _releaseAdvancing: (id: string, token: number) => void;
    _drainPendingCompletions: (id: string) => void;
    onWorkerCompleted: (taskId: string) => Promise<void>;
  };
}

describe("_advancing lock ownership and stale-age diagnostics", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never releases a long-held live lock by age alone", () => {
    const c = new LoopCoordinator(createFakeAdapter());
    const coord = internals(c);
    coord._advancing.set("stale-session", {
      token: 1,
      acquiredAt: Date.now() - ADVANCING_LOCK_TIMEOUT_MS - 10_000,
      staleReported: false,
    });

    coord._sweepStaleLocks();

    expect(coord._advancing.has("stale-session")).toBe(true);
    expect(coord._staleLockCount).toBe(1);
    coord._sweepStaleLocks();
    expect(coord._staleLockCount).toBe(1);
    c.dispose();
  });

  it("does not report fresh locks or the exact boundary", () => {
    const c = new LoopCoordinator(createFakeAdapter());
    const coord = internals(c);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(BASE_TIME);
    try {
      coord._advancing.set("fresh", { token: 1, acquiredAt: BASE_TIME, staleReported: false });
      coord._advancing.set("boundary", { token: 2, acquiredAt: BASE_TIME - ADVANCING_LOCK_TIMEOUT_MS, staleReported: false });
      coord._sweepStaleLocks();
      expect(coord._staleLockCount).toBe(0);
      expect(coord._advancing.size).toBe(2);
    } finally {
      nowSpy.mockRestore();
      c.dispose();
    }
  });

  it("reports only stale entries among mixed locks, keeping all locks", () => {
    const c = new LoopCoordinator(createFakeAdapter());
    const coord = internals(c);
    coord._acquireAdvancing("stale-1");
    coord._acquireAdvancing("stale-2");
    coord._acquireAdvancing("fresh-1");
    coord._advancing.get("stale-1")!.acquiredAt = Date.now() - 60_000;
    coord._advancing.get("stale-2")!.acquiredAt = Date.now() - 45_000;
    coord._sweepStaleLocks();
    expect(coord._staleLockCount).toBe(2);
    expect(coord._advancing.size).toBe(3);
    c.dispose();
  });

  it("release only removes the caller's own token", () => {
    const c = new LoopCoordinator(createFakeAdapter());
    const coord = internals(c);
    const first = coord._acquireAdvancing("s")!;
    expect(first).toBeTypeOf("number");
    expect(coord._acquireAdvancing("s")).toBeNull();
    const replacement = (first + 1000);
    coord._advancing.set("s", { token: replacement, acquiredAt: Date.now(), staleReported: false });
    coord._releaseAdvancing("s", first);
    expect(coord._advancing.has("s")).toBe(true);
    coord._releaseAdvancing("s", replacement);
    expect(coord._advancing.has("s")).toBe(false);
    c.dispose();
  });

  it("an in-flight critical section survives a stale-age sweep and still advances", async () => {
    const bundle = createStatefulAdapter();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const adapter: IDispatchAdapter = {
      ...bundle.adapter,
      async getRoundResult(taskId: string) {
        await gate;
        return bundle.adapter.getRoundResult(taskId);
      },
    };
    const c = new LoopCoordinator(adapter);
    const coord = internals(c);
    c.register({
      originSessionId: "live",
      agent: "test-agent",
      prompt: "work",
      mode: "inherit",
      iterations: 2,
    });
    await settle();

    const processing = c.onWorkerCompleted("task-1");
    const lock = coord._advancing.get("live")!;
    lock.acquiredAt = Date.now() - ADVANCING_LOCK_TIMEOUT_MS - 5_000;
    coord._sweepStaleLocks();
    expect(coord._advancing.has("live")).toBe(true);

    release();
    await processing;
    await settle();
    const state = c.getLoopState("live")!;
    expect(state.phase).toBe("awaiting_worker");
    expect(state.activeWorkerTaskId).toBe("task-2");
    expect(state.current).toBe(2);
    c.dispose();
  });

  it("drains every deferred completion instead of only the last", async () => {
    const c = new LoopCoordinator(createFakeAdapter());
    const coord = internals(c);
    const seen: string[] = [];
    coord.onWorkerCompleted = async (taskId: string) => { seen.push(taskId); };
    coord._pendingCompletions.set("origin", ["task-a", "task-b", "task-c"]);
    coord._drainPendingCompletions("origin");
    await new Promise((r) => setTimeout(r, 0));
    expect(seen).toEqual(["task-a", "task-b", "task-c"]);
    expect(coord._pendingCompletions.has("origin")).toBe(false);
    c.dispose();
  });

  it("getAdvancingLockState reports active and stale counts", () => {
    const c = new LoopCoordinator(createFakeAdapter());
    const coord = internals(c);
    expect(c.getAdvancingLockState()).toEqual({ activeLocks: 0, staleLocks: 0 });
    coord._acquireAdvancing("active-1");
    coord._acquireAdvancing("active-2");
    coord._staleLockCount = 3;
    expect(c.getAdvancingLockState()).toEqual({ activeLocks: 2, staleLocks: 3 });
    c.dispose();
  });
});
