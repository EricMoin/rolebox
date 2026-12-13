import { describe, expect, it } from "vitest";
import {
  isCyclicComponent,
  stronglyConnectedComponents,
} from "../../src/graph/cycle-detection.ts";

function cyclicComponents(edges: readonly { from: string; to: string }[]): string[][] {
  const result = stronglyConnectedComponents(edges);
  const cyclic: string[][] = [];
  for (const component of result.components.values()) {
    if (isCyclicComponent(component, result.selfLoop)) {
      cyclic.push([...component].sort());
    }
  }
  return cyclic.sort((a, b) => (a.join(",") < b.join(",") ? -1 : 1));
}

describe("stronglyConnectedComponents (iterative Tarjan)", () => {
  it("finds disjoint cycles and self-loops with the recursive pop order", () => {
    const result = stronglyConnectedComponents([
      { from: "a", to: "b" },
      { from: "b", to: "a" },
      { from: "c", to: "d" },
      { from: "d", to: "e" },
      { from: "e", to: "d" },
      { from: "f", to: "f" },
    ]);
    expect([...result.components.values()]).toEqual([
      ["b", "a"],
      ["e", "d"],
      ["c"],
      ["f"],
    ]);
    expect([...result.selfLoop]).toEqual(["f"]);
    expect(isCyclicComponent(["b", "a"], result.selfLoop)).toBe(true);
    expect(isCyclicComponent(["c"], result.selfLoop)).toBe(false);
    expect(isCyclicComponent(["f"], result.selfLoop)).toBe(true);
    expect(cyclicComponents([
      { from: "a", to: "b" },
      { from: "b", to: "a" },
      { from: "c", to: "d" },
      { from: "d", to: "e" },
      { from: "e", to: "d" },
      { from: "f", to: "f" },
    ])).toEqual([["a", "b"], ["d", "e"], ["f"]]);
  });

  it("ignores unreadable edges and tolerates an empty edge list", () => {
    expect(stronglyConnectedComponents([]).components.size).toBe(0);
    const result = stronglyConnectedComponents([
      null,
      { from: "", to: "a" },
      { from: "a", to: "b" },
      {
        from: "a",
        get to(): string {
          throw new Error("hostile");
        },
      },
    ]);
    expect([...result.components.values()]).toEqual([["b"], ["a"]]);
    expect(result.selfLoop.size).toBe(0);
  });

  it("handles a very deep chain without overflowing the call stack", () => {
    const count = 25_000;
    const edges = Array.from({ length: count - 1 }, (_, index) => ({
      from: `n${index}`,
      to: `n${index + 1}`,
    }));
    const result = stronglyConnectedComponents(edges);
    expect(result.components.size).toBe(count);
    let cyclic = 0;
    for (const component of result.components.values()) {
      if (isCyclicComponent(component, result.selfLoop)) cyclic += 1;
    }
    expect(cyclic).toBe(0);
  });

  it("handles a very deep cycle without overflowing the call stack", () => {
    const count = 20_000;
    const edges = Array.from({ length: count }, (_, index) => ({
      from: `n${index}`,
      to: `n${(index + 1) % count}`,
    }));
    const result = stronglyConnectedComponents(edges);
    expect(result.components.size).toBe(1);
    const [component] = [...result.components.values()];
    expect(component).toHaveLength(count);
    expect(isCyclicComponent(component ?? [], result.selfLoop)).toBe(true);
  });
});

/**
 * The recursive Tarjan form kept as an oracle: the iterative rewrite must
 * preserve component discovery order, pop order and self-loop membership.
 */
function referenceComponents(edges: ReadonlyArray<{ from: string; to: string }>): {
  components: Map<number, string[]>;
  selfLoop: Set<string>;
} {
  const nodeSet = new Set<string>();
  const readable = edges.filter((edge) => {
    if (typeof edge?.from !== "string" || edge.from.length === 0) return false;
    if (typeof edge?.to !== "string" || edge.to.length === 0) return false;
    return true;
  });
  for (const edge of readable) {
    nodeSet.add(edge.from);
    nodeSet.add(edge.to);
  }
  const nodes = [...nodeSet];
  const adj = new Map<string, string[]>(nodes.map((node) => [node, []]));
  const selfLoop = new Set<string>();
  for (const edge of readable) {
    if (edge.from === edge.to) selfLoop.add(edge.from);
    adj.get(edge.from)?.push(edge.to);
  }
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components = new Map<number, string[]>();
  let index = 0;
  let componentId = 0;
  const connect = (node: string): void => {
    indices.set(node, index);
    lowlink.set(node, index);
    index += 1;
    stack.push(node);
    onStack.add(node);
    for (const neighbor of adj.get(node) ?? []) {
      const neighborIndex = indices.get(neighbor);
      if (neighborIndex === undefined) {
        connect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node) ?? 0, lowlink.get(neighbor) ?? 0));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node) ?? 0, neighborIndex));
      }
    }
    if (lowlink.get(node) === indices.get(node)) {
      const component: string[] = [];
      let popped = stack.pop();
      while (popped !== undefined) {
        onStack.delete(popped);
        component.push(popped);
        if (popped === node) break;
        popped = stack.pop();
      }
      components.set(componentId, component);
      componentId += 1;
    }
  };
  for (const node of nodes) {
    if (!indices.has(node)) connect(node);
  }
  return { components, selfLoop };
}

describe("stronglyConnectedComponents iterative/recursive equivalence", () => {
  it("matches the recursive oracle on deterministic pseudorandom graphs", () => {
    let seed = 0x12345678;
    const next = (): number => {
      seed = (Math.imul(seed ^ (seed >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
      return seed;
    };
    for (let trial = 0; trial < 120; trial += 1) {
      const count = 1 + (next() % 9);
      const ids = Array.from({ length: count }, (_, index) => `n${index}`);
      const edgeCount = next() % (count * 3 + 1);
      const edges = Array.from({ length: edgeCount }, () => ({
        from: ids[next() % count]!,
        to: ids[next() % count]!,
      }));
      const actual = stronglyConnectedComponents(edges);
      const expected = referenceComponents(edges);
      expect([...actual.components]).toEqual([...expected.components]);
      expect([...actual.selfLoop]).toEqual([...expected.selfLoop]);
    }
  });
});
