import { describe, expect, it } from "vitest";
import {
  boundedInteger,
  pageToolCatalog,
  uniqueToolCatalog,
} from "../../../src/platform/worker-tools/catalog.ts";
import type { WorkerToolSummary } from "../../../src/platform/worker-tools/types.ts";

function summary(name: string, description: string, source?: string): WorkerToolSummary {
  return { name, description, ...(source === undefined ? {} : { source }) };
}

describe("uniqueToolCatalog", () => {
  it("sorts uniquely named tools and drops every ambiguous duplicate name", () => {
    const input = [
      { name: "gamma", description: "g", extra: 1 },
      { name: "dup", description: "first" },
      { name: "alpha", description: "a" },
      { name: "dup", description: "second" },
      { name: "beta", description: "b" },
    ];
    const result = uniqueToolCatalog(input);
    expect(result.map(tool => tool.name)).toEqual(["alpha", "beta", "gamma"]);
    expect(result[2]).toMatchObject({ description: "g", extra: 1 });
    // Input order is not mutated.
    expect(input.map(tool => tool.name)).toEqual(["gamma", "dup", "alpha", "dup", "beta"]);
  });

  it("returns an empty catalog when every name is duplicated", () => {
    expect(uniqueToolCatalog([
      { name: "same", description: "one" },
      { name: "same", description: "two" },
      { name: "same", description: "three" },
    ])).toEqual([]);
  });
});

describe("pageToolCatalog", () => {
  const catalog = [
    summary("docs_lookup", "Query documents", "mcp:docs"),
    summary("docs_search", "Search reference documents", "mcp:docs"),
    summary("secret_read", "Read secrets", "host"),
  ];

  it("filters by source and case-folded query terms without exposing schemas", () => {
    expect(pageToolCatalog(catalog, { query: "LOOKUP", source: "mcp:docs" })).toEqual({
      tools: [{ name: "docs_lookup", description: "Query documents", source: "mcp:docs" }],
      offset: 0,
      total: 1,
    });
    expect(pageToolCatalog(catalog, { query: "  mcp:docs  search " })).toEqual({
      tools: [{ name: "docs_search", description: "Search reference documents", source: "mcp:docs" }],
      offset: 0,
      total: 1,
    });
    expect(pageToolCatalog(catalog, { source: "missing" })).toEqual({
      tools: [],
      offset: 0,
      total: 0,
    });
  });

  it("paginates with bounded offsets, limits and nextOffset", () => {
    expect(pageToolCatalog(catalog, { limit: 2 })).toEqual({
      tools: [
        { name: "docs_lookup", description: "Query documents", source: "mcp:docs" },
        { name: "docs_search", description: "Search reference documents", source: "mcp:docs" },
      ],
      offset: 0,
      total: 3,
      nextOffset: 2,
    });
    expect(pageToolCatalog(catalog, { offset: 2, limit: 2 })).toEqual({
      tools: [{ name: "secret_read", description: "Read secrets", source: "host" }],
      offset: 2,
      total: 3,
    });
    expect(pageToolCatalog(catalog, { offset: 5, limit: 2 })).toEqual({
      tools: [],
      offset: 5,
      total: 3,
    });
  });

  it("omits an undefined source from returned summaries", () => {
    const page = pageToolCatalog([summary("plain", "Plain tool")], {});
    expect(page.tools).toEqual([{ name: "plain", description: "Plain tool" }]);
  });

  it("rejects malformed bounds with stable ranged errors", () => {
    expect(() => pageToolCatalog(catalog, { offset: -1 })).toThrow(
      "offset must be an integer between 0 and 9007199254740991",
    );
    expect(() => pageToolCatalog(catalog, { limit: 0 })).toThrow(
      "limit must be an integer between 1 and 100",
    );
    expect(() => pageToolCatalog(catalog, { limit: 101 })).toThrow(RangeError);
    expect(boundedInteger(5, 0, 10, "count")).toBe(5);
    expect(() => boundedInteger(1.5, 0, 10, "count")).toThrow(
      "count must be an integer between 0 and 10",
    );
  });
});
