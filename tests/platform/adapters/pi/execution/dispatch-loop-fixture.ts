/**
 * Shared fixtures for the focused Pi dispatch/loop scenario tests.
 *
 * Holds the deterministic scheduler waiters and the mock IDispatchAdapter used
 * by the dispatch adapter, coordinator state-machine and recovery tests. Kept
 * beside its owning tests (feature fixture, not a global test helper).
 */

import { vi } from "vitest";

import type { LoopCoordinator } from "../../../../../src/loop/coordinator.ts";
import type { IDispatchAdapter } from "../../../../../src/loop/dispatch-adapter.ts";
import type { LoopPhase, LoopState } from "../../../../../src/loop/types.ts";

/**
 * Yield to the event loop until the loop state satisfies `predicate`, or timeout.
 * Uses setImmediate as a deterministic scheduler yield instead of a fixed sleep.
 */
export async function waitForLoopCondition(
  coordinator: LoopCoordinator,
  originSessionId: string,
  predicate: (loop: LoopState) => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<LoopState> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const loop = coordinator.getLoopState(originSessionId);
    if (loop && predicate(loop)) return loop;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${label}; current=${loop?.phase ?? "null"}`,
      );
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Poll the coordinator until the loop reaches a target phase, or timeout.
 * Returns the current phase at each check — useful for debugging failures.
 */
export async function waitForPhase(
  coordinator: LoopCoordinator,
  originSessionId: string,
  targetPhase: LoopPhase | LoopPhase[],
  timeoutMs = 5000,
): Promise<LoopPhase> {
  const targets = Array.isArray(targetPhase) ? targetPhase : [targetPhase];
  const loop = await waitForLoopCondition(
    coordinator,
    originSessionId,
    (state) => targets.includes(state.phase),
    `phase ${targets.join("|")}`,
    timeoutMs,
  );
  return loop.phase;
}

export interface MockDispatchAdapter extends IDispatchAdapter {
  dispatchRoundCalls: Array<{
    originSessionId: string;
    agent: string;
    prompt: string;
    description?: string;
    timeoutMs?: number;
    taskId: string;
    sessionId: string;
  }>;
  /** Derived from the injectNote mock call log (getter). */
  readonly injectNoteCalls: Array<{ sessionId: string; text: string }>;
  cancelRoundCalls: string[];
  terminatedCallbacks: Map<string, (taskId: string, status: string) => void>;
  /** Simulate a worker completing — invokes the registered terminated callback. */
  _triggerWorkerCompleted(taskId: string, status?: string): void;
  /** Reset all call tracking. */
  _reset(): void;
  /** Override the next getRoundResult return value. */
  _nextResult: { text: string; hadError: boolean; errorReason?: string };
  /** Override the next getTaskStatus return value. */
  _nextTaskStatus: string;
  /** Custom readOriginSummary return. */
  _summaryText: string;
}

export function createMockDispatchAdapter(): MockDispatchAdapter {
  let nextTaskId = 0;
  let nextSessionId = 0;
  const dispatchRoundCalls: Array<{
    originSessionId: string;
    agent: string;
    prompt: string;
    description?: string;
    timeoutMs?: number;
    taskId: string;
    sessionId: string;
  }> = [];
  const cancelRoundCalls: string[] = [];
  const terminatedCallbacks = new Map<string, (taskId: string, status: string) => void>();
  let nextResult = { text: "Worker result text", hadError: false, errorReason: undefined as string | undefined };
  let nextTaskStatus = "running";
  let summaryText = "Summary from completed round";

  const injectNoteMock = vi.fn(async (_sessionId: string, _text: string) => {});

  const adapter: MockDispatchAdapter = {
    dispatchRoundCalls,
    injectNoteCalls: [],
    cancelRoundCalls,
    terminatedCallbacks,

    get _nextResult() { return nextResult; },
    set _nextResult(v) { nextResult = v; },
    get _nextTaskStatus() { return nextTaskStatus; },
    set _nextTaskStatus(v) { nextTaskStatus = v; },
    get _summaryText() { return summaryText; },
    set _summaryText(v) { summaryText = v; },

    _triggerWorkerCompleted(taskId: string, status: string = "completed") {
      const cb = terminatedCallbacks.get(taskId);
      if (cb) {
        terminatedCallbacks.delete(taskId);
        cb(taskId, status);
      }
    },

    _reset() {
      dispatchRoundCalls.length = 0;
      cancelRoundCalls.length = 0;
      terminatedCallbacks.clear();
      nextResult = { text: "Worker result text", hadError: false, errorReason: undefined };
      nextTaskStatus = "running";
      summaryText = "Summary from completed round";
    },

    async dispatchRound(input) {
      const taskId = `task-${++nextTaskId}`;
      const sessionId = `ses-${++nextSessionId}`;
      dispatchRoundCalls.push({ ...input, taskId, sessionId });
      return { workerTaskId: taskId, workerSessionId: sessionId };
    },

    async getRoundResult(_workerTaskId: string) {
      return { ...nextResult };
    },

    async cancelRound(workerTaskId: string) {
      cancelRoundCalls.push(workerTaskId);
    },

    async readOriginSummary(_originSessionId: string, _sinceMessageId?: string) {
      return summaryText;
    },

    async getLastMessageId(originSessionId: string) {
      return `msg-last-${originSessionId}`;
    },

    injectNote: injectNoteMock,

    registerTerminatedListener(
      taskId: string,
      callback: (taskId: string, status: string) => void,
    ) {
      terminatedCallbacks.set(taskId, callback);
      return callback;
    },

    removeTerminatedListener(taskId: string, _callback: (taskId: string, status: string) => void) {
      terminatedCallbacks.delete(taskId);
    },

    async getTaskStatus(_taskId: string) {
      return nextTaskStatus;
    },
  };

  // Bridge injectNoteCalls to the mock's call log for assertion convenience
  Object.defineProperty(adapter, "injectNoteCalls", {
    get() {
      return injectNoteMock.mock.calls.map((call: any[]) => ({
        sessionId: call[0],
        text: call[1],
      }));
    },
  });

  return adapter;
}
