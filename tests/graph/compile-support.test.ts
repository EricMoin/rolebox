import { describe, expect, it } from "vitest";
import {
  compileGraph,
  unsatisfiableJoinsOf,
} from "../../src/graph/compiler/compile.ts";
import {
  edgeAdjacencyOf,
  upstreamIn,
  upstreamOf,
} from "../../src/graph/compiler/compile-support.ts";
import type { CompiledEdge, CompiledNode, JoinTopology } from "../../src/graph/compiler/plan.ts";
import {
  entryNodesOf,
  feederSourcesOf,
  joinSatisfiedBy,
} from "../../src/graph/outcome/join-state.ts";

function node(
  id: string,
  join?: NonNullable<CompiledNode["join"]>,
): CompiledNode {
  return {
    id,
    agent: "agent." + id,
    prompt: id,
    outcomes: [{ id: "out", acceptance: [] }],
    ...(join === undefined ? {} : { join }),
  };
}

function topology(
  ids: readonly string[],
  edges: ReadonlyArray<readonly [string, string, string?]>,
  joinOf: (id: string) => NonNullable<CompiledNode["join"]> | undefined = () => undefined,
  loopGroups: JoinTopology["loopGroups"] = [],
): JoinTopology {
  return {
    nodes: ids.map((id) => node(id, joinOf(id))),
    edges: edges.map(([from, to, outcome]) => ({
      from,
      to,
      outcome: outcome ?? "out",
    })),
    loopGroups,
  };
}

/**
 * The original full-rescan algorithm kept as an oracle for equivalence.
 * It is intentionally slow and only used on tiny fixtures.
 */
function referenceUnsatisfiableJoinsOf(body: JoinTopology): { code: string; message: string; path: string }[] {
  const entries = entryNodesOf(body);
  const entryIds = new Set(entries.map((entry) => entry.id));
  const dispatchableBefore = (targetId: string): Set<string> => {
    const runnable = new Set<string>();
    for (const entry of entries) {
      if (entry.id === targetId || runnable.has(entry.id)) continue;
      runnable.add(entry.id);
    }
    for (let round = 0; round <= body.nodes.length; round += 1) {
      let grew = false;
      for (const candidate of body.nodes) {
        if (candidate.id === targetId || runnable.has(candidate.id)) continue;
        const reachedBy = body.edges.some(
          (edge) => edge.to === candidate.id && edge.from !== targetId && runnable.has(edge.from),
        );
        if (!reachedBy) continue;
        if (!joinSatisfiedBy(candidate, runnable, feederSourcesOf(body, candidate.id))) continue;
        runnable.add(candidate.id);
        grew = true;
      }
      if (!grew) break;
    }
    return runnable;
  };
  const issues: { code: string; message: string; path: string }[] = [];
  for (const candidate of body.nodes) {
    if (entryIds.has(candidate.id)) continue;
    const feeders = feederSourcesOf(body, candidate.id);
    if (feeders.length === 0) continue;
    const runnable = dispatchableBefore(candidate.id);
    if (joinSatisfiedBy(candidate, runnable, feeders)) continue;
    for (const feeder of feeders) {
      if (runnable.has(feeder)) continue;
      issues.push({
        code: "unsatisfiable-join",
        message:
          `node ${JSON.stringify(candidate.id)} waits for the accepted result of ` +
          `${JSON.stringify(feeder)}, but no declared edge reaches that node on a path from ` +
          `the entry node(s) [${entries.map((entry) => entry.id).join(", ")}] once ` +
          `${JSON.stringify(candidate.id)} itself is excluded — the feeder can only run AFTER ` +
          `this node, so its arrival can never come and the join can never be satisfied; ` +
          `a loop continuation edge (the group's back-edge) is not a feeder, and a ` +
          `consumer's join must be satisfied by nodes the graph can dispatch first`,
        path: `nodes.${candidate.id}.inputs`,
      });
    }
  }
  return issues;
}

