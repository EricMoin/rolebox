import { describe, expect, it } from "vitest";
import {
  OBSERVED_ROOTS,
  evaluateObservedAssertion,
  parseObservedSelector,
  resolveObservedValue,
} from "../../src/benchmark/observed.ts";
import { parseBenchmarkObservations } from "../../src/benchmark/observations.ts";
import { observations } from "./fixtures/records.ts";

function populated() {
  return observations({
    turns: { count: 3, completed: 2 },
    tools: { total: 4, errors: 1, byName: { read: 3, edit: 1 } },
    team: { reported: true, teams: 1, members: 2, peerSessions: 1, events: 3, peerMessages: 1, turns: 2, deliveries: 0, errors: 0 },
    graphs: [
      {
        id: "a",
        phase: "complete",
        attempts: 1,
        loops: 1,
        nodes: [
          { id: "n1", agent: "worker-a", status: "settled", outcome: "done" },
          { id: "n2", agent: "reviewer", status: "settled" },
        ],
        edges: [{ from: "n1", to: "n2", outcome: "done" }],
        loopGroups: [{
          id: "loop-a",
          nodes: ["n1", "n2"],
          maxTraversals: 3,
          continuationOutcome: "revise",
          exitOutcome: "approve",
          traversals: 2,
        }],
        terminalOutcomes: [{ node: "n2", outcome: "done" }],
        stopReason: "loop-exhausted",
      },
      {
        id: "b",
        phase: "executing",
        attempts: 0,
        loops: 1,
        nodes: [],
        edges: [],
        loopGroups: [],
        terminalOutcomes: [],
      },
    ],
    loops: [{ phase: "complete", agent: "fixture", total: 2, current: 2, rounds: 2, failed: false }],
    memory: { available: true, total: 2, byScope: { role: 2 } },
    functions: { active: ["checkpoint"], sessions: 1, states: { checkpoint: { phase: "active", turn: 1, evidence: ["E"], tools: ["read"] } } },
    hooks: { "record-tool": { roleId: "fixture", events: ["tool.execute.after"], invocations: 1, failures: 0 } },
    subagents: { sessions: 1, graphNodes: 2, teamMembers: 1 },
    skills: { loaded: ["skill-a"] },
    references: { loaded: ["guide"] },
  });
}

describe("observed selector grammar", () => {
  it("accepts every allowlisted root and nested path/index segment", () => {
    for (const root of OBSERVED_ROOTS) expect(parseObservedSelector(root)[0]).toBe(root);
    expect(parseObservedSelector("graphs[0].nodes[1].status")).toEqual(["graphs", 0, "nodes", 1, "status"]);
    expect(parseObservedSelector("hooks.record-tool.failures")).toEqual(["hooks", "record-tool", "failures"]);
    expect(parseObservedSelector("functions.active")).toEqual(["functions", "active"]);
  });

  it("rejects malformed, non-allowlisted, reserved and over-long selectors", () => {
    for (const selector of [
      "", "Turns.count", "turns..count", "turns[0", "turns[", "turns[100]", "turns[0]count",
      "unknown.root", "selector__proto__.x", "turns.__proto__", "turns.constructor", "functions.prototype",
      "turns.count.", ".turns.count", `turns.${"a".repeat(200)}`,
      "a.b.c.d.e.f.g.h.i.j.k.l.m",
    ]) {
      expect(() => parseObservedSelector(selector), selector).toThrow();
    }
  });
});

describe("observed selector resolution", () => {
  it("resolves every root, nested object, array index and own property", () => {
    const value = populated();
    expect(resolveObservedValue(value, "turns.count")).toEqual({ found: true, value: 3 });
    expect(resolveObservedValue(value, "tools.byName.read")).toEqual({ found: true, value: 3 });
    expect(resolveObservedValue(value, "team.peerMessages")).toEqual({ found: true, value: 1 });
    expect(resolveObservedValue(value, "graphs[0].nodes[1].status")).toEqual({ found: true, value: "settled" });
    expect(resolveObservedValue(value, "graphs[1].phase")).toEqual({ found: true, value: "executing" });
    expect(resolveObservedValue(value, "loops[0].rounds")).toEqual({ found: true, value: 2 });
    expect(resolveObservedValue(value, "memory.byScope.role")).toEqual({ found: true, value: 2 });
    expect(resolveObservedValue(value, "functions.states.checkpoint.phase")).toEqual({ found: true, value: "active" });
    expect(resolveObservedValue(value, "hooks.record-tool.invocations")).toEqual({ found: true, value: 1 });
    expect(resolveObservedValue(value, "subagents.graphNodes")).toEqual({ found: true, value: 2 });
    expect(resolveObservedValue(value, "skills.loaded")).toEqual({ found: true, value: ["skill-a"] });
    expect(resolveObservedValue(value, "references.loaded")).toEqual({ found: true, value: ["guide"] });
  });

  it("resolves graph topology selectors on the current schema", () => {
    const value = populated();
    expect(resolveObservedValue(value, "graphs[0].nodes[0].agent")).toEqual({ found: true, value: "worker-a" });
    expect(resolveObservedValue(value, "graphs[0].nodes[1].agent")).toEqual({ found: true, value: "reviewer" });
    expect(resolveObservedValue(value, "graphs[0].edges[0].from")).toEqual({ found: true, value: "n1" });
    expect(resolveObservedValue(value, "graphs[0].edges[0].to")).toEqual({ found: true, value: "n2" });
    expect(resolveObservedValue(value, "graphs[0].edges[0].outcome")).toEqual({ found: true, value: "done" });
    expect(resolveObservedValue(value, "graphs[0].loopGroups[0].id")).toEqual({ found: true, value: "loop-a" });
    expect(resolveObservedValue(value, "graphs[0].loopGroups[0].nodes[1]")).toEqual({ found: true, value: "n2" });
    expect(resolveObservedValue(value, "graphs[0].loopGroups[0].maxTraversals")).toEqual({ found: true, value: 3 });
    expect(resolveObservedValue(value, "graphs[0].loopGroups[0].continuationOutcome")).toEqual({ found: true, value: "revise" });
    expect(resolveObservedValue(value, "graphs[0].loopGroups[0].exitOutcome")).toEqual({ found: true, value: "approve" });
    expect(resolveObservedValue(value, "graphs[0].loopGroups[0].traversals")).toEqual({ found: true, value: 2 });
    expect(resolveObservedValue(value, "graphs[0].terminalOutcomes[0].node")).toEqual({ found: true, value: "n2" });
    expect(resolveObservedValue(value, "graphs[0].terminalOutcomes[0].outcome")).toEqual({ found: true, value: "done" });
    expect(resolveObservedValue(value, "graphs[0].stopReason")).toEqual({ found: true, value: "loop-exhausted" });
    // Topology and non-topology roots resolve from the same tree.
    expect(resolveObservedValue(value, "graphs[0].nodes[0].status")).toEqual({ found: true, value: "settled" });
    expect(resolveObservedValue(value, "graphs[0].phase")).toEqual({ found: true, value: "complete" });

    expect(evaluateObservedAssertion({ selector: "graphs[0].nodes[0].agent", equals: "worker-a" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].edges[0].to", equals: "n2" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].loopGroups[0].maxTraversals", gte: 3 }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].terminalOutcomes[0].node", equals: "n2" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].stopReason", contains: "exhausted" }, value).passed).toBe(true);
  });

  it("reports a missing path or out-of-range index without throwing", () => {
    const value = populated();
    for (const selector of [
      "graphs[2].phase", "graphs[0].nodes[2].status", "tools.byName.write", "turns.missing",
      "functions.states.missing", "hooks.missing.invocations",
    ]) {
      expect(resolveObservedValue(value, selector), selector).toEqual({ found: false });
    }
  });

  it("never walks inherited properties", () => {
    const value = populated();
    expect(resolveObservedValue(value, "turns.toString")).toEqual({ found: false });
    expect(resolveObservedValue(value, "tools.byName.hasOwnProperty")).toEqual({ found: false });
  });
});

