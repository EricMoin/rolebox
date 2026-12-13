import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleChatMessage } from "../../src/hooks/chat-message.ts";
import { HookState } from "../../src/hooks/state.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { HookEvent, HookContext } from "../../src/hooks/custom/types.ts";
import { functionSessionState } from "../../src/function/session-state.ts";
import { functionRuntime } from "../../src/function/runtime-state.ts";
import { GRAPH_COMPLETE_MARKER, GRAPH_BLOCKED_MARKER, HITL_APPROVAL_MARKER } from "../../src/dispatch/notification.ts";
import { COPILOT_MARKER } from "../../src/copilot/constants.ts";
import { LOOP_PROGRESS_MARKER } from "../../src/loop/constants.ts";
import type { ResolvedFunction } from "../../src/types.ts";

// ── Cleanup between tests ───────────────────────────────────────────────────

beforeEach(() => {
  functionSessionState.clear("sess-1");
  functionSessionState.clear("sess-2");
  functionRuntime.clearSession("sess-1");
  functionRuntime.clearSession("sess-2");
});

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
    dispatchManager: {} as any,
    loopManager: {} as any,
    customHooks: { runHooks: vi.fn(() => Promise.resolve()) } as any,
    ...overrides,
  };
}

function makeTextOutput(text: string) {
  return { parts: [{ type: "text", text }] };
}

function makeState(): HookState {
  return new HookState();
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("handleChatMessage — before/after hook phases", () => {
  it("keeps graph briefs intact without activating parent functions", async () => {
    const state = makeState();
    state.roleAutoActivateMap.set("worker", ["plan"]);
    const deps = minimalDeps({ isGraphWorker: sessionID => sessionID === "sess-1" });
    const output = makeTextOutput("Inspect the literal |loop| marker in the source.");
    await handleChatMessage({ agent: "worker", sessionID: "sess-1" }, output, state, deps);
    expect(output.parts[0]?.text).toBe("Inspect the literal |loop| marker in the source.");
    expect(state.sessionAgentRegistry.get("sess-1")).toBe("worker");
    expect(deps.customHooks.runHooks).not.toHaveBeenCalled();
    expect(functionSessionState.isActive("sess-1", "plan")).toBe(false);
    expect(functionSessionState.isActive("sess-1", "loop")).toBe(false);
  });

  it("calls built-in hooks in before and after phases", async () => {
    const builtInRunHooks = makeBuiltInRunHooks();
    const customRunHooks = makeCustomRunHooks();

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput("hello"),
      makeState(),
      minimalDeps({
        builtInHooks: { runHooks: builtInRunHooks } as any,
        customHooks: { runHooks: customRunHooks } as any,
      }),
    );

    // Built-in: before and after (2 calls)
    expect(builtInRunHooks).toHaveBeenCalledTimes(2);
    expect(builtInRunHooks.mock.calls[0][1]).toBe("before");
    expect(builtInRunHooks.mock.calls[1][1]).toBe("after");
  });

  it("calls custom hooks in before and after phases", async () => {
    const customRunHooks = makeCustomRunHooks();

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput("hello"),
      makeState(),
      minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
    );

    // Custom: before and after (2 calls)
    expect(customRunHooks).toHaveBeenCalledTimes(2);
    expect(customRunHooks.mock.calls[0][1]).toBe("before");
    expect(customRunHooks.mock.calls[1][1]).toBe("after");
  });

  it("passes correct event and input to runHooks", async () => {
    const customRunHooks = makeCustomRunHooks();

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput("hello"),
      makeState(),
      minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
    );

    expect(customRunHooks.mock.calls[0][0]).toBe("chat.message");
    expect(customRunHooks.mock.calls[0][3]).toMatchObject({ text: "hello" });
  });
});

