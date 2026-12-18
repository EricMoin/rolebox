import { describe, expect, it } from "vitest";
import {
  MAX_EVIDENCE_ASSET_EVENTS,
  MAX_EVIDENCE_GRAPH_NODES,
  MAX_EVIDENCE_GRAPHS,
  MAX_EVIDENCE_WRITE_SESSIONS,
  TRACE_EVIDENCE_BUDGET,
  TRACE_EVIDENCE_CONTROL_PREFIXES,
  TRACE_EVIDENCE_VERSION,
  buildBenchmarkTraceEvidence,
  isTraceEvidenceTruncated,
  type BenchmarkTraceEvidence,
} from "../../src/benchmark/trace-evidence.ts";
import type { BenchmarkObservations } from "../../src/benchmark/observations.ts";
import { observations } from "./fixtures/records.ts";

type AssetEvent = NonNullable<BenchmarkObservations["assetEvents"]>[number];
type FileEvent = BenchmarkObservations["fileEvents"][number];
type Graph = BenchmarkObservations["graphs"][number];
type Session = BenchmarkObservations["sessions"][number];

function session(overrides: Partial<Session> = {}): Session {
  return {
    session: "primary-session",
    parent: null,
    primary: true,
    kind: "primary",
    relation: "primary",
    roleId: "fixture",
    roleSource: "primary-role",
    agent: "fixture",
    agentSource: "primary-role",
    lineageSource: "primary",
    tools: { total: 0, errors: 0, byName: {} },
    files: {
      reads: 0, writes: 0, deletes: 0, repeatedReads: 0,
      changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
    },
    ...overrides,
  };
}

function childSession(name = "worker-session", overrides: Partial<Session> = {}): Session {
  return session({
    session: name, parent: "primary-session", primary: false, kind: "subagent", relation: "descendant",
    agent: `${name}-agent`, agentSource: "subagent-provider", lineageSource: "subagent-start",
    ...overrides,
  });
}

function graph(overrides: Partial<Graph> = {}): Graph {
  return {
    id: "graph-a",
    phase: "complete",
    attempts: 1,
    loops: 0,
    nodes: [{ id: "work", agent: "fixture--worker", status: "settled", outcome: "done" }],
    edges: [],
    loopGroups: [],
    terminalOutcomes: [],
    ...overrides,
  };
}

function fileEvent(overrides: Partial<FileEvent> = {}): FileEvent {
  return {
    seq: 1,
    at: 5,
    actor: {
      session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary",
    },
    tool: "write",
    op: "write",
    workspace: true,
    path: "src/impl.ts",
    version: null,
    exists: true,
    result: "ok",
    ...overrides,
  };
}

function assetEvent(overrides: Partial<AssetEvent> = {}): AssetEvent {
  return {
    seq: 1,
    at: 100,
    actor: {
      session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary",
    },
    tool: "load",
    loader: "role-reference",
    kind: "reference",
    name: "asset-a",
    success: true,
    turn: 1,
    ...overrides,
  };
}

function withTrace(
  value: Partial<BenchmarkObservations>,
  options: {
    assetTotal?: number;
    assetStored?: number;
    assetSource?: boolean;
    fileTotal?: number;
    fileStored?: number;
    sessionTotal?: number;
    sessionStored?: number;
  } = {},
): BenchmarkObservations {
  const graphCount = value.graphs?.length ?? 0;
  const sessionCount = value.sessions?.length ?? 0;
  const fileCount = value.fileEvents?.length ?? 0;
  const assetCount = value.assetEvents?.length ?? 0;
  return observations({
    ...value,
    trace: {
      sources: {
        fsObserved: true,
        subagentStart: true,
        sessionCreated: true,
        graphOrigin: true,
        ...((options.assetSource ?? (value.assetEvents !== undefined))
          ? { assetEvents: true }
          : {}),
      },
      sessions: {
        total: options.sessionTotal ?? sessionCount,
        stored: options.sessionStored ?? sessionCount,
      },
      fileEvents: {
        total: options.fileTotal ?? fileCount,
        stored: options.fileStored ?? fileCount,
      },
      ...((options.assetTotal !== undefined || value.assetEvents !== undefined)
        ? {
          assetEvents: {
            total: options.assetTotal ?? assetCount,
            stored: options.assetStored ?? assetCount,
          },
        }
        : {}),
    },
  });
}

