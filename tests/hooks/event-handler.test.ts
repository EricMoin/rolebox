import { describe, it, expect, beforeEach, vi } from "vitest";
import { handleEvent } from "../../src/hooks/event-handler.ts";
import { HookState } from "../../src/hooks/state.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { HookEvent, HookContext } from "../../src/hooks/custom/types.ts";
import { functionRuntime } from "../../src/function/runtime-state.ts";
import { functionSessionState } from "../../src/function/session-state.ts";

// ── Helpers ──────────────────────────────────────────────────────────────────

// Doubles for the `runHooks` port on `HookDeps.customHooks` / `HookDeps.builtInHooks`.
// The parameter lists mirror the production methods (`CustomHookRegistry.runHooks`
// in src/hooks/custom/registry.ts, `BuiltInHookRegistry.runHooks` in
// src/recovery/builtin/registry.ts) so that `mock.calls` records the real argument
// tuple; a bare `vi.fn(() => ...)` records `[]` and every `calls[0][n]` read fails.
function makeCustomRunHooks() {
  return vi.fn(
    (
      _event: HookEvent,
      _phase: "before" | "after",
      _ctxFactory: () => HookContext,
      _input: unknown,
    ) => Promise.resolve(),
  );
}

function makeBuiltInRunHooks() {
  return vi.fn(
    (
      _event: HookEvent,
      _phase: "before" | "after",
      _ctxFactory: () => HookContext,
      _input: unknown,
      _builtinConfig: Record<string, boolean>,
    ) => Promise.resolve(),
  );
}

function minimalDeps(overrides?: Partial<HookDeps>): HookDeps {
  return {
    session: { messages: vi.fn(() => Promise.resolve([])) } as any,
    roleFunctionsMap: new Map(),
    roleMap: new Map(),
    dir: "/tmp/test",
    dispatchManager: {
      handleSessionIdle: vi.fn(() => {}),
      handleSessionStatus: vi.fn(() => {}),
      handleSessionError: vi.fn(() => Promise.resolve()),
      handleSessionDeleted: vi.fn(() => Promise.resolve()),
      handleMessageUpdated: vi.fn(() => {}),
      isSyncSession: vi.fn(() => false),
      getInflightCount: vi.fn(() => 0),
    } as any,
    loopManager: {
      isActiveLoopOrigin: vi.fn(() => false),
      isLoopSession: vi.fn(() => false),
    } as any,
    customHooks: { runHooks: vi.fn(() => Promise.resolve()) } as any,
    ...overrides,
  };
}

function makeState(): HookState {
  return new HookState();
}

function makeEvent(type: string, props?: Record<string, unknown>): any {
  return { type, properties: props ?? {} };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("handleEvent — hook lifecycle phases", () => {
  it("calls built-in hooks before and after for all event types", async () => {
    const builtInRunHooks = makeBuiltInRunHooks();
    const deps = minimalDeps({ builtInHooks: { runHooks: builtInRunHooks } as any });

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      deps,
    );

    // Called twice: before + after
    expect(builtInRunHooks).toHaveBeenCalled();
    expect(builtInRunHooks.mock.calls[0][0]).toBe("event");
    expect(builtInRunHooks.mock.calls[1][0]).toBe("event");
  });

  it("calls custom hooks before and after for all event types", async () => {
    const customRunHooks = makeCustomRunHooks();
    const builtInRunHooks = makeBuiltInRunHooks();
    const deps = minimalDeps({
      customHooks: { runHooks: customRunHooks } as any,
      builtInHooks: { runHooks: builtInRunHooks } as any,
    });

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      deps,
    );

    expect(customRunHooks).toHaveBeenCalled();
    expect(customRunHooks.mock.calls[0][0]).toBe("event");
    expect(customRunHooks.mock.calls[0][1]).toBe("before");
    expect(customRunHooks.mock.calls[1][0]).toBe("event");
    expect(customRunHooks.mock.calls[1][1]).toBe("after");
  });

  it("passes event type and properties to runHooks", async () => {
    const customRunHooks = makeCustomRunHooks();
    const deps = minimalDeps({ customHooks: { runHooks: customRunHooks } as any });

    const props = { sessionID: "sess-1", status: "completed" };
    await handleEvent(
      makeEvent("session.status", props),
      makeState(),
      deps,
    );

    expect(customRunHooks.mock.calls[0][3]).toMatchObject({ type: "session.status", properties: props });
  });
});