describe("observed comparator evaluation", () => {
  it("passes scalar equals and fails on a different value or type", () => {
    const value = populated();
    expect(evaluateObservedAssertion({ selector: "turns.count", equals: 3 }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "loops[0].phase", equals: "complete" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "loops[0].failed", equals: false }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "turns.count", equals: 4 }, value).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "loops[0].rounds", equals: "2" }, value).passed).toBe(false);
    // Array/object comparators are not part of the scalar `equals` contract.
    expect(evaluateObservedAssertion({ selector: "functions.active", equals: "checkpoint" }, value).passed).toBe(false);
  });

  it("applies gte/lte only to numbers and contains to strings or array membership", () => {
    const value = populated();
    expect(evaluateObservedAssertion({ selector: "turns.count", gte: 3 }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "turns.count", gte: 4 }, value).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "turns.count", lte: 3 }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "turns.count", lte: 2 }, value).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "turns.count", gte: 1 }, value).passed).toBe(true);
    // A numeric comparator on a non-number is a failure, not a throw.
    expect(evaluateObservedAssertion({ selector: "graphs[0].phase", gte: 1 }, value).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "graphs[0].phase", contains: "com" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "functions.active", contains: "checkpoint" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "functions.active", contains: "missing" }, value).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "turns.count", contains: "3" }, value).passed).toBe(false);
  });

  it("returns null evidence and a bounded detail for a missing selector", () => {
    const value = populated();
    const result = evaluateObservedAssertion({ selector: "hooks.ghost.invocations", gte: 1 }, value);
    expect(result).toMatchObject({ passed: false, actual: null, truncated: false });
    expect(result.detail).toContain("did not resolve");
  });

  it("resolves and evaluates the interactions root and fails it when unconfigured", () => {
    const configured = observations({
      interactions: {
        responder: "simulator",
        asks: 2, answered: 1, aborted: 0, timedOut: 0, cancelled: 1,
        unmatched: 0, invalid: 0, infraError: 0,
        simulator: {
          role: "sim-user", preset: "sim-preset", roleVerified: true, presetVerified: false,
          inputTokens: 9, outputTokens: 4,
        },
      },
    });
    expect(resolveObservedValue(configured, "interactions.asks")).toEqual({ found: true, value: 2 });
    expect(resolveObservedValue(configured, "interactions.cancelled")).toEqual({ found: true, value: 1 });
    expect(resolveObservedValue(configured, "interactions.simulator.role")).toEqual({ found: true, value: "sim-user" });
    expect(resolveObservedValue(configured, "interactions.simulator.roleVerified")).toEqual({ found: true, value: true });
    expect(evaluateObservedAssertion({ selector: "interactions.answered", equals: 1 }, configured))
      .toMatchObject({ passed: true, actual: 1, truncated: false });
    expect(evaluateObservedAssertion({ selector: "interactions.asks", gte: 2 }, configured).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "interactions.cancelled", lte: 1 }, configured).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "interactions.simulator.role", contains: "sim" }, configured).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "interactions.answered", equals: 2 }, configured).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "interactions.asks", gte: 3 }, configured).passed).toBe(false);

    const unconfigured = observations();
    expect(resolveObservedValue(unconfigured, "interactions.asks")).toEqual({ found: false });
    expect(resolveObservedValue(unconfigured, "interactions.simulator.role")).toEqual({ found: false });
    const missing = evaluateObservedAssertion({ selector: "interactions.asks", gte: 1 }, unconfigured);
    expect(missing).toMatchObject({ passed: false, actual: null, truncated: false });
    expect(missing.detail).toContain("did not resolve");
  });

  it("bounds large evidence values so the record schema remains satisfiable", () => {
    const value = observations({ skills: { loaded: Array.from({ length: 64 }, (_, index) => `${index}-${"x".repeat(190)}`) } });
    const result = evaluateObservedAssertion({ selector: "skills.loaded", contains: "missing" }, value);
    expect(result.passed).toBe(false);
    expect(result.truncated).toBe(true);
    expect(typeof result.actual).toBe("string");
    expect((result.actual as string).endsWith("…")).toBe(true);
    expect(JSON.stringify(result.actual).length).toBeLessThanOrEqual(4_096);
  });
});

