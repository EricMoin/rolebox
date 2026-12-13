import { describe, expect, it } from "vitest";
import { sanitizeRecallQueries } from "../../../../../src/platform/adapters/dsh/memory/query-sanitize.ts";

describe("sanitizeRecallQueries", () => {
  it("returns no queries for non-positive query caps", () => {
    expect(sanitizeRecallQueries(["alpha", "beta"], { maxQueries: 0 })).toEqual([]);
    expect(sanitizeRecallQueries(["alpha", "beta"], { maxQueries: -1 })).toEqual([]);
  });

  it("normalizes, bounds, and deduplicates queries in first-seen order", () => {
    expect(sanitizeRecallQueries([
      "  Rollout   gate ",
      "rollout gate",
      "",
      42,
      "x".repeat(81),
      "deployment migration",
    ])).toEqual(["Rollout gate", "deployment migration"]);
  });

  it("keeps its default bounds internal to the sanitizer module", async () => {
    const module = await import("../../../../../src/platform/adapters/dsh/memory/query-sanitize.ts");
    expect(Object.keys(module)).toEqual(["sanitizeRecallQueries"]);
  });
});
