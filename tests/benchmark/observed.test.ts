import { describe, expect, it } from "vitest";
import {
  OBSERVED_ROOTS,
  evaluateObservedAssertion,
  parseObservedSelector,
  resolveObservedValue,
} from "../../src/benchmark/observed.ts";
import { observations } from "./fixtures/records.ts";

function populated() {
  return observations({
    turns: { count: 3, completed: 2 },
    tools: { total: 4, errors: 1, byName: { read: 3, edit: 1 } },
    team: { reported: true, teams: 1, members: 2, peerSessions: 1, events: 3, peerMessages: 1, turns: 2, deliveries: 0, errors: 0 },
    graphs: [
      { id: "a", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n1", status: "settled", outcome: "done" }, { id: "n2", status: "settled" }] },
      { id: "b", phase: "executing", attempts: 0, loops: 1, nodes: [] },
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

function populatedV2() {
  return {
    ...populated(),
    version: 2 as const,
    graphs: [{
      id: "a",
      phase: "complete" as const,
      attempts: 1,
      loops: 1,
      nodes: [
        { id: "n1", agent: "worker-a", status: "settled" as const, outcome: "done" },
        { id: "n2", agent: "reviewer", status: "settled" as const },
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
      stopReason: "loop-exhausted" as const,
    }],
  };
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

  it("resolves version 2 graph topology selectors", () => {
    const value = populatedV2();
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
    // Existing v1 selectors keep working on a v2 record.
    expect(resolveObservedValue(value, "graphs[0].nodes[0].status")).toEqual({ found: true, value: "settled" });
    expect(resolveObservedValue(value, "graphs[0].phase")).toEqual({ found: true, value: "complete" });

    expect(evaluateObservedAssertion({ selector: "graphs[0].nodes[0].agent", equals: "worker-a" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].edges[0].to", equals: "n2" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].loopGroups[0].maxTraversals", gte: 3 }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].terminalOutcomes[0].node", equals: "n2" }, value).passed).toBe(true);
    expect(evaluateObservedAssertion({ selector: "graphs[0].stopReason", contains: "exhausted" }, value).passed).toBe(true);
  });

  it("returns found:false for version 2 topology selectors on a historical version 1 record", () => {
    const legacy = populated();
    for (const selector of [
      "graphs[0].nodes[0].agent",
      "graphs[0].edges[0].to",
      "graphs[0].loopGroups[0].maxTraversals",
      "graphs[0].terminalOutcomes[0].node",
      "graphs[0].stopReason",
    ]) {
      expect(resolveObservedValue(legacy, selector), selector).toEqual({ found: false });
      const evaluation = evaluateObservedAssertion({ selector, equals: "anything" }, legacy);
      expect(evaluation.passed, selector).toBe(false);
      expect(evaluation.detail, selector).toContain("did not resolve");
    }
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