describe("handleChatMessage — synthetic injection filtering", () => {
  it("does NOT register in userMessagedSessions for auto-continue messages", async () => {
    const state = makeState();

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput("[auto-continue] check status"),
      state,
      minimalDeps(),
    );

    expect(state.userMessagedSessions.has("sess-1")).toBe(false);
  });

  it("does NOT register in userMessagedSessions for loop progress messages", async () => {
    const state = makeState();

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput("[loop-progress round 2/5]"),
      state,
      minimalDeps(),
    );

    expect(state.userMessagedSessions.has("sess-1")).toBe(false);
  });

  it("classifies COPILOT_MARKER messages as synthetic injection", async () => {
    const cancelNow = vi.fn(() => Promise.resolve());
    const shouldCancelOnUserMessage = vi.fn(() => true);
    const state = makeState();
    state.activeLoopManager = {
      shouldCancelOnUserMessage,
      cancelNow,
      isLoopSession: vi.fn(() => false),
      getLoopState: vi.fn(() => null),
      register: vi.fn(() => {}),
    } as any;

    // Activate a function with a non-zero continuation counter.
    functionSessionState.activate("sess-1", ["synthesize"]);
    const st = functionRuntime.init("sess-1", "synthesize", 1);
    st.continuationCount = 2;
    st.cooldownUntilTurn = 7;

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput(`${COPILOT_MARKER} pi] continue the task`),
      state,
      minimalDeps(),
    );

    // Continuation counter NOT reset — synthetic injection must not defeat the
    // builtin continuation caps (unbounded auto-continue spin).
    expect(st.continuationCount).toBe(2);
    expect(st.cooldownUntilTurn).toBe(7);
    // Session NOT registered as user-messaged.
    expect(state.userMessagedSessions.has("sess-1")).toBe(false);
    // Loops NOT cancelled.
    expect(shouldCancelOnUserMessage).not.toHaveBeenCalled();
    expect(cancelNow).not.toHaveBeenCalled();
  });

  it("registers real user messages in userMessagedSessions", async () => {
    const state = makeState();
    const notificationManager = { handleChatMessage: vi.fn(() => {}) };

    await handleChatMessage(
      { sessionID: "sess-1" },
      makeTextOutput("real user message"),
      state,
      minimalDeps({ notificationManager: notificationManager as any }),
    );

    expect(state.userMessagedSessions.has("sess-1")).toBe(true);
    expect(notificationManager.handleChatMessage).toHaveBeenCalledWith("sess-1", undefined);
  });
});

describe("handleChatMessage — session agent registration", () => {
  it("registers session->agent mapping when agent is provided", async () => {
    const state = makeState();

    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("hello"),
      state,
      minimalDeps(),
    );

    expect(state.sessionAgentRegistry.get("sess-1")).toBe("agent-alpha");
  });

  it("does not register mapping when agent is missing", async () => {
    const state = makeState();

    await handleChatMessage(
      { sessionID: "sess-1" },
      makeTextOutput("hello"),
      state,
      minimalDeps(),
    );

    expect(state.sessionAgentRegistry.has("sess-1")).toBe(false);
  });

  it("does not overwrite session->agent mapping for synthetic (reminder) injections", async () => {
    const state = makeState();
    // A genuine user turn already bound this session to a real role.
    state.sessionAgentRegistry.set("sess-1", "emperor--jinyiwei");

    // A graph-terminal <system-reminder> re-enters with the platform default
    // agent; the synthetic turn must not overwrite the genuine role binding.
    await handleChatMessage(
      { agent: "default_agent", sessionID: "sess-1" },
      makeTextOutput(`${GRAPH_COMPLETE_MARKER} graph complete`),
      state,
      minimalDeps(),
    );

    // Registry must retain the genuine role — synthetic injections are dead
    // turns, not a change of acting role.
    expect(state.sessionAgentRegistry.get("sess-1")).toBe("emperor--jinyiwei");
  });
});

