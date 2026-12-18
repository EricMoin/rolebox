import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBenchmarkObservations } from "../../../src/benchmark/observations.ts";
import { buildTraceEvidence, type DshTraceAssetEvent, type DshTraceInputFileEvent } from "../../../src/benchmark/hosts/dsh-trace.ts";
import type { DshHostContext } from "../../../src/benchmark/hosts/dsh-runtime.ts";
import type { TeamRuntimeObservation } from "../../../src/team/runtime-observe.ts";

const graphState = vi.hoisted(() => ({
  inventory: { graphs: [] as unknown[], refused: [] as unknown[], blocked: undefined as string | undefined },
  throwOnQuery: false,
}));

vi.mock("../../../src/graph/query/graph-query.ts", () => ({
  queryGraphs: () => {
    if (graphState.throwOnQuery) throw new Error("graph inventory unavailable");
    return graphState.inventory;
  },
}));

import { collectBenchmarkObservations, type ObservationAccessors } from "../../../src/benchmark/hosts/dsh-observations.ts";

const roots: string[] = [];
afterEach(async () => {
  graphState.inventory = { graphs: [], refused: [], blocked: undefined };
  graphState.throwOnQuery = false;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-observations-trace-"));
  roots.push(root);
  return root;
}

function context(sessionIds: string[] = []): DshHostContext {
  return { sessions: { list: () => sessionIds.map(id => ({ id })) } } as unknown as DshHostContext;
}

function input(overrides: Partial<Parameters<typeof collectBenchmarkObservations>[0]> = {}) {
  return {
    context: context(),
    primarySessionId: "primary",
    primaryRoleId: "fixture",
    workspace: "/tmp/unused",
    turns: { count: 1, completed: 1 },
    tools: { total: 1, errors: 0, byName: new Map([["read", 1]]) as Map<string, number> },
    skills: new Set<string>(),
    references: new Set<string>(),
    ...overrides,
  };
}

function traceSession(session: string, overrides: Record<string, unknown> = {}) {
  return {
    session,
    firstSeenSeq: 1,
    subagentStart: false,
    headerSubagent: false,
    tools: { total: 0, errors: 0, byName: [] },
    ...overrides,
  };
}

function rawEvent(overrides: Partial<DshTraceInputFileEvent> = {}): DshTraceInputFileEvent {
  return {
    seq: 1,
    at: 1,
    session: "primary",
    tool: "read",
    op: "read",
    workspace: true,
    path: "src/impl.ts",
    version: `v1:${"a".repeat(16)}`,
    exists: true,
    result: "ok",
    ...overrides,
  };
}

function graphView(overrides: Record<string, unknown> = {}) {
  const view: Record<string, unknown> = {
    graphId: "outer",
    phase: "complete",
    current: { attempts: [] as unknown[], loops: [] as unknown[] },
    nodes: [{ nodeId: "work", agent: "fixture--worker", status: "settled" }],
    topology: { edges: [] as unknown[], loopGroups: [] as unknown[], terminalOutcomes: [] as unknown[] },
    ...overrides,
  };
  // The collector reads bindings from every run; mirror the current run when
  // the case did not describe a richer run list.
  if (view.runs === undefined) view.runs = [view.current];
  return view;
}

function team(overrides: Partial<TeamRuntimeObservation> = {}): TeamRuntimeObservation {
  return {
    id: "team-a", status: "active", turns: 1, maxTurns: 10,
    members: [
      { id: "m1", roleId: "fixture", managed: false, session: true, delivery: false, error: false },
      { id: "m2", roleId: "reviewer", managed: true, session: true, delivery: false, error: false },
    ],
    events: 1, peerMessages: 0, pendingWake: 0, inFlightDeliveries: 0,
    tasks: { offered: 0, claimed: 0, completed: 0 },
    ...overrides,
  };
}

describe("benchmark observation version 3 trace projection", () => {
  it("projects session lineage, attribution precedence, graph bindings, origins and per-agent file counters", async () => {
    graphState.inventory = {
      graphs: [
        graphView({
          graphId: "outer",
          origin: { sessionId: "primary", agent: "fixture" },
          nodes: [
            { nodeId: "work", agent: "fixture--worker", status: "settled" },
            { nodeId: "review", agent: "fixture--reviewer", status: "settled" },
          ],
          current: {
            attempts: [
              { attemptId: "work#1", nodeId: "work", execution: { state: "created", execution: { executionId: "worker" } } },
              { attemptId: "review#1", nodeId: "review", execution: { state: "created", execution: { executionId: "reviewer" } } },
              { attemptId: "pending#1", nodeId: "work", execution: { state: "pending" } },
            ],
            loops: [],
          },
        }),
        graphView({
          graphId: "inner",
          origin: { sessionId: "worker", agent: "fixture--worker" },
          nodes: [{ nodeId: "deep", agent: "fixture--worker--deep", status: "settled" }],
          current: {
            attempts: [{ attemptId: "deep#1", nodeId: "deep", execution: { state: "created", execution: { executionId: "nested-child" } } }],
            loops: [],
          },
        }),
        graphView({
          graphId: "uncataloged",
          origin: { sessionId: "primary" },
          nodes: [{ nodeId: "work", agent: "foreign--role", status: "settled" }],
          current: {
            attempts: [{ attemptId: "work#1", nodeId: "work", execution: { state: "created", execution: { executionId: "foreign-session" } } }],
            loops: [],
          },
        }),
        graphView({
          graphId: "no-origin",
          nodes: [{ nodeId: "work", agent: "fixture--worker", status: "pending" }],
          current: {
            attempts: [{ attemptId: "work#1", nodeId: "work", execution: { state: "created", execution: { executionId: "solo-worker" } } }],
            loops: [],
          },
        }),
      ],
      refused: [],
      blocked: undefined,
    };
    const trace = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: false },
      sessions: [
        traceSession("primary", { firstSeenSeq: 1, tools: { total: 2, errors: 0, byName: [{ name: "read", count: 2 }] } }),
        traceSession("worker", {
          firstSeenSeq: 2, parent: "primary", parentSource: "subagent-start",
          subagentStart: true, provider: "fixture--worker",
          tools: { total: 3, errors: 1, byName: [{ name: "write", count: 2 }, { name: "bash", count: 1 }] },
        }),
        traceSession("reviewer", {
          firstSeenSeq: 3, parent: "worker", parentSource: "subagent-start",
          subagentStart: true, provider: "fixture--reviewer",
          tools: { total: 1, errors: 0, byName: [{ name: "read", count: 1 }] },
        }),
        traceSession("header-child", {
          firstSeenSeq: 4, parent: "worker", parentSource: "session-header",
          headerSubagent: true,
          tools: { total: 0, errors: 0, byName: [] },
        }),
        traceSession("team-member", {
          firstSeenSeq: 5,
          tools: { total: 1, errors: 0, byName: [{ name: "read", count: 1 }] },
        }),
        traceSession("active-session", { firstSeenSeq: 6, tools: { total: 0, errors: 0, byName: [] } }),
        traceSession("throws-session", { firstSeenSeq: 7, tools: { total: 0, errors: 0, byName: [] } }),
        traceSession("unknown-session", { firstSeenSeq: 8, tools: { total: 0, errors: 0, byName: [] } }),
      ],
      fileEvents: [
        rawEvent({ seq: 1, session: "worker", tool: "write", op: "write", version: `v1:${"a".repeat(16)}`, result: "ok" }),
        rawEvent({ seq: 2, session: "reviewer", tool: "read", op: "read", version: `v1:${"a".repeat(16)}`, result: "ok" }),
        rawEvent({ seq: 3, session: "reviewer", tool: "read", op: "read", version: `v1:${"a".repeat(16)}`, result: "ok" }),
        rawEvent({ seq: 4, session: "primary", tool: "read", op: "read", version: `v1:${"a".repeat(16)}`, result: "ok" }),
        rawEvent({ seq: 5, session: "ghost-session", tool: "read", op: "read", version: null, exists: false, result: "error" }),
      ],
      sessionsTotal: 8,
      fileEventsTotal: 5,
    });
    const accessors: ObservationAccessors = {
      getTeamSnapshots: () => [team({
        members: [
          { id: "m1", roleId: "fixture", sessionId: "primary", managed: false, session: true, delivery: false, error: false },
          { id: "m2", roleId: "reviewer", sessionId: "team-member", managed: true, session: true, delivery: false, error: false },
        ],
      })],
      getActiveRole: (sessionId) => {
        if (sessionId === "active-session") return "active-role-id";
        if (sessionId === "throws-session") throw new Error("active role unavailable");
        return null;
      },
    };
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      accessors,
      trace,
      roleCatalog: [
        { agent: "fixture", roleId: "fixture" },
        { agent: "fixture--worker", roleId: "fixture" },
        { agent: "fixture--reviewer", roleId: "fixture" },
        { agent: "fixture--worker--deep", roleId: "fixture" },
      ],
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
    const sessions = new Map(observed.sessions.map(entry => [entry.session, entry]));

    expect(observed.sessions.map(entry => entry.session)).toEqual([
      "primary", "worker", "reviewer", "header-child", "team-member",
      "active-session", "throws-session", "unknown-session",
      "nested-child", "solo-worker", "foreign-session",
    ]);
    expect(sessions.get("primary")).toMatchObject({
      parent: null, primary: true, kind: "primary", relation: "primary",
      roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
      lineageSource: "primary",
      tools: { total: 2, errors: 0, byName: { read: 2 } },
      files: { reads: 1, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 1, independentReads: 1, finalReads: 1, errors: 0 },
    });
    expect(sessions.get("worker")).toMatchObject({
      parent: "primary", primary: false, kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
      lineageSource: "subagent-start",
      graph: { graph: "outer", node: "work", attempt: "work#1" },
      tools: { total: 3, errors: 1, byName: { bash: 1, write: 2 } },
      files: { reads: 0, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
    });
    expect(sessions.get("reviewer")).toMatchObject({
      parent: "worker", kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--reviewer", agentSource: "graph-node",
      graph: { graph: "outer", node: "review", attempt: "review#1" },
      files: { reads: 2, writes: 0, repeatedReads: 1, freshReads: 2, independentReads: 2, finalReads: 2 },
    });
    expect(sessions.get("header-child")).toMatchObject({
      parent: "worker", kind: "subagent", relation: "descendant", lineageSource: "session-header",
      roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown",
    });
    // Team-member attribution wins over catalog/provider fallbacks for that session.
    expect(sessions.get("team-member")).toMatchObject({
      parent: null, kind: "other", relation: "other", lineageSource: "unknown",
      roleId: "reviewer", roleSource: "team-member", agent: "reviewer", agentSource: "team-member",
    });
    expect(sessions.get("active-session")).toMatchObject({
      roleId: "active-role-id", roleSource: "active-role", agent: "active-role-id", agentSource: "active-role",
    });
    expect(sessions.get("throws-session")).toMatchObject({
      roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown",
    });
    expect(sessions.get("unknown-session")).toMatchObject({
      parent: null, lineageSource: "unknown", roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown",
    });
    // A graph-node agent missing from the role catalog is recorded honestly:
    // the concrete agent is known but the owning role is not guessed.
    expect(sessions.get("foreign-session")).toMatchObject({
      parent: "primary", lineageSource: "graph-origin", relation: "descendant", kind: "subagent",
      roleId: null, roleSource: "unknown", agent: "foreign--role", agentSource: "graph-node",
      graph: { graph: "uncataloged", node: "work", attempt: "work#1" },
    });
    // A graph dispatch without a stored graph origin still binds the session and
    // falls back to the session header/recorder lineage only when present.
    expect(sessions.get("solo-worker")).toMatchObject({
      parent: null, lineageSource: "unknown", kind: "other", relation: "other",
      graph: { graph: "no-origin", node: "work", attempt: "work#1" },
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
    });
    // Graph-origin fallback lineage chains the inner graph worker to the worker session.
    expect(sessions.get("nested-child")).toMatchObject({
      parent: "worker", lineageSource: "graph-origin", kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker--deep", agentSource: "graph-node",
      graph: { graph: "inner", node: "deep", attempt: "deep#1" },
    });
    // Events for sessions with no stored record report relation unknown but never lie about ids.
    expect(sessions.get("ghost-session")).toBeUndefined();
    expect(observed.fileEvents).toHaveLength(5);
    expect(observed.fileEvents[0]).toMatchObject({
      seq: 1, actor: { session: "worker", roleId: "fixture", agent: "fixture--worker", relation: "descendant" },
      op: "write", result: "ok", workspace: true, path: "src/impl.ts",
    });
    expect(observed.fileEvents[1]).toMatchObject({
      seq: 2, actor: { session: "reviewer", roleId: "fixture", agent: "fixture--reviewer", relation: "descendant" },
      readClass: "first", fresh: true, independent: true, final: true,
      lastMutation: { seq: 1, session: "worker", roleId: "fixture", agent: "fixture--worker", op: "write" },
    });
    expect(observed.fileEvents[2]).toMatchObject({ readClass: "repeat", fresh: true, independent: true, final: true });
    expect(observed.fileEvents[3]).toMatchObject({
      actor: { session: "primary", roleId: "fixture", agent: "fixture", relation: "primary" },
      readClass: "first", fresh: true, independent: true, final: true,
    });
    expect(observed.fileEvents[4]).toMatchObject({
      actor: { session: "ghost-session", roleId: null, agent: null, relation: "unknown" },
      readClass: "first", fresh: false, independent: false, final: false,
    });
    expect(observed.fileEvents[4]!.lastMutation).toEqual({
      seq: 1, session: "worker", roleId: "fixture", agent: "fixture--worker",
      op: "write", version: `v1:${"a".repeat(16)}`,
    });
    // Graph origin projection preserves stored origin agent and relation; missing
    // origin rows are omitted instead of fabricated.
    expect(observed.graphs.map(graphEntry => [graphEntry.id, graphEntry.origin])).toEqual([
      ["inner", { session: "worker", agent: "fixture--worker", relation: "descendant" }],
      ["no-origin", undefined],
      ["outer", { session: "primary", agent: "fixture", relation: "primary" }],
      ["uncataloged", { session: "primary", relation: "primary" }],
    ]);
    expect(observed.trace).toEqual({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true },
      sessions: { total: 11, stored: 11 },
      fileEvents: { total: 5, stored: 5 },
    });
    expect(JSON.stringify(observed)).not.toContain("PRIVATE");
  });

  it("bounds sessions and file events, preserves overflow totals and sorts deterministically", async () => {
    const traceSessions = [
      traceSession("primary", { firstSeenSeq: 1 }),
      ...Array.from({ length: 70 }, (_, index) => traceSession(`session-${String(index).padStart(2, "0")}`, { firstSeenSeq: index + 2 })),
    ];
    const events = Array.from({ length: 300 }, (_, index) => rawEvent({
      seq: index + 1,
      session: index % 2 === 0 ? "primary" : "session-69",
      op: index % 3 === 0 ? "write" : "read",
      tool: index % 3 === 0 ? "write" : "read",
      path: `src/file-${index % 5}.ts`,
      version: `v1:${String(index % 7).padStart(16, "0")}`,
      at: index,
    }));
    // Deliberately shuffle input order; collector orders by seq and tie keeps input order.
    const shuffled = [...events].reverse();
    const trace = {
      ...buildTraceEvidence({
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true },
        sessions: traceSessions,
        fileEvents: shuffled,
        sessionsTotal: 71,
        fileEventsTotal: 300,
      }),
      sessionsTotal: 71,
      fileEventsTotal: 300,
    };
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace,
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(observed.sessions).toHaveLength(64);
    expect(observed.sessions[0]).toMatchObject({ session: "primary", primary: true });
    expect(observed.sessions.slice(1).map(entry => entry.session)).toEqual(
      Array.from({ length: 63 }, (_, index) => `session-${String(index).padStart(2, "0")}`),
    );
    expect(observed.trace.sessions).toEqual({ total: 71, stored: 64 });
    expect(observed.fileEvents).toHaveLength(256);
    expect(observed.fileEvents[0]!.seq).toBe(1);
    expect(observed.fileEvents.at(-1)!.seq).toBe(256);
    expect(observed.trace.fileEvents).toEqual({ total: 300, stored: 256 });
    // Events referencing sessions beyond the stored cap keep truthful actor
    // session ids but report relation unknown.
    expect(observed.fileEvents.every(event => event.actor.relation !== "primary" || event.actor.session === "primary")).toBe(true);
    // Per-session file counts cover only the stored events.
    const storedPrimaryReads = observed.fileEvents.filter(event => event.actor.session === "primary" && event.op === "read").length;
    expect(observed.sessions[0]!.files.reads).toBe(storedPrimaryReads);
    expect(observed.trace.fileEvents.stored).toBe(observed.fileEvents.length);
    expect(observed.trace.sessions.stored).toBe(observed.sessions.length);
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("caps per-session tool names at 32 keys including other and folds excess counts", async () => {
    const byName = Array.from({ length: 40 }, (_, index) => ({ name: `tool-${String(index).padStart(2, "0")}`, count: index + 1 }));
    const trace = buildTraceEvidence({
      sessions: [traceSession("primary", {
        firstSeenSeq: 1,
        tools: { total: 820, errors: 3, byName },
      })],
      fileEvents: [],
    });
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace(), trace }));
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    const tools = observed.sessions[0]!.tools;
    expect(tools.total).toBe(820);
    expect(tools.errors).toBe(3);
    expect(Object.keys(tools.byName)).toHaveLength(32);
    expect(tools.byName.other).toBeGreaterThan(0);
    expect(Object.values(tools.byName).reduce((sum, count) => sum + count, 0)).toBe(byName.reduce((sum, entry) => sum + entry.count, 0));
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("degrades trace sources and graph projection fail-soft without losing valid sections", async () => {
    graphState.throwOnQuery = true;
    const logs: string[] = [];
    const trace = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true },
      sessions: [
        traceSession("primary", { firstSeenSeq: 1 }),
        traceSession("worker", { firstSeenSeq: 2, parent: "primary", parentSource: "subagent-start", subagentStart: true }),
      ],
      fileEvents: [rawEvent({ seq: 1, session: "worker", op: "write", tool: "write" })],
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace,
      log: message => logs.push(message),
    }));
    expect(logs.join(" ")).toContain("graph observation failed");
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(observed.graphs).toEqual([]);
    expect(observed.trace.sources).toEqual({
      fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: false,
    });
    expect(observed.sessions.map(entry => entry.session)).toEqual(["primary", "worker"]);
    expect(observed.fileEvents).toHaveLength(1);
    expect(observed.tools.total).toBe(1);
    expect(parseBenchmarkObservations(observed)).toEqual(observed);

    graphState.throwOnQuery = false;
    graphState.inventory = { graphs: [graphView({ topology: undefined })], refused: [], blocked: undefined };
    const brokenLogs: string[] = [];
    const broken = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace,
      log: message => brokenLogs.push(message),
    }));
    if (broken.version !== 3) throw new Error("expected version 3 observations");
    expect(brokenLogs.join(" ")).toContain("graph observation failed");
    expect(broken.graphs).toEqual([]);
    expect(broken.trace.sources.graphOrigin).toBe(false);
    expect(broken.sessions).toHaveLength(2);
    expect(parseBenchmarkObservations(broken)).toEqual(broken);

    graphState.inventory = { graphs: [], refused: [{ graphId: "bad", reason: "unreadable" }], blocked: undefined };
    const refused = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    if (refused.version !== 3) throw new Error("expected version 3 observations");
    expect(refused.trace.sources).toEqual({
      fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false,
    });

    graphState.inventory = { graphs: [], refused: [], blocked: "ledger unavailable" };
    const blocked = await collectBenchmarkObservations(input({ workspace: await workspace() }));
    if (blocked.version !== 3) throw new Error("expected version 3 observations");
    expect(blocked.trace.sources.graphOrigin).toBe(false);
  });

  it("tolerates malformed trace evidence and returns a schema-valid tree", async () => {
    const malformed = {
      sources: { fsObserved: "yes", subagentStart: 1, sessionCreated: null },
      sessions: [
        { session: "primary", firstSeenSeq: -5, tools: { total: -1, errors: "x", byName: "bad" } },
        { session: "worker", firstSeenSeq: Number.NaN, parent: 7, parentSource: "weird", provider: 9, tools: { total: 2, errors: 1, byName: [{ name: "bash", count: 1 }, null, { name: "read", count: 2.9 }] } },
        { session: 5 },
        null,
      ],
      sessionsTotal: -3,
      fileEvents: [
        {
          seq: -1, at: -20, session: "worker", tool: null, op: "rename", workspace: "yes",
          path: 12, version: 5, exists: "yes", result: "failed", readClass: "again",
          fresh: "yes", independent: 1, lastMutation: { seq: -1, session: "worker", op: "read", version: 7 },
        },
        {
          seq: 2, at: 4, session: "", tool: "read", op: "read", workspace: true,
          path: "src/ok.ts", version: null, exists: false, result: "error",
        },
        null,
      ],
      fileEventsTotal: "bad",
    };
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace: malformed as never,
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
    expect(observed.trace.sources).toEqual({
      fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: true,
    });
    const worker = observed.sessions.find(entry => entry.session === "worker");
    expect(worker).toBeDefined();
    expect(worker!.tools).toEqual({ total: 2, errors: 1, byName: { bash: 1, read: 0 } });
    expect(observed.fileEvents).toHaveLength(1);
    expect(observed.fileEvents[0]).toMatchObject({
      seq: 0, at: 0, actor: { session: "worker", roleId: null, agent: null, relation: "other" },
      tool: "unknown", op: "other", workspace: false, path: "", version: null,
      exists: false, result: "unknown",
    });
    expect(observed.fileEvents[0]!.readClass).toBeUndefined();
    expect(observed.fileEvents[0]!.fresh).toBeUndefined();
    expect(observed.fileEvents[0]!.lastMutation).toBeUndefined();
  });

  it("returns a valid empty v3 trace tree on schema degradation and keeps valid core sections", async () => {
    const logs: string[] = [];
    const trace = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: true },
      sessions: [traceSession("primary", { firstSeenSeq: 1 })],
      fileEvents: [rawEvent()],
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace,
      log: message => logs.push(message),
      accessors: {
        getTeamSnapshots: () => [team({ events: -1 })],
      },
    }));
    expect(logs.join(" ")).toContain("outside its schema bounds");
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(observed.sessions).toEqual([]);
    expect(observed.fileEvents).toEqual([]);
    expect(observed.trace).toEqual({
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false },
      sessions: { total: 0, stored: 0 },
      fileEvents: { total: 0, stored: 0 },
    });
    expect(observed.turns).toEqual({ count: 1, completed: 1 });
    expect(observed.tools.total).toBe(1);
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("keeps minimal collector input valid and attributes the primary role without a recorder", async () => {
    graphState.inventory = { graphs: [], refused: [], blocked: undefined };
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      primaryRoleId: "coordinator",
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(observed.sessions).toEqual([{
      session: "primary",
      parent: null,
      primary: true,
      kind: "primary",
      relation: "primary",
      roleId: "coordinator",
      roleSource: "primary-role",
      agent: "coordinator",
      agentSource: "primary-role",
      lineageSource: "primary",
      tools: { total: 0, errors: 0, byName: {} },
      files: { reads: 0, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
    }]);
    expect(observed.fileEvents).toEqual([]);
    expect(observed.trace).toEqual({
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: true },
      sessions: { total: 1, stored: 1 },
      fileEvents: { total: 0, stored: 0 },
    });
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("passes read final flags through, counts only final:true stored reads and drops malformed flags", async () => {
    const trace = {
      sources: { fsObserved: true, subagentStart: false, sessionCreated: false },
      sessions: [traceSession("primary", {
        firstSeenSeq: 1,
        tools: { total: 5, errors: 0, byName: [{ name: "read", count: 4 }, { name: "write", count: 1 }] },
      })],
      sessionsTotal: 1,
      fileEvents: [
        { ...rawEvent({ seq: 1, session: "primary" }), readClass: "first" as const, fresh: true, independent: false, final: true },
        { ...rawEvent({ seq: 2, session: "primary" }), readClass: "first" as const, fresh: true, independent: false, final: false },
        { ...rawEvent({ seq: 3, session: "primary" }), readClass: "first" as const, fresh: true, independent: false },
        { ...rawEvent({ seq: 4, session: "primary" }), readClass: "first" as const, fresh: true, independent: false, final: "yes" as unknown as boolean },
        {
          ...rawEvent({ seq: 5, session: "primary", tool: "write", op: "write", path: "src/written.ts" }),
          final: true,
        },
      ],
      fileEventsTotal: 5,
    };
    const observed = await collectBenchmarkObservations(input({ workspace: await workspace(), trace }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(observed.fileEvents[0]!.final).toBe(true);
    expect(observed.fileEvents[1]!.final).toBe(false);
    expect(Object.hasOwn(observed.fileEvents[2]!, "final")).toBe(false);
    expect(Object.hasOwn(observed.fileEvents[3]!, "final")).toBe(false);
    // final is a read-only flag: a write event never carries it.
    expect(Object.hasOwn(observed.fileEvents[4]!, "final")).toBe(false);
    expect(observed.sessions[0]!.files).toEqual({
      reads: 4, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0,
      freshReads: 4, independentReads: 0, finalReads: 1, errors: 0,
    });
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("merges sanitized tool-name collisions without double counting globally and per session", async () => {
    const rawGlobal = new Map<string, number>([
      ["mcp__a.b", 2],
      ["mcp__a_b", 3],
      ["mcp__a-b", 4],
    ]);
    const trace = buildTraceEvidence({
      sessions: [traceSession("primary", {
        firstSeenSeq: 1,
        tools: { total: 5, errors: 0, byName: [{ name: "mcp__a.b", count: 2 }, { name: "mcp__a_b", count: 3 }] },
      })],
      fileEvents: [],
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      tools: { total: 9, errors: 0, byName: rawGlobal },
      trace,
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(observed.tools.byName).toEqual({ "mcp__a-b": 4, mcp__a_b: 5 });
    expect(Object.hasOwn(observed.tools.byName, "mcp__a_b_2")).toBe(false);
    expect(Object.values(observed.tools.byName).reduce((sum, count) => sum + count, 0)).toBe(9);
    const session = observed.sessions[0]!;
    expect(session.tools.byName).toEqual({ mcp__a_b: 5 });
    expect(Object.hasOwn(session.tools.byName, "mcp__a_b_2")).toBe(false);
    expect(Object.values(session.tools.byName).reduce((sum, count) => sum + count, 0)).toBe(5);
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("projects a control-stopped graph with cancelled nodes and real hashline file events", async () => {
    graphState.inventory = {
      graphs: [graphView({
        graphId: "stopped-graph",
        phase: "stopped",
        origin: { sessionId: "primary", agent: "fixture" },
        nodes: [
          { nodeId: "work", agent: "fixture--worker", status: "cancelled" },
          { nodeId: "review", agent: "fixture--reviewer", status: "settled", outcomeId: "done" },
        ],
        current: {
          attempts: [
            { attemptId: "work#1", nodeId: "work", execution: { state: "created", execution: { executionId: "worker" } } },
          ],
          loops: [],
          stop: { reason: "control-stopped", command: "cancel" },
          control: { command: "cancel", reason: "stop" },
        },
      })],
      refused: [],
      blocked: undefined,
    };
    const hash = `v1:${"b".repeat(16)}`;
    const trace = buildTraceEvidence({
      sessions: [traceSession("primary", {
        tools: {
          total: 4, errors: 0,
          byName: [{ name: "hashline_edit", count: 1 }, { name: "hashline_read", count: 3 }],
        },
      })],
      fileEvents: [
        rawEvent({ seq: 1, session: "primary", tool: "hashline_edit", op: "write", version: hash, result: "ok" }),
        rawEvent({ seq: 2, session: "primary", tool: "hashline_read", op: "read", version: hash, result: "ok" }),
      ],
      fileEventsTotal: 2,
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      tools: {
        total: 4, errors: 0,
        byName: new Map([["hashline_edit", 1], ["hashline_read", 3]]),
      },
      trace,
      roleCatalog: [{ agent: "fixture--worker", roleId: "fixture" }],
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
    expect(observed.graphs[0]).toMatchObject({
      id: "stopped-graph", phase: "stopped", stopReason: "control-stopped",
      nodes: [
        { id: "work", agent: "fixture--worker", status: "cancelled" },
        { id: "review", agent: "fixture--reviewer", status: "settled", outcome: "done" },
      ],
    });
    const primary = observed.sessions.find(entry => entry.session === "primary")!;
    expect(primary.tools).toMatchObject({
      total: 4, errors: 0, byName: { hashline_edit: 1, hashline_read: 3 },
    });
    expect(primary.files).toMatchObject({
      reads: 1, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0,
      freshReads: 1, independentReads: 0, finalReads: 1, errors: 0,
    });
    expect(observed.fileEvents.map(event => [
      event.tool, event.op, event.readClass, event.fresh, event.final, event.result,
    ])).toEqual([
      ["hashline_edit", "write", undefined, undefined, undefined, "ok"],
      ["hashline_read", "read", "first", true, true, "ok"],
    ]);
    expect(observed.fileEvents[1]!.lastMutation).toMatchObject({
      seq: 1, session: "primary", roleId: "fixture", agent: "fixture", op: "write", version: hash,
    });
    expect(JSON.stringify(observed)).not.toContain("filePath");
  });

  it("folds colliding and excess tool names into other while preserving the raw total", async () => {
    const perSessionNames = [
      { name: "other", count: 7 },
      ...Array.from({ length: 31 }, (_, index) => ({ name: `z${String(index).padStart(2, "0")}`, count: 1 })),
      { name: "mcp__a.b", count: 2 },
      { name: "mcp__a_b", count: 3 },
    ];
    const perSessionTotal = perSessionNames.reduce((sum, entry) => sum + entry.count, 0);
    const globalNames = new Map<string, number>();
    globalNames.set("tool.000", 1);
    globalNames.set("tool_000", 9);
    for (let index = 1; index < 140; index++) {
      globalNames.set(`tool.${String(index).padStart(3, "0")}`, 1);
    }
    const globalTotal = [...globalNames.values()].reduce((sum, count) => sum + count, 0);
    const trace = buildTraceEvidence({
      sessions: [traceSession("primary", {
        firstSeenSeq: 1,
        tools: { total: perSessionTotal, errors: 0, byName: perSessionNames },
      })],
      fileEvents: [],
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      tools: { total: globalTotal, errors: 0, byName: globalNames },
      trace,
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    const sessionTools = observed.sessions[0]!.tools.byName;
    expect(Object.keys(sessionTools).length).toBeLessThanOrEqual(32);
    expect(sessionTools.other).toBeGreaterThanOrEqual(7);
    expect(Object.hasOwn(sessionTools, "mcp__a_b_2")).toBe(false);
    expect(Object.values(sessionTools).reduce((sum, count) => sum + count, 0)).toBe(perSessionTotal);
    expect(observed.tools.byName.tool_000).toBe(10);
    expect(Object.keys(observed.tools.byName).length).toBeLessThanOrEqual(129);
    expect(observed.tools.byName.other).toBeGreaterThan(0);
    expect(Object.values(observed.tools.byName).reduce((sum, count) => sum + count, 0)).toBe(globalTotal);
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });
});


describe("benchmark asset-load observation projection", () => {
  function assetEvent(overrides: Partial<DshTraceAssetEvent> = {}): DshTraceAssetEvent {
    return {
      seq: 1,
      at: 1,
      session: "primary",
      tool: "load_reference",
      loader: "role-reference",
      kind: "reference",
      name: "guide",
      success: true,
      ...overrides,
    };
  }

  function traceSessionNamed(session: string, overrides: Record<string, unknown> = {}) {
    return {
      session,
      firstSeenSeq: 1,
      subagentStart: false,
      headerSubagent: false,
      tools: { total: 0, errors: 0, byName: [] },
      ...overrides,
    };
  }

  it("projects asset attempts with session attribution, graph binding, counts and telemetry totals", async () => {
    graphState.inventory = {
      graphs: [
        graphView({
          graphId: "outer",
          origin: { sessionId: "primary", agent: "fixture" },
          nodes: [{ nodeId: "work", agent: "fixture--worker", status: "settled" }],
          current: {
            attempts: [
              { attemptId: "work#1", nodeId: "work", execution: { state: "created", execution: { executionId: "worker" } } },
            ],
            loops: [],
          },
        }),
      ],
      refused: [],
      blocked: undefined,
    };
    const assets: DshTraceAssetEvent[] = [
      assetEvent({
        seq: 1, session: "primary", tool: "load_reference", name: "guide", success: true,
        turn: 1, step: 0, callSeq: 1, sessionSeq: 2,
        beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
      }),
      assetEvent({
        seq: 2, session: "primary", tool: "load_role_skill", loader: "role-skill", kind: "skill",
        name: "missing", success: false, error: "not-found",
        turn: 2, step: 1, callSeq: 5, sessionSeq: 6,
        beforeFirstWrite: false, beforeFirstWriteInTurn: false, beforeFirstGraphDeclare: false,
      }),
      assetEvent({
        seq: 3, session: "worker", tool: "load_role_skill", loader: "role-skill", kind: "skill",
        name: "guide-skill", success: true, turn: 1, step: 0,
        beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
      }),
      assetEvent({
        seq: 4, session: "team-member", tool: "skill", loader: "native-skill", kind: "skill",
        name: "fixture-note", success: true, turn: 1, step: 0,
      }),
      assetEvent({ seq: 5, session: "ghost-session", name: "guide", success: true }),
      assetEvent({
        seq: 6, session: "primary", tool: "skill", loader: "native-skill", kind: "skill",
        name: "fixture-note", success: true, turn: 3, step: 0,
      }),
    ];
    const trace = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: false, assetEvents: true },
      sessions: [
        traceSessionNamed("primary", { firstSeenSeq: 1 }),
        traceSessionNamed("worker", {
          firstSeenSeq: 2, parent: "primary", parentSource: "subagent-start",
          subagentStart: true, provider: "fixture--worker",
        }),
        traceSessionNamed("team-member", { firstSeenSeq: 3 }),
      ],
      fileEvents: [],
      assetEvents: assets,
      assetEventsTotal: 8,
    });
    const accessors: ObservationAccessors = {
      getTeamSnapshots: () => [team({
        members: [
          { id: "m1", roleId: "fixture", sessionId: "primary", managed: false, session: true, delivery: false, error: false },
          { id: "m2", roleId: "reviewer", sessionId: "team-member", managed: true, session: true, delivery: false, error: false },
        ],
      })],
    };
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      accessors,
      trace,
      roleCatalog: [
        { agent: "fixture", roleId: "fixture" },
        { agent: "fixture--worker", roleId: "fixture" },
      ],
    }));
    expect(observed.version).toBe(3);
    if (observed.version !== 3) throw new Error("expected version 3 observations");
    expect(parseBenchmarkObservations(observed)).toEqual(observed);

    expect(observed.assetEvents).toHaveLength(6);
    expect(observed.assetEvents!.map(event => [
      event.seq, event.actor.session, event.actor.roleId, event.actor.agent, event.actor.relation,
      event.loader, event.kind, event.name, event.success, event.error,
    ])).toEqual([
      [1, "primary", "fixture", "fixture", "primary", "role-reference", "reference", "guide", true, undefined],
      [2, "primary", "fixture", "fixture", "primary", "role-skill", "skill", "missing", false, "not-found"],
      [3, "worker", "fixture", "fixture--worker", "descendant", "role-skill", "skill", "guide-skill", true, undefined],
      [4, "team-member", "reviewer", "reviewer", "other", "native-skill", "skill", "fixture-note", true, undefined],
      [5, "ghost-session", null, null, "unknown", "role-reference", "reference", "guide", true, undefined],
      [6, "primary", "fixture", "fixture", "primary", "native-skill", "skill", "fixture-note", true, undefined],
    ]);
    expect(observed.assetEvents![2]!.graph).toEqual({ graph: "outer", node: "work", attempt: "work#1" });
    expect(observed.assetEvents![0]!.graph).toBeUndefined();
    expect(observed.assetEvents![0]).toMatchObject({
      turn: 1, step: 0, callSeq: 1, sessionSeq: 2,
      beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
    });
    expect(observed.assetEvents![1]).toMatchObject({
      turn: 2, step: 1, callSeq: 5, sessionSeq: 6,
      beforeFirstWrite: false, beforeFirstWriteInTurn: false, beforeFirstGraphDeclare: false,
    });
    // Optional counters/flags stay absent when the trace event omitted them.
    expect("turn" in observed.assetEvents![4]!).toBe(false);
    expect("beforeFirstWrite" in observed.assetEvents![5]!).toBe(false);
    expect("error" in observed.assetEvents![0]!).toBe(false);

    const sessions = new Map(observed.sessions.map(entry => [entry.session, entry]));
    expect(observed.sessions.map(entry => entry.session)).toEqual(["primary", "worker", "team-member"]);
    expect(sessions.get("primary")!.assets).toEqual({
      skills: { ok: 1, failed: 1 },
      references: { ok: 1, failed: 0 },
      beforeFirstWrite: 1,
      beforeFirstWriteInTurn: 1,
      beforeFirstGraphDeclare: 0,
    });
    expect(sessions.get("worker")!.assets).toEqual({
      skills: { ok: 1, failed: 0 },
      references: { ok: 0, failed: 0 },
      beforeFirstWrite: 1,
      beforeFirstWriteInTurn: 1,
      beforeFirstGraphDeclare: 0,
    });
    expect(sessions.get("team-member")!.assets).toMatchObject({
      skills: { ok: 1, failed: 0 },
      beforeFirstWrite: 0,
    });
    // Telemetry totals come from the trace and never fall below stored events.
    expect(observed.trace.sources.assetEvents).toBe(true);
    expect(observed.trace.assetEvents).toEqual({ total: 8, stored: 6 });
    const serialized = JSON.stringify(observed);
    expect(serialized).not.toContain("beforeFirstWrite\":true,\"PRIVATE");
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("keeps legacy traces free of asset telemetry and honors an explicit false source flag", async () => {
    const legacyTrace = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: false },
      sessions: [traceSessionNamed("primary", { firstSeenSeq: 1 })],
      fileEvents: [rawEvent()],
    });
    const legacy = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace: legacyTrace,
    }));
    expect("assetEvents" in legacy).toBe(false);
    expect("assetEvents" in legacy.trace).toBe(false);
    expect("assetEvents" in legacy.trace.sources).toBe(false);
    expect("assets" in legacy.sessions[0]!).toBe(false);
    expect(parseBenchmarkObservations(legacy)).toEqual(legacy);

    // An explicit `assetEvents: false` suppresses all asset projection even if
    // the trace carries raw asset rows (partially booted observer chain).
    const partial = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: false, sessionCreated: false, assetEvents: true },
      sessions: [traceSessionNamed("primary", { firstSeenSeq: 1 })],
      fileEvents: [],
      assetEvents: [assetEvent()],
      assetEventsTotal: 1,
    });
    const suppressed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace: {
        ...partial,
        sources: { ...partial.sources, assetEvents: false },
      },
    }));
    expect("assetEvents" in suppressed).toBe(false);
    expect("assetEvents" in suppressed.trace).toBe(false);
    expect("assetEvents" in suppressed.trace.sources).toBe(false);
    expect("assets" in suppressed.sessions[0]!).toBe(false);
    expect(parseBenchmarkObservations(suppressed)).toEqual(suppressed);
  });

  it("emits zero asset telemetry on an empty source chain and normalizes malformed rows", async () => {
    const emptyTrace = buildTraceEvidence({
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, assetEvents: true },
      sessions: [traceSessionNamed("primary", { firstSeenSeq: 1 })],
      fileEvents: [],
      assetEvents: [],
      assetEventsTotal: 0,
    });
    const empty = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace: emptyTrace,
    }));
    expect(empty.assetEvents).toEqual([]);
    expect(empty.trace.sources.assetEvents).toBe(true);
    expect(empty.trace.assetEvents).toEqual({ total: 0, stored: 0 });
    expect(empty.sessions[0]!.assets).toEqual({
      skills: { ok: 0, failed: 0 },
      references: { ok: 0, failed: 0 },
      beforeFirstWrite: 0,
      beforeFirstWriteInTurn: 0,
      beforeFirstGraphDeclare: 0,
    });
    expect(parseBenchmarkObservations(empty)).toEqual(empty);

    const malformedTrace = buildTraceEvidence({
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, assetEvents: true },
      sessions: [traceSessionNamed("primary", { firstSeenSeq: 1 })],
      fileEvents: [],
      assetEvents: [
        null as never,
        {} as never,
        assetEvent({ session: "" }),
        {
          seq: -5, at: 9e12, session: "primary", tool: "load\nreference",
          loader: "bogus" as never, kind: "bogus" as never, name: "weird\tname",
          success: true, error: "not-found" as never,
          turn: -2, step: 1.5, callSeq: Number.NaN,
        } as never,
        assetEvent({
          seq: 2, session: "primary", loader: "role-reference", kind: "bogus" as never,
          name: "guide", success: false, error: "PRIVATE_ERROR_TEXT" as never,
        }),
        assetEvent({
          seq: 3, session: "primary", name: "guide", success: true,
          beforeFirstWrite: "yes" as never, beforeFirstWriteInTurn: 1 as never,
          beforeFirstGraphDeclare: null as never,
        }),
      ],
      assetEventsTotal: 1,
    });
    const malformed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace: malformedTrace,
    }));
    expect(malformed.assetEvents).toHaveLength(3);
    // Rows are sorted by seq; invalid optional counters/flags are dropped.
    expect(malformed.assetEvents!.map(event => [
      event.seq, event.tool, event.loader, event.kind, event.name, event.success, event.error,
    ])).toEqual([
      [0, "loadreference", "unknown", "skill", "weirdname", true, undefined],
      [2, "load_reference", "role-reference", "reference", "guide", false, "unknown"],
      [3, "load_reference", "role-reference", "reference", "guide", true, undefined],
    ]);
    expect(malformed.assetEvents![0]!.at).toBe(2_147_483_647);
    expect("turn" in malformed.assetEvents![0]!).toBe(false);
    expect("step" in malformed.assetEvents![0]!).toBe(false);
    expect("callSeq" in malformed.assetEvents![0]!).toBe(false);
    expect("beforeFirstWrite" in malformed.assetEvents![2]!).toBe(false);
    expect("beforeFirstWriteInTurn" in malformed.assetEvents![2]!).toBe(false);
    expect("beforeFirstGraphDeclare" in malformed.assetEvents![2]!).toBe(false);
    // The trace total never falls below the retained row count (and counts
    // the raw rows including malformed ones that were dropped).
    expect(malformed.trace.assetEvents).toEqual({ total: 6, stored: 3 });
    expect(malformed.sessions[0]!.assets).toMatchObject({
      skills: { ok: 1, failed: 0 },
      references: { ok: 1, failed: 1 },
    });
    expect(JSON.stringify(malformed)).not.toContain("PRIVATE_ERROR_TEXT");
    expect(parseBenchmarkObservations(malformed)).toEqual(malformed);
  });

  it("caps asset rows at 256, preserves total and derives counts from the retained prefix", async () => {
    const rows = Array.from({ length: 300 }, (_, index) => assetEvent({
      seq: index + 1, session: "primary", name: `guide-${index}`, success: true,
    }));
    const trace = buildTraceEvidence({
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, assetEvents: true },
      sessions: [traceSessionNamed("primary", { firstSeenSeq: 1 })],
      fileEvents: [],
      assetEvents: rows,
      assetEventsTotal: 300,
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace,
    }));
    expect(observed.assetEvents).toHaveLength(256);
    expect(observed.assetEvents!.map(event => event.seq)).toEqual(
      Array.from({ length: 256 }, (_, index) => index + 1),
    );
    expect(observed.trace.assetEvents).toEqual({ total: 300, stored: 256 });
    expect(observed.sessions[0]!.assets).toEqual({
      skills: { ok: 0, failed: 0 },
      references: { ok: 256, failed: 0 },
      beforeFirstWrite: 0,
      beforeFirstWriteInTurn: 0,
      beforeFirstGraphDeclare: 0,
    });
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });

  it("degrades asset actor relation to unknown for sessions dropped by the 64-session cap", async () => {
    const sessions = [
      traceSessionNamed("primary", { firstSeenSeq: 1 }),
      ...Array.from({ length: 70 }, (_, index) => traceSessionNamed(`session-${String(index).padStart(2, "0")}`, {
        firstSeenSeq: index + 2,
        parent: "primary",
        parentSource: "subagent-start",
        subagentStart: true,
        provider: "fixture--worker",
      })),
    ];
    const trace = buildTraceEvidence({
      sources: { fsObserved: true, subagentStart: true, sessionCreated: false, assetEvents: true },
      sessions,
      sessionsTotal: 71,
      fileEvents: [],
      assetEvents: [assetEvent({ seq: 1, session: "session-69", name: "guide", success: true })],
      assetEventsTotal: 1,
    });
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      trace,
      roleCatalog: [{ agent: "fixture--worker", roleId: "fixture" }],
    }));
    expect(observed.sessions).toHaveLength(64);
    expect(observed.sessions.find(entry => entry.session === "session-69")).toBeUndefined();
    // The asset row is retained even though its session record was capped.
    expect(observed.assetEvents).toEqual([expect.objectContaining({
      seq: 1,
      actor: {
        session: "session-69",
        roleId: "fixture",
        agent: "fixture--worker",
        relation: "unknown",
      },
    })]);
    expect(observed.trace.assetEvents).toEqual({ total: 1, stored: 1 });
    // Retained session records still carry zero-inclusive asset counts.
    expect(observed.sessions.every(entry => entry.assets !== undefined)).toBe(true);
    expect(parseBenchmarkObservations(observed)).toEqual(observed);
  });
});
