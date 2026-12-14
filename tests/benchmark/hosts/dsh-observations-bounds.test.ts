import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBenchmarkObservations } from "../../../src/benchmark/observations.ts";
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
      status: "pending" as const,
    })),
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

  it("treats a blocked graph ledger as empty graph evidence rather than throwing", async () => {
    graphState.inventory = { graphs: [], refused: [], blocked: "graph store unavailable" };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    expect(observed.graphs).toEqual([]);
    expect(parseBenchmarkObservations(observed)).toBeDefined();
  });
});
