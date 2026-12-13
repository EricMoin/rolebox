import { describe, expect, it } from "vitest";
import {
  FOCUS_TAG,
  FOCUS_TITLE,
  isSessionFocusEntry,
} from "../../../../../src/platform/adapters/dsh/memory/focus-entry.ts";

describe("focus-entry", () => {
  it("recognizes entries by focus tag or case-insensitive title prefix", () => {
    expect(isSessionFocusEntry({ title: "anything", tags: [FOCUS_TAG] })).toBe(true);
    expect(isSessionFocusEntry({ title: FOCUS_TITLE, tags: [] })).toBe(true);
    expect(isSessionFocusEntry({ title: "Session focus — abc", tags: [] })).toBe(true);
    expect(isSessionFocusEntry({ title: "SESSION FOCUS legacy", tags: [] })).toBe(true);
    expect(isSessionFocusEntry({ title: "Other note", tags: ["lesson"] })).toBe(false);
  });

  it("keeps the title-prefix literal internal while exporting shared constants", async () => {
    const module = await import("../../../../../src/platform/adapters/dsh/memory/focus-entry.ts");
    expect(Object.keys(module).sort()).toEqual(["FOCUS_TAG", "FOCUS_TITLE", "isSessionFocusEntry"]);
  });
});
