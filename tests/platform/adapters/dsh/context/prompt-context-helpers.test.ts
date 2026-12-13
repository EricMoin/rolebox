import { describe, expect, it } from "vitest";
import {
  explicitPromptSessionId,
  promptAgent,
  promptScope,
  promptSessionId,
  registeredTools,
  sessionOf,
  toolAliases,
  toolName,
} from "../../../../../src/platform/adapters/dsh/context/prompt-context-helpers.ts";
import type {
  DshContextOptions,
} from "../../../../../src/platform/adapters/dsh/context/session-context.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

function options(overrides: Partial<DshContextOptions> = {}): DshContextOptions {
  return {
    roles: () => [] as ResolvedRole[],
    activeRole: () => null,
    session: () => undefined,
    tools: () => [],
    ...overrides,
  };
}

describe("dsh prompt context helpers", () => {
  it("resolves prompt session ids through one tolerant non-empty rule", () => {
    expect(promptSessionId({ sessionID: "a", sessionId: "b", agent: { id: "c" } })).toBe("a");
    expect(promptSessionId({ sessionID: "", sessionId: "b" })).toBe("b");
    expect(promptSessionId({ sessionID: "", sessionId: "", agent: { id: "c" } })).toBe("c");
    expect(promptSessionId({ sessionID: "", sessionId: "" })).toBeUndefined();

    // The compatibility alias shares the exact same rule: no empty-string
    // shadowing and no separate agent.id gate.
    expect(explicitPromptSessionId({ sessionID: "a" })).toBe("a");
    expect(explicitPromptSessionId({ sessionId: "b", agent: { id: "c" } })).toBe("b");
    expect(explicitPromptSessionId({ agent: { id: "c" } })).toBe("c");
    expect(explicitPromptSessionId({})).toBeUndefined();
    expect(explicitPromptSessionId({ sessionID: "", sessionId: "b" })).toBe("b");
    expect(explicitPromptSessionId({ sessionID: "", agent: { id: "c" } })).toBe("c");
  });

  it("resolves the prompt scope into a session id and agent pair", () => {
    expect(promptScope({})).toBeUndefined();
    expect(promptScope({ sessionID: "" })).toBeUndefined();
    const scope = promptScope({ sessionID: "s1", agent: { id: "s1" } });
    expect(scope).toEqual({ sessionId: "s1", agent: { id: "s1" } });
    expect(promptAgent({ scope: { id: "scope" } }, "fallback")).toEqual({ id: "scope" });
    expect(promptAgent({}, "fallback")).toEqual({ id: "fallback" });
  });

  it("degrades throwing resolvers instead of propagating", () => {
    const throwing = options({
      session: () => {
        throw new Error("session unavailable");
      },
      tools: () => {
        throw new Error("tools unavailable");
      },
      names: () => {
        throw new Error("names unavailable");
      },
    });
    expect(sessionOf(throwing, "s1")).toBeUndefined();
    expect([...registeredTools(throwing, { id: "s1" })]).toEqual([]);
    expect(toolAliases(throwing).size).toBe(0);
  });

  it("returns the host's registered tool map and falls back to canonical names", () => {
    const names = new Map([["memory_read", "rb_memory_read"]]);
    const context = options({
      tools: () => ["rb_memory_read"],
      names: () => names,
    });
    expect([...registeredTools(context, { id: "s1" })]).toEqual(["rb_memory_read"]);
    expect(toolAliases(context)).toBe(names);
    expect(toolName(toolAliases(context), "memory_read")).toBe("rb_memory_read");
    expect(toolName(toolAliases(context), "memory_write")).toBe("memory_write");
  });
});