describe("compile-support topology precomputation", () => {
  it("answers upstreamOf identically over shared adjacency", () => {
    const edges: CompiledEdge[] = [
      { from: "a", to: "b", outcome: "go" },
      { from: "b", to: "c", outcome: "go" },
      { from: "a", to: "c", outcome: "skip" },
      { from: "c", to: "d", outcome: "go" },
      { from: "d", to: "b", outcome: "back" },
    ];
    const adjacency = edgeAdjacencyOf(edges);
    expect([...upstreamIn(adjacency, "d")].sort()).toEqual(["a", "b", "c", "d"]);
    expect([...upstreamIn(adjacency, "b")].sort()).toEqual(["a", "b", "c", "d"]);
    expect([...upstreamIn(adjacency, "a")]).toEqual([]);
    for (const id of ["a", "b", "c", "d", "missing"]) {
      expect([...upstreamIn(adjacency, id)]).toEqual([...upstreamOf(edges, id)]);
    }
    expect(adjacency.incoming.get("c")).toEqual(["b", "a"]);
    expect(adjacency.outgoing.get("a")).toEqual(["b", "c"]);
  });

  it("matches the original full-rescan oracle across varied join topologies", () => {
    const fixtures: JoinTopology[] = [
      topology(["entry", "a", "b", "join"], [
        ["entry", "a"],
        ["entry", "b"],
        ["a", "join"],
        ["b", "join"],
      ], (id) => (id === "join" ? { strategy: "all" } : undefined)),
      topology(["p", "x", "y"], [
        ["p", "x"],
        ["x", "y"],
        ["y", "x"],
      ], (id) => (id === "x" ? { strategy: "all" } : undefined)),
      topology(["entry", "left", "right", "join", "tail"], [
        ["entry", "left"],
        ["entry", "right"],
        ["left", "join"],
        ["right", "join"],
        ["join", "tail"],
      ], (id) => (id === "join" ? { strategy: "quorum", quorum: 2 } : undefined)),
      topology(["entry", "a", "b", "leaf"], [
        ["entry", "a"],
        ["leaf", "b"],
        ["a", "leaf"],
      ], (id) => (id === "b" ? { strategy: "any" } : { strategy: "all" })),
      // Loop continuation edge is not a feeder; the remaining in-edge is.
      topology(["core", "review", "repair"], [
        ["core", "review"],
        ["review", "repair"],
        ["repair", "review"],
      ], (id) => (id === "review" ? { strategy: "all" } : undefined), [{
        id: "rounds",
        nodes: ["repair", "review"],
        maxTraversals: 3,
        continuationOutcome: "out",
        exitOutcome: "done",
      }]),
      // Self-feed and duplicate edges.
      topology(["a", "b", "c"], [
        ["b", "b"],
        ["b", "c"],
        ["b", "c"],
        ["c", "b"],
      ], () => ({ strategy: "all" })),
      // Multiple failing nodes and multiple missing feeders pin issue order.
      topology(["e", "a", "b", "c", "d"], [
        ["e", "a"],
        ["d", "a"],
        ["d", "b"],
        ["a", "d"],
        ["b", "d"],
      ], () => ({ strategy: "all" })),
    ];
    for (const fixture of fixtures) {
      expect(unsatisfiableJoinsOf(fixture)).toEqual(referenceUnsatisfiableJoinsOf(fixture));
    }
  });

  it("preserves deterministic issue ordering on multi-failure bodies", () => {
    const body = topology(
      ["entry", "a", "b", "c", "d"],
      [
        ["entry", "a"],
        ["d", "b"],
        ["d", "a"],
        ["b", "d"],
        ["a", "d"],
      ],
      () => ({ strategy: "all" }),
    );
    const issues = unsatisfiableJoinsOf(body);
    expect(issues.map((entry) => entry.path)).toEqual([
      "nodes.a.inputs",
      "nodes.b.inputs",
      "nodes.d.inputs",
      "nodes.d.inputs",
    ]);
    expect(issues[0]?.message).toContain('"a" waits for the accepted result of "d"');
    expect(issues[1]?.message).toContain('"b" waits for the accepted result of "d"');
    expect(issues[2]?.message).toContain('"d" waits for the accepted result of "b"');
    expect(issues[3]?.message).toContain('"d" waits for the accepted result of "a"');
    expect(issues).toEqual(referenceUnsatisfiableJoinsOf(body));
  });

  it("keeps deterministic pseudorandom topologies equivalent to the oracle", () => {
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed ^ (seed >>> 16), 0x45d9f3b) + 0x9e3779b9) >>> 0;
      return seed;
    };
    const joinStrategies: ReadonlyArray<NonNullable<CompiledNode["join"]>> = [
      { strategy: "all" },
      { strategy: "any" },
      { strategy: "quorum", quorum: 2 },
    ];
    for (let trial = 0; trial < 80; trial += 1) {
      const count = 3 + (next() % 6);
      const ids = Array.from({ length: count }, (_, index) => `n${index}`);
      const edgeCount = 1 + (next() % (count * 2));
      const edges: Array<readonly [string, string]> = [];
      for (let index = 0; index < edgeCount; index += 1) {
        edges.push([ids[next() % count]!, ids[next() % count]!]);
      }
      const joins = ids.map(() => joinStrategies[next() % joinStrategies.length]!);
      const body: JoinTopology = {
        nodes: ids.map((id, index) => node(id, joins[index])),
        edges: edges.map(([from, to]) => ({ from, to, outcome: "out" })),
        loopGroups: trial % 5 === 0
          ? [{
            id: "group",
            nodes: ids.slice(0, Math.max(1, Math.floor(count / 2))).sort(),
            maxTraversals: 2,
            continuationOutcome: "out",
            exitOutcome: "done",
          }]
          : [],
      };
      expect(unsatisfiableJoinsOf(body)).toEqual(referenceUnsatisfiableJoinsOf(body));
    }
  });

  it("stays linear-enough to evaluate a long declaration graph's joins and inputs", () => {
    const count = 400;
    const ids = Array.from({ length: count }, (_, index) => `n${String(index).padStart(4, "0")}`);
    const body = topology(
      ids,
      ids.slice(1).map((id, index) => [ids[index]!, id] as const),
      () => ({ strategy: "all" }),
    );
    expect(unsatisfiableJoinsOf(body)).toEqual([]);

    const declaration = {
      version: 3,
      name: "deep.inputs",
      nodes: ids.map((id, index) => ({
        id,
        agent: "agent." + id,
        prompt: id,
        outcomes: [{ id: "out" }],
        ...(index === 0
          ? {}
          : { inputs: [{ from: ids[index - 1]!, outcome: "out" }] }),
      })),
      edges: ids.slice(1).map((id, index) => ({
        from: ids[index]!,
        to: id,
        outcome: "out",
      })),
    };
    const compiled = compileGraph(declaration);
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) throw new Error("the deep chain declaration was refused");
    expect(compiled.plan.nodes).toHaveLength(count);
    expect(compiled.plan.nodes[count - 1]?.inputs).toEqual([
      { from: ids[count - 2], outcome: "out" },
    ]);
  });
});