describe("handleEvent — session.idle", () => {
  it("handles session.idle event without sessionID gracefully", async () => {
    const handleSessionIdle = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleSessionIdle } as any,
    });

    await handleEvent(
      makeEvent("session.idle", {}),
      makeState(),
      deps,
    );

    expect(handleSessionIdle).not.toHaveBeenCalled();
  });

  it("calls dispatchManager.handleSessionIdle for valid sessionID", async () => {
    const handleSessionIdle = vi.fn(() => {});
    const scheduleIdle = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleSessionIdle, isSyncSession: vi.fn(() => false), getInflightCount: vi.fn(() => 0) } as any,
      notificationManager: { scheduleIdle } as any,
    });

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      deps,
    );

    expect(handleSessionIdle).toHaveBeenCalledWith("sess-1");
  });

  it("skips continuation for sync sessions", async () => {
    const isSyncSession = vi.fn(() => true);
    const prompt = vi.fn(() => Promise.resolve({ id: "ok" }));
    const deps = minimalDeps({
      dispatchManager: { handleSessionIdle: vi.fn(() => {}), isSyncSession, getInflightCount: vi.fn(() => 0) } as any,
      session: { prompt } as any,
    });

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      deps,
    );

    expect(prompt).not.toHaveBeenCalled();
  });

  it("skips continuation when there are in-flight dispatches", async () => {
    const getInflightCount = vi.fn(() => 2);
    const prompt = vi.fn(() => Promise.resolve({ id: "ok" }));
    const deps = minimalDeps({
      dispatchManager: { handleSessionIdle: vi.fn(() => {}), isSyncSession: vi.fn(() => false), getInflightCount } as any,
      session: { prompt } as any,
    });

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      deps,
    );

    expect(getInflightCount).toHaveBeenCalledWith("sess-1");
    expect(prompt).not.toHaveBeenCalled();
  });

  it("suppresses continuation during loop-owned phases even with an active function", async () => {
    const sid = "sess-loop-owned";
    const fnName = "test-fn";
    const testFn = {
      name: fnName,
      description: "test function",
      content: "test content",
      filePath: "/tmp/test.ts",
      source: "role-local" as any,
      continue_until: "never_satisfied",
    };
    const roleFunctionsMap = new Map([["test-role", [testFn]]]);
    functionRuntime.resetAll();
    const st = functionRuntime.init(sid, fnName, 1);
    st.phase = "active";
    functionSessionState.clear(sid);
    functionSessionState.activate(sid, [fnName]);

    const getLoopState = vi.fn(() => ({ phase: "summarizing" }));
    const isActiveLoopOrigin = vi.fn(() => true);
    const prompt = vi.fn(() => Promise.resolve({ id: "ok" }));
    const deps = minimalDeps({
      roleFunctionsMap,
      dispatchManager: { handleSessionIdle: vi.fn(() => {}), isSyncSession: vi.fn(() => false), getInflightCount: vi.fn(() => 0) } as any,
      loopManager: { isActiveLoopOrigin, getLoopState } as any,
      session: { prompt } as any,
    });

    try {
      await handleEvent(
        makeEvent("session.idle", { sessionID: sid }),
        makeState(),
        deps,
      );

      expect(prompt).not.toHaveBeenCalled();
      expect(functionRuntime.get(sid, fnName)!.continuationCount).toBe(0);
    } finally {
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
    }
  });

  it("does not suppress continuation when loop phase is not owned", async () => {
    const getLoopState = vi.fn(() => ({ phase: "awaiting_worker" }));
    const isActiveLoopOrigin = vi.fn(() => true);
    const prompt = vi.fn(() => Promise.resolve({ id: "ok" }));
    const deps = minimalDeps({
      dispatchManager: { handleSessionIdle: vi.fn(() => {}), isSyncSession: vi.fn(() => false), getInflightCount: vi.fn(() => 0) } as any,
      loopManager: { isActiveLoopOrigin, getLoopState } as any,
      session: { prompt } as any,
    });

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      deps,
    );

    // No active functions, so no continuation expected
    expect(prompt).not.toHaveBeenCalled();
  });

  it("rolls back continuationCount when promptAsync fails", async () => {
    const sid = "sess-1";
    const fnName = "test-fn";

    // A function with a continue_until condition that is never satisfied
    const testFn = {
      name: fnName,
      description: "test function",
      content: "test content",
      filePath: "/tmp/test.ts",
      source: "role-local" as any,
      continue_until: "never_satisfied",
    };

    const roleFunctionsMap = new Map();
    roleFunctionsMap.set("test-role", [testFn]);

    // Setup runtime state
    functionRuntime.resetAll();
    const st = functionRuntime.init(sid, fnName, 1);
    st.phase = "active";

    // Setup session state
    functionSessionState.clear(sid);
    functionSessionState.activate(sid, [fnName]);

    // prompt rejects
    const prompt = vi.fn(() => Promise.reject(new Error("API down")));

    const deps = minimalDeps({
      roleFunctionsMap,
      session: { prompt } as any,
      dispatchManager: {
        handleSessionIdle: vi.fn(() => {}),
        isSyncSession: vi.fn(() => false),
        getInflightCount: vi.fn(() => 0),
      } as any,
    });

    expect(st.continuationCount).toBe(0);

    await handleEvent(
      makeEvent("session.idle", { sessionID: sid }),
      makeState(),
      deps,
    );

    // prompt was called
    expect(prompt).toHaveBeenCalled();
    // continuationCount was rolled back on failure
    expect(functionRuntime.get(sid, fnName)!.continuationCount).toBe(0);

    // Cleanup
    functionRuntime.resetAll();
    functionSessionState.clear(sid);
  });
});

