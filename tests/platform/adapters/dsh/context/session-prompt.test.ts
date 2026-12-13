import { describe, expect, it } from "vitest";
import {
  latestPayloadPrompt,
  latestUserPrompt,
} from "../../../../../src/platform/adapters/dsh/context/session-prompt.ts";

function userMessage(id: string, text: string) {
  return {
    id,
    source: { kind: "user" },
    content: [{ type: "text", text }],
  };
}

describe("dsh session prompt extraction", () => {
  it("reads the newest user-authored message from the session log", () => {
    expect(latestUserPrompt([])).toBeUndefined();
    const events = [
      { type: "user/message", seq: 1, data: userMessage("m1", "older") },
      {
        type: "user/message",
        seq: 2,
        data: { id: "synthetic", source: { kind: "system" }, content: [{ type: "text", text: "nope" }] },
      },
      { type: "user/message", seq: 3, data: userMessage("m3", "  newest\nline  ") },
    ];
    expect(latestUserPrompt(events)).toEqual({ key: "m3", text: "newest\nline" });
    expect(latestUserPrompt([
      { type: "user/message", seq: 7, data: { source: { kind: "user" }, content: [{ type: "text", text: "no id" }] } },
    ])).toEqual({ key: "seq:7", text: "no id" });
    expect(latestUserPrompt([
      { type: "user/message", seq: 4, data: userMessage("m4", "older") },
      {
        type: "user/message",
        seq: 5,
        data: { id: "synthetic", source: { kind: "system" }, content: [{ type: "text", text: "newer synthetic" }] },
      },
    ])).toEqual({ key: "m4", text: "older" });
  });

  it("reads the admitted pre-step payload prompt and skips synthetic or unusable messages", () => {
    expect(latestPayloadPrompt([])).toBeUndefined();
    expect(latestPayloadPrompt([
      userMessage("a", "first"),
      userMessage("b", "second"),
      { id: "no-source", content: [{ type: "text", text: "ignored" }] },
      userMessage("empty", ""),
    ])).toEqual({ key: "b", text: "second" });
    expect(latestPayloadPrompt([
      { source: { kind: "user" }, content: [{ type: "text", text: "missing id" }] },
      userMessage("empty", ""),
    ])).toBeUndefined();
  });

  it("keeps message-level extraction helpers internal", async () => {
    const module = await import("../../../../../src/platform/adapters/dsh/context/session-prompt.ts");
    expect(Object.keys(module).sort()).toEqual(["latestPayloadPrompt", "latestUserPrompt"]);
  });
});
