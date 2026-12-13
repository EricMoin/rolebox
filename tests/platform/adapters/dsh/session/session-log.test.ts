import { describe, expect, it } from "vitest";
import {
  buildMessageTimes,
  buildToolCallNames,
  buildToolResults,
  collectDiffsFromText,
  deriveTimes,
  deriveTitle,
  eventMessageId,
  extractBlockText,
  stripTrailingSep,
  toTodo,
} from "../../../../../src/platform/adapters/dsh/session/session-log.ts";
import type { DshSessionEventLike } from "../../../../../src/platform/adapters/dsh/session/session.ts";
import type { FileDiff } from "../../../../../src/platform/types.ts";

function event(type: string, data: unknown, extra: Partial<DshSessionEventLike> = {}): DshSessionEventLike {
  return { type, time: 10, data, ...extra };
}

describe("dsh session log projection helpers", () => {
  it("extracts message ids from user and nested message events", () => {
    expect(eventMessageId(event("user/message", { id: "u1" }))).toBe("u1");
    expect(eventMessageId(event("assistant/message", { message: { id: "a1" } }))).toBe("a1");
    expect(eventMessageId(event("tool/result", { message: { id: "t1" } }))).toBe("t1");
    expect(eventMessageId(event("turn/start", { id: "ignored" }))).toBeUndefined();
    expect(eventMessageId(event("user/message", null))).toBeUndefined();
  });

  it("derives title and timestamps from the event log", () => {
    const events = [
      event("user/message", { content: [{ type: "text", text: "  Hello\nworld  " }] }, { time: 5 }),
      event("assistant/message", { message: { id: "a" } }, { time: 20 }),
      event("turn/end", {}, { time: Number.NaN }),
    ];
    expect(deriveTitle(events)).toBe("Hello world");
    expect(deriveTitle([event("user/message", { content: [] })])).toBeUndefined();
    expect(deriveTimes(events)).toEqual([5, 20]);
  });

  it("builds first-wins message times and tool call/result maps", () => {
    const times = buildMessageTimes([
      event("user/message", { id: "u1" }, { time: 3 }),
      event("assistant/message", { message: { id: "u1" } }, { time: 9 }),
    ]);
    expect([...times.entries()]).toEqual([["u1", 3]]);

    const messages = [
      {
        id: "m1",
        role: "assistant",
        content: [
          { type: "tool-call" as const, id: "call-1", name: "browse_open", arguments: "{}" },
          { type: "tool-call" as const, id: "call-2", arguments: "{}" },
        ],
      },
      {
        id: "m2",
        role: "tool",
        toolCallId: "call-1",
        isError: true,
        content: [{ type: "text" as const, text: "boom" }],
      },
      {
        id: "m3",
        role: "user",
        content: [
          { type: "tool-result" as const, toolCallId: "call-3", content: "ok", isError: false },
        ],
      },
    ];
    expect([...buildToolCallNames(messages).entries()]).toEqual([
      ["call-1", "browse_open"],
      ["call-2", "unknown"],
    ]);
    const results = buildToolResults(messages);
    expect(results.get("call-1")).toEqual({
      content: [{ type: "text", text: "boom" }],
      isError: true,
    });
    expect(results.get("call-3")).toEqual({ content: "ok", isError: false });
  });

  it("extracts block text, todos and newest diffs", () => {
    expect(extractBlockText("plain")).toBe("plain");
    expect(extractBlockText([{ text: "a" }, { text: 7 }, { text: "b" }])).toBe("ab");
    expect(extractBlockText(undefined)).toBe("");
    expect(toTodo({ content: "x", id: "id-1" }, 4)).toEqual({
      content: "x",
      status: "pending",
      priority: "medium",
      id: "id-1",
    });
    expect(toTodo({ content: "x" }, 4)?.id).toBe("todo-4");
    expect(toTodo({ status: "done" }, 0)).toBeUndefined();

    const diffs = new Map<string, FileDiff>();
    collectDiffsFromText("not json", diffs);
    collectDiffsFromText(JSON.stringify([
      { file: "a.ts", before: "a", after: "b", additions: 1, deletions: 2 },
      { file: "bad" },
    ]), diffs);
    collectDiffsFromText(JSON.stringify([
      { file: "a.ts", after: "c" },
    ]), diffs);
    expect(diffs.get("a.ts")).toEqual({
      file: "a.ts",
      before: "",
      after: "c",
      additions: 0,
      deletions: 0,
    });
    expect(diffs.size).toBe(2);
    expect(diffs.get("bad")).toEqual({
      file: "bad",
      before: "",
      after: "",
      additions: 0,
      deletions: 0,
    });
    expect(stripTrailingSep("/a/b///")).toBe("/a/b");
  });
});
