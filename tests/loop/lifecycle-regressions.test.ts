import { describe, expect, it } from "vitest";
import { LoopCoordinator } from "../../src/loop/coordinator.ts";
import type { IDispatchAdapter } from "../../src/loop/dispatch-adapter.ts";
import { createStatefulAdapter, settle } from "./helpers/stateful-adapter.ts";

describe("loop lifecycle regressions", () => {
  it("allows a new loop on the same session after the previous loop is terminal", async () => {
    const { adapter, dispatchedTasks, completeTask } = createStatefulAdapter();
    const c = new LoopCoordinator(adapter);
    try {
      expect(c.register({ originSessionId: "origin", agent: "a", prompt: "one", mode: "inherit", iterations: 1 }).ok).toBe(true);
      await settle();
      completeTask("task-1");
      await settle();
      expect(c.getLoopState("origin")!.phase).toBe("complete");

      const again = c.register({ originSessionId: "origin", agent: "a", prompt: "two", mode: "inherit", iterations: 1 });
      expect(again.ok).toBe(true);
      await settle();
      expect(c.getLoopState("origin")).toMatchObject({ phase: "awaiting_worker", current: 1, basePrompt: "two" });
      expect(dispatchedTasks).toEqual(["task-1", "task-2"]);
    } finally {
      c.dispose();
    }
  });

  it("defers cancelNow while the advancing lock is held and applies it after release", async () => {
    const bundle = createStatefulAdapter();
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
    let markSummary!: () => void;
    const summaryStarted = new Promise<void>((resolve) => { markSummary = resolve; });
    const adapter: IDispatchAdapter = {
      ...bundle.adapter,
      async readOriginSummary(originSessionId: string, sinceMessageId?: string) {
        markSummary();
        await summaryGate;
        return bundle.adapter.readOriginSummary(originSessionId, sinceMessageId);
      },
    };
    const c = new LoopCoordinator(adapter);
    try {
      c.register({ originSessionId: "origin", agent: "a", prompt: "work", mode: "inherit", iterations: 3 });
      await settle();
      bundle.completeTask("task-1");
      await summaryStarted;

      await c.cancelNow("origin");
      expect(c.getLoopState("origin")!.phase).toBe("summarizing");
      releaseSummary();
      await settle();
      await settle();
      const state = c.getLoopState("origin")!;
      expect(state.phase).toBe("cancelled");
      expect(bundle.dispatchedTasks).toEqual(["task-1"]);
    } finally {
      c.dispose();
    }
  });

  it("honors a cancel requested while the first dispatch is in flight", async () => {
    const bundle = createStatefulAdapter();
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
    let dispatchStarted!: () => void;
    const started = new Promise<void>((resolve) => { dispatchStarted = resolve; });
    const adapter: IDispatchAdapter = {
      ...bundle.adapter,
      async dispatchRound(input) {
        dispatchStarted();
        await dispatchGate;
        return bundle.adapter.dispatchRound(input);
      },
    };
    const c = new LoopCoordinator(adapter);
    try {
      c.register({ originSessionId: "origin", agent: "a", prompt: "work", mode: "inherit", iterations: 3 });
      await started;
      c.requestCancel("origin");
      releaseDispatch();
      await settle();
      await settle();
      const state = c.getLoopState("origin")!;
      expect(state.phase).toBe("cancelled");
      expect(state.activeWorkerTaskId).toBeUndefined();
    } finally {
      c.dispose();
    }
  });

  it("serializes failSession behind an active critical section", async () => {
    const bundle = createStatefulAdapter();
    let releaseResult!: () => void;
    const resultGate = new Promise<void>((resolve) => { releaseResult = resolve; });
    const adapter: IDispatchAdapter = {
      ...bundle.adapter,
      async getRoundResult(taskId) {
        await resultGate;
        return bundle.adapter.getRoundResult(taskId);
      },
    };
    const c = new LoopCoordinator(adapter);
    try {
      c.register({ originSessionId: "origin", agent: "a", prompt: "work", mode: "inherit", iterations: 2 });
      await settle();
      const completing = c.onWorkerCompleted("task-1");
      await Promise.resolve();
      const failing = c.failSession("origin", "host failed");
      releaseResult();
      await completing;
      await failing;
      await settle();
      expect(c.getLoopState("origin")!.phase).toBe("error");
      expect(c.getLoopState("origin")!.errorReason).toBe("host failed");
    } finally {
      c.dispose();
    }
  });
});