describe("handleEvent — session.status", () => {
  it("calls dispatchManager.handleSessionStatus with sessionID and status", async () => {
    const handleSessionStatus = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleSessionStatus } as any,
    });

    await handleEvent(
      makeEvent("session.status", { sessionID: "sess-1", status: "completed" }),
      makeState(),
      deps,
    );

    expect(handleSessionStatus).toHaveBeenCalledWith("sess-1", "completed");
  });

  it("handles status as an object with type field", async () => {
    const handleSessionStatus = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleSessionStatus } as any,
    });

    await handleEvent(
      makeEvent("session.status", { sessionID: "sess-1", status: { type: "error" } }),
      makeState(),
      deps,
    );

    expect(handleSessionStatus).toHaveBeenCalledWith("sess-1", "error");
  });

  it("handles missing sessionID gracefully", async () => {
    const handleSessionStatus = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleSessionStatus } as any,
    });

    await handleEvent(
      makeEvent("session.status", { status: "completed" }),
      makeState(),
      deps,
    );

    expect(handleSessionStatus).not.toHaveBeenCalled();
  });
});

describe("handleEvent — session.error", () => {
  it("calls dispatchManager.handleSessionError", async () => {
    const handleSessionError = vi.fn(() => Promise.resolve());
    const deps = minimalDeps({
      dispatchManager: { handleSessionError } as any,
    });

    await handleEvent(
      makeEvent("session.error", { sessionID: "sess-1", error: "Something broke" }),
      makeState(),
      deps,
    );

    expect(handleSessionError).toHaveBeenCalledWith("sess-1", "Something broke");
  });

  it("handles missing sessionID gracefully", async () => {
    const handleSessionError = vi.fn(() => Promise.resolve());
    const deps = minimalDeps({
      dispatchManager: { handleSessionError } as any,
    });

    await handleEvent(
      makeEvent("session.error", { error: "Something broke" }),
      makeState(),
      deps,
    );

    expect(handleSessionError).not.toHaveBeenCalled();
  });

  it("fails a non-terminal loop session once with a structured fallback message", async () => {
    const failSession = vi.fn(() => Promise.resolve());
    const getLoopState = vi.fn(() => ({ phase: "running" }));
    const deps = minimalDeps({
      dispatchManager: { handleSessionError: vi.fn(() => Promise.resolve()) } as any,
      loopManager: {
        isLoopSession: vi.fn(() => true),
        getLoopState,
        failSession,
      } as any,
    });

    await handleEvent(makeEvent("session.error", { sessionID: "sess-1", error: { code: "boom" } }), makeState(), deps);

    expect(failSession).toHaveBeenCalledWith("sess-1", "Session error");
  });

  it("does not fail a loop session that already reached a terminal phase", async () => {
    const failSession = vi.fn(() => Promise.resolve());
    const deps = minimalDeps({
      dispatchManager: { handleSessionError: vi.fn(() => Promise.resolve()) } as any,
      loopManager: {
        isLoopSession: vi.fn(() => true),
        getLoopState: vi.fn(() => ({ phase: "complete" })),
        failSession,
      } as any,
    });

    await handleEvent(makeEvent("session.error", { sessionID: "sess-1", error: "late" }), makeState(), deps);

    expect(failSession).not.toHaveBeenCalled();
  });
});

