/**
 * REAL CALL SITES FOR THE HOOKS SLICE'S LOG EVENTS.
 *
 * The shared closed-vocabulary contract (registered codes, channels, levels and
 * single-line messages) lives in tests/log/registry.test.ts. What this file
 * keeps is the slice's own emitted behavior: driving the production drain over
 * a handler context that exceeds its injection byte cap and activation cap and
 * asserting the emitted records.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  LOG_EVENTS,
  configureLogging,
} from "../../src/log/index.ts";
import { createMemorySink, type MemorySink } from "../../src/log/sinks/memory.ts";
import { drainHandlerContext } from "../../src/hooks/drain-handler.ts";
import type { FunctionContext } from "../../src/function/context.ts";
import type { FunctionSessionState } from "../../src/function/session-state.ts";
import type { FunctionRuntimeManager } from "../../src/function/runtime-state.ts";
import type { ResolvedFunction } from "../../src/types.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";

let state: { env: Record<string, string | undefined>; dir: string };
let memory: MemorySink;

beforeEach(() => {
  state = beginLogTest();
  memory = createMemorySink({ capacity: 64 });
  configureLogging({ sinks: [memory], level: "debug" });
});

afterEach(() => {
  endLogTest(state);
});

/** The fields the drain reads from a function context. */
function makeContext(injects: string[], activate: string[]): FunctionContext {
  return {
    injects,
    pendingActivations: { activate, deactivate: [] },
    continuationReasons: [],
  } as unknown as FunctionContext;
}

function makeSessionState(): FunctionSessionState {
  return {
    activate: vi.fn(() => {}),
    deactivate: vi.fn(() => {}),
    getActive: vi.fn(() => new Set<string>()),
  } as unknown as FunctionSessionState;
}

function makeRuntime(): FunctionRuntimeManager {
  return {
    init: vi.fn(() => ({})),
    get: vi.fn(() => undefined),
    markDirty: vi.fn(() => {}),
    all: vi.fn(() => new Map()),
  } as unknown as FunctionRuntimeManager;
}

describe("the hooks slice's events come from the modules that own them", () => {
  it("reports a handler that passed the injection byte cap from the real drain", () => {
    const sessionID = "session-drain-1";
    drainHandlerContext(
      makeContext(["x".repeat(4_097)], []),
      sessionID,
      "overflow-handler",
      new Map<string, string>(),
      makeSessionState(),
      makeRuntime(),
      [],
    );

    const record = memory.records().find((item) => item.code === "handler-drain.inject-cap-reached");
    expect(record?.level).toBe("warn");
    expect(record?.channel).toBe("handler-drain");
    expect(record?.message).toBe(LOG_EVENTS["handler-drain.inject-cap-reached"].message);
    expect(record?.scope).toEqual({ sessionId: sessionID });
    expect(record?.fields).toEqual({ fn: "overflow-handler" });
  });

  it("reports a handler that passed the activation cap from the real drain", () => {
    const sessionID = "session-drain-2";
    const allFns = ["a", "b", "c", "d"].map((name) => ({ name }) as ResolvedFunction);
    const sessionState = makeSessionState();
    drainHandlerContext(
      makeContext([], ["a", "b", "c", "d"]),
      sessionID,
      "activation-handler",
      new Map<string, string>(),
      sessionState,
      makeRuntime(),
      allFns,
    );

    const record = memory.records().find((item) => item.code === "handler-drain.activation-cap-reached");
    expect(record?.level).toBe("warn");
    expect(record?.channel).toBe("handler-drain");
    expect(record?.message).toBe(LOG_EVENTS["handler-drain.activation-cap-reached"].message);
    expect(record?.scope).toEqual({ sessionId: sessionID });
    expect(record?.fields).toEqual({ fn: "activation-handler" });
    // The three activations under the cap still happened; the fourth did not.
    expect((sessionState.activate as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mock.calls.length).toBe(3);
  });
});