describe("benchmark trace evidence schema", () => {
  it("exports the frozen evidence constants", () => {
    expect(TRACE_EVIDENCE_VERSION).toBe(1);
    expect(TRACE_EVIDENCE_BUDGET).toBe(16_384);
    expect(MAX_EVIDENCE_ASSET_EVENTS).toBe(64);
    expect(MAX_EVIDENCE_GRAPHS).toBe(8);
    expect(MAX_EVIDENCE_GRAPH_NODES).toBe(12);
    expect(MAX_EVIDENCE_WRITE_SESSIONS).toBe(16);
    expect([...TRACE_EVIDENCE_CONTROL_PREFIXES]).toEqual([".rolebox/", ".git/"]);
  });

  it("serializes the empty tree as complete without inventing an assets section", () => {
    const evidence = buildBenchmarkTraceEvidence(observations());
    expect(evidence).toEqual({
      version: 1,
      complete: true,
      primary: null,
      graphs: { total: 0, shown: 0, complete: true, entries: [] },
      writes: { complete: true, totalEvents: 0, storedEvents: 0, sessions: [] },
      truncated: { assets: false, graphs: false, writes: false, timing: false, detail: false },
    });
    expect("assets" in evidence).toBe(false);
    expect(Object.keys(evidence)).toEqual(["version", "complete", "primary", "graphs", "writes", "truncated"]);
    expect(JSON.parse(JSON.stringify(evidence))).toEqual(evidence);
    expect(isTraceEvidenceTruncated(evidence)).toBe(false);
  });

  it("stays conservative when asset telemetry exists without counters", () => {
    const telemetryOnly = buildBenchmarkTraceEvidence(withTrace({}, { assetSource: true }));
    expect(telemetryOnly.assets).toEqual({ total: 0, stored: 0, shown: 0, complete: false, events: [] });
    expect(telemetryOnly.complete).toBe(false);
    expect(telemetryOnly.truncated).toEqual({
      assets: true, graphs: false, writes: false, timing: false, detail: false,
    });
    expect(telemetryOnly.graphs.complete).toBe(true);
    expect(telemetryOnly.writes.complete).toBe(true);
    expect(isTraceEvidenceTruncated(telemetryOnly)).toBe(true);

    // Events can still be shown, but absence cannot be proven without the
    // upstream counters, so the projection must not claim completeness.
    const withoutCounters = withTrace({
      assetEvents: [assetEvent({ seq: 1, name: "first" }), assetEvent({ seq: 2, name: "second" })],
    });
    const noCounters: BenchmarkObservations = {
      ...withoutCounters,
      trace: {
        sources: withoutCounters.trace.sources,
        sessions: withoutCounters.trace.sessions,
        fileEvents: withoutCounters.trace.fileEvents,
      },
    };
    const evidence = buildBenchmarkTraceEvidence(noCounters);
    expect(evidence.assets).toMatchObject({
      total: 2, stored: 2, shown: 2, complete: false,
    });
    expect(evidence.assets!.events.map((event) => event.name)).toEqual(["first", "second"]);
    expect(evidence.complete).toBe(false);
    expect(evidence.truncated.assets).toBe(true);
    expect(evidence.truncated).toMatchObject({ graphs: false, writes: false, timing: false, detail: false });
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("treats counters as authoritative for an empty asset stream", () => {
    const emptyList = buildBenchmarkTraceEvidence(withTrace({ assetEvents: [] }, { assetSource: false }));
    expect(emptyList.assets).toEqual({ total: 0, stored: 0, shown: 0, complete: true, events: [] });
    expect(emptyList.complete).toBe(true);
    expect(isTraceEvidenceTruncated(emptyList)).toBe(false);

    // Telemetry plus explicit zero counters is a proof of absence.
    const zeroCounters = buildBenchmarkTraceEvidence(withTrace(
      {},
      { assetSource: true, assetTotal: 0, assetStored: 0 },
    ));
    expect(zeroCounters.assets).toEqual({ total: 0, stored: 0, shown: 0, complete: true, events: [] });
    expect(zeroCounters.complete).toBe(true);
    expect(isTraceEvidenceTruncated(zeroCounters)).toBe(false);

    // Counters reporting dropped events still fail closed with no stored list.
    const dropped = buildBenchmarkTraceEvidence(withTrace(
      {},
      { assetSource: true, assetTotal: 5, assetStored: 0 },
    ));
    expect(dropped.assets).toEqual({ total: 5, stored: 0, shown: 0, complete: false, events: [] });
    expect(dropped.complete).toBe(false);
    expect(dropped.truncated.assets).toBe(true);
    expect(isTraceEvidenceTruncated(dropped)).toBe(true);
  });

  it("flags inconsistent asset counters as incomplete", () => {
    const events = [assetEvent({ seq: 1 }), assetEvent({ seq: 2, name: "second" })];
    const droppedUpstream = buildBenchmarkTraceEvidence(withTrace(
      { assetEvents: events },
      { assetTotal: 3, assetStored: 2 },
    ));
    expect(droppedUpstream.assets).toMatchObject({
      total: 3, stored: 2, shown: 2, complete: false,
    });
    expect(droppedUpstream.assets!.events).toHaveLength(2);
    expect(droppedUpstream.truncated.assets).toBe(true);
    expect(droppedUpstream.complete).toBe(false);
    expect(isTraceEvidenceTruncated(droppedUpstream)).toBe(true);

    // The retained list cannot exceed the upstream total it came from.
    const totalBelowStored = buildBenchmarkTraceEvidence(withTrace(
      { assetEvents: events },
      { assetTotal: 1, assetStored: 1 },
    ));
    expect(totalBelowStored.assets).toMatchObject({
      total: 1, stored: 2, shown: 2, complete: false,
    });
    expect(totalBelowStored.truncated.assets).toBe(true);
    expect(totalBelowStored.complete).toBe(false);

    // A stored counter that disagrees with the retained list is incomplete
    // even when the total matches.
    const storedDisagrees = buildBenchmarkTraceEvidence(withTrace(
      { assetEvents: events },
      { assetTotal: 2, assetStored: 1 },
    ));
    expect(storedDisagrees.assets).toMatchObject({
      total: 2, stored: 2, shown: 2, complete: false,
    });
    expect(storedDisagrees.truncated.assets).toBe(true);
    expect(storedDisagrees.complete).toBe(false);
    expect(isTraceEvidenceTruncated(storedDisagrees)).toBe(true);
  });

  it("maps the primary session identity and strips control characters from labels", () => {
    const primary = session({
      session: "primary\u0000-session",
      roleId: "role\u0007-id",
      agent: "agent\u200b-id",
    });
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [primary],
      assetEvents: [assetEvent({
        actor: {
          session: "primary\u0000-session", roleId: "role\u0001", agent: "agent\u0002", relation: "primary",
        },
        name: "asset\u0007-name",
      })],
      graphs: [graph({
        id: "graph\u0003-id",
        nodes: [{ id: "node\u0004-id", agent: "agent\u0005", status: "settled", outcome: "pass\u0006" }],
      })],
    }));
    expect(evidence.primary).toEqual({ session: "primary-session", roleId: "role-id", agent: "agent-id" });
    expect(evidence.assets!.events[0]).toMatchObject({
      session: "primary-session", roleId: "role", agent: "agent", name: "asset-name",
    });
    expect(evidence.graphs.entries[0]!.id).toBe("graph-id");
    expect(evidence.graphs.entries[0]!.nodes[0]).toEqual({
      id: "node-id", agent: "agent", status: "settled", outcome: "pass",
    });
    expect(JSON.stringify(evidence)).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b]/);
  });

  it("is deterministic and never mutates the observations it projects", () => {
    const value = withTrace({
      sessions: [session(), childSession()],
      graphs: [graph({
        id: "outer",
        origin: { session: "primary-session", agent: "fixture", relation: "primary" },
        nodes: [
          { id: "a", agent: "fixture--a", status: "settled", outcome: "done" },
          { id: "b", agent: "fixture--b", status: "pending" },
        ],
      })],
      fileEvents: [
        fileEvent({ seq: 1, at: 10, path: "src/a.ts" }),
        fileEvent({ seq: 2, at: 20, actor: { session: "worker-session", roleId: "fixture", agent: "worker-session-agent", relation: "descendant" }, path: ".rolebox/probe.txt" }),
      ],
      assetEvents: [
        assetEvent({ seq: 2, name: "second", success: false, error: "not-found" }),
        assetEvent({ seq: 1, name: "first" }),
      ],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true, assetEvents: true },
        sessions: { total: 2, stored: 2 },
        fileEvents: { total: 2, stored: 2 },
        assetEvents: { total: 2, stored: 2 },
      },
    });
    const snapshot = JSON.parse(JSON.stringify(value));
    const first = buildBenchmarkTraceEvidence(value);
    const second = buildBenchmarkTraceEvidence(value);
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(value).toEqual(snapshot);
  });
});

