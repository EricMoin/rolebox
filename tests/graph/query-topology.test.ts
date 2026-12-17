/**
 * The prompt-free compiled topology projection of `readGraphView`.
 *
 * The benchmark observation collector projects graph shape from this read-only
 * view instead of re-deriving semantics from transcripts, so the projection
 * must match the compiled plan exactly and must never carry prompt text.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupReexecTempDirs,
  makeTmpDir,
  openReexecFixture,
  withStore,
} from "./run-reexecution-fixture.ts";
import { GraphStore } from "../../src/graph/store/graph-store.ts";
import { graphSnapshot } from "../../src/graph/query/render.ts";
import { queryGraphs, readGraphView } from "../../src/graph/query/graph-query.ts";
import { buildDeclaredOutcomeGraph } from "../../src/graph/tools/declare-graph.ts";
import type { GraphDeclarationV3 } from "../../src/graph/compiler/declaration-v3.ts";

afterEach(() => { cleanupReexecTempDirs(); });

const DECLARATION: GraphDeclarationV3 = {
  version: 3,
  name: "topology.review",
  nodes: [
    { id: "work", agent: "agent.work", prompt: "PRIVATE WORK PROMPT", outcomes: [{ id: "done" }] },
    { id: "review", agent: "agent.review", prompt: "PRIVATE REVIEW PROMPT", outcomes: [{ id: "revise" }, { id: "approve" }] },
  ],
  edges: [
    { from: "work", to: "review", outcome: "done" },
    { from: "review", to: "work", outcome: "revise" },
  ],
  loop_groups: [{
    id: "review-loop",
    nodes: ["work", "review"],
    max_traversals: 5,
    continuation_outcome: "revise",
    exit_outcome: "approve",
  }],
};

describe("graph query topology projection", () => {
  it("exposes edges, loop groups and terminal outcomes matching the compiled plan without prompts", async () => {
    const fixture = await openReexecFixture({ declaration: DECLARATION });
    try {
      const compiled = buildDeclaredOutcomeGraph({ declaration: DECLARATION }).plan;
      const view = withStore(fixture, (store) => readGraphView(store, fixture.graphId));
      expect(view.topology).toEqual({
        edges: compiled.edges.map(edge => ({ from: edge.from, to: edge.to, outcome: edge.outcome })),
        loopGroups: compiled.loopGroups.map(loop => ({
          id: loop.id,
          nodes: [...loop.nodes],
          maxTraversals: loop.maxTraversals,
          continuationOutcome: loop.continuationOutcome,
          exitOutcome: loop.exitOutcome,
        })),
        terminalOutcomes: compiled.terminalOutcomes.map(terminal => ({
          nodeId: terminal.nodeId,
          outcome: terminal.outcome,
        })),
      });
      expect(view.topology.edges).toHaveLength(2);
      expect(view.topology.edges).toEqual(expect.arrayContaining([
        { from: "work", to: "review", outcome: "done" },
        { from: "review", to: "work", outcome: "revise" },
      ]));
      expect(view.topology.loopGroups).toHaveLength(1);
      expect(view.topology.loopGroups[0]).toMatchObject({
        id: "review-loop",
        maxTraversals: 5,
        continuationOutcome: "revise",
        exitOutcome: "approve",
      });
      expect([...view.topology.loopGroups[0]!.nodes].sort()).toEqual(["review", "work"]);
      expect(view.topology.terminalOutcomes.length).toBeGreaterThan(0);
      expect(view.topology.terminalOutcomes).toEqual(expect.arrayContaining([
        { nodeId: "review", outcome: "approve" },
      ]));

      const serialized = JSON.stringify(view.topology);
      expect(serialized).not.toContain("PRIVATE");
      expect(serialized).not.toContain("prompt");
      expect(serialized).not.toContain("progress");
      expect(serialized).not.toContain("budget");

      // The inventory query returns the same read-only projection for the
      // declared and executed graph.
      const inventory = queryGraphs(fixture.storeRoot);
      expect(inventory.refused).toEqual([]);
      expect(inventory.blocked).toBeUndefined();
      const projected = inventory.graphs.find(graph => graph.graphId === fixture.graphId);
      expect(projected?.topology).toEqual(view.topology);
    } finally {
      fixture.host.close();
    }
  });


  it("projects the recorded declaration origin and omits it when the store has no origin row", async () => {
    const fixture = await openReexecFixture({ declaration: DECLARATION });
    try {
      const view = withStore(fixture, (store) => readGraphView(store, fixture.graphId));
      expect(view.origin).toEqual({ sessionId: fixture.declarer, agent: "agent.declarer" });
      const inventory = queryGraphs(fixture.storeRoot);
      const projected = inventory.graphs.find(graph => graph.graphId === fixture.graphId);
      expect(projected?.origin).toEqual(view.origin);
      // Status rendering stays prompt-free and does not add the origin field to
      // its selected snapshot.
      const snapshot = graphSnapshot(view, {});
      expect("origin" in snapshot).toBe(false);
      expect(JSON.stringify(snapshot)).not.toContain("session.declarer");
      expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
    } finally {
      fixture.host.close();
    }

    // A persisted definition without an invocation-origin row exposes no origin
    // property rather than fabricating one.
    const root = makeTmpDir("query-origin-none-");
    const store = GraphStore.openFile(root);
    try {
      const built = buildDeclaredOutcomeGraph({ declaration: DECLARATION });
      const written = store.writeDefinition({
        graphId: built.graphId,
        declarationDigest: built.declarationDigest,
        planRevision: built.plan.planRevision,
        declaration: built.declaration,
        plan: built.record,
        recordedAt: 1,
      });
      expect(written.kind).not.toBe("changed");
      const view = readGraphView(store, built.graphId);
      expect(view.graphId).toBe(built.graphId);
      expect("origin" in view).toBe(false);
      expect(view.origin).toBeUndefined();
    } finally {
      store.close();
    }
  });
  it("keeps topology stable across repeated reads", async () => {
    const fixture = await openReexecFixture({ declaration: DECLARATION });
    try {
      const before = withStore(fixture, (store) => readGraphView(store, fixture.graphId).topology);
      // Reading the view again produces the same prompt-free projection.
      const after = withStore(fixture, (store) => readGraphView(store, fixture.graphId).topology);
      expect(after).toEqual(before);
      expect(JSON.stringify(after)).not.toContain("PRIVATE");
    } finally {
      fixture.host.close();
    }
  });
});
