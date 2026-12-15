import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBenchmarkObservations, type BenchmarkObservationsV2 } from "../../../src/benchmark/observations.ts";
import type { DshHostContext } from "../../../src/benchmark/hosts/dsh-runtime.ts";
import type { LoopState } from "../../../src/loop/types.ts";
import type { TeamRuntimeObservation } from "../../../src/team/runtime-observe.ts";

const graphState = vi.hoisted(() => ({
  inventory: { graphs: [] as unknown[], refused: [] as unknown[], blocked: undefined as string | undefined },
}));

vi.mock("../../../src/graph/query/graph-query.ts", () => ({
  queryGraphs: () => graphState.inventory,
}));

import { collectBenchmarkObservations, type ObservationAccessors } from "../../../src/benchmark/hosts/dsh-observations.ts";

const roots: string[] = [];
afterEach(async () => {
  graphState.inventory = { graphs: [], refused: [], blocked: undefined };
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-observations-bounds-"));
  roots.push(root);
  return root;
}

function context(sessionIds: string[] = []): DshHostContext {
  return { sessions: { list: () => sessionIds.map(id => ({ id })) } } as unknown as DshHostContext;
}

function input(overrides: Partial<Parameters<typeof collectBenchmarkObservations>[0]> = {}) {
  return {
    context: context(),
    primarySessionId: "benchmark-primary",
    primaryRoleId: "coordinator",
    workspace: "/tmp/unused",
    turns: { count: 2, completed: 2 },
    tools: { total: 3, errors: 0, byName: new Map([["read", 2]]) as Map<string, number> },
    skills: new Set<string>(),
    references: new Set<string>(),
    ...overrides,
  };
}

function loop(overrides: Partial<LoopState> = {}): LoopState {
  return {
    phase: "complete", agent: "coordinator", basePrompt: "private loop prompt",
    mode: "fresh", total: 2, current: 2, startedAt: 1, updatedAt: 1, roundStartedAt: 1,
    originSessionId: "benchmark-primary", cancelRequested: false, schemaVersion: 1,
    rounds: [] as LoopState["rounds"],
    ...overrides,
  };
}

function team(overrides: Partial<TeamRuntimeObservation> = {}): TeamRuntimeObservation {
  return {
    id: "team-a", status: "active", turns: 1, maxTurns: 10,
    members: [
      { id: "m1", roleId: "coordinator", managed: false, session: true, delivery: false, error: false },
      { id: "m2", roleId: "reviewer", managed: true, session: true, delivery: false, error: false },
    ],
    events: 1, peerMessages: 0, pendingWake: 0, inFlightDeliveries: 0,
    tasks: { offered: 0, claimed: 0, completed: 0 },
    ...overrides,
  };
}

function graph(index: number, nodeCount: number) {
  return {
    graphId: `graph-${String(index).padStart(2, "0")}`,
    phase: "complete" as const,
    current: { attempts: [] as unknown[], loops: [] as unknown[] },
    nodes: Array.from({ length: nodeCount }, (_, node) => ({
      nodeId: `node-${String(node).padStart(2, "0")}`,
      agent: "fixture-worker",
      status: "pending" as const,
    })),
    topology: { edges: [] as unknown[], loopGroups: [] as unknown[], terminalOutcomes: [] as unknown[] },
  };
}

function v2Graphs(observed: Parameters<typeof parseBenchmarkObservations>[0]): BenchmarkObservationsV2["graphs"] {
  const parsed = observed as BenchmarkObservationsV2;
  if (parsed.version !== 2) throw new Error("expected version 2 observations");
  return parsed.graphs;
}

function topologyGraph(overrides: Record<string, unknown> = {}) {
  return {
    graphId: "graph-topology",
    phase: "stopped" as const,
    current: {
      attempts: [{}, {}],
      loops: [{ id: "loop-a", traversals: 2 }, { id: "loop-b", traversals: 7 }],
      stop: { reason: "progress-stalled" },
    },
    nodes: [
      { nodeId: "work", agent: "worker-role", status: "settled" as const, outcomeId: "done", prompt: "private node prompt" },
      { nodeId: "review", agent: "reviewer-role", status: "pending" as const, prompt: "private review prompt" },
    ],
    topology: {
      edges: [{ from: "work", to: "review", outcome: "done", prompt: "private edge text" }],
      loopGroups: [{
        id: "loop-a",
        nodes: ["work", "review"],
        maxTraversals: 3,
        continuationOutcome: "revise",
        exitOutcome: "approve",
        progress: "private progress policy",
      }],
      terminalOutcomes: [{ nodeId: "review", outcome: "approve" }],
    },
    ...overrides,
  };
}

describe("benchmark observation bounds", () => {
  it("keeps the first 32 id-sorted graphs and 64 declaration-order nodes per graph", async () => {
    graphState.inventory = {
      graphs: Array.from({ length: 40 }, (_, index) => graph(index, 70)).reverse(),
      refused: [],
      blocked: undefined,
    };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    expect(observed.graphs).toHaveLength(32);
    expect(observed.graphs.map(entry => entry.id)).toEqual(
      Array.from({ length: 32 }, (_, index) => `graph-${String(index).padStart(2, "0")}`),
    );
    expect(observed.graphs[0]!.nodes).toHaveLength(64);
    expect(observed.graphs[0]!.nodes.map(node => node.id)).toEqual(
      Array.from({ length: 64 }, (_, index) => `node-${String(index).padStart(2, "0")}`),
    );
    // The node evidence and the subagent node count use the same bounded list.
    expect(observed.subagents.graphNodes).toBe(32 * 64);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("keeps the 32 earliest loops and ignores query-time ordering", async () => {
    const states = Array.from({ length: 40 }, (_, index) => loop({
      total: index, current: index, startedAt: index + 1, updatedAt: index + 1,
      originSessionId: `session-${String(index).padStart(2, "0")}`,
    }));
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      accessors: { getLoopStates: () => [...states].reverse() },
    }));
    expect(observed.loops).toHaveLength(32);
    expect(observed.loops.map(entry => entry.total)).toEqual(Array.from({ length: 32 }, (_, index) => index));
    expect(observed.loops.every(entry => entry.failed === false)).toBe(true);
    expect(JSON.stringify(observed)).not.toContain("private loop prompt");
  });

  it("counts graph-worker and team-peer sessions observed by the trial even after they are disposed", async () => {
    let functionSessionIds: string[] = [];
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      context: context(["benchmark-primary", "peer-session"]),
      observedSessionIds: ["peer-session", "graph-worker-1", "graph-worker-2", "graph-worker-2"],
      accessors: {
        getFunctionObservations: sessionIds => {
          functionSessionIds = [...sessionIds];
          return { primary: { active: [], states: {} }, sessionsWithActive: 0 };
        },
      },
    }));
    expect(observed.subagents.sessions).toBe(3);
    expect(functionSessionIds).toEqual(["benchmark-primary", "peer-session", "graph-worker-1", "graph-worker-2"]);
    expect(observed.turns).toEqual({ count: 2, completed: 2 });
  });

  it("bounds the function-session working set without dropping the subagent count", async () => {
    let functionSessionIds: string[] = [];
    const observedSessions = Array.from({ length: 600 }, (_, index) => `graph-worker-${index}`);
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      observedSessionIds: observedSessions,
      accessors: {
        getFunctionObservations: sessionIds => {
          functionSessionIds = [...sessionIds];
          return { primary: { active: [], states: {} }, sessionsWithActive: 0 };
        },
      },
    }));
    expect(functionSessionIds).toHaveLength(512);
    expect(observed.subagents.sessions).toBe(600);
  });

  it("sanitizes prototype-named function states into observable keys", async () => {
    const states = Object.fromEntries([
      ["__proto__", { phase: "active" as const, turn: 1, evidence: ["E"], tools: ["read"] }],
      ["constructor", { phase: "gated" as const, turn: 2, evidence: [], tools: [] }],
    ]);
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      accessors: {
        getFunctionObservations: () => ({
          primary: { active: ["__proto__", "constructor"], states },
          sessionsWithActive: 1,
        }),
      },
    }));
    expect(observed.functions.active).toEqual(["key___proto__", "key_constructor"]);
    expect(Object.keys(observed.functions.states).sort()).toEqual(["key___proto__", "key_constructor"]);
    expect(observed.functions.states.key___proto__).toMatchObject({ phase: "active", evidence: ["E"] });
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("degrades a schema-invalid variable section into a valid, bounded tree", async () => {
    const logs: string[] = [];
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      log: message => logs.push(message),
      accessors: {
        // Negative counters can only come from a broken accessor; the collector
        // must not let that reject the whole worker result.
        getTeamSnapshots: () => [team({ events: -1 })],
        getFunctionObservations: () => ({
          primary: { active: ["checkpoint"], states: { checkpoint: { phase: "active", turn: 1, evidence: [], tools: [] } } },
          sessionsWithActive: 1,
        }),
        getLoopStates: () => [loop()],
      },
    }));
    expect(logs.join(" ")).toContain("outside its schema bounds");
    expect(observed.version).toBe(2);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
    expect(observed.team).toEqual({
      reported: false, teams: 0, members: 0, peerSessions: 0, events: 0,
      peerMessages: 0, turns: 0, deliveries: 0, errors: 0,
    });
    expect(observed.graphs).toEqual([]);
    expect(observed.loops).toEqual([]);
    expect(observed.functions).toEqual({ active: [], sessions: 0, states: {} });
    expect(observed.hooks).toEqual({});
    expect(observed.subagents).toEqual({ sessions: 0, graphNodes: 0, teamMembers: 0 });
    // The sections that were already valid survive the degradation.
    expect(observed.tools.total).toBe(3);
    expect(observed.turns).toEqual({ count: 2, completed: 2 });
  });

  it("maps version 2 graph topology with node agents, edges, loop groups, terminal outcomes and stop reason", async () => {
    graphState.inventory = {
      graphs: [topologyGraph()],
      refused: [],
      blocked: undefined,
    };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    expect(observed.version).toBe(2);
    const graphs = v2Graphs(observed);
    expect(graphs).toEqual([{
      id: "graph-topology",
      phase: "stopped",
      attempts: 2,
      loops: 2,
      nodes: [
        { id: "work", agent: "worker-role", status: "settled", outcome: "done" },
        { id: "review", agent: "reviewer-role", status: "pending" },
      ],
      edges: [{ from: "work", to: "review", outcome: "done" }],
      loopGroups: [{
        id: "loop-a",
        nodes: ["work", "review"],
        maxTraversals: 3,
        continuationOutcome: "revise",
        exitOutcome: "approve",
        traversals: 2,
      }],
      terminalOutcomes: [{ node: "review", outcome: "approve" }],
      stopReason: "progress-stalled",
    }]);
    const serialized = JSON.stringify(observed);
    for (const secretText of ["private node prompt", "private review prompt", "private edge text", "private progress policy"]) {
      expect(serialized).not.toContain(secretText);
    }
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("defaults loop traversals to zero and omits unknown stop reasons", async () => {
    graphState.inventory = {
      graphs: [
        topologyGraph({
          current: { attempts: [], loops: [{ id: "loop-a", traversals: -1 }], stop: { reason: "future-reason" } },
          topology: {
            edges: [],
            loopGroups: [{
              id: "loop-a", nodes: ["work"], maxTraversals: 2, continuationOutcome: "revise", exitOutcome: "approve",
            }],
            terminalOutcomes: [],
          },
        }),
        topologyGraph({
          graphId: "graph-no-loop-state",
          current: { attempts: [], loops: [], stop: { reason: "unreachable-pending-node" } },
          topology: {
            edges: [],
            loopGroups: [{
              id: "missing-loop", nodes: ["work"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e",
            }],
            terminalOutcomes: [],
          },
        }),
      ],
      refused: [],
      blocked: undefined,
    };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    const graphs = v2Graphs(observed);
    expect(graphs).toHaveLength(2);
    const first = graphs.find(entry => entry.id === "graph-topology")!;
    expect(first).not.toHaveProperty("stopReason");
    expect(first.loopGroups[0]!.traversals).toBe(0);
    const second = graphs.find(entry => entry.id === "graph-no-loop-state")!;
    expect(second.loopGroups[0]!.traversals).toBe(0);
    expect(second.stopReason).toBe("unreachable-pending-node");
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("sanitizes control characters and bounds long topology labels", async () => {
    const dirty = `\u0000bad\n${"x".repeat(260)}`;
    graphState.inventory = {
      graphs: [topologyGraph({
        nodes: [{ nodeId: "work", agent: dirty, status: "settled" }],
        topology: {
          edges: [{ from: dirty, to: dirty, outcome: dirty }],
          loopGroups: [{
            id: dirty, nodes: [dirty], maxTraversals: 1, continuationOutcome: dirty, exitOutcome: dirty,
          }],
          terminalOutcomes: [{ nodeId: dirty, outcome: dirty }],
        },
      })],
      refused: [],
      blocked: undefined,
    };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    const graph = v2Graphs(observed)[0]!;
    expect(graph.nodes[0]!.agent.length).toBeLessThanOrEqual(200);
    expect(graph.nodes[0]!.agent).not.toMatch(/[\u0000\n]/);
    expect(graph.edges[0]!.from).toBe(graph.nodes[0]!.agent);
    expect(graph.edges[0]!.to).not.toMatch(/[\u0000\n]/);
    expect(graph.loopGroups[0]!.id.length).toBeLessThanOrEqual(200);
    expect(graph.loopGroups[0]!.nodes[0]!.length).toBeLessThanOrEqual(200);
    expect(graph.terminalOutcomes[0]!.outcome.length).toBeLessThanOrEqual(200);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("slices oversized topology arrays to the documented caps", async () => {
    graphState.inventory = {
      graphs: [topologyGraph({
        nodes: Array.from({ length: 70 }, (_, index) => ({
          nodeId: `n${index}`, agent: "worker", status: "pending",
        })),
        topology: {
          edges: Array.from({ length: 140 }, (_, index) => ({ from: `n${index}`, to: "b", outcome: "done" })),
          loopGroups: Array.from({ length: 20 }, (_, index) => ({
            id: `l${index}`,
            nodes: Array.from({ length: 70 }, (_, node) => `n${node}`),
            maxTraversals: index,
            continuationOutcome: "revise",
            exitOutcome: "approve",
          })),
          terminalOutcomes: Array.from({ length: 70 }, (_, index) => ({ nodeId: `n${index}`, outcome: "done" })),
        },
      })],
      refused: [],
      blocked: undefined,
    };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    const graph = v2Graphs(observed)[0]!;
    expect(graph.nodes).toHaveLength(64);
    expect(graph.edges).toHaveLength(128);
    expect(graph.loopGroups).toHaveLength(16);
    expect(graph.loopGroups[0]!.nodes).toHaveLength(64);
    expect(graph.terminalOutcomes).toHaveLength(64);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("degrades the graph section fail-soft when topology access fails", async () => {
    const logs: string[] = [];
    graphState.inventory = {
      graphs: [{
        graphId: "broken-topology",
        phase: "complete",
        current: { attempts: [], loops: [] },
        nodes: [{ nodeId: "work", agent: "worker", status: "settled" }],
      }],
      refused: [],
      blocked: undefined,
    };
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      log: message => logs.push(message),
      accessors: { getLoopStates: () => [loop()] },
    }));
    expect(logs.join(" ")).toContain("graph observation failed");
    expect(observed.graphs).toEqual([]);
    expect(observed.loops).toHaveLength(1);
    expect(observed.version).toBe(2);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });

  it("treats a blocked graph ledger as empty graph evidence rather than throwing", async () => {
    graphState.inventory = { graphs: [], refused: [], blocked: "graph store unavailable" };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    expect(observed.graphs).toEqual([]);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });
});