describe("handleChatMessage — auto-activation", () => {
  it("auto-activates functions from roleAutoActivateMap and honors role locks", async () => {
    const state = makeState();
    state.roleAutoActivateMap.set("agent-alpha", ["fn1", "fn2"]);
    state.roleLockedMap.set("agent-alpha", true);

    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("hello"),
      state,
      minimalDeps(),
    );

    expect(state.autoActivatedSessions.has("sess-1")).toBe(true);
    expect(functionSessionState.isActive("sess-1", "fn1")).toBe(true);
    expect(functionSessionState.isActive("sess-1", "fn2")).toBe(true);
    // roleLockedMap protects auto-activated functions from deactivation.
    functionSessionState.deactivate("sess-1", "fn1");
    expect(functionSessionState.isActive("sess-1", "fn1")).toBe(true);
  });

  it("does not auto-activate twice for the same session", async () => {
    const state = makeState();
    state.roleAutoActivateMap.set("agent-alpha", ["fn1"]);
    const deps = minimalDeps({
      roleFunctionsMap: new Map([["agent-alpha", [{ name: "fn1" } as ResolvedFunction]]]),
    });

    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("hello"),
      state,
      deps,
    );
    expect(functionSessionState.isActive("sess-1", "fn1")).toBe(true);

    // Clear the active set while the session remains marked auto-activated;
    // a second message must not activate again.
    functionSessionState.clear("sess-1");
    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("hello"),
      state,
      deps,
    );
    expect(functionSessionState.isActive("sess-1", "fn1")).toBe(false);
  });
});

describe("handleChatMessage — function parsing and activation", () => {
  it("parses function calls from text and activates them", async () => {
    const state = makeState();

    // Function parser requires |fn| at the start of a line
    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("|bash|\nrun this command"),
      state,
      minimalDeps({
        roleFunctionsMap: new Map([["agent-alpha", [{ name: "bash" } as any]]]),
      }),
    );

    // Function "bash" should be activated
    const active = functionSessionState.getActive("sess-1");
    expect(active.has("bash")).toBe(true);
  });

  it("strips function call syntax from the output text", async () => {
    const state = makeState();
    const output = makeTextOutput("|read|\ncheck the file");

    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      output,
      state,
      minimalDeps({
        roleFunctionsMap: new Map([["agent-alpha", [{ name: "read" } as any]]]),
      }),
    );

    const textPart = output.parts.find((p: any) => p.type === "text") as any;
    expect(textPart.text).not.toContain("|read|");
  });

  it("filters activation to valid role functions when roleFunctionsMap has entries", async () => {
    const state = makeState();

    // Function names must match /^[a-z][a-z0-9-]*$/ — underscores are NOT valid
    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("|valid|\ncontent"),
      state,
      minimalDeps({
        roleFunctionsMap: new Map([["agent-alpha", [{ name: "valid" } as any]]]),
      }),
    );

    const active = functionSessionState.getActive("sess-1");
    expect(active.has("valid")).toBe(true);
  });
});

describe("handleChatMessage — text part predicate", () => {
  it("ignores a text part with non-string text and uses the next valid text part", async () => {
    const state = makeState();
    const output = {
      parts: [
        { type: "text", text: 42 },
        { type: "text", text: "|bash|\nrun this" },
      ],
    } as any;
    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      output,
      state,
      minimalDeps({ roleFunctionsMap: new Map([["agent-alpha", [{ name: "bash" } as any]]]) }),
    );
    expect(functionSessionState.isActive("sess-1", "bash")).toBe(true);
    expect(output.parts[1].text).not.toContain("|bash|");
  });

  it("does not throw when a text part has no text field", async () => {
    const output = { parts: [{ type: "text" }] } as any;
    await expect(handleChatMessage(
      { sessionID: "sess-1" },
      output,
      makeState(),
      minimalDeps(),
    )).resolves.toBeUndefined();
  });
});

