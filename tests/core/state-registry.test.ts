import { afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stateRegistry } from "../../src/core/state-registry.js";
import { FunctionRuntimeManager } from "../../src/function/runtime-state.js";
import { functionSessionState } from "../../src/function/session-state.js";
import { roleFunctionsMap } from "../../src/resolver/registry.js";
import { sessionSignalLedger } from "../../src/signal/session-signal-ledger.js";
import { createSignalTool } from "../../src/signal/signal-tool.js";
import type { CanonicalToolContext } from "../../src/platform/types.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  stateRegistry.reset();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeContext(sessionID: string): CanonicalToolContext {
  return {
    sessionID,
    messageID: "msg-state-registry",
    agent: "test-agent",
    directory: "/tmp",
    worktree: "/tmp",
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
  };
}

describe("stateRegistry", () => {
  it("exposes functionRuntime as FunctionRuntimeManager", () => {
    expect(stateRegistry.functionRuntime).toBeInstanceOf(FunctionRuntimeManager);
  });

  it("exposes the shared function-state and signal singletons instead of private copies", () => {
    expect(stateRegistry.functions).toBe(functionSessionState);
    expect(stateRegistry.sessionSignals).toBe(sessionSignalLedger);
    expect(stateRegistry.roleFunctions).toBe(roleFunctionsMap);
  });

  it("reset clears state in-place (same singleton instance)", () => {
    const ref = stateRegistry.functionRuntime;
    ref.init("test-session", "testFn", 1);
    expect(ref.get("test-session", "testFn")).toBeDefined();
    stateRegistry.reset();
    expect(stateRegistry.functionRuntime).toBe(ref);
    expect(ref.get("test-session", "testFn")).toBeUndefined();
  });

  it("reset clears the shared session state, signal ledger and roleFunctions map in place", () => {
    const functions = stateRegistry.functions;
    const signals = stateRegistry.sessionSignals;
    const roleFunctions = stateRegistry.roleFunctions;
    functions.activate("test-session", ["plan"]);
    signals.record("test-session", "answer", { ok: true });
    roleFunctions.set("role-a", [
      {
        name: "plan",
        description: "plan",
        content: "plan",
        filePath: "/tmp/plan.md",
        source: { type: "builtin" },
      } as never,
    ]);

    stateRegistry.reset();

    expect(stateRegistry.functions).toBe(functions);
    expect(stateRegistry.sessionSignals).toBe(signals);
    expect(stateRegistry.roleFunctions).toBe(roleFunctions);
    expect(functions.isActive("test-session", "plan")).toBe(false);
    expect(signals.hasSignal("test-session", "answer")).toBe(false);
    expect(roleFunctions.size).toBe(0);
  });

  it("is the live state surface used by the signal tool in production", async () => {
    const sessionID = "state-registry-signal";
    stateRegistry.functions.activate(sessionID, ["plan"]);
    stateRegistry.functionRuntime.init(sessionID, "plan", 1);
    const tool = createSignalTool(new Map());

    await tool.execute({ type: "answer" }, makeContext(sessionID));

    expect(stateRegistry.sessionSignals.hasSignal(sessionID, "answer")).toBe(true);
    const state = stateRegistry.functionRuntime.get(sessionID, "plan");
    expect(state?.kv["__signal_type"]).toBe("answer");
  });

  it("reset clears pending persistence timers without replacing singletons", () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "state-registry-reset-"));
    tempDirs.push(dir);
    const runtime = stateRegistry.functionRuntime;
    const signals = stateRegistry.sessionSignals;
    runtime.setStoreDirectory(dir);
    signals.setStoreDirectory(dir);
    runtime.init("timer-session", "plan", 1);
    signals.record("timer-session", "answer", { ok: true });

    stateRegistry.reset();
    vi.advanceTimersByTime(1_000);

    expect(stateRegistry.functionRuntime).toBe(runtime);
    expect(stateRegistry.sessionSignals).toBe(signals);
    expect(runtime.get("timer-session", "plan")).toBeUndefined();
    expect(signals.hasSignal("timer-session", "answer")).toBe(false);
    expect(existsSync(join(dir, ".rolebox", "state"))).toBe(false);
  });
});