describe("benchmark trace evidence asset events", () => {
  it("sorts by seq and exposes actor, loader, turn, timing flags and failure fields", () => {
    const late = assetEvent({
      seq: 2,
      at: 200,
      actor: { session: "worker-session", roleId: null, agent: null, relation: "descendant" },
      tool: "RAW_TOOL_ARG_SECRET",
      step: 3,
      callSeq: 4,
      sessionSeq: 5,
      graph: { graph: "RAW_GRAPH_SECRET", node: "RAW_NODE_SECRET", attempt: "RAW_ATTEMPT_SECRET" },
      loader: "native-skill",
      kind: "skill",
      name: "missing-skill",
      success: false,
      error: "not-found",
      turn: 2,
      beforeFirstWrite: false,
      beforeFirstWriteInTurn: true,
      beforeFirstGraphDeclare: false,
    });
    const early = assetEvent({
      seq: 1,
      at: 100,
      name: "first-reference",
      beforeFirstWriteInTurn: true,
    });
    const third = assetEvent({
      seq: 3,
      at: 300,
      loader: "native-skill-invocation",
      kind: "skill",
      name: "invoked-skill",
      beforeFirstWrite: true,
      beforeFirstGraphDeclare: true,
    });
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session(), childSession()],
      assetEvents: [late, early, third],
    }));
    expect(evidence.assets).toMatchObject({ total: 3, stored: 3, shown: 3, complete: true });
    expect(evidence.assets!.events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(evidence.assets!.events).toEqual([
      {
        seq: 1, at: 100,
        session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary",
        kind: "reference", name: "first-reference", success: true,
        loader: "role-reference", turn: 1, beforeFirstWriteInTurn: true,
      },
      {
        seq: 2, at: 200,
        session: "worker-session", roleId: null, agent: null, relation: "descendant",
        kind: "skill", name: "missing-skill", success: false, error: "not-found",
        loader: "native-skill", turn: 2,
        beforeFirstWrite: false, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
      },
      {
        seq: 3, at: 300,
        session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary",
        kind: "skill", name: "invoked-skill", success: true,
        loader: "native-skill-invocation", turn: 1,
        beforeFirstWrite: true, beforeFirstGraphDeclare: true,
      },
    ]);
    for (const event of evidence.assets!.events) {
      expect(event).not.toHaveProperty("tool");
      expect(event).not.toHaveProperty("step");
      expect(event).not.toHaveProperty("callSeq");
      expect(event).not.toHaveProperty("sessionSeq");
      expect(event).not.toHaveProperty("graph");
    }
    expect(evidence.assets!.events[0]).not.toHaveProperty("error");
    expect(evidence.assets!.events[0]).not.toHaveProperty("beforeFirstWrite");
    expect(evidence.assets!.events[0]).not.toHaveProperty("beforeFirstGraphDeclare");
    expect(evidence.assets!.events[2]).not.toHaveProperty("beforeFirstWriteInTurn");
    expect(JSON.stringify(evidence)).not.toContain("RAW_");
  });

  it("keeps primary-session events first under the 64-event cap and flags the truncation", () => {
    const events: AssetEvent[] = [];
    for (let seq = 1; seq <= 60; seq++) {
      events.push(assetEvent({
        seq,
        actor: { session: "worker-session", roleId: "fixture", agent: "worker-session-agent", relation: "descendant" },
        name: `child-${seq}`,
      }));
    }
    for (let seq = 61; seq <= 70; seq++) {
      events.push(assetEvent({ seq, name: `primary-${seq}` }));
    }
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session(), childSession()],
      assetEvents: events,
    }));
    expect(evidence.assets).toMatchObject({
      total: 70, stored: 70, shown: MAX_EVIDENCE_ASSET_EVENTS, complete: false,
    });
    const shownSeqs = evidence.assets!.events.map((event) => event.seq);
    expect(shownSeqs).toHaveLength(64);
    expect(shownSeqs.slice(0, 54)).toEqual(Array.from({ length: 54 }, (_, index) => index + 1));
    expect(shownSeqs.slice(54)).toEqual([61, 62, 63, 64, 65, 66, 67, 68, 69, 70]);
    expect(evidence.assets!.events.filter((event) => event.relation === "primary")).toHaveLength(10);
    expect(evidence.assets!.events.some((event) => event.name === "child-55")).toBe(false);
    expect(evidence.complete).toBe(false);
    expect(evidence.truncated.assets).toBe(true);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("marks assets incomplete when the upstream 256-event cap already dropped events", () => {
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session()],
      assetEvents: [assetEvent({ seq: 1 }), assetEvent({ seq: 2 })],
    }, { assetTotal: 300, assetStored: 2 }));
    expect(evidence.assets).toMatchObject({
      total: 300, stored: 2, shown: 2, complete: false,
    });
    expect(evidence.assets!.events).toHaveLength(2);
    expect(evidence.truncated.assets).toBe(true);
    expect(evidence.complete).toBe(false);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });
});