describe("observed trace roots", () => {
  const HASH_A = `v1:${"a".repeat(16)}`;
  const HASH_B = `v1:${"b".repeat(16)}`;
  const HASH_C = `v1:${"c".repeat(16)}`;
  function traceObservations() {
    return observations({
      graphs: [
        {
          id: "outer", phase: "complete", attempts: 1, loops: 0,
          nodes: [{ id: "produce", agent: "fixture--worker", status: "settled", outcome: "done" }],
          edges: [], loopGroups: [], terminalOutcomes: [],
          origin: { session: "primary-session", agent: "fixture", relation: "primary" },
        },
        {
          id: "inner", phase: "complete", attempts: 1, loops: 0,
          nodes: [{ id: "deep", agent: "fixture--worker--deep", status: "settled", outcome: "done" }],
          edges: [], loopGroups: [], terminalOutcomes: [],
          origin: { session: "worker-session", agent: "fixture--worker", relation: "descendant" },
        },
        { id: "unattributed", phase: "ready", attempts: 0, loops: 0, nodes: [], edges: [], loopGroups: [], terminalOutcomes: [] },
      ],
      sessions: [
        {
          session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
          roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
          lineageSource: "primary",
          tools: { total: 3, errors: 0, byName: { bash: 1, read: 2 } },
          files: { reads: 2, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 1, independentReads: 0, finalReads: 1, errors: 0 },
        },
        {
          session: "worker-session", parent: "primary-session", primary: false, kind: "subagent", relation: "descendant",
          roleId: "fixture", roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node",
          lineageSource: "subagent-start",
          graph: { graph: "outer", node: "produce", attempt: "produce#1" },
          tools: { total: 2, errors: 1, byName: { bash: 1, write: 1 } },
          files: { reads: 1, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 1, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
        },
        {
          session: "reviewer-session", parent: "worker-session", primary: false, kind: "subagent", relation: "descendant",
          roleId: "reviewer-role", roleSource: "role-catalog", agent: "reviewer-role", agentSource: "subagent-provider",
          lineageSource: "session-header",
          tools: { total: 2, errors: 0, byName: { read: 2 } },
          files: { reads: 2, writes: 0, deletes: 0, repeatedReads: 1, changedReads: 0, freshReads: 2, independentReads: 2, finalReads: 2, errors: 0 },
        },
        {
          session: "unknown-session", parent: null, primary: false, kind: "other", relation: "other",
          roleId: null, roleSource: "unknown", agent: null, agentSource: "unknown", lineageSource: "unknown",
          tools: { total: 0, errors: 0, byName: {} },
          files: { reads: 0, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
        },
      ],
      fileEvents: [
        {
          seq: 1, at: 1,
          actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
          tool: "write", op: "write", workspace: true, path: "src/app.ts", version: HASH_A,
          exists: true, result: "ok",
        },
        {
          seq: 2, at: 2,
          actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
          tool: "read", op: "read", workspace: true, path: "src/app.ts", version: HASH_A,
          exists: true, result: "ok", readClass: "first", fresh: true, independent: false,
          lastMutation: { seq: 1, session: "primary-session", roleId: "fixture", agent: "fixture", op: "write", version: HASH_A },
        },
        {
          seq: 3, at: 3,
          actor: { session: "reviewer-session", roleId: "reviewer-role", agent: "reviewer-role", relation: "descendant" },
          tool: "read", op: "read", workspace: true, path: "src/app.ts", version: HASH_A,
          exists: true, result: "ok", readClass: "first", fresh: true, independent: true,
          lastMutation: { seq: 1, session: "primary-session", roleId: "fixture", agent: "fixture", op: "write", version: HASH_A },
        },
        {
          seq: 4, at: 4,
          actor: { session: "reviewer-session", roleId: "reviewer-role", agent: "reviewer-role", relation: "descendant" },
          tool: "read", op: "read", workspace: true, path: "src/app.ts", version: HASH_A,
          exists: true, result: "ok", readClass: "repeat", fresh: true, independent: true,
          lastMutation: { seq: 1, session: "primary-session", roleId: "fixture", agent: "fixture", op: "write", version: HASH_A },
        },
        {
          seq: 5, at: 5,
          actor: { session: "worker-session", roleId: "fixture", agent: "fixture--worker", relation: "descendant" },
          tool: "write", op: "write", workspace: true, path: "decoy/secret.txt", version: HASH_B,
          exists: true, result: "ok",
        },
        {
          seq: 6, at: 6,
          actor: { session: "worker-session", roleId: "fixture", agent: "fixture--worker", relation: "descendant" },
          tool: "read", op: "read", workspace: true, path: "src/app.ts", version: HASH_C,
          exists: true, result: "ok", readClass: "changed", fresh: false, independent: false,
          lastMutation: { seq: 5, session: "worker-session", roleId: "fixture", agent: "fixture--worker", op: "write", version: HASH_B },
        },
        {
          seq: 7, at: 7,
          actor: { session: "unknown-session", roleId: null, agent: null, relation: "unknown" },
          tool: "bash", op: "other", workspace: false, path: `~external/${"d".repeat(16)}`, version: null,
          exists: false, result: "error",
        },
      ],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true },
        sessions: { total: 4, stored: 4 },
        fileEvents: { total: 7, stored: 7 },
      },
    });
  }

  function count(assertion: Parameters<typeof evaluateObservedAssertion>[0], value = traceObservations()): number {
    const result = evaluateObservedAssertion(assertion, value);
    expect(result.passed, JSON.stringify(assertion)).toBe(true);
    expect(result.truncated).toBe(false);
    expect(typeof result.actual).toBe("number");
    return result.actual as number;
  }

  it("resolves trace roots and treats absent optional fields as invalid selectors", () => {
    const value = traceObservations();
    expect(resolveObservedValue(value, "sessions[0].session")).toEqual({ found: true, value: "primary-session" });
    expect(resolveObservedValue(value, "sessions[1].graph.node")).toEqual({ found: true, value: "produce" });
    expect(resolveObservedValue(value, "fileEvents[3].lastMutation.roleId")).toEqual({ found: true, value: "fixture" });
    expect(resolveObservedValue(value, "trace.sources.fsObserved")).toEqual({ found: true, value: true });
    expect(resolveObservedValue(value, "graphs[1].origin.relation")).toEqual({ found: true, value: "descendant" });
    // Missing optional graph/session/event fields are found:false rather than
    // throwing or guessing: the reviewer session has no graph, the write event
    // has no lastMutation, and out-of-range indices stay unresolved.
    for (const selector of [
      "sessions[2].graph.node",
      "fileEvents[0].lastMutation.roleId",
      "graphs[2].origin.session",
      "sessions[9].session",
      "fileEvents[99].path",
    ]) {
      expect(resolveObservedValue(value, selector), selector).toEqual({ found: false });
      const evaluation = evaluateObservedAssertion({ selector, equals: true }, value);
      expect(evaluation.passed, selector).toBe(false);
      expect(evaluation.detail, selector).toContain("did not resolve");
    }
    // A tree with no sessions/file events resolves the root but not elements.
    const empty = observations();
    for (const selector of ["sessions", "fileEvents", "trace.sources.fsObserved"]) {
      if (selector === "sessions" || selector === "fileEvents") {
        expect(resolveObservedValue(empty, selector), selector).toEqual({ found: true, value: [] });
      } else {
        expect(resolveObservedValue(empty, selector), selector).toEqual({ found: true, value: false });
      }
    }
    expect(resolveObservedValue(empty, "sessions[0].session")).toEqual({ found: false });
    expect(evaluateObservedAssertion({ selector: "sessions[0].session", equals: "x" }, empty).passed).toBe(false);
  });

  it("evaluates every where operator against nested own-property paths", () => {
    const value = traceObservations();
    expect(count({ selector: "sessions", where: [{ field: "roleId", equals: "fixture" }], equals: 2 }, value)).toBe(2);
    expect(count({ selector: "sessions", where: [{ field: "roleId", notEquals: "fixture" }], equals: 2 }, value)).toBe(2);
    // A missing field never satisfies notEquals, while a resolved null does.
    expect(count({ selector: "sessions", where: [{ field: "missing", notEquals: "x" }], equals: 0 }, value)).toBe(0);
    expect(count({ selector: "sessions", where: [{ field: "roleId", equals: null }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "roleId", notEquals: null }], equals: 3 }, value)).toBe(3);
    expect(count({ selector: "fileEvents", where: [{ field: "path", prefix: "src/" }], equals: 5 }, value)).toBe(5);
    expect(count({ selector: "fileEvents", where: [{ field: "exists", prefix: "t" }], equals: 0 }, value)).toBe(0);
    expect(count({ selector: "sessions", where: [{ field: "relation", in: ["primary", "descendant"] }], equals: 3 }, value)).toBe(3);
    expect(count({ selector: "sessions", where: [{ field: "relation", in: ["other"] }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "tools.total", gte: 2 }], equals: 3 }, value)).toBe(3);
    expect(count({ selector: "sessions", where: [{ field: "tools.total", lte: 1 }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "roleId", gte: 1 }], equals: 0 }, value)).toBe(0);
    expect(count({ selector: "sessions", where: [{ field: "roleId", exists: true }], equals: 3 }, value)).toBe(3);
    expect(count({ selector: "sessions", where: [{ field: "roleId", exists: false }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "missing", exists: true }], equals: 0 }, value)).toBe(0);
    expect(count({ selector: "sessions", where: [{ field: "missing", exists: false }], equals: 4 }, value)).toBe(4);
    expect(count({ selector: "sessions", where: [{ field: "tools.byName.bash", gte: 1 }], equals: 2 }, value)).toBe(2);
    expect(count({ selector: "sessions", where: [{ field: "graph.attempt", equals: "produce#1" }], equals: 1 }, value)).toBe(1);
    // Out-of-range indices are unresolved, not errors.
    expect(count({ selector: "sessions", where: [{ field: "tools.byName[0]", exists: false }], equals: 4 }, value)).toBe(4);
  });

  it("compares fields and the primary target without guessing when values are missing or null", () => {
    const value = traceObservations();
    expect(count({ selector: "fileEvents", where: [{ field: "actor.session", equalsField: "lastMutation.session" }], equals: 2 }, value)).toBe(2);
    expect(count({ selector: "fileEvents", where: [{ field: "actor.session", notEqualsField: "lastMutation.session" }], equals: 2 }, value)).toBe(2);
    // null is a resolved value for field comparisons; an unresolved side is false.
    expect(count({ selector: "sessions", where: [{ field: "roleId", equalsField: "parent" }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "roleId", notEqualsField: "parent" }], equals: 3 }, value)).toBe(3);
    expect(count({ selector: "sessions", where: [{ field: "roleId", equalsField: "graph.node" }], equals: 0 }, value)).toBe(0);
    expect(count({ selector: "sessions", where: [{ field: "roleId", equalsTarget: "role" }], equals: 2 }, value)).toBe(2);
    expect(count({ selector: "sessions", where: [{ field: "agent", equalsTarget: "agent" }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "session", equalsTarget: "session" }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "roleId", notEqualsTarget: "role" }], equals: 1 }, value)).toBe(1);
    expect(count({ selector: "fileEvents", where: [{ field: "lastMutation.roleId", equalsTarget: "role" }], equals: 4 }, value)).toBe(4);
    // Unknown target or null field never matches target comparisons.
    const noPrimary = traceObservations();
    noPrimary.sessions = noPrimary.sessions.map(session => ({ ...session, primary: false }));
    expect(evaluateObservedAssertion({ selector: "sessions", where: [{ field: "roleId", equalsTarget: "role" }], gte: 1 }, noPrimary).passed).toBe(false);
    const nullRole = traceObservations();
    nullRole.sessions = nullRole.sessions.map(session => session.primary ? { ...session, roleId: null } : session);
    expect(evaluateObservedAssertion({ selector: "sessions", where: [{ field: "roleId", equalsTarget: "role" }], gte: 1 }, nullRole).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "sessions", where: [{ field: "roleId", notEqualsTarget: "role" }], gte: 1 }, nullRole).passed).toBe(false);
    expect(evaluateObservedAssertion({ selector: "sessions", where: [{ field: "roleId", equalsTarget: "role" }], gte: 1 }, observations()).passed).toBe(false);
  });

  it("reports match counts, bounded evidence and clean failures for invalid queries", () => {
    const value = traceObservations();
    const snapshot = JSON.stringify(value);
    const passed = evaluateObservedAssertion({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }],
      gte: 3,
    }, value);
    expect(passed).toMatchObject({ passed: true, actual: 3, truncated: false });
    expect(passed.detail).toContain("matched 3 of 7 elements");
    const failed = evaluateObservedAssertion({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }],
      equals: 4,
    }, value);
    expect(failed).toMatchObject({ passed: false, actual: 3, truncated: false });
    expect(failed.detail).toContain("matched 3 of 7 elements");
    // Missing/unresolved or non-array selectors and invalid conditions fail cleanly.
    for (const assertion of [
      { selector: "fileEvents[99]", where: [{ field: "op", equals: "read" }], gte: 1 },
      { selector: "trace.sources.fsObserved", where: [{ field: "op", equals: "read" }], gte: 1 },
      { selector: "sessions", where: [], gte: 1 },
      { selector: "sessions", where: [{ field: "__proto__", equals: 1 }], gte: 1 },
      { selector: "sessions", where: [{ field: "roleId", equalsField: "constructor" }], gte: 1 },
      { selector: "sessions", where: [{ field: `a.${"b".repeat(130)}`, exists: true }], gte: 1 },
      { selector: "sessions", where: [{ field: "roleId", equals: "x", notEquals: "y" }], gte: 1 },
      { selector: "sessions", where: [{ field: "roleId", equals: "x", unknown: 1 }], gte: 1 },
      { selector: "sessions", where: "not-an-array", gte: 1 },
    ] as Array<Parameters<typeof evaluateObservedAssertion>[0]>) {
      const result = evaluateObservedAssertion(assertion, value);
      expect(result.passed, JSON.stringify(assertion)).toBe(false);
      expect(result.actual, JSON.stringify(assertion)).toBeNull();
      expect(result.detail.length, JSON.stringify(assertion)).toBeLessThanOrEqual(4_096);
    }
    // Prototype selectors fail cleanly and are never echoed into evidence.
    const hostile = evaluateObservedAssertion({
      selector: "sessions.__proto__",
      where: [{ field: "roleId", exists: true }],
      gte: 1,
    }, value);
    expect(hostile).toMatchObject({ passed: false, actual: null, truncated: false });
    expect(hostile.detail).toBe("The observed selector is invalid.");
    expect(hostile.detail).not.toContain("__proto__");
    // Query evaluation never mutates observations.
    expect(JSON.stringify(value)).toBe(snapshot);
    // Where requires a numeric count comparator and rejects contains/legacy shape.
    for (const comparator of [
      { selector: "sessions", where: [{ field: "roleId", exists: true }], contains: "fixture" },
      { selector: "sessions", where: [{ field: "roleId", exists: true }], equals: "2" },
      { selector: "sessions", where: [{ field: "roleId", exists: true }] },
    ] as Array<Parameters<typeof evaluateObservedAssertion>[0]>) {
      const result = evaluateObservedAssertion(comparator, value);
      expect(result.passed, JSON.stringify(comparator)).toBe(false);
    }
  });

  it("handles primitive array elements and origin-less graphs under where without throwing", () => {
    const value = traceObservations();
    expect(evaluateObservedAssertion({
      selector: "skills.loaded",
      where: [{ field: "missing", exists: false }],
      equals: 0,
    }, value).passed).toBe(true);
    const strings = { ...value, skills: { loaded: ["a", "b"] } };
    expect(evaluateObservedAssertion({
      selector: "skills.loaded",
      where: [{ field: "length", exists: true }],
      equals: 0,
    }, strings).passed).toBe(true);
    const withoutOrigin = populated();
    expect(evaluateObservedAssertion({
      selector: "graphs",
      where: [{ field: "origin.session", exists: true }],
      equals: 0,
    }, withoutOrigin).passed).toBe(true);
    expect(evaluateObservedAssertion({
      selector: "graphs",
      where: [{ field: "origin.relation", equals: "descendant" }],
      gte: 1,
    }, withoutOrigin).passed).toBe(false);
  });

  it("evaluates final-version review queries and rejects stale fresh reads", () => {
    const baseSession = {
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
    };
    const descendant = {
      ...baseSession,
      parent: "primary-session",
      primary: false,
      kind: "subagent" as const,
      relation: "descendant" as const,
      roleSource: "graph-node" as const,
      agentSource: "graph-node" as const,
      lineageSource: "subagent-start" as const,
    };
    const writerActor = { session: "worker-session", roleId: "fixture", agent: "fixture--worker", relation: "descendant" as const };
    const reviewerActor = { session: "reviewer-session", roleId: "fixture", agent: "fixture--reviewer", relation: "descendant" as const };
    const value = observations({
      sessions: [
        { ...baseSession, session: "primary-session" },
        { ...descendant, session: "worker-session", agent: "fixture--worker" },
        { ...descendant, session: "reviewer-session", agent: "fixture--reviewer", graph: { graph: "g", node: "review", attempt: "review#1" } },
      ],
      fileEvents: [
        // write v1 -> reviewer reads v1 (stale once v2 lands)
        {
          seq: 1, at: 1, actor: writerActor, tool: "write", op: "write", workspace: true,
          path: "src/app.ts", version: HASH_A, exists: true, result: "ok",
        },
        {
          seq: 2, at: 2, actor: reviewerActor, tool: "read", op: "read", workspace: true,
          path: "src/app.ts", version: HASH_A, exists: true, result: "ok",
          readClass: "first", fresh: true, independent: true, final: false,
          lastMutation: { seq: 1, session: "worker-session", roleId: "fixture", agent: "fixture--worker", op: "write", version: HASH_A },
        },
        // write v2 -> reviewer reads v2 (final version, independent)
        {
          seq: 3, at: 3, actor: writerActor, tool: "write", op: "write", workspace: true,
          path: "src/app.ts", version: HASH_B, exists: true, result: "ok",
        },
        {
          seq: 4, at: 4, actor: reviewerActor, tool: "read", op: "read", workspace: true,
          path: "src/app.ts", version: HASH_B, exists: true, result: "ok",
          readClass: "changed", fresh: true, independent: true, final: true,
          lastMutation: { seq: 3, session: "worker-session", roleId: "fixture", agent: "fixture--worker", op: "write", version: HASH_B },
        },
        // writer rereads its own final version: fresh+final but not independent
        {
          seq: 5, at: 5, actor: writerActor, tool: "read", op: "read", workspace: true,
          path: "src/app.ts", version: HASH_B, exists: true, result: "ok",
          readClass: "first", fresh: true, independent: false, final: true,
        },
        // stale path: write v1 -> reviewer reads v1 -> write v2 with no review
        {
          seq: 6, at: 6, actor: writerActor, tool: "write", op: "write", workspace: true,
          path: "src/stale.ts", version: HASH_A, exists: true, result: "ok",
        },
        {
          seq: 7, at: 7, actor: reviewerActor, tool: "read", op: "read", workspace: true,
          path: "src/stale.ts", version: HASH_A, exists: true, result: "ok",
          readClass: "first", fresh: true, independent: true, final: false,
        },
        {
          seq: 8, at: 8, actor: writerActor, tool: "write", op: "write", workspace: true,
          path: "src/stale.ts", version: HASH_C, exists: true, result: "ok",
        },
        // deleted path: the read is non-final once a later delete lands
        {
          seq: 9, at: 9, actor: writerActor, tool: "write", op: "write", workspace: true,
          path: "src/deleted.ts", version: HASH_A, exists: true, result: "ok",
        },
        {
          seq: 10, at: 10, actor: reviewerActor, tool: "read", op: "read", workspace: true,
          path: "src/deleted.ts", version: HASH_A, exists: true, result: "ok",
          readClass: "first", fresh: true, independent: true, final: false,
        },
        {
          seq: 11, at: 11, actor: writerActor, tool: "apply_patch", op: "delete", workspace: true,
          path: "src/deleted.ts", version: null, exists: false, result: "ok",
        },
        // pre-existing read without the optional final field
        {
          seq: 12, at: 12, actor: reviewerActor, tool: "read", op: "read", workspace: true,
          path: "decoy/secret.txt", version: HASH_C, exists: true, result: "ok",
          readClass: "first", fresh: false, independent: false,
        },
      ],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: false },
        sessions: { total: 3, stored: 3 },
        fileEvents: { total: 12, stored: 12 },
      },
    });
    expect(parseBenchmarkObservations(value)).toEqual(value);

    // Canonical final-version independent review query matches only the
    // reviewer read after the last write, never the stale earlier read.
    expect(count({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "fresh", equals: true },
        { field: "final", equals: true },
        { field: "independent", equals: true },
        { field: "workspace", equals: true },
        { field: "path", prefix: "src/" },
      ],
      equals: 1,
    }, value)).toBe(1);
    // Exact path plus independent-session field comparison.
    expect(count({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "final", equals: true },
        { field: "independent", equals: true },
        { field: "workspace", equals: true },
        { field: "path", equals: "src/app.ts" },
        { field: "actor.session", notEqualsTarget: "session" },
      ],
      equals: 1,
    }, value)).toBe(1);
    // final counts both reviewer and writer final reads; independent narrows it.
    expect(count({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "final", equals: true }, { field: "workspace", equals: true }],
      equals: 2,
    }, value)).toBe(2);
    // fresh alone also matches the superseded reads, so it cannot assert final review.
    expect(count({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }, { field: "workspace", equals: true }],
      equals: 5,
    }, value)).toBe(5);
    // The stale query matches the fresh-but-superseded reads.
    expect(count({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }, { field: "final", equals: false }],
      equals: 3,
    }, value)).toBe(3);

    // A path with only a stale fresh read fails the final assertion while the
    // stale query passes; a later delete invalidates an earlier read.
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [
        { field: "op", equals: "read" },
        { field: "fresh", equals: true },
        { field: "final", equals: true },
        { field: "path", equals: "src/stale.ts" },
      ],
      gte: 1,
    }, value)).toMatchObject({ passed: false, actual: 0 });
    expect(count({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }, { field: "path", equals: "src/stale.ts" }],
      equals: 1,
    }, value)).toBe(1);
    expect(count({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "fresh", equals: true }, { field: "final", equals: false }, { field: "path", equals: "src/deleted.ts" }],
      equals: 1,
    }, value)).toBe(1);
    // A read without the optional final field never matches final:true.
    expect(count({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "final", equals: true }, { field: "path", equals: "decoy/secret.txt" }],
      equals: 0,
    }, value)).toBe(0);
    // A current tree with no file events fails the query cleanly instead of guessing.
    expect(evaluateObservedAssertion({
      selector: "fileEvents",
      where: [{ field: "op", equals: "read" }, { field: "final", equals: true }],
      gte: 1,
    }, observations()).passed).toBe(false);
  });
});

