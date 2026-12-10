/**
 * Exact-output lock for `layoutGraphTopology` across the staged module split.
 *
 * The structural tests own the geometry's contract; these fixed digests pin the
 * emitted drawing byte-for-byte for representative inputs (chain, SCC + loop
 * band + rank skip, and the defensive input boundary), so moving a stage into
 * its own module cannot perturb coordinates, ordering or path text silently.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  layoutGraphTopology,
  type TopologyInput,
} from "../../../../../../src/platform/adapters/dsh/web/ui/graph-topology.ts";

function digest(input: unknown): string {
  const layout = layoutGraphTopology(input as TopologyInput);
  return createHash("sha256").update(JSON.stringify(layout)).digest("hex");
}

describe("layoutGraphTopology emitted geometry", () => {
  it("keeps the chain drawing byte-identical", () => {
    expect(digest({
      nodes: [{ id: "a" }, { id: "b" }, { id: "c" }],
      edges: [
        { from: "a", to: "b", outcome: "ok" },
        { from: "b", to: "c", outcome: "ok" },
      ],
    })).toBe("2392ea2d898846cf84dbaf34bd30f18211cf62c4711de1e1cc046bc4b01bc916");
  });

  it("keeps the SCC, rail and loop-band drawing byte-identical", () => {
    expect(digest({
      nodes: [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }],
      edges: [
        { from: "a", to: "b", outcome: "go" },
        { from: "b", to: "c", outcome: "go" },
        { from: "c", to: "a", outcome: "again" },
        { from: "a", to: "d", outcome: "finish" },
        { from: "c", to: "d", outcome: "done?long-outcome-name" },
      ],
      loopGroups: [{ id: "loop", nodes: ["a", "b", "c"] }],
    })).toBe("59b61012427cc57a819bb22e152ca729e62cf62914e39e665666fe44714ac9ce");
  });

  it("keeps defensive input dropping byte-identical", () => {
    expect(digest({
      nodes: [{ id: "a" }, { id: "a" }, { nope: 1 }, { id: "b" }],
      edges: [
        { from: "a", to: "a", outcome: "self" },
        { from: "a", to: "ghost", outcome: "x" },
        { from: "a", to: "b", outcome: "ok" },
        { from: "a", to: "b", outcome: "ok" },
        { from: "a", to: "b", outcome: "other" },
        { from: 1, to: "b", outcome: "bad" },
      ],
    })).toBe("7e8545a59bd70811156bbff70755dbce8390bc1969c28b358a2338f79f265c03");
  });
});