describe("benchmark trace evidence graphs", () => {
  it("exposes node agent, status and outcome for every node status", () => {
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session()],
      graphs: [graph({
        id: "graph-full",
        phase: "executing",
        attempts: 2,
        stopReason: "loop-exhausted",
        origin: { session: "origin-session-secret", agent: "origin-agent", relation: "primary" },
        nodes: [
          { id: "n1", agent: "fixture--a", status: "pending" },
          { id: "n2", agent: "fixture--b", status: "dispatched" },
          { id: "n3", agent: "fixture--c", status: "settled", outcome: "pass" },
          { id: "n4", agent: "fixture--d", status: "cancelled", outcome: "stopped" },
        ],
        edges: [{ from: "EDGE_FROM_SECRET", to: "EDGE_TO_SECRET", outcome: "EDGE_OUTCOME_SECRET" }],
        loopGroups: [{
          id: "LOOP_GROUP_SECRET", nodes: ["LG_NODE_SECRET"], maxTraversals: 1,
          continuationOutcome: "LOOP_CONTINUATION_SECRET", exitOutcome: "LOOP_EXIT_SECRET", traversals: 1,
        }],
        terminalOutcomes: [{ node: "TERMINAL_NODE_SECRET", outcome: "TERMINAL_OUTCOME_SECRET" }],
      }), graph({
        id: "graph-second",
        phase: "complete",
        nodes: [{ id: "only", agent: "fixture--worker", status: "settled" }],
        origin: { session: "origin-session-secret", relation: "descendant" },
      })],
    }));
    expect(evidence.graphs).toEqual({
      total: 2,
      shown: 2,
      complete: true,
      entries: [
        {
          id: "graph-full", phase: "executing", attempts: 2, nodesTotal: 4,
          nodes: [
            { id: "n1", agent: "fixture--a", status: "pending" },
            { id: "n2", agent: "fixture--b", status: "dispatched" },
            { id: "n3", agent: "fixture--c", status: "settled", outcome: "pass" },
            { id: "n4", agent: "fixture--d", status: "cancelled", outcome: "stopped" },
          ],
          nodesTruncated: false,
          origin: { agent: "origin-agent", relation: "primary" },
          stopReason: "loop-exhausted",
        },
        {
          id: "graph-second", phase: "complete", attempts: 1, nodesTotal: 1,
          nodes: [{ id: "only", agent: "fixture--worker", status: "settled" }],
          nodesTruncated: false,
          origin: { agent: null, relation: "descendant" },
        },
      ],
    });
    const text = JSON.stringify(evidence);
    for (const sentinel of [
      "origin-session-secret", "EDGE_FROM_SECRET", "EDGE_TO_SECRET", "EDGE_OUTCOME_SECRET",
      "LOOP_GROUP_SECRET", "LG_NODE_SECRET", "LOOP_CONTINUATION_SECRET", "LOOP_EXIT_SECRET",
      "TERMINAL_NODE_SECRET", "TERMINAL_OUTCOME_SECRET",
    ]) {
      expect(text).not.toContain(sentinel);
    }
  });

  it("caps graphs at 8, nodes at 12 per graph and marks each truncation", () => {
    const cappedGraphs = buildBenchmarkTraceEvidence(withTrace({
      graphs: Array.from({ length: 10 }, (_, index) => graph({
        id: `g${index}`,
        nodes: [{ id: "n", agent: "a", status: "settled" }],
      })),
    }));
    expect(cappedGraphs.graphs).toMatchObject({ total: 10, shown: 8, complete: false });
    expect(cappedGraphs.graphs.entries.map((entry) => entry.id)).toEqual(
      Array.from({ length: 8 }, (_, index) => `g${index}`),
    );
    expect(cappedGraphs.truncated.graphs).toBe(true);
    expect(cappedGraphs.complete).toBe(false);
    expect(isTraceEvidenceTruncated(cappedGraphs)).toBe(true);

    const cappedNodes = buildBenchmarkTraceEvidence(withTrace({
      graphs: [graph({
        id: "wide",
        nodes: Array.from({ length: 13 }, (_, index) => ({
          id: `n${index}`, agent: `agent-${index}`, status: "settled" as const,
        })),
      })],
    }));
    expect(cappedNodes.graphs.entries[0]).toMatchObject({
      id: "wide", nodesTotal: 13, nodesTruncated: true,
    });
    expect(cappedNodes.graphs.entries[0]!.nodes).toHaveLength(12);
    expect(cappedNodes.graphs.complete).toBe(false);
    expect(cappedNodes.truncated.graphs).toBe(true);
    expect(isTraceEvidenceTruncated(cappedNodes)).toBe(true);

    const exactlyTwelve = buildBenchmarkTraceEvidence(withTrace({
      graphs: [graph({
        id: "fits",
        nodes: Array.from({ length: 12 }, (_, index) => ({
          id: `n${index}`, agent: "agent", status: "settled" as const,
        })),
      })],
    }));
    expect(exactlyTwelve.graphs.entries[0]!.nodesTruncated).toBe(false);
    expect(exactlyTwelve.graphs.complete).toBe(true);
    expect(isTraceEvidenceTruncated(exactlyTwelve)).toBe(false);
  });

  it("stays conservative when saved graphs or nodes reach the upstream schema caps", () => {
    const atGraphCap = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session()],
      graphs: Array.from({ length: 32 }, (_, index) => graph({
        id: `g${index}`,
        nodes: [{ id: "n", agent: "a", status: "settled" }],
      })),
    }));
    expect(atGraphCap.graphs.shown).toBe(8);
    expect(atGraphCap.graphs.total).toBe(32);
    expect(atGraphCap.graphs.complete).toBe(false);
    expect(atGraphCap.truncated.graphs).toBe(true);
    expect(isTraceEvidenceTruncated(atGraphCap)).toBe(true);

    const atNodeCap = buildBenchmarkTraceEvidence(withTrace({
      graphs: [graph({
        id: "deep",
        nodes: Array.from({ length: 64 }, (_, index) => ({
          id: `n${index}`, agent: "agent", status: "settled" as const,
        })),
      })],
    }));
    expect(atNodeCap.graphs.entries[0]).toMatchObject({
      nodesTotal: 64, nodesTruncated: true,
    });
    expect(atNodeCap.graphs.entries[0]!.nodes).toHaveLength(12);
    expect(atNodeCap.graphs.complete).toBe(false);
    expect(atNodeCap.truncated.graphs).toBe(true);
    expect(isTraceEvidenceTruncated(atNodeCap)).toBe(true);
  });

  it("keeps an empty graph section complete", () => {
    const evidence = buildBenchmarkTraceEvidence(withTrace({ graphs: [] }));
    expect(evidence.graphs).toEqual({ total: 0, shown: 0, complete: true, entries: [] });
    expect(evidence.complete).toBe(true);
  });
});