describe("handleChatMessage — loop cancellation", () => {
  it("cancels loop when user message triggers cancellation", async () => {
    const cancelNow = vi.fn(() => Promise.resolve());
    const shouldCancelOnUserMessage = vi.fn(() => true);
    const getLoopState = vi.fn(() => null);
    const register = vi.fn(() => {});
    const state = makeState();
    state.activeLoopManager = {
      shouldCancelOnUserMessage,
      cancelNow,
      isLoopSession: vi.fn(() => false),
      getLoopState,
      register,
    } as any;

    await handleChatMessage(
      { sessionID: "sess-1" },
      makeTextOutput("stop the loop"),
      state,
      minimalDeps(),
    );

    expect(shouldCancelOnUserMessage).toHaveBeenCalledWith("sess-1", "stop the loop");
    expect(cancelNow).toHaveBeenCalledWith("sess-1");
  });

  it("does not cancel when shouldCancelOnUserMessage returns false", async () => {
    const cancelNow = vi.fn(() => Promise.resolve());
    const shouldCancelOnUserMessage = vi.fn(() => false);
    const getLoopState = vi.fn(() => null);
    const register = vi.fn(() => {});
    const state = makeState();
    state.activeLoopManager = {
      shouldCancelOnUserMessage,
      cancelNow,
      isLoopSession: vi.fn(() => false),
      getLoopState,
      register,
    } as any;

    await handleChatMessage(
      { sessionID: "sess-1" },
      makeTextOutput("continue the loop"),
      state,
      minimalDeps(),
    );

    expect(cancelNow).not.toHaveBeenCalled();
  });
});

describe("handleChatMessage — loop function activation", () => {
  it("injects correction when loop registration is rejected (nested/same-origin)", async () => {
    // Nested-loop rejection now happens inside coordinator.register, which
    // returns a RegisterResult. The hook surfaces the rejection as a correction.
    const isLoopSession = vi.fn(() => true);
    const shouldCancelOnUserMessage = vi.fn(() => false);
    const getLoopState = vi.fn(() => null);
    const register = vi.fn(() => ({
      ok: false,
      error: "loop already active for this session",
    }));
    const state = makeState();
    state.activeLoopManager = {
      isLoopSession,
      getLoopState,
      shouldCancelOnUserMessage,
      register,
    } as any;

    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("|loop|\n do something"),
      state,
      minimalDeps(),
    );

    const correction = state.pendingCorrections.get("sess-1");
    expect(correction).toContain("Loop not started: loop already active for this session");
    // register is invoked and its rejection is surfaced to the agent
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("parses and activates loop function from user text", async () => {
    const isLoopSession = vi.fn(() => false);
    const shouldCancelOnUserMessage = vi.fn(() => false);
    const getLoopState = vi.fn(() => null);
    const register = vi.fn(() => ({ ok: true }));
    const state = makeState();
    state.activeLoopManager = {
      isLoopSession,
      getLoopState,
      shouldCancelOnUserMessage,
      register,
    } as any;

    await handleChatMessage(
      { agent: "agent-alpha", sessionID: "sess-1" },
      makeTextOutput("|loop|\n do something"),
      state,
      minimalDeps(),
    );

    // Loop function is parsed and activated
    const active = functionSessionState.getActive("sess-1");
    expect(active.has("loop")).toBe(true);
  });
});

describe("handleChatMessage — text part extraction", () => {
  it.each([
    { label: "no text parts", output: { parts: [{ type: "tool_use", name: "bash" }] } },
    { label: "an empty text part", output: makeTextOutput("") },
  ])("handles $label without activating functions", async ({ output }) => {
    const state = makeState();

    await handleChatMessage(
      { sessionID: "sess-1" },
      output as any,
      state,
      minimalDeps(),
    );

    expect(state.userMessagedSessions.has("sess-1")).toBe(true);
    expect(state.pendingCorrections.size).toBe(0);
    expect(functionSessionState.getActive("sess-1").size).toBe(0);
  });
});

describe("handleChatMessage — wake-event clear for gated functions", () => {
  it.each([
    { label: "GRAPH COMPLETE", marker: GRAPH_COMPLETE_MARKER },
    { label: "GRAPH BLOCKED", marker: GRAPH_BLOCKED_MARKER },
    {
      label: "HITL APPROVAL REQUIRED",
      marker: `<system-reminder>\n${HITL_APPROVAL_MARKER}\n**Task ID:** t1\n</system-reminder>`,
    },
  ])("resets gated functions to active on $label", async ({ marker }) => {
    const state = makeState();
    functionSessionState.activate("sess-1", ["plan"]);
    const st = functionRuntime.init("sess-1", "plan", 1);
    st.phase = "gated";
    st.evidenceObserved["paused"] = true;

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput(marker),
      state,
      minimalDeps(),
    );

    // Read the phase back through the runtime: after `st.phase = "gated"` above,
    // TS keeps the property narrowed to that literal across the call.
    const after = functionRuntime.get("sess-1", "plan");
    expect(after?.phase).toBe("active");
    expect(st.evidenceObserved["paused"]).toBe(false);
  });

  it("does NOT reset gated functions for auto-continue messages", async () => {
    const state = makeState();
    functionSessionState.activate("sess-1", ["plan"]);
    const st = functionRuntime.init("sess-1", "plan", 1);
    st.phase = "gated";
    st.evidenceObserved["paused"] = true;

    await handleChatMessage(
      { agent: "test-agent", sessionID: "sess-1" },
      makeTextOutput("[auto-continue] check status (1/3)"),
      state,
      minimalDeps(),
    );

    expect(st.phase).toBe("gated");
    expect(st.evidenceObserved["paused"]).toBe(true);
  });
});

