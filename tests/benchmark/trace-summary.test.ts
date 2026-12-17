import { describe, expect, it } from "vitest";
import {
  TRACE_SUMMARY_BUDGET,
  buildBenchmarkTraceSummary,
  isTraceSummaryTruncated,
  type BenchmarkTraceSummary,
} from "../../src/benchmark/trace-summary.ts";
import type { BenchmarkObservations } from "../../src/benchmark/observations.ts";
import { observations } from "./fixtures/records.ts";

const HASH = `v1:${"a".repeat(16)}`;

function session(overrides: Partial<BenchmarkObservations["sessions"][number]> = {}) {
  return {
    session: "primary-session",
    parent: null,
    primary: true,
    kind: "primary" as const,
    relation: "primary" as const,
    roleId: "fixture",
    roleSource: "primary-role" as const,
    agent: "fixture",
    agentSource: "primary-role" as const,
    lineageSource: "primary" as const,
    tools: { total: 0, errors: 0, byName: {} },
    files: {
      reads: 0, writes: 0, deletes: 0, repeatedReads: 0,
      changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
    },
    ...overrides,
  };
}

function graph(overrides: Record<string, unknown> = {}) {
  return {
    id: "graph-a",
    phase: "complete" as const,
    attempts: 1,
    loops: 0,
    nodes: [{ id: "work", agent: "fixture--worker", status: "settled" as const, outcome: "done" }],
    edges: [],
    loopGroups: [],
    terminalOutcomes: [],
    ...overrides,
  };
}

function event(overrides: Partial<BenchmarkObservations["fileEvents"][number]> = {}) {
  return {
    seq: 1,
    at: 5,
    actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" as const },
    tool: "read",
    op: "read" as const,
    workspace: true,
    path: "src/impl.ts",
    version: HASH,
    exists: true,
    result: "ok" as const,
    readClass: "first" as const,
    fresh: false,
    independent: false,
    ...overrides,
  };
}

function rich() {
  const sessions = [
    session({
      session: "worker-session", parent: "primary-session", primary: false, kind: "subagent", relation: "descendant",
      roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
      lineageSource: "subagent-start",
      graph: { graph: "outer", node: "produce", attempt: "produce#1" },
      tools: { total: 3, errors: 1, byName: { edit: 1, read: 2, write: 3 } },
      files: { reads: 2, writes: 1, deletes: 0, repeatedReads: 1, changedReads: 1, freshReads: 2, independentReads: 1, finalReads: 1, errors: 1 },
    }),
    session({
      tools: { total: 5, errors: 0, byName: { bash: 2, read: 1, write: 2 } },
      files: { reads: 1, writes: 2, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 1, independentReads: 1, finalReads: 1, errors: 0 },
    }),
    session({
      session: "reviewer-session", parent: "worker-session", primary: false, kind: "subagent", relation: "descendant",
      roleId: "reviewer-role", roleSource: "role-catalog", agent: "reviewer-role", agentSource: "subagent-provider",
      lineageSource: "session-header",
      tools: { total: 2, errors: 0, byName: { read: 2 } },
      files: { reads: 2, writes: 0, deletes: 0, repeatedReads: 1, changedReads: 0, freshReads: 2, independentReads: 2, finalReads: 1, errors: 0 },
    }),
    session({
      session: "unknown-session", parent: null, primary: false, kind: "other", relation: "other",
      roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown", lineageSource: "unknown",
    }),
  ];
  const graphs = [
    graph({
      id: "outer", origin: { session: "primary-session", agent: "fixture", relation: "primary" },
    }),
    graph({
      id: "inner", nodes: [{ id: "deep", agent: "fixture--deep", status: "settled" }],
      origin: { session: "worker-session", agent: "fixture--worker", relation: "descendant" },
      stopReason: "loop-exhausted",
    }),
    graph({ id: "unattributed" }),
  ];
  const fileEvents = [
    event({ seq: 1, at: 1, op: "write", tool: "write", path: "src/impl.ts", readClass: undefined, fresh: undefined, independent: undefined }),
    event({ seq: 2, at: 2, readClass: "first", fresh: true, independent: false, final: false }),
    event({
      seq: 3, at: 3,
      actor: { session: "reviewer-session", roleId: "reviewer-role", agent: "reviewer-role", relation: "descendant" },
      readClass: "repeat", fresh: true, independent: true, final: true,
    }),
  ];
  const value = observations({
    graphs,
    sessions,
    fileEvents,
    trace: {
      sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true },
      sessions: { total: 4, stored: 4 },
      fileEvents: { total: 3, stored: 3 },
    },
  });
  return value;
}