describe("benchmark trace evidence writes", () => {
  it("classifies delivery, control, external and unknown write/delete events", () => {
    const childActor = {
      session: "worker-session", roleId: "child-role", agent: "child-agent", relation: "descendant" as const,
    };
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session(), childSession()],
      fileEvents: [
        fileEvent({ seq: 1, at: 500, tool: "write", op: "write", path: "src/impl.ts" }),
        fileEvent({ seq: 2, at: 300, tool: "delete", op: "delete", path: "src/old.ts" }),
        fileEvent({ seq: 3, at: 100, tool: "write", op: "write", path: ".rolebox/probe.txt" }),
        fileEvent({ seq: 4, at: 50, tool: "write", op: "write", path: ".git/HEAD" }),
        fileEvent({ seq: 5, at: 20, tool: "write", op: "write", path: "~long/hashed-workspace-path" }),
        fileEvent({ seq: 6, at: 10, tool: "write", op: "write", workspace: false, path: "~external/hash" }),
        fileEvent({ seq: 7, at: 5, tool: "read", op: "read", path: "src/impl.ts" }),
        fileEvent({ seq: 8, at: 4, tool: "other", op: "other", path: "src/impl.ts" }),
        fileEvent({
          seq: 9, at: 900, actor: childActor, tool: "write", op: "write", path: ".git/worker-lock",
        }),
        fileEvent({
          seq: 10, at: 950,
          actor: { session: "read-only-session", roleId: "fixture", agent: "reader", relation: "other" },
          tool: "read", op: "read", path: "src/read.ts",
        }),
        fileEvent({
          seq: 11, at: 960,
          actor: { session: "worker-session", roleId: "fixture", agent: "different-agent", relation: "descendant" },
          tool: "read", op: "read", path: "src/read.ts",
        }),
      ],
    }));
    expect(evidence.writes).toEqual({
      complete: true,
      totalEvents: 11,
      storedEvents: 11,
      sessions: [
        {
          session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary",
          deliveryWrites: 2, controlWrites: 2, externalWrites: 1, unknownWrites: 1,
          firstDeliveryWriteAt: 300,
        },
        {
          session: "worker-session", roleId: "child-role", agent: "child-agent", relation: "descendant",
          deliveryWrites: 0, controlWrites: 1, externalWrites: 0, unknownWrites: 0,
        },
      ],
    });
    expect(evidence.writes.sessions[1]).not.toHaveProperty("firstDeliveryWriteAt");
    expect(evidence.complete).toBe(true);
    expect(isTraceEvidenceTruncated(evidence)).toBe(false);
  });

  it("orders the primary row first and caps write rows at 16", () => {
    const sessions: Session[] = [session()];
    const fileEvents: FileEvent[] = [];
    for (let index = 0; index < 19; index++) {
      sessions.push(childSession(`worker-${index}`));
      fileEvents.push(fileEvent({
        seq: index + 1,
        at: index + 1,
        actor: {
          session: `worker-${index}`, roleId: "fixture", agent: `worker-${index}-agent`, relation: "descendant",
        },
        path: `src/worker-${index}.ts`,
      }));
    }
    fileEvents.push(fileEvent({
      seq: 20, at: 20, path: "src/primary.ts",
    }));
    const evidence = buildBenchmarkTraceEvidence(withTrace({ sessions, fileEvents }));
    expect(evidence.writes).toMatchObject({
      complete: false, totalEvents: 20, storedEvents: 20,
    });
    expect(evidence.writes.sessions).toHaveLength(MAX_EVIDENCE_WRITE_SESSIONS);
    expect(evidence.writes.sessions.map((row) => row.session)).toEqual([
      "primary-session",
      ...Array.from({ length: 15 }, (_, index) => `worker-${index}`),
    ]);
    expect(evidence.truncated.writes).toBe(true);
    expect(evidence.complete).toBe(false);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("marks writes incomplete when upstream file events overflow the stored cap", () => {
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session()],
      fileEvents: [fileEvent({ seq: 1, at: 10 })],
    }, { fileTotal: 300, fileStored: 1 }));
    expect(evidence.writes).toMatchObject({
      complete: false, totalEvents: 300, storedEvents: 1,
    });
    expect(evidence.writes.sessions).toHaveLength(1);
    expect(evidence.truncated.writes).toBe(true);
    expect(evidence.complete).toBe(false);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("reports complete empty writes when no write or delete events were observed", () => {
    const evidence = buildBenchmarkTraceEvidence(withTrace({
      sessions: [session()],
      fileEvents: [fileEvent({ seq: 1, at: 10, op: "read", tool: "read", path: "src/impl.ts" })],
    }));
    expect(evidence.writes).toEqual({ complete: true, totalEvents: 1, storedEvents: 1, sessions: [] });
    expect(evidence.complete).toBe(true);
  });
});