describe("handleChatMessage — interrupted loop recovery", () => {
  it("cancels an interrupted loop and records the restart correction", async () => {
    const state = makeState();
    const loopState = { phase: "interrupted" as string, current: 2, total: 5 };
    const activeLoopManager = {
      shouldCancelOnUserMessage: vi.fn(() => false),
      getLoopState: vi.fn(() => loopState),
    };
    state.activeLoopManager = activeLoopManager as any;

    await handleChatMessage(
      { sessionID: "sess-1" },
      makeTextOutput("continue the work"),
      state,
      minimalDeps(),
    );

    expect(loopState.phase).toBe("cancelled");
    expect(state.pendingCorrections.get("sess-1")).toContain("loop interrupted by restart at round 2/5]");
    expect(activeLoopManager.getLoopState).toHaveBeenCalledWith("sess-1");
  });
});

// ── Phase 2A: activation turn tracking, observe wiring and role scoping ──────

describe("handleChatMessage — activation turn tracking", () => {
  it("keeps activatedAtTurn for functions that were already active", async () => {
    const sid = "sess-1";
    functionSessionState.clear(sid);
    functionRuntime.clearSession(sid);
    try {
      functionSessionState.activate(sid, ["plan"]);
      const st = functionRuntime.init(sid, "plan", 1);
      st.currentTurn = 4;
      st.activatedAtTurn = 1;

      await handleChatMessage(
        { agent: "agent-alpha", sessionID: sid },
        makeTextOutput("hello"),
        makeState(),
        minimalDeps({ roleFunctionsMap: new Map([["agent-alpha", [{ name: "plan" } as ResolvedFunction]]]) }),
      );

      expect(functionRuntime.get(sid, "plan")?.activatedAtTurn).toBe(1);
      expect(functionRuntime.get(sid, "plan")?.currentTurn).toBe(4);
    } finally {
      functionRuntime.clearSession(sid);
      functionSessionState.clear(sid);
    }
  });

  it("starts activatedAtTurn at the current turn only for newly activated functions", async () => {
    const sid = "sess-1";
    functionSessionState.clear(sid);
    functionRuntime.clearSession(sid);
    try {
      functionSessionState.activate(sid, ["plan"]);
      const plan = functionRuntime.init(sid, "plan", 1);
      plan.currentTurn = 4;
      plan.activatedAtTurn = 1;
      const execute = functionRuntime.init(sid, "execute", 1);
      execute.currentTurn = 4;
      execute.activatedAtTurn = 0;

      await handleChatMessage(
        { agent: "agent-alpha", sessionID: sid },
        makeTextOutput("|execute|\n run the tests"),
        makeState(),
        minimalDeps({
          roleFunctionsMap: new Map([["agent-alpha", [
            { name: "plan" } as ResolvedFunction,
            { name: "execute" } as ResolvedFunction,
          ]]]),
        }),
      );

      expect(functionRuntime.get(sid, "execute")?.activatedAtTurn).toBe(4);
      expect(functionRuntime.get(sid, "plan")?.activatedAtTurn).toBe(1);
    } finally {
      functionRuntime.clearSession(sid);
      functionSessionState.clear(sid);
    }
  });
});

