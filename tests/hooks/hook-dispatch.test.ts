import { describe, expect, it } from "vitest";
import { HookEventIndex, hookFilterMatches } from "../../src/hooks/hook-dispatch.ts";

describe("hookFilterMatches", () => {
  it("requires a matching tool discriminator when a tools filter is present", () => {
    const filter = { tools: ["edit"] };
    expect(hookFilterMatches(filter, "tool.execute.before", { tool: "edit" })).toBe(true);
    expect(hookFilterMatches(filter, "tool.execute.before", { tool: "bash" })).toBe(false);
    expect(hookFilterMatches(filter, "tool.execute.after", {})).toBe(false);
    expect(hookFilterMatches(filter, "tool.execute.after", undefined)).toBe(false);
    expect(hookFilterMatches(filter, "tool.execute.after", { tool: 42 })).toBe(false);
  });

  it("requires a matching event type when an eventTypes filter is present", () => {
    const filter = { eventTypes: ["session.idle" as const] };
    expect(hookFilterMatches(filter, "event", { type: "session.idle" })).toBe(true);
    expect(hookFilterMatches(filter, "event", { type: "session.error" })).toBe(false);
    expect(hookFilterMatches(filter, "event", {})).toBe(false);
    expect(hookFilterMatches(filter, "event", null)).toBe(false);
  });

  it("admits everything without a filter", () => {
    expect(hookFilterMatches(undefined, "event", null)).toBe(true);
  });
});

describe("HookEventIndex", () => {
  it("returns a copy from get so callers cannot mutate the index", () => {
    const index = new HookEventIndex<number>();
    index.add("event", 1);
    const list = index.get("event") as number[];
    list.push(99);
    expect(index.get("event")).toEqual([1]);
  });
});