describe("benchmark trace evidence privacy", () => {
  it("projects no paths, prompts, model text, raw tool arguments or non-projected observation fields", () => {
    const value = withTrace({
      turns: { count: 2, completed: 2 },
      tools: { total: 3, errors: 0, byName: { PROMPT_SECRET_TOOL: 3 } },
      team: { reported: false, teams: 0, members: 0, peerSessions: 0, events: 0, peerMessages: 0, turns: 0, deliveries: 0, errors: 0 },
      loops: [{
        phase: "complete", agent: "/Users/example/LOOP_AGENT_SECRET", total: 1, current: 1, rounds: 1, failed: false,
      }],
      memory: { available: true, total: 1, byScope: { MEMORY_SECRET: 1 } },
      functions: {
        active: ["FUNCTION_SECRET"], sessions: 1,
        states: { STATE_SECRET: { phase: "active", turn: 1, evidence: ["EVIDENCE_SECRET"], tools: ["TOOL_SECRET"] } },
      },
      hooks: {
        HOOK_SECRET: { roleId: "ROLE_SECRET", events: ["EVENT_SECRET"], invocations: 1, failures: 0 },
      },
      skills: { loaded: ["MODEL_TEXT_SECRET"] },
      references: { loaded: ["REFERENCE_TEXT_SECRET"] },
      sessions: [session({
        tools: { total: 1, errors: 0, byName: { BYNAME_SECRET: 1 } },
        graph: { graph: "SESSION_GRAPH_SECRET", node: "SESSION_NODE_SECRET", attempt: "SESSION_ATTEMPT_SECRET" },
      })],
      graphs: [graph({
        id: "graph-a",
        origin: { session: "ORIGIN_SESSION_SECRET", agent: "origin-agent", relation: "primary" },
        nodes: [{ id: "node-1", agent: "agent-1", status: "settled", outcome: "done" }],
        edges: [{ from: "EDGE_FROM_SECRET", to: "EDGE_TO_SECRET", outcome: "EDGE_OUTCOME_SECRET" }],
        loopGroups: [{
          id: "LOOP_GROUP_SECRET", nodes: ["LG_NODE_SECRET"], maxTraversals: 1,
          continuationOutcome: "LOOP_CONTINUATION_SECRET", exitOutcome: "LOOP_EXIT_SECRET", traversals: 1,
        }],
        terminalOutcomes: [{ node: "TERMINAL_NODE_SECRET", outcome: "TERMINAL_OUTCOME_SECRET" }],
      })],
      fileEvents: [fileEvent({
        seq: 1, at: 10,
        tool: "RAW_TOOL_ARG_SECRET",
        path: "/Users/example/private/secret-file.ts",
        version: "FILE_VERSION_SECRET",
        lastMutation: {
          seq: 1, session: "LAST_MUTATION_SESSION_SECRET", roleId: null, agent: null,
          op: "write", version: "LAST_MUTATION_VERSION_SECRET",
        },
      })],
      assetEvents: [assetEvent({
        seq: 1, at: 10,
        tool: "ASSET_TOOL_SECRET",
        name: "asset-visible",
        step: 7, callSeq: 8, sessionSeq: 9,
        graph: { graph: "ASSET_GRAPH_SECRET", node: "ASSET_NODE_SECRET", attempt: "ASSET_ATTEMPT_SECRET" },
      })],
    });
    const evidence = buildBenchmarkTraceEvidence(value);
    const text = JSON.stringify(evidence);
    expect(text).toContain("asset-visible");
    for (const sentinel of [
      "PROMPT_SECRET_TOOL", "LOOP_AGENT_SECRET", "MEMORY_SECRET", "FUNCTION_SECRET", "STATE_SECRET",
      "EVIDENCE_SECRET", "TOOL_SECRET", "HOOK_SECRET", "ROLE_SECRET", "EVENT_SECRET",
      "MODEL_TEXT_SECRET", "REFERENCE_TEXT_SECRET", "BYNAME_SECRET", "SESSION_GRAPH_SECRET",
      "SESSION_NODE_SECRET", "SESSION_ATTEMPT_SECRET", "ORIGIN_SESSION_SECRET",
      "EDGE_FROM_SECRET", "EDGE_TO_SECRET", "EDGE_OUTCOME_SECRET", "LOOP_GROUP_SECRET",
      "LG_NODE_SECRET", "LOOP_CONTINUATION_SECRET", "LOOP_EXIT_SECRET", "TERMINAL_NODE_SECRET",
      "TERMINAL_OUTCOME_SECRET", "RAW_TOOL_ARG_SECRET", "FILE_VERSION_SECRET", "LAST_MUTATION",
      "ASSET_TOOL_SECRET", "ASSET_GRAPH_SECRET", "ASSET_NODE_SECRET", "ASSET_ATTEMPT_SECRET",
      "/Users/", "/home/", "/tmp/", "secret-file", "private",
    ]) {
      expect(text, sentinel).not.toContain(sentinel);
    }
    expect(text).not.toMatch(/"path"\s*:/);
    expect(text).not.toContain("src/");
    expect(text).not.toContain(".rolebox/");
    expect(text).not.toContain(".git/");

    const allowed = {
      top: ["version", "complete", "primary", "assets", "graphs", "writes", "truncated"],
      primary: ["session", "roleId", "agent"],
      assets: ["total", "stored", "shown", "complete", "events"],
      event: [
        "seq", "at", "session", "roleId", "agent", "relation", "kind", "name", "success",
        "error", "loader", "turn", "beforeFirstWrite", "beforeFirstWriteInTurn", "beforeFirstGraphDeclare",
      ],
      graphs: ["total", "shown", "complete", "entries"],
      graph: ["id", "phase", "attempts", "nodesTotal", "nodes", "nodesTruncated", "origin", "stopReason"],
      node: ["id", "agent", "status", "outcome"],
      origin: ["agent", "relation"],
      writes: ["complete", "totalEvents", "storedEvents", "sessions"],
      row: [
        "session", "roleId", "agent", "relation", "deliveryWrites", "controlWrites",
        "externalWrites", "unknownWrites", "firstDeliveryWriteAt",
      ],
      truncated: ["assets", "graphs", "writes", "timing", "detail"],
    } as const;
    const expectKeys = (record: object, keys: readonly string[], label: string) => {
      for (const key of Object.keys(record)) {
        expect(keys, `${label}.${key}`).toContain(key);
      }
    };
    expectKeys(evidence, allowed.top, "evidence");
    if (evidence.primary !== null) expectKeys(evidence.primary, allowed.primary, "primary");
    if (evidence.assets !== undefined) {
      expectKeys(evidence.assets, allowed.assets, "assets");
      for (const event of evidence.assets.events) expectKeys(event, allowed.event, "event");
    }
    expectKeys(evidence.graphs, allowed.graphs, "graphs");
    for (const entry of evidence.graphs.entries) {
      expectKeys(entry, allowed.graph, "graph");
      for (const node of entry.nodes) expectKeys(node, allowed.node, "node");
      if (entry.origin !== undefined) expectKeys(entry.origin, allowed.origin, "origin");
    }
    expectKeys(evidence.writes, allowed.writes, "writes");
    for (const row of evidence.writes.sessions) expectKeys(row, allowed.row, "row");
    expectKeys(evidence.truncated, allowed.truncated, "truncated");
  });
});