describe("benchmark trace summary", () => {
  it("derives a bounded sparse summary from a current graph-only tree and caps graphs", () => {
    const sparse = observations({
      tools: { total: 9, errors: 2, byName: { read: 9 } },
      graphs: [
        graph({
          id: "a",
          nodes: [{ id: "n", agent: "worker", status: "settled", outcome: "done" }],
        }),
        graph({ id: "b", phase: "executing", attempts: 2, loops: 1, nodes: [] }),
      ],
    });
    const summary = buildBenchmarkTraceSummary(sparse);
    expect(summary).toEqual({
      version: 1,
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false },
      primary: null,
      sessions: [],
      graphs: [
        { id: "a", phase: "complete", nodes: 1, attempts: 1, origin: null, nested: false },
        { id: "b", phase: "executing", nodes: 0, attempts: 2, origin: null, nested: false },
      ],
      totals: {
        sessions: 0,
        graphs: 2,
        nestedGraphs: 0,
        // Top-level tool counts are not promoted into the session-derived
        // summary totals; only per-session totals count.
        tools: { total: 0, errors: 0 },
        files: {
          reads: 0, writes: 0, deletes: 0, repeatedReads: 0,
          changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
        },
      },
      truncated: { observations: false, sessions: false, graphs: false, detail: false },
    });
    expect("observationsVersion" in summary).toBe(false);
    expect(isTraceSummaryTruncated(summary)).toBe(false);

    // More than four graphs is bounded and visible without throwing.
    const many = buildBenchmarkTraceSummary(observations({
      graphs: Array.from({ length: 6 }, (_, index) => graph({ id: `g${index}` })),
    }));
    expect(many.graphs).toHaveLength(4);
    expect(many.totals.graphs).toBe(6);
    expect(many.truncated.graphs).toBe(true);
    expect(isTraceSummaryTruncated(many)).toBe(true);
  });

  it("derives per-session attribution, tool names, file counts, graph origin and nested totals", () => {
    const value = rich();
    const snapshot = JSON.stringify(value);
    const summary = buildBenchmarkTraceSummary(value);
    expect("observationsVersion" in summary).toBe(false);
    expect(summary.sources).toEqual({
      fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true,
    });
    expect(summary.primary).toEqual({ session: "primary-session", roleId: "fixture", agent: "fixture" });
    // Primary first, then input order; label fields are copied from the record.
    expect(summary.sessions.map(entry => entry.session)).toEqual([
      "primary-session", "worker-session", "reviewer-session", "unknown-session",
    ]);
    const primary = summary.sessions[0]!;
    expect(primary).toMatchObject({
      relation: "primary", roleId: "fixture", agent: "fixture", graph: null,
      declaredGraphs: 1,
      tools: { total: 5, errors: 0, byName: { bash: 2, read: 1, write: 2 } },
      files: { reads: 1, writes: 2, freshReads: 1, independentReads: 1, finalReads: 1 },
    });
    const worker = summary.sessions[1]!;
    expect(worker).toMatchObject({
      relation: "descendant", roleId: "fixture",
      graph: { graph: "outer", node: "produce", attempt: "produce#1" },
      declaredGraphs: 1,
      tools: { total: 3, errors: 1, byName: { edit: 1, read: 2, write: 3 } },
      files: { reads: 2, writes: 1, repeatedReads: 1, changedReads: 1, freshReads: 2, independentReads: 1, finalReads: 1, errors: 1 },
    });
    expect("roleSource" in worker).toBe(false);
    expect(summary.sessions[3]).toMatchObject({
      session: "unknown-session", relation: "other", roleId: null, agent: null, declaredGraphs: 0,
    });
    expect(summary.graphs).toEqual([
      {
        id: "outer", phase: "complete", nodes: 1, attempts: 1,
        origin: { session: "primary-session", relation: "primary", roleId: "fixture", agent: "fixture" },
        nested: false,
      },
      {
        id: "inner", phase: "complete", nodes: 1, attempts: 1,
        origin: { session: "worker-session", relation: "descendant", roleId: "fixture", agent: "fixture--worker" },
        nested: true, stopReason: "loop-exhausted",
      },
      {
        id: "unattributed", phase: "complete", nodes: 1, attempts: 1,
        origin: null, nested: false,
      },
    ]);
    expect(summary.totals).toEqual({
      sessions: 4,
      graphs: 3,
      nestedGraphs: 1,
      tools: { total: 10, errors: 1 },
      files: {
        reads: 2, writes: 1, deletes: 0, repeatedReads: 1,
        changedReads: 0, freshReads: 2, independentReads: 1, finalReads: 1, errors: 0,
      },
    });
    expect(summary.truncated).toEqual({ observations: false, sessions: false, graphs: false, detail: false });
    // Derivation is deterministic and never mutates the source tree.
    expect(buildBenchmarkTraceSummary(value)).toEqual(summary);
    expect(JSON.stringify(value)).toBe(snapshot);
  });

  it("preserves a control-stopped graph with cancelled nodes in the summary", () => {
    const value = observations({
      graphs: [graph({
        id: "stopped-graph",
        phase: "stopped",
        stopReason: "control-stopped",
        nodes: [{ id: "work", agent: "fixture--worker", status: "cancelled" }],
      })],
    });
    const summary = buildBenchmarkTraceSummary(value);
    expect(summary.graphs).toEqual([{
      id: "stopped-graph",
      phase: "stopped",
      nodes: 1,
      attempts: 1,
      origin: null,
      nested: false,
      stopReason: "control-stopped",
    }]);
    expect(summary.totals.graphs).toBe(1);
    // The summary never carries node-level content.
    expect(JSON.stringify(summary)).not.toContain("fixture--worker");
  });

  it("folds excess tool names into top four plus other and shortens/sanitizes labels", () => {
    const dirty = `\u0000bad\n${"x".repeat(100)}`;
    const value = observations({
      sessions: [
        session({
          session: dirty,
          roleId: dirty,
          agent: dirty,
          files: { reads: 1, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
          tools: {
            total: 30,
            errors: 0,
            byName: {
              a_tool: 5, b_tool: 4, c_tool: 3, d_tool: 2, e_tool: 2, f_tool: 1,
            },
          },
        }),
      ],
      fileEvents: [event()],
      trace: {
        sources: { fsObserved: true, subagentStart: false, sessionCreated: false, graphOrigin: false },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 1, stored: 1 },
      },
    });
    const summary = buildBenchmarkTraceSummary(value);
    const primary = summary.sessions[0]!;
    expect(primary.session.length).toBeLessThanOrEqual(32);
    expect(primary.session).not.toMatch(/[\u0000\n]/);
    expect(primary.roleId!.length).toBeLessThanOrEqual(32);
    expect(primary.agent!.length).toBeLessThanOrEqual(32);
    // Sorted by count descending then name; ties break deterministically; the
    // remaining names collapse into `other`.
    expect(primary.tools.byName).toEqual({ a_tool: 5, b_tool: 4, c_tool: 3, d_tool: 2, other: 3 });
    expect(primary.files).toMatchObject({ reads: 1, writes: 0 });
    // The summary carries no file paths or raw observation labels.
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("src/impl.ts");
    expect(serialized).not.toContain(dirty);
    expect(serialized).not.toContain("\u0000");
  });

  it("reports observation overflow and summary list caps through independent truncation flags", () => {
    const overflow = rich();
    overflow.trace = {
      ...overflow.trace,
      sessions: { total: 9, stored: 4 },
      fileEvents: { total: 300, stored: 3 },
    };
    const overflowed = buildBenchmarkTraceSummary(overflow);
    expect(overflowed.truncated).toEqual({ observations: true, sessions: false, graphs: false, detail: false });
    expect(isTraceSummaryTruncated(overflowed)).toBe(true);

    const manySessions = observations({
      sessions: Array.from({ length: 8 }, (_, index) => session({
        session: `session-${index}`,
        parent: index === 0 ? null : "session-0",
        primary: index === 0,
        kind: index === 0 ? "primary" : "subagent",
        relation: index === 0 ? "primary" : "descendant",
      })),
      graphs: Array.from({ length: 6 }, (_, index) => graph({ id: `g${index}` })),
    });
    const capped = buildBenchmarkTraceSummary(manySessions);
    expect(capped.sessions).toHaveLength(6);
    expect(capped.graphs).toHaveLength(4);
    expect(capped.totals.sessions).toBe(8);
    expect(capped.totals.graphs).toBe(6);
    expect(capped.truncated).toEqual({ observations: false, sessions: true, graphs: true, detail: false });
    expect(isTraceSummaryTruncated(capped)).toBe(true);
  });

  it("keeps a worst-case observation tree within the budget with deterministic trimming", () => {
    const label = (prefix: string) => prefix + "x".repeat(200 - prefix.length);
    const big = Number.MAX_SAFE_INTEGER;
    const files = {
      reads: big, writes: big, deletes: big, repeatedReads: big,
      changedReads: big, freshReads: big, independentReads: big, finalReads: big, errors: big,
    };
    const value = observations({
      sessions: Array.from({ length: 6 }, (_, index) => session({
        session: label(`s${index}`),
        parent: index === 0 ? null : label("p0"),
        primary: index === 0,
        kind: index === 0 ? "primary" : "subagent",
        relation: index === 0 ? "primary" : "descendant",
        roleId: label(`r${index}`),
        agent: label(`a${index}`),
        graph: { graph: label("g"), node: label("n"), attempt: label("t") },
        tools: { total: big, errors: big, byName: { [label("t")]: big, [label("u")]: big, [label("v")]: big, [label("w")]: big } },
        files,
      })),
      graphs: Array.from({ length: 4 }, (_, index) => graph({
        id: label(`g${index}`),
        attempts: big,
        origin: { session: label("s1"), agent: label("agent"), relation: "descendant" },
        stopReason: "loop-exhausted",
      })),
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: big, stored: 6 },
        fileEvents: { total: big, stored: 0 },
      },
    });
    const snapshot = JSON.stringify(value);
    const summary = buildBenchmarkTraceSummary(value);
    const serialized = JSON.stringify(summary);
    expect(serialized.length).toBeLessThanOrEqual(TRACE_SUMMARY_BUDGET);
    expect(serialized.length).toBeLessThanOrEqual(4_096);
    expect(summary.truncated.observations).toBe(true);
    expect(summary.truncated.detail).toBe(true);
    expect(summary.truncated.sessions).toBe(true);
    expect(summary.truncated.graphs).toBe(true);
    expect(summary.sessions.length).toBeLessThanOrEqual(3);
    expect(summary.graphs.length).toBeLessThanOrEqual(2);
    expect(isTraceSummaryTruncated(summary)).toBe(true);
    // Worst-case trimming still preserves the bounded core attribution.
    expect(summary.primary).not.toBeNull();
    expect(summary.primary!.session!.length).toBeLessThanOrEqual(32);
    // The budget is satisfied by trim step 3 (≤3 sessions / ≤2 graphs), before
    // step 4's 12-char label shortening: schema-bounded labels keep their full
    // 32-char cap. Step 4 stays as a defensive fallback if caps ever expand.
    expect(summary.primary!.session!.length).toBe(32);
    expect(summary.sessions[0]!.session.length).toBe(32);
    expect(summary.sessions[0]!.roleId!.length).toBe(32);
    expect(summary.graphs[0]!.id.length).toBe(32);
    expect(summary.sessions[0]!.files.finalReads).toBe(big);
    expect(summary.totals.sessions).toBe(6);
    expect(summary.totals.graphs).toBe(4);
    expect(summary.totals.nestedGraphs).toBe(4);
    expect(JSON.stringify(buildBenchmarkTraceSummary(value))).toBe(serialized);
    expect(JSON.stringify(value)).toBe(snapshot);
  });

  it("returns primary:null and keeps input order deterministic when no primary session exists", () => {
    const value = observations({
      sessions: [
        session({ session: "first-other", primary: false, kind: "other", relation: "other", roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown", lineageSource: "unknown" }),
        session({ session: "second-other", parent: "first-other", primary: false, kind: "subagent", relation: "other", roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown", lineageSource: "subagent-start" }),
      ],
      graphs: [graph({ id: "g", origin: { session: "first-other", relation: "other" } })],
    });
    const summary = buildBenchmarkTraceSummary(value);
    expect(summary.primary).toBeNull();
    expect(summary.sessions.map(entry => entry.session)).toEqual(["first-other", "second-other"]);
    expect(summary.graphs[0]).toMatchObject({ nested: true, origin: { session: "first-other", relation: "other", roleId: null, agent: null } });
    expect(summary.totals.nestedGraphs).toBe(1);
  });

  it("classifies each truncation flag and keeps the helper total", () => {
    const base: BenchmarkTraceSummary = {
      version: 1,
      sources: { fsObserved: false, subagentStart: false, sessionCreated: false, graphOrigin: false },
      primary: null,
      sessions: [],
      graphs: [],
      totals: {
        sessions: 0,
        graphs: 0,
        nestedGraphs: 0,
        tools: { total: 0, errors: 0 },
        files: { reads: 0, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      },
      truncated: { observations: false, sessions: false, graphs: false, detail: false },
    };
    expect(isTraceSummaryTruncated(base)).toBe(false);
    for (const flag of ["observations", "sessions", "graphs", "detail"] as const) {
      expect(isTraceSummaryTruncated({ ...base, truncated: { ...base.truncated, [flag]: true } }), flag).toBe(true);
    }
  });
});