describe("handleChatMessage — observe context wiring", () => {
  it("evaluates activate observers with workspaceDir and user-turn context for the acting role only", async () => {
    const sid = "sess-1";
    const dir = mkdtempSync(join(tmpdir(), "rolebox-chat-activate-"));
    functionSessionState.clear(sid);
    functionRuntime.clearSession(sid);
    try {
      mkdirSync(join(dir, ".rolebox", "plans"), { recursive: true });
      writeFileSync(join(dir, ".rolebox", "plans", "plan.md"), "- [ ] pending\n", "utf-8");
      const makeActivateFn = (inject: string) => ({
        name: "plan",
        description: "plan",
        content: inject,
        filePath: join(dir, `${inject}.md`),
        source: "role-local",
        observe: [{
          on: "activate",
          inject,
          when: { all: ["plan_incomplete()", "user_approval()"] },
        }],
      }) as unknown as ResolvedFunction;
      const state = makeState();
      state.roleAutoActivateMap.set("role-b", ["plan"]);
      state.roleLockedMap.set("role-b", true);
      const deps = minimalDeps({
        dir,
        roleFunctionsMap: new Map([
          ["role-a", [makeActivateFn("activate-from-a")]],
          ["role-b", [makeActivateFn("activate-from-b")]],
        ]),
      });

      await handleChatMessage(
        { agent: "role-b", sessionID: sid },
        makeTextOutput("hello"),
        state,
        deps,
      );

      expect(state.pendingCorrections.get(sid)).toContain("activate-from-b");
      expect(state.pendingCorrections.get(sid)).not.toContain("activate-from-a");
    } finally {
      functionRuntime.clearSession(sid);
      functionSessionState.clear(sid);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evaluates message observers with the user-turn context", async () => {
    const sid = "sess-1";
    functionSessionState.clear(sid);
    functionRuntime.clearSession(sid);
    try {
      const fn = {
        name: "plan",
        description: "plan",
        content: "",
        filePath: "/tmp/plan.md",
        source: "role-local",
        observe: [{ on: "message", inject: "message-approval", when: "user_approval()" }],
      } as unknown as ResolvedFunction;
      const deps = minimalDeps({ roleFunctionsMap: new Map([["agent-alpha", [fn]]]) });

      const genuineState = makeState();
      await handleChatMessage(
        { agent: "agent-alpha", sessionID: sid },
        makeTextOutput("|plan|\n proceed"),
        genuineState,
        deps,
      );
      expect(genuineState.pendingCorrections.get(sid)).toContain("message-approval");
      expect(genuineState.userMessagedSessions.has(sid)).toBe(true);
      expect(genuineState.userMessagedThisTurn.has(sid)).toBe(true);

      genuineState.pendingCorrections.delete(sid);
      await handleChatMessage(
        { agent: "agent-alpha", sessionID: sid },
        makeTextOutput(`${LOOP_PROGRESS_MARKER}\nno user message`),
        genuineState,
        deps,
      );
      expect(genuineState.userMessagedSessions.has(sid)).toBe(false);
      expect(genuineState.userMessagedThisTurn.has(sid)).toBe(false);
      expect(genuineState.pendingCorrections.has(sid)).toBe(false);
    } finally {
      functionRuntime.clearSession(sid);
      functionSessionState.clear(sid);
    }
  });
});