describe("handleEvent — session.deleted", () => {
  it("calls dispatchManager.handleSessionDeleted", async () => {
    const handleSessionDeleted = vi.fn(() => Promise.resolve());
    const handleSessionDeletedNotification = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleSessionDeleted } as any,
      notificationManager: { handleSessionDeleted: handleSessionDeletedNotification } as any,
    });

    await handleEvent(
      makeEvent("session.deleted", { info: { id: "sess-1" } }),
      makeState(),
      deps,
    );

    expect(handleSessionDeleted).toHaveBeenCalledWith("sess-1");
  });

  it("handles missing info gracefully", async () => {
    const handleSessionDeleted = vi.fn(() => Promise.resolve());
    const deps = minimalDeps({
      dispatchManager: { handleSessionDeleted } as any,
    });

    await handleEvent(
      makeEvent("session.deleted", {}),
      makeState(),
      deps,
    );

    expect(handleSessionDeleted).not.toHaveBeenCalled();
  });
});

describe("handleEvent — message.updated", () => {
  it("calls dispatchManager.handleMessageUpdated", async () => {
    const handleMessageUpdated = vi.fn(() => {});
    const handleMessageUpdatedNotification = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleMessageUpdated } as any,
      notificationManager: { handleMessageUpdated: handleMessageUpdatedNotification } as any,
    });

    await handleEvent(
      makeEvent("message.updated", { info: { sessionID: "sess-1" } }),
      makeState(),
      deps,
    );

    expect(handleMessageUpdated).toHaveBeenCalledWith("sess-1");
  });

  it("handles missing info gracefully", async () => {
    const handleMessageUpdated = vi.fn(() => {});
    const deps = minimalDeps({
      dispatchManager: { handleMessageUpdated } as any,
    });

    await handleEvent(
      makeEvent("message.updated", {}),
      makeState(),
      deps,
    );

    expect(handleMessageUpdated).not.toHaveBeenCalled();
  });
});

describe("handleEvent — unhandled event types", () => {
  it("does not crash on unknown event types", async () => {
    const deps = minimalDeps();

    await handleEvent(
      makeEvent("unknown.event.type", { someData: "value" }),
      makeState(),
      deps,
    );

    // Should not crash — unknown events are a no-op beyond hook phases
  });
});

