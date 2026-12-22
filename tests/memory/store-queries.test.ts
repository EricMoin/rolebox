import { describe, expect, it } from "vitest";
import { relevanceLevels } from "../../src/memory/store-queries.ts";

describe("relevanceLevels", () => {
  it("returns the levels at or above the requested minimum in canonical order", () => {
    expect(relevanceLevels("high")).toEqual(["high"]);
    expect(relevanceLevels("medium")).toEqual(["high", "medium"]);
    expect(relevanceLevels("low")).toEqual(["high", "medium", "low"]);
  });

  it("returns an empty list for an unrecognized minimum so the store rejects it", () => {
    expect(relevanceLevels("invalid")).toEqual([]);
    expect(relevanceLevels("")).toEqual([]);
    expect(relevanceLevels("HIGH")).toEqual([]);
  });

  it("returns a new array each call", () => {
    const first = relevanceLevels("medium");
    const second = relevanceLevels("medium");
    expect(first).toEqual(second);
    first.push("extra");
    expect(second).not.toContain("extra");
  });
});