describe("observed assetEvents root", () => {
  function assetSession(overrides: Record<string, unknown> = {}) {
    return {
      session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
      roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
      lineageSource: "primary",
      tools: { total: 3, errors: 0, byName: { load_reference: 1, load_role_skill: 1, write: 1 } },
      files: { reads: 0, writes: 1, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      assets: {
        skills: { ok: 1, failed: 1 },
        references: { ok: 1, failed: 0 },
        beforeFirstWrite: 2,
        beforeFirstWriteInTurn: 1,
        beforeFirstGraphDeclare: 0,
      },
      ...overrides,
    } as unknown as ReturnType<typeof observations>["sessions"][number];
  }

  function assetValue(overrides: Record<string, unknown> = {}) {
    return observations({
      sessions: [
        assetSession(),
        assetSession({
          session: "worker-session", parent: "primary-session", primary: false, kind: "subagent", relation: "descendant",
          roleSource: "graph-node", agent: "fixture--worker", agentSource: "graph-node", lineageSource: "subagent-start",
          graph: { graph: "outer", node: "produce", attempt: "produce#1" },
          assets: {
            skills: { ok: 0, failed: 0 },
            references: { ok: 1, failed: 0 },
            beforeFirstWrite: 1,
            beforeFirstWriteInTurn: 1,
            beforeFirstGraphDeclare: 0,
          },
        }),
      ],
      assetEvents: [
        {
          seq: 1, at: 1,
          actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
          tool: "load_reference", loader: "role-reference", kind: "reference", name: "guide",
          success: true, turn: 1, step: 0, callSeq: 2, sessionSeq: 3,
          beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
        },
        {
          seq: 2, at: 2,
          actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
          tool: "load_role_skill", loader: "role-skill", kind: "skill", name: "fixture-note",
          success: false, error: "not-found", turn: 1, step: 1, callSeq: 4, sessionSeq: 5,
          beforeFirstWrite: false, beforeFirstWriteInTurn: false, beforeFirstGraphDeclare: false,
        },
        {
          seq: 3, at: 3,
          actor: { session: "worker-session", roleId: "fixture", agent: "fixture--worker", relation: "descendant" },
          graph: { graph: "outer", node: "produce", attempt: "produce#1" },
          tool: "load_reference", loader: "role-reference", kind: "reference", name: "guide",
          success: true, turn: 2, step: 0, callSeq: 2, sessionSeq: 3,
          beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
        },
        {
          seq: 4, at: 4,
          actor: { session: "worker-session", roleId: "fixture", agent: "fixture--worker", relation: "descendant" },
          tool: "skill", loader: "native-skill", kind: "skill", name: "fixture-note",
          success: true, turn: 2, step: 1,
        },
      ],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true, assetEvents: true },
        sessions: { total: 2, stored: 2 },
        fileEvents: { total: 1, stored: 1 },
        assetEvents: { total: 4, stored: 4 },
      } as never,
      ...overrides,
    });
  }

  function count(assertion: Parameters<typeof evaluateObservedAssertion>[0], value = assetValue()): number {
    const result = evaluateObservedAssertion(assertion, value);
    expect(result.passed, JSON.stringify(assertion)).toBe(true);
    expect(result.truncated).toBe(false);
    return result.actual as number;
  }

  it("resolves asset events and composes where queries over actor, graph, turn and timing flags", () => {
    expect(OBSERVED_ROOTS.has("assetEvents")).toBe(true);
    expect(parseObservedSelector("assetEvents")).toEqual(["assetEvents"]);
    expect(parseObservedSelector("assetEvents[2].graph.node")).toEqual(["assetEvents", 2, "graph", "node"]);
    const value = assetValue();
    expect(resolveObservedValue(value, "assetEvents[0].actor.session")).toEqual({ found: true, value: "primary-session" });
    expect(resolveObservedValue(value, "assetEvents[1].error")).toEqual({ found: true, value: "not-found" });
    expect(resolveObservedValue(value, "assetEvents[0].beforeFirstGraphDeclare")).toEqual({ found: true, value: false });
    // An omitted optional field is absent, not false.
    expect(resolveObservedValue(value, "assetEvents[3].beforeFirstWrite")).toEqual({ found: false });

    expect(count({ selector: "assetEvents", where: [{ field: "kind", equals: "skill" }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "kind", equals: "reference" }, { field: "success", equals: true }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "success", equals: false }], equals: 1 })).toBe(1);
    expect(count({ selector: "assetEvents", where: [{ field: "error", equals: "not-found" }, { field: "loader", equals: "role-skill" }], equals: 1 })).toBe(1);
    expect(count({ selector: "assetEvents", where: [{ field: "name", prefix: "fixture" }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "name", in: ["guide", "absent"] }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "loader", equals: "native-skill" }, { field: "tool", equals: "skill" }], equals: 1 })).toBe(1);
    // Actor/session/role/agent target comparisons and graph binding.
    expect(count({ selector: "assetEvents", where: [{ field: "actor.session", equalsTarget: "session" }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "actor.session", notEqualsTarget: "session" }, { field: "actor.relation", equals: "descendant" }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "actor.roleId", equalsTarget: "role" }, { field: "actor.relation", equals: "descendant" }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "actor.agent", notEqualsTarget: "agent" }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "graph.graph", equals: "outer" }, { field: "graph.node", equals: "produce" }], equals: 1 })).toBe(1);
    expect(count({ selector: "assetEvents", where: [{ field: "graph.attempt", prefix: "produce#" }], equals: 1 })).toBe(1);
    // Turn/step/seq and timing flags.
    expect(count({ selector: "assetEvents", where: [{ field: "turn", gte: 2 }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "turn", lte: 1 }, { field: "kind", equals: "skill" }], equals: 1 })).toBe(1);
    expect(count({ selector: "assetEvents", where: [{ field: "callSeq", equals: 2 }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "sessionSeq", equals: 3 }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "beforeFirstWrite", equals: true }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "beforeFirstWrite", equals: false }], equals: 1 })).toBe(1);
    expect(count({ selector: "assetEvents", where: [{ field: "beforeFirstWriteInTurn", equals: true }], equals: 2 })).toBe(2);
    expect(count({ selector: "assetEvents", where: [{ field: "beforeFirstGraphDeclare", equals: false }], equals: 3 })).toBe(3);
    expect(count({ selector: "assetEvents", where: [{ field: "beforeFirstWrite", exists: false }], equals: 1 })).toBe(1);

    // Session summaries and trace roots remain queryable.
    expect(count({ selector: "sessions", where: [{ field: "assets.skills.ok", gte: 1 }, { field: "primary", equals: true }], equals: 1 })).toBe(1);
    expect(count({ selector: "sessions", where: [{ field: "assets.references.failed", equals: 0 }, { field: "assets.references.ok", gte: 1 }], equals: 2 })).toBe(2);
    expect(count({ selector: "sessions", where: [{ field: "assets.beforeFirstWrite", gte: 1 }], equals: 2 })).toBe(2);
    expect(evaluateObservedAssertion({ selector: "trace.sources.assetEvents", equals: true }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "trace.assetEvents.stored", equals: 4 }, value).passed).toBe(true);
  });

  it("rejects illegal selectors, reserved keys and malformed conditions without leaking them", () => {
    const value = assetValue();
    for (const selector of [
      "assetEvents.__proto__", "assetEvents.constructor", "assetEvents[200]",
      "assetEvents[0].__proto__", "assetEvents[0].actor.constructor",
      "assetEvents[]", "assetEvents[0", "ASSETEVENTS", `assetEvents.${"a".repeat(200)}`,
    ]) {
      expect(() => parseObservedSelector(selector), selector).toThrow();
      const result = evaluateObservedAssertion({
        selector, where: [{ field: "kind", equals: "skill" }], gte: 1,
      }, value);
      expect(result, selector).toMatchObject({ passed: false, actual: null, truncated: false });
      expect(result.detail).toBe("The observed selector is invalid.");
    }
    for (const assertion of [
      { selector: "assetEvents", where: [{ field: "__proto__", equals: 1 }], gte: 1 },
      { selector: "assetEvents", where: [{ field: "actor.__proto__", exists: true }], gte: 1 },
      { selector: "assetEvents", where: [{ field: "actor.constructor", exists: true }], gte: 1 },
      { selector: "assetEvents", where: [{ field: `a.${"b".repeat(130)}`, exists: true }], gte: 1 },
      { selector: "assetEvents", where: [{ field: "kind", equals: "skill", notEquals: "reference" }], gte: 1 },
      { selector: "assetEvents", where: [{ field: "kind", equals: "skill", unknown: 1 }], gte: 1 },
      { selector: "assetEvents", where: [{ field: "kind", equals: "skill" }, { field: "success", equals: true }, { field: "name", equals: "x" }, { field: "loader", equals: "x" }, { field: "tool", equals: "x" }, { field: "turn", equals: 1 }, { field: "step", equals: 0 }, { field: "seq", equals: 1 }, { field: "at", equals: 1 }], gte: 1 },
      { selector: "assetEvents", where: "not-an-array", gte: 1 },
      { selector: "assetEvents", where: [], gte: 1 },
      { selector: "assetEvents", where: [{ field: "actor.relation", equalsTarget: "peer" }], gte: 1 },
      { selector: "assetEvents", where: [{ field: "name", contains: "x" }], gte: 1 },
    ] as Array<Parameters<typeof evaluateObservedAssertion>[0]>) {
      const result = evaluateObservedAssertion(assertion, value);
      expect(result.passed, JSON.stringify(assertion)).toBe(false);
      expect(result.actual, JSON.stringify(assertion)).toBeNull();
      expect(result.detail.length, JSON.stringify(assertion)).toBeLessThanOrEqual(4_096);
      expect(result.detail).not.toContain("__proto__");
      expect(result.detail).not.toContain("constructor");
    }
    // A non-numeric where comparator is rejected without inventing a pass.
    expect(evaluateObservedAssertion({
      selector: "assetEvents", where: [{ field: "kind", equals: "skill" }], equals: "2",
    } as never, value)).toMatchObject({ passed: false, actual: 2 });
    // A valid query over a missing event type fails cleanly with count 0.
    expect(evaluateObservedAssertion({
      selector: "assetEvents", where: [{ field: "kind", equals: "skill" }, { field: "error", equals: "unreadable" }], gte: 1,
    }, value)).toMatchObject({ passed: false, actual: 0, truncated: false });
    // A tree without asset telemetry fails asset queries cleanly.
    const legacy = observations();
    expect(evaluateObservedAssertion({ selector: "assetEvents", where: [{ field: "success", equals: true }], gte: 1 }, legacy))
      .toMatchObject({ passed: false, actual: null });
  });

  it("marks truncated lower bounds for capped asset/file event streams and bounds raw evidence", () => {
    const capped = assetValue({
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true, assetEvents: true },
        sessions: { total: 2, stored: 2 },
        fileEvents: { total: 300, stored: 1 },
        assetEvents: { total: 300, stored: 4 },
      },
    }) as ReturnType<typeof assetValue>;
    const assetQuery = evaluateObservedAssertion({
      selector: "assetEvents", where: [{ field: "success", equals: true }], gte: 2,
    }, capped);
    expect(assetQuery.passed).toBe(true);
    expect(assetQuery.truncated).toBe(true);
    expect(assetQuery.detail).toContain("truncated");
    expect(assetQuery.detail).toContain("lower bound");
    const fileQuery = evaluateObservedAssertion({
      selector: "fileEvents", where: [{ field: "op", equals: "write" }], gte: 0,
    }, capped);
    expect(fileQuery.truncated).toBe(true);
    expect(fileQuery.detail).toContain("lower bound");
    // Non-stream roots never claim stream truncation.
    expect(evaluateObservedAssertion({
      selector: "sessions", where: [{ field: "primary", equals: true }], gte: 1,
    }, capped).truncated).toBe(false);
    expect(evaluateObservedAssertion({
      selector: "trace.assetEvents.stored", equals: 4,
    }, capped).truncated).toBe(false);

    // Raw evidence over a max-size asset stream is bounded to 4 KiB.
    const many = Array.from({ length: 256 }, (_, index) => ({
      seq: index + 1, at: index,
      actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
      tool: "load_reference", loader: "role-reference", kind: "reference",
      name: `${"n".repeat(180)}-${index}`, success: true, turn: 1, step: 0,
    }));
    const large = observations({
      sessions: [assetSession()],
      assetEvents: many as never,
      trace: {
        sources: { fsObserved: true, subagentStart: false, sessionCreated: false, graphOrigin: false, assetEvents: true },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 0, stored: 0 },
        assetEvents: { total: 256, stored: 256 },
      } as never,
    });
    const snapshot = JSON.stringify(large);
    const raw = evaluateObservedAssertion({ selector: "assetEvents", contains: "missing" }, large);
    expect(raw.passed).toBe(false);
    expect(raw.truncated).toBe(true);
    expect(typeof raw.actual).toBe("string");
    expect(JSON.stringify(raw.actual).length).toBeLessThanOrEqual(4_096);
    expect(JSON.stringify(large)).toBe(snapshot);
  });
});