describe("handleEvent — registration/unregister pattern", () => {
  it("calls builtInHooks.runHooks for registration check", async () => {
    const builtInRunHooks = makeBuiltInRunHooks();

    await handleEvent(
      makeEvent("session.idle", { sessionID: "sess-1" }),
      makeState(),
      minimalDeps({
        builtInHooks: { runHooks: builtInRunHooks } as any,
        dispatchManager: { handleSessionIdle: vi.fn(() => {}), isSyncSession: vi.fn(() => false), getInflightCount: vi.fn(() => 0) } as any,
      }),
    );

    // Before phase
    expect(builtInRunHooks.mock.calls[0][0]).toBe("event");
    expect(builtInRunHooks.mock.calls[0][1]).toBe("before");
    // After phase
    expect(builtInRunHooks.mock.calls[1][0]).toBe("event");
    expect(builtInRunHooks.mock.calls[1][1]).toBe("after");
  });
});

describe("handleEvent — session.deleted cleanup", () => {
  it("drops hook, function session and runtime state for the deleted session only", async () => {
    const state = makeState();
    const sid = "delete-me";
    const other = "keep-me";
    for (const id of [sid, other]) {
      state.pendingCorrections.set(id, "correction");
      state.userMessagedSessions.add(id);
      state.sessionAgentRegistry.set(id, "agent");
      state.autoActivatedSessions.add(id);
      functionSessionState.activate(id, ["plan"]);
      functionRuntime.init(id, "plan", 1);
    }
    const handleSessionDeleted = vi.fn(() => Promise.resolve());
    const deps = minimalDeps({ dispatchManager: { handleSessionDeleted } as any });
    try {
      await handleEvent(
        makeEvent("session.deleted", { info: { id: sid } }),
        state,
        deps,
      );
      expect(handleSessionDeleted).toHaveBeenCalledWith(sid);
      expect(state.pendingCorrections.has(sid)).toBe(false);
      expect(state.userMessagedSessions.has(sid)).toBe(false);
      expect(state.sessionAgentRegistry.has(sid)).toBe(false);
      expect(state.autoActivatedSessions.has(sid)).toBe(false);
      expect(functionSessionState.getActive(sid).size).toBe(0);
      expect(functionRuntime.get(sid, "plan")).toBeUndefined();

      expect(state.pendingCorrections.has(other)).toBe(true);
      expect(state.sessionAgentRegistry.get(other)).toBe("agent");
      expect(functionSessionState.isActive(other, "plan")).toBe(true);
      expect(functionRuntime.get(other, "plan")).toBeDefined();
    } finally {
      functionSessionState.clear(sid);
      functionSessionState.clear(other);
      functionRuntime.clearSession(sid);
      functionRuntime.clearSession(other);
    }
  });
});

describe("handleEvent — notification delivery ownership", () => {
  it("does not call the notification manager for lifecycle events", async () => {
    const manager = {
      scheduleIdle: vi.fn(),
      handleSessionError: vi.fn(),
      handleSessionDeleted: vi.fn(),
      handleMessageUpdated: vi.fn(),
      handleChatMessage: vi.fn(),
    };
    const deps = minimalDeps({
      notificationManager: manager as any,
      dispatchManager: {
        handleSessionIdle: vi.fn(),
        handleSessionStatus: vi.fn(),
        handleSessionError: vi.fn(() => Promise.resolve()),
        handleSessionDeleted: vi.fn(() => Promise.resolve()),
        handleMessageUpdated: vi.fn(),
        isSyncSession: vi.fn(() => true),
        getInflightCount: vi.fn(() => 0),
      } as any,
    });
    await handleEvent(makeEvent("session.idle", { sessionID: "s1" }), makeState(), deps);
    await handleEvent(makeEvent("session.error", { sessionID: "s1" }), makeState(), deps);
    await handleEvent(makeEvent("session.deleted", { info: { id: "s1" } }), makeState(), deps);
    await handleEvent(makeEvent("message.updated", { info: { sessionID: "s1" } }), makeState(), deps);
    expect(manager.scheduleIdle).not.toHaveBeenCalled();
    expect(manager.handleSessionError).not.toHaveBeenCalled();
    expect(manager.handleSessionDeleted).not.toHaveBeenCalled();
    expect(manager.handleMessageUpdated).not.toHaveBeenCalled();
  });
});
