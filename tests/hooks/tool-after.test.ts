import { describe, it, expect, beforeEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleToolAfter } from "../../src/hooks/tool-after.ts";
import { HookState } from "../../src/hooks/state.ts";
import type { HookDeps } from "../../src/hooks/deps.ts";
import type { HookEvent, HookContext } from "../../src/hooks/custom/types.ts";
import { functionSessionState } from "../../src/function/session-state.ts";
import { functionRuntime } from "../../src/function/runtime-state.ts";
import { configureLogging, createMemorySink } from "../../src/log/index.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import type { ResolvedFunction } from "../../src/types.ts";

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

function makeState(overrides?: Partial<HookState>): HookState {
  const s = new HookState();
  if (overrides) Object.assign(s, overrides);
  return s;
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("handleToolAfter — early exit", () => {
  it("returns early when sessionID is missing", async () => {
    const deps = minimalDeps();
    const state = makeState();
    const customRunHooks = deps.customHooks!.runHooks as ReturnType<typeof vi.fn<(...args: any[]) => any>>;

    await handleToolAfter(
      { sessionID: undefined, tool: "bash" },
      { result: "ok" },
      state,
      deps,
    );

    expect(customRunHooks).not.toHaveBeenCalled();
  });

  it("returns early when tool is missing", async () => {
    const deps = minimalDeps();
    const state = makeState();
    const customRunHooks = deps.customHooks!.runHooks as ReturnType<typeof vi.fn<(...args: any[]) => any>>;

    await handleToolAfter(
      { sessionID: "sess-1", tool: undefined },
      { result: "ok" },
      state,
      deps,
    );

    expect(customRunHooks).not.toHaveBeenCalled();
  });
});

describe("handleToolAfter — dispatch_output still-running detection", () => {
  it("injects a correction when dispatch_output returned 'still running'", async () => {
    const deps = minimalDeps();
    const state = makeState();

    await handleToolAfter(
      { sessionID: "sess-1", tool: "dispatch_output", args: { task_id: "bg_123" } },
      "still running",
      state,
      deps,
    );

    const correction = state.pendingCorrections.get("sess-1");
    expect(correction).toBeDefined();
    expect(correction).toContain("still running");
    expect(correction).toContain("dispatch_output");
  });

  it("does not inject correction when dispatch_output returns normally", async () => {
    const deps = minimalDeps();
    const state = makeState();

    await handleToolAfter(
      { sessionID: "sess-1", tool: "dispatch_output", args: { task_id: "bg_123" } },
      "completed result",
      state,
      deps,
    );

    expect(state.pendingCorrections.has("sess-1")).toBe(false);
  });

  it("does not inject correction for non-dispatch_output tools", async () => {
    const deps = minimalDeps();
    const state = makeState();

    await handleToolAfter(
      { sessionID: "sess-1", tool: "bash", args: { command: "ls" } },
      "still running something", // matches string but wrong tool
      state,
      deps,
    );

    expect(state.pendingCorrections.has("sess-1")).toBe(false);
  });
});

describe("handleToolAfter — hook lifecycle phases", () => {
  it("calls built-in hook in both phases without active functions", async () => {
    const builtInRunHooks = makeBuiltInRunHooks();
    const state = makeState();
    state.sessionAgentRegistry.set("sess-1", "agent-a");

    await handleToolAfter(
      { sessionID: "sess-1", tool: "bash", args: { command: "ls" } },
      "ok",
      state,
      minimalDeps({
        builtInHooks: { runHooks: builtInRunHooks } as any,
      }),
    );

    // No active functions skips only the function pipeline; the after phase
    // still runs so hook lifecycle stays symmetric.
    expect(builtInRunHooks).toHaveBeenCalledTimes(2);
    expect(builtInRunHooks.mock.calls.map((call) => call[1])).toEqual(["before", "after"]);
  });

  it("calls custom hook in both phases without active functions", async () => {
    const customRunHooks = makeCustomRunHooks();
    const state = makeState();
    state.sessionAgentRegistry.set("sess-1", "agent-a");

    await handleToolAfter(
      { sessionID: "sess-1", tool: "bash", args: { command: "ls" } },
      "ok",
      state,
      minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
    );

    expect(customRunHooks).toHaveBeenCalledTimes(2);
    expect(customRunHooks.mock.calls.map((call) => call[1])).toEqual(["before", "after"]);
  });

  it("passes correct event type and context to runHooks", async () => {
    const customRunHooks = makeCustomRunHooks();
    const state = makeState();
    state.sessionAgentRegistry.set("sess-1", "agent-a");

    await handleToolAfter(
      { sessionID: "sess-1", tool: "bash", args: { command: "ls" } },
      "ok",
      state,
      minimalDeps({ customHooks: { runHooks: customRunHooks } as any }),
    );

    const beforeCall = customRunHooks.mock.calls[0];
    expect(beforeCall[0]).toBe("tool.execute.after");
    expect(beforeCall[1]).toBe("before");
    expect(beforeCall[3]).toMatchObject({ tool: "bash", args: { command: "ls" }, output: "ok" });
  });
});

describe("handleToolAfter — function observe and handlers", () => {
  it("does not run observe or fetch messages without active functions", async () => {
    functionRuntime.resetAll();
    functionSessionState.clear("sess-1");
    const session = { messages: vi.fn(() => Promise.resolve([])) } as any;
    const state = makeState();

    await handleToolAfter(
      { sessionID: "sess-1", tool: "bash", args: { command: "ls" } },
      "ok",
      state,
      minimalDeps({ session }),
    );

    expect(session.messages).not.toHaveBeenCalled();
    expect(state.pendingCorrections.size).toBe(0);
  });

  it("isolates observe failures and records tool-after.observe-failed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rolebox-tool-after-observe-err-"));
    const sid = "sess-observe-error";
    // A file at .rolebox makes the ArtifactStore mkdir fail inside observe.
    writeFileSync(join(dir, ".rolebox"), "not a directory", "utf-8");
    functionRuntime.resetAll();
    functionSessionState.clear(sid);
    functionSessionState.activate(sid, ["fn1"]);
    functionRuntime.init(sid, "fn1", 1);
    const fn = {
      name: "fn1",
      description: "fn1",
      content: "",
      filePath: join(dir, "fn1.md"),
      source: "role-local",
      observe: [{ on: "tool_after", capture_payload_as: "out" }],
    } as unknown as ResolvedFunction;
    const deps = minimalDeps({ dir, roleFunctionsMap: new Map([["agent-a", [fn]]]) });
    const state = makeState();
    state.sessionAgentRegistry.set(sid, "agent-a");
    const logState = beginLogTest();
    const sink = createMemorySink({ capacity: 16 });
    configureLogging({ sinks: [sink], level: "debug" });
    try {
      await expect(handleToolAfter(
        { sessionID: sid, tool: "bash", args: { payload: { ok: true } } },
        "ok",
        state,
        deps,
      )).resolves.toBeUndefined();

      const record = sink.records().find((item) => item.code === "tool-after.observe-failed");
      expect(record?.level).toBe("warn");
      expect(record?.channel).toBe("hook-tool-after");
      expect(record?.scope).toEqual({ sessionId: sid });
      expect(state.pendingCorrections.size).toBe(0);
    } finally {
      endLogTest(logState);
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Phase 2A: observe when-context wiring and role-scoped functions ──────────

describe("handleToolAfter — observe context and role scoping", () => {
  it("evaluates tool_after when conditions with workspaceDir and user-turn context", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rolebox-tool-after-when-"));
    const sid = "sess-tool-after-when";
    try {
      mkdirSync(join(dir, ".rolebox", "plans"), { recursive: true });
      writeFileSync(join(dir, ".rolebox", "plans", "plan.md"), "- [ ] open task\n", "utf-8");
      const fn = {
        name: "plan",
        description: "plan",
        content: "",
        filePath: join(dir, "plan.md"),
        source: "role-local",
        observe: [{
          on: "tool_after",
          inject: "observed-when-true",
          when: { all: ["plan_incomplete()", "user_approval()"] },
        }],
      } as unknown as ResolvedFunction;
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
      functionSessionState.activate(sid, ["plan"]);
      functionRuntime.init(sid, "plan", 1);

      const deps = minimalDeps({ dir, roleFunctionsMap: new Map([["role-a", [fn]]]) });

      const state = makeState();
      state.sessionAgentRegistry.set(sid, "role-a");
      state.userMessagedThisTurn.add(sid);
      await handleToolAfter(
        { sessionID: sid, tool: "bash", args: { command: "ls" } },
        "ok",
        state,
        deps,
      );
      expect(state.pendingCorrections.get(sid)).toContain("observed-when-true");

      const stateWithoutTurn = makeState();
      stateWithoutTurn.sessionAgentRegistry.set(sid, "role-a");
      await handleToolAfter(
        { sessionID: sid, tool: "bash", args: { command: "ls" } },
        "ok",
        stateWithoutTurn,
        deps,
      );
      expect(stateWithoutTurn.pendingCorrections.has(sid)).toBe(false);
    } finally {
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the session role's observe definition when roles share a function name", async () => {
    const sid = "sess-tool-after-role-scope";
    const makeFn = (inject: string) => ({
      name: "shared",
      description: "shared",
      content: inject,
      filePath: `/tmp/${inject}.md`,
      source: "role-local",
      observe: [{ on: "tool_after", inject }],
    }) as unknown as ResolvedFunction;
    functionRuntime.resetAll();
    functionSessionState.clear(sid);
    functionSessionState.activate(sid, ["shared"]);
    functionRuntime.init(sid, "shared", 1);
    try {
      const state = makeState();
      state.sessionAgentRegistry.set(sid, "role-b");
      const deps = minimalDeps({
        roleFunctionsMap: new Map([
          ["role-a", [makeFn("from-role-a")]],
          ["role-b", [makeFn("from-role-b")]],
        ]),
      });
      await handleToolAfter(
        { sessionID: sid, tool: "bash", args: { command: "ls" } },
        "ok",
        state,
        deps,
      );
      expect(state.pendingCorrections.get(sid)).toContain("from-role-b");
      expect(state.pendingCorrections.get(sid)).not.toContain("from-role-a");
    } finally {
      functionRuntime.resetAll();
      functionSessionState.clear(sid);
    }
  });
});