// ---- deterministic budget fitting ----

function sizedObservations(options: {
  primaryEvents?: number;
  childEvents?: number;
  eventLabelLength?: number;
  graphCount?: number;
  graphNodeCount?: number;
  graphLabelLength?: number;
  writeSessions?: number;
  primaryWrites?: number;
  primaryOriginIndex?: number;
}): BenchmarkObservations {
  const {
    primaryEvents = 0,
    childEvents = 0,
    eventLabelLength = 200,
    graphCount = 0,
    graphNodeCount = 0,
    graphLabelLength = 30,
    writeSessions = 0,
    primaryWrites = 0,
    primaryOriginIndex,
  } = options;
  const sessions: Session[] = [session()];
  for (let index = 0; index < writeSessions; index++) {
    sessions.push(childSession(`worker-${index}`, { agent: "agent" }));
  }
  const assetEvents: AssetEvent[] = [];
  const totalEvents = primaryEvents + childEvents;
  for (let index = 0; index < totalEvents; index++) {
    const isPrimary = index < primaryEvents;
    assetEvents.push(assetEvent({
      seq: index + 1,
      at: (index + 1) * 10,
      actor: {
        session: isPrimary ? "primary-session" : `worker-${index % Math.max(1, writeSessions)}`,
        roleId: "r".repeat(eventLabelLength),
        agent: "a".repeat(eventLabelLength),
        relation: isPrimary ? "primary" : "descendant",
      },
      name: "x".repeat(eventLabelLength),
    }));
  }
  const fileEvents: FileEvent[] = [];
  let seq = 1;
  for (let index = 0; index < writeSessions; index++) {
    for (let write = 0; write < 3; write++) {
      fileEvents.push(fileEvent({
        seq: seq++,
        at: seq * 10,
        actor: {
          session: `worker-${index}`, roleId: "fixture", agent: "agent", relation: "descendant",
        },
        path: `src/f${index}-${write}.ts`,
      }));
    }
  }
  for (let write = 0; write < primaryWrites; write++) {
    fileEvents.push(fileEvent({
      seq: seq++,
      at: seq * 10,
      path: `src/p${write}.ts`,
    }));
  }
  const graphs: Graph[] = Array.from({ length: graphCount }, (_, graphIndex) => graph({
    id: `g-${graphIndex}`,
    attempts: 1,
    nodes: Array.from({ length: graphNodeCount }, (_, nodeIndex) => ({
      id: `${"n".repeat(graphLabelLength)}${nodeIndex}`,
      agent: `${"g".repeat(graphLabelLength)}${nodeIndex}`,
      status: "settled" as const,
      outcome: "done",
    })),
    origin: {
      session: primaryOriginIndex !== undefined && graphIndex !== primaryOriginIndex
        ? "worker-0"
        : "primary-session",
      agent: "g".repeat(graphLabelLength),
      relation: primaryOriginIndex !== undefined && graphIndex !== primaryOriginIndex
        ? "descendant"
        : "primary",
    },
    stopReason: "loop-exhausted",
  }));
  return withTrace({
    sessions,
    graphs,
    fileEvents,
    ...(assetEvents.length > 0 ? { assetEvents } : {}),
  });
}

const flagName = (evidence: BenchmarkTraceEvidence) =>
  Object.entries(evidence.truncated).filter(([, value]) => value).map(([key]) => key).sort();

