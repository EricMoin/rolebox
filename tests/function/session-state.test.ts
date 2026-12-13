import { describe, it, expect } from "vitest";
import { FunctionSessionState } from "../../src/function/session-state.js";

describe("FunctionSessionState", () => {
  it("activates and retrieves functions for a session", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"]);
    const active = state.getActive("ses1");
    expect(active.size).toBe(1);
    expect(active.has("plan")).toBe(true);
  });

  it("is idempotent — activating same function twice keeps size 1", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"]);
    state.activate("ses1", ["plan"]);
    expect(state.getActive("ses1").size).toBe(1);
  });

  it("accumulates multiple functions across activations", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"]);
    state.activate("ses1", ["review"]);
    const active = state.getActive("ses1");
    expect(active.size).toBe(2);
    expect(active.has("plan")).toBe(true);
    expect(active.has("review")).toBe(true);
  });

  it("returns empty set for unknown session (no throw)", () => {
    const state = new FunctionSessionState();
    const active = state.getActive("nonexistent");
    expect(active).toBeInstanceOf(Set);
    expect(active.size).toBe(0);
  });

  it("isolates sessions from each other", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"]);
    state.activate("ses2", ["review"]);
    expect(state.getActive("ses1").has("plan")).toBe(true);
    expect(state.getActive("ses1").has("review")).toBe(false);
    expect(state.getActive("ses2").has("review")).toBe(true);
    expect(state.getActive("ses2").has("plan")).toBe(false);
  });

  it("clear removes all functions for a session", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan", "review"]);
    expect(state.getActive("ses1").size).toBe(2);
    state.clear("ses1");
    expect(state.getActive("ses1").size).toBe(0);
  });

  it("clear leaves other sessions and call args intact for an unknown session", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"], [{ name: "plan", args: { depth: "2" } } as never]);
    state.clear("unknown");
    expect(state.getActive("unknown").size).toBe(0);
    expect(state.isActive("ses1", "plan")).toBe(true);
    expect(state.getCall("ses1", "plan")?.args).toEqual({ depth: "2" });
  });

  it("isActive returns correct boolean", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"]);
    expect(state.isActive("ses1", "plan")).toBe(true);
    expect(state.isActive("ses1", "review")).toBe(false);
    expect(state.isActive("unknown", "plan")).toBe(false);
  });

  it("deactivate clears call args so reactivation does not reuse stale arguments", () => {
    const state = new FunctionSessionState();
    state.activate("ses1", ["plan"], [{ name: "plan", args: { depth: "2" } } as never]);
    expect(state.getCall("ses1", "plan")?.args).toEqual({ depth: "2" });

    state.deactivate("ses1", "plan");
    expect(state.getCall("ses1", "plan")).toBeUndefined();

    state.activate("ses1", ["plan"]);
    expect(state.getCall("ses1", "plan")).toBeUndefined();
  });

  it("keeps call args when a locked function refuses deactivation", () => {
    const state = new FunctionSessionState();
    state.activateDefaults("ses1", ["plan"], ["plan"]);
    state.activate("ses1", [], [{ name: "plan", args: { depth: "3" } } as never]);

    state.deactivate("ses1", "plan");

    expect(state.isActive("ses1", "plan")).toBe(true);
    expect(state.getCall("ses1", "plan")?.args).toEqual({ depth: "3" });
  });

  it("resetAll clears sessions, call args and locks in place", () => {
    const state = new FunctionSessionState();
    state.activateDefaults("ses1", ["plan", "review"], ["plan"]);
    state.activate(
      "ses1",
      [],
      [{ name: "plan", args: { depth: "2" } } as never],
    );
    expect(state.getActive("ses1").has("plan")).toBe(true);
    expect(state.getCall("ses1", "plan")).toBeDefined();

    state.resetAll();

    expect(state.getActive("ses1").size).toBe(0);
    expect(state.getCall("ses1", "plan")).toBeUndefined();
    expect(state.isActive("ses1", "plan")).toBe(false);

    // Locks are reset too: a fresh activation is no longer protected by the
    // previous generation's lock.
    state.activate("ses1", ["plan"]);
    state.deactivate("ses1", "plan");
    expect(state.isActive("ses1", "plan")).toBe(false);
  });
});
