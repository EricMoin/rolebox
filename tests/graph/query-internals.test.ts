import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareAttemptIds, queryGraphs } from "../../src/graph/query/graph-query.ts";
import { buildDeclaredOutcomeGraph, persistDeclaredGraph } from "../../src/graph/tools/declare-graph.ts";
import { removeTempTrees } from "./helpers/temp-dirs.ts";

const roots: string[] = [];
afterEach(() => {
  removeTempTrees(roots);
});

function snapshotFiles(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else files[path.slice(root.length + 1)] = readFileSync(path).toString("base64");
    }
  };
  visit(root);
  return files;
}

describe("read-only graph inventory", () => {
  it("returns a persisted graph's view without changing the store files", () => {
    const root = mkdtempSync(join(tmpdir(), "graph-query-snapshot-"));
    roots.push(root);
    persistDeclaredGraph(buildDeclaredOutcomeGraph({
      declaration: {
        version: 3,
        name: "snapshot-flow",
        nodes: [{ id: "work", agent: "worker", prompt: "Do it", outcomes: [{ id: "done" }] }],
        edges: [],
      },
    }), root);
    const before = snapshotFiles(root);

    const result = queryGraphs(root);

    expect(result.refused).toEqual([]);
    expect(result.graphs.map(graph => graph.graphId)).toEqual(["snapshot-flow"]);
    expect(result.graphs[0]?.phase).toBe("ready");
    expect(result.graphs[0]?.nodes.map(node => node.nodeId)).toEqual(["work"]);
    // The inventory is read-only: it changed neither the store's contents nor
    // its file set.
    expect(snapshotFiles(root)).toEqual(before);
  });

  it("orders attempt ids by ordinal and never returns NaN for malformed ids", () => {
    expect(["n#10", "n#2", "n#1"].sort(compareAttemptIds)).toEqual(["n#1", "n#2", "n#10"]);
    expect(["odd", "n#2"].sort(compareAttemptIds)).toEqual(["n#2", "odd"]);
    expect(["zz", "aa"].sort(compareAttemptIds)).toEqual(["aa", "zz"]);
    expect(compareAttemptIds("n#1", "n#1")).toBe(0);
  });

  it("compares arbitrarily large ordinals exactly and uses the last # segment", () => {
    expect(
      ["n#9007199254740993", "n#9007199254740992", "n#10", "n#2"].sort(compareAttemptIds),
    ).toEqual(["n#2", "n#10", "n#9007199254740992", "n#9007199254740993"]);
    expect(compareAttemptIds(
      "n#999999999999999999999999999999",
      "n#999999999999999999999999999998",
    )).toBe(1);
    // Leading zeros do not change the ordinal; equal ordinals fall back to text.
    expect(compareAttemptIds("n#01", "n#1")).toBe(-1);
    expect(compareAttemptIds("n#1", "n#01")).toBe(1);
    // Node ids may contain `#`: the ordinal is the last `#digits` suffix.
    expect(["a#1#10", "a#1#2"].sort(compareAttemptIds)).toEqual(["a#1#2", "a#1#10"]);
    expect(["a#b#10", "a#b#2"].sort(compareAttemptIds)).toEqual(["a#b#2", "a#b#10"]);
    expect(["bad", "a#1"].sort(compareAttemptIds)).toEqual(["a#1", "bad"]);
    expect(compareAttemptIds("zz", "aa")).toBe(1);
  });
});