describe("benchmark trace evidence budget fitting", () => {
  const budget = (evidence: BenchmarkTraceEvidence) => JSON.stringify(evidence).length;

  it("trim 1 (detail): drops loader and graph metadata while keeping timing and sections complete", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 24, eventLabelLength: 170,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["detail"]);
    expect(evidence.complete).toBe(false);
    expect(evidence.truncated).toMatchObject({ assets: false, graphs: false, writes: false, timing: false, detail: true });
    expect(evidence.assets).toMatchObject({ shown: 24, complete: true });
    expect(evidence.graphs.complete).toBe(true);
    expect(evidence.writes.complete).toBe(true);
    expect(evidence.assets!.events).toHaveLength(24);
    for (const event of evidence.assets!.events) {
      expect(event).not.toHaveProperty("loader");
      expect(event).toHaveProperty("at");
    }
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("trim 1 (detail): also drops graph attempts, origin and stopReason", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 24, eventLabelLength: 160,
      graphCount: 1, graphNodeCount: 1, graphLabelLength: 80,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(evidence.truncated.detail).toBe(true);
    expect(evidence.truncated.graphs).toBe(false);
    const entry = evidence.graphs.entries[0]!;
    expect(entry).not.toHaveProperty("attempts");
    expect(entry).not.toHaveProperty("origin");
    expect(entry).not.toHaveProperty("stopReason");
    expect(entry.nodes).toHaveLength(1);
    expect(evidence.graphs.complete).toBe(true);
  });

  it("trim 2 (timing): drops at and firstDeliveryWriteAt only after the detail downgrade", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 24, eventLabelLength: 174,
      primaryWrites: 1,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["detail", "timing"]);
    expect(evidence.complete).toBe(false);
    expect(evidence.assets).toMatchObject({ shown: 24, complete: true });
    expect(evidence.graphs.complete).toBe(true);
    expect(evidence.writes.complete).toBe(true);
    for (const event of evidence.assets!.events) {
      expect(event).not.toHaveProperty("at");
      expect(event).not.toHaveProperty("loader");
    }
    for (const row of evidence.writes.sessions) {
      expect(row).not.toHaveProperty("firstDeliveryWriteAt");
    }
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("trim 3 (graph nodes): keeps at most four nodes per graph and marks nodesTruncated", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 2, eventLabelLength: 20,
      graphCount: 6, graphNodeCount: 12, graphLabelLength: 80,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["detail", "graphs", "timing"]);
    expect(evidence.graphs.shown).toBe(6);
    expect(evidence.graphs.complete).toBe(false);
    expect(evidence.assets).toMatchObject({ shown: 2, complete: true });
    expect(evidence.writes.complete).toBe(true);
    expect(evidence.truncated.assets).toBe(false);
    expect(evidence.truncated.writes).toBe(false);
    for (const entry of evidence.graphs.entries) {
      expect(entry.nodes).toHaveLength(4);
      expect(entry.nodesTotal).toBe(12);
      expect(entry.nodesTruncated).toBe(true);
    }
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("trim 4 (asset scope): keeps only primary-session events and flags assets", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 6, childEvents: 40, eventLabelLength: 40,
      writeSessions: 1,
      graphCount: 8, graphNodeCount: 5, graphLabelLength: 30,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["assets", "detail", "graphs", "timing"]);
    expect(evidence.assets).toMatchObject({ shown: 6, complete: false });
    expect(evidence.assets!.events).toHaveLength(6);
    expect(evidence.assets!.events.every((event) => event.relation === "primary")).toBe(true);
    expect(evidence.writes.complete).toBe(true);
    expect(evidence.truncated.writes).toBe(false);
    expect(evidence.graphs.shown).toBe(8);
    expect(evidence.graphs.entries.every((entry) => entry.nodes.length <= 4 && entry.nodesTruncated)).toBe(true);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("trim 5 (write scope): keeps the primary row plus four others and flags writes", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 32, eventLabelLength: 80,
      writeSessions: 12, primaryWrites: 2,
      graphCount: 3, graphNodeCount: 8, graphLabelLength: 60,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["assets", "detail", "graphs", "timing", "writes"]);
    expect(evidence.graphs.shown).toBe(3);
    expect(evidence.writes.sessions).toHaveLength(5);
    expect(evidence.writes.sessions[0]!.session).toBe("primary-session");
    expect(evidence.writes.complete).toBe(false);
    expect(evidence.assets).toMatchObject({ shown: 32, complete: false });
    for (const row of evidence.writes.sessions) {
      expect(row).not.toHaveProperty("firstDeliveryWriteAt");
    }
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("trim 6 (graph scope): keeps two entries with primary-origin graphs first", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 44, eventLabelLength: 60,
      writeSessions: 8, primaryWrites: 2,
      graphCount: 3, graphNodeCount: 8, graphLabelLength: 20,
      primaryOriginIndex: 1,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["assets", "detail", "graphs", "timing", "writes"]);
    expect(evidence.graphs.shown).toBe(2);
    expect(evidence.graphs.entries.map((entry) => entry.id)).toEqual(["g-1", "g-0"]);
    expect(evidence.assets).toMatchObject({ shown: 44, complete: false });
    expect(evidence.writes.sessions).toHaveLength(5);
    for (const entry of evidence.graphs.entries) {
      expect(entry.nodes).toHaveLength(4);
    }
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("trim 7 (final safety): clears asset events and never exceeds the budget", () => {
    const evidence = buildBenchmarkTraceEvidence(sizedObservations({
      primaryEvents: 40, eventLabelLength: 100, primaryWrites: 2,
    }));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(flagName(evidence)).toEqual(["assets", "detail", "graphs", "timing", "writes"]);
    expect(evidence.assets).toMatchObject({ shown: 0, complete: false, events: [] });
    expect(evidence.writes.sessions).toHaveLength(1);
    expect(evidence.writes.complete).toBe(false);
    expect(evidence.graphs.entries).toEqual([]);
    expect(evidence.graphs.complete).toBe(false);
    expect(evidence.complete).toBe(false);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
  });

  it("never exceeds the budget for any structurally capped input", () => {
    const maximal = sizedObservations({
      primaryEvents: 64, eventLabelLength: 200,
      writeSessions: 20, primaryWrites: 1,
      graphCount: 10, graphNodeCount: 12, graphLabelLength: 198,
      primaryOriginIndex: 2,
    });
    const evidence = buildBenchmarkTraceEvidence(maximal);
    expect(JSON.stringify(buildBenchmarkTraceEvidence(maximal))).toBe(JSON.stringify(evidence));
    expect(budget(evidence)).toBeLessThanOrEqual(TRACE_EVIDENCE_BUDGET);
    expect(evidence.assets!.shown).toBeLessThanOrEqual(64);
    expect(evidence.graphs.shown).toBeLessThanOrEqual(8);
    expect(evidence.writes.sessions.length).toBeLessThanOrEqual(16);
    expect(evidence.graphs.entries.every((entry) => entry.nodes.length <= 12)).toBe(true);
    expect(isTraceEvidenceTruncated(evidence)).toBe(true);
    expect(evidence.complete).toBe(false);
  });
});

describe("benchmark trace evidence truncation predicate", () => {
  const clean: BenchmarkTraceEvidence = {
    version: 1,
    complete: true,
    primary: null,
    graphs: { total: 0, shown: 0, complete: true, entries: [] },
    writes: { complete: true, totalEvents: 0, storedEvents: 0, sessions: [] },
    truncated: { assets: false, graphs: false, writes: false, timing: false, detail: false },
  };

  it("is false only when every applicable section and flag is complete and clean", () => {
    expect(isTraceEvidenceTruncated(clean)).toBe(false);
    expect(isTraceEvidenceTruncated({ ...clean, truncated: { ...clean.truncated, assets: true } })).toBe(true);
    expect(isTraceEvidenceTruncated({ ...clean, truncated: { ...clean.truncated, graphs: true } })).toBe(true);
    expect(isTraceEvidenceTruncated({ ...clean, truncated: { ...clean.truncated, writes: true } })).toBe(true);
    expect(isTraceEvidenceTruncated({ ...clean, truncated: { ...clean.truncated, timing: true } })).toBe(true);
    expect(isTraceEvidenceTruncated({ ...clean, truncated: { ...clean.truncated, detail: true } })).toBe(true);
    expect(isTraceEvidenceTruncated({ ...clean, complete: false })).toBe(false);
    expect(isTraceEvidenceTruncated({
      ...clean, graphs: { ...clean.graphs, complete: false },
    })).toBe(true);
    expect(isTraceEvidenceTruncated({
      ...clean, writes: { ...clean.writes, complete: false },
    })).toBe(true);
    expect(isTraceEvidenceTruncated({
      ...clean,
      assets: { total: 1, stored: 1, shown: 1, complete: false, events: [] },
    })).toBe(true);
    expect(isTraceEvidenceTruncated({
      ...clean,
      assets: { total: 0, stored: 0, shown: 0, complete: true, events: [] },
    })).toBe(false);
  });
});
