import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareAttemptIds, queryGraphs } from "../../src/graph/query/graph-query.ts";
import { buildDeclaredOutcomeGraph, persistDeclaredGraph } from "../../src/graph/tools/declare-graph.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("read-only graph inventory", () => {
  it("reads through the read-only snapshot path rather than an ad-hoc transaction", () => {
    const root = mkdtempSync(join(tmpdir(), "graph-query-snapshot-"));
    roots.push(root);
    persistDeclaredGraph(buildDeclaredOutcomeGraph({
      declaration: { version: 3, name: "snapshot-flow", nodes: [{ id: "work", agent: "worker", prompt: "Do it", outcomes: [{ id: "done" }] }], edges: [] },
    }), root);
    const snapshot = vi.spyOn(GraphStore.prototype, "readOnlySnapshot");
    expect(queryGraphs(root).graphs.map(graph => graph.graphId)).toEqual(["snapshot-flow"]);
    expect(snapshot).toHaveBeenCalledTimes(1);
  });

  it("orders attempt ids by ordinal and never returns NaN for malformed ids", () => {
    expect(["n#10", "n#2", "n#1"].sort(compareAttemptIds)).toEqual(["n#1", "n#2", "n#10"]);
    expect(["odd", "n#2"].sort(compareAttemptIds)).toEqual(["n#2", "odd"]);
    expect(["zz", "aa"].sort(compareAttemptIds)).toEqual(["aa", "zz"]);
    expect(compareAttemptIds("n#1", "n#1")).toBe(0);
  });
});
