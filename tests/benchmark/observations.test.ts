import { describe, expect, it } from "vitest";
import { parseBenchmarkObservations } from "../../src/benchmark/observations.ts";
import { observations } from "./fixtures/records.ts";

describe("bounded observation schema", () => {
  it("accepts a complete bounded observation tree", () => {
    expect(parseBenchmarkObservations(observations())).toEqual(observations());
    const populated = observations({
      tools: { total: 2, errors: 1, byName: { read: 2 } },
      team: { reported: true, teams: 1, members: 2, peerSessions: 1, events: 3, peerMessages: 1, turns: 2, deliveries: 0, errors: 0 },
      graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", status: "settled", outcome: "done" }] }],
      loops: [{ phase: "complete", agent: "fixture", total: 2, current: 2, rounds: 2, failed: false }],
      memory: { available: true, total: 1, byScope: { role: 1 } },
      functions: { active: ["checkpoint"], sessions: 1, states: { checkpoint: { phase: "gated", turn: 2, evidence: ["E"], tools: ["read"] } } },
      hooks: { "record-tool": { roleId: "fixture", events: ["tool.execute.after"], invocations: 3, failures: 1 } },
      subagents: { sessions: 2, graphNodes: 1, teamMembers: 1 },
      skills: { loaded: ["skill"] },
      references: { loaded: ["guide"] },
    });
    expect(parseBenchmarkObservations(populated)).toEqual(populated);
  });

  it.each([
    ["missing version", { ...observations(), version: undefined }],
    ["unknown version", { ...observations(), version: 3 }],
    ["version 2 graph missing topology", { ...observations(), version: 2, graphs: [{ id: "g", phase: "ready", attempts: 0, loops: 0, nodes: [] }] }],
    ["unknown field", { ...observations(), extra: true }],
    ["negative counter", { ...observations(), turns: { count: -1, completed: 0 } }],
    ["fractional counter", { ...observations(), tools: { total: 1.5, errors: 0, byName: {} } }],
    ["unknown tool record field", { ...observations(), tools: { total: 0, errors: 0, byName: {}, extra: 1 } }],
    ["missing team field", { ...observations(), team: { reported: false } }],
    ["unknown loop phase", { ...observations(), loops: [{ phase: "unknown", agent: "a", total: 0, current: 0, rounds: 0, failed: false }] }],
    ["unknown graph phase", { ...observations(), graphs: [{ id: "g", phase: "paused", attempts: 0, loops: 0, nodes: [] }] }],
    ["unknown node status", { ...observations(), graphs: [{ id: "g", phase: "ready", attempts: 0, loops: 0, nodes: [{ id: "n", status: "failed" }] }] }],
    ["unknown function phase", { ...observations(), functions: { active: ["x"], sessions: 1, states: { x: { phase: "paused", turn: 0, evidence: [], tools: [] } } } }],
    ["label too long", { ...observations(), skills: { loaded: ["x".repeat(201)] } }],
    ["too many loaded skills", { ...observations(), skills: { loaded: Array.from({ length: 65 }, () => "s") } }],
    ["too many graphs", { ...observations(), graphs: Array.from({ length: 33 }, (_, index) => ({ id: `g${index}`, phase: "ready", attempts: 0, loops: 0, nodes: [] })) }],
    ["too many graph nodes", { ...observations(), graphs: [{ id: "g", phase: "ready", attempts: 0, loops: 0, nodes: Array.from({ length: 65 }, (_, index) => ({ id: `n${index}`, status: "pending" })) }] }],
    ["too many tool names", { ...observations(), tools: { total: 0, errors: 0, byName: Object.fromEntries(Array.from({ length: 130 }, (_, index) => [`t${index}`, 1])) } }],
    ["too many function states", { ...observations(), functions: { active: [], sessions: 0, states: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`f${index}`, { phase: "active", turn: 0, evidence: [], tools: [] }])) } }],
    ["too many hooks", { ...observations(), hooks: Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`h${index}`, { roleId: "r", events: [], invocations: 0, failures: 0 }])) }],
    ["too many hook events", { ...observations(), hooks: { h: { roleId: "r", events: Array.from({ length: 17 }, () => "event"), invocations: 0, failures: 0 } } }],
    ["too many evidence tags", { ...observations(), functions: { active: ["f"], sessions: 1, states: { f: { phase: "active", turn: 0, evidence: Array.from({ length: 33 }, () => "e"), tools: [] } } } }],
  ])("rejects %s", (_label, value) => {
    expect(parseBenchmarkObservations(value)).toBeUndefined();
  });

  it("rejects reserved record keys instead of silently dropping them", () => {
    for (const key of ["constructor", "prototype", "__proto__"]) {
      const value = JSON.parse(JSON.stringify(observations()));
      value.tools.byName = JSON.parse(`{"${key}":1}`);
      expect(parseBenchmarkObservations(value), key).toBeUndefined();
    }
  });

  it("returns undefined for non-objects, arrays and null", () => {
    for (const value of [undefined, null, [], "x", 1, true]) {
      expect(parseBenchmarkObservations(value)).toBeUndefined();
    }
  });
});

describe("version 2 graph topology schema", () => {
  function v2Graph(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: "g",
      phase: "complete",
      attempts: 1,
      loops: 1,
      nodes: [{ id: "work", agent: "worker", status: "settled", outcome: "done" }],
      edges: [{ from: "work", to: "review", outcome: "done" }],
      loopGroups: [{
        id: "loop-a",
        nodes: ["work", "review"],
        maxTraversals: 3,
        continuationOutcome: "revise",
        exitOutcome: "approve",
        traversals: 1,
      }],
      terminalOutcomes: [{ node: "review", outcome: "approve" }],
      stopReason: "loop-exhausted",
      ...overrides,
    };
  }

  function v2Observations(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...observations(), version: 2, ...overrides };
  }

  it("accepts a complete version 2 tree with topology, stop reasons and optional empty graphs", () => {
    for (const stopReason of ["loop-exhausted", "progress-stalled", "unreachable-pending-node", undefined]) {
      const value = v2Observations({
        graphs: [v2Graph(stopReason === undefined ? { stopReason: undefined } : { stopReason })],
      });
      expect(parseBenchmarkObservations(value)).toEqual(value);
    }
    const empty = v2Observations();
    expect(parseBenchmarkObservations(empty)).toEqual(empty);
    // Version 1 remains accepted byte-for-byte and is never silently upgraded.
    expect(parseBenchmarkObservations(observations())).toEqual(observations());
  });

  it("rejects version 2 graphs missing agents or topology arrays", () => {
    const mutations: Array<Record<string, unknown>> = [
      v2Graph({ nodes: [{ id: "work", status: "settled" }] }),
      v2Graph({ nodes: [{ id: "work", agent: "worker", status: "settled", extra: true }] }),
      v2Graph({ edges: undefined }),
      v2Graph({ edges: [{ from: "work", to: "review" }] }),
      v2Graph({ loopGroups: undefined }),
      v2Graph({ loopGroups: [{ id: "l", nodes: ["work"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e" }] }),
      v2Graph({ terminalOutcomes: undefined }),
      v2Graph({ terminalOutcomes: [{ node: "review" }] }),
      v2Graph({ stopReason: "cancelled" }),
      v2Graph({ extra: true }),
    ];
    for (const graph of mutations) {
      expect(parseBenchmarkObservations(v2Observations({ graphs: [graph] })), JSON.stringify(graph)).toBeUndefined();
    }
  });

  it("rejects version 1 graphs carrying version 2 topology fields", () => {
    const legacy = observations();
    const withAgent = {
      ...legacy,
      graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", agent: "worker", status: "settled" }] }],
    };
    expect(parseBenchmarkObservations(withAgent)).toBeUndefined();
    const withEdges = {
      ...legacy,
      graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [], edges: [] }],
    };
    expect(parseBenchmarkObservations(withEdges)).toBeUndefined();
  });

  it("enforces every version 2 topology cap", () => {
    const mutations: Array<Record<string, unknown>> = [
      v2Graph({ edges: Array.from({ length: 129 }, (_, index) => ({ from: `a${index}`, to: "b", outcome: "done" })) }),
      v2Graph({ loopGroups: Array.from({ length: 17 }, (_, index) => ({
        id: `l${index}`, nodes: ["n"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      })) }),
      v2Graph({ loopGroups: [{
        id: "l", nodes: Array.from({ length: 65 }, (_, index) => `n${index}`),
        maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      }] }),
      v2Graph({ terminalOutcomes: Array.from({ length: 65 }, (_, index) => ({ node: `n${index}`, outcome: "done" })) }),
      v2Graph({ nodes: Array.from({ length: 65 }, (_, index) => ({ id: `n${index}`, agent: "worker", status: "pending" })) }),
      v2Graph({ loopGroups: [{
        id: "l", nodes: ["n"], maxTraversals: -1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      }] }),
      v2Graph({ loopGroups: [{
        id: "l", nodes: ["n"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: -1,
      }] }),
    ];
    for (const graph of mutations) {
      expect(parseBenchmarkObservations(v2Observations({ graphs: [graph] })), JSON.stringify(graph).slice(0, 80)).toBeUndefined();
    }
    const tooManyGraphs = {
      ...v2Observations(),
      graphs: Array.from({ length: 33 }, (_, index) => v2Graph({ id: `g${index}` })),
    };
    expect(parseBenchmarkObservations(tooManyGraphs)).toBeUndefined();
    // Labels stay bounded in the new topology fields too.
    for (const graph of [
      v2Graph({ nodes: [{ id: "work", agent: "a".repeat(201), status: "settled" }] }),
      v2Graph({ edges: [{ from: "a".repeat(201), to: "b", outcome: "done" }] }),
      v2Graph({ loopGroups: [{
        id: "l", nodes: ["a".repeat(201)], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      }] }),
      v2Graph({ terminalOutcomes: [{ node: "n", outcome: "o".repeat(201) }] }),
    ]) {
      expect(parseBenchmarkObservations(v2Observations({ graphs: [graph] }))).toBeUndefined();
    }
  });

  it("rejects reserved record keys in version 2 records too", () => {
    const value = JSON.parse(JSON.stringify(v2Observations({
      graphs: [v2Graph()],
      tools: { total: 1, errors: 0, byName: JSON.parse('{"__proto__":1}') },
    }))) as Record<string, unknown>;
    expect(parseBenchmarkObservations(value)).toBeUndefined();
  });
});

describe("observation interaction section", () => {
  const interaction = {
    responder: "script" as const,
    asks: 2, answered: 1, aborted: 1, timedOut: 0, cancelled: 0,
    unmatched: 0, invalid: 0, infraError: 0,
  };
  it("accepts bounded interaction counts and simulator identity", () => {
    expect(parseBenchmarkObservations(observations({ interactions: interaction }))).toBeTruthy();
    const simulator = observations({
      interactions: {
        ...interaction,
        responder: "simulator",
        answered: 2,
        aborted: 0,
        simulator: {
          role: "sim-user", preset: "sim-preset", roleVerified: true, presetVerified: false,
          inputTokens: 9, outputTokens: 4,
        },
      },
    });
    expect(parseBenchmarkObservations(simulator)).toEqual(simulator);
  });

  it("accepts ask totals past the 64-entry evidence cap with unknown simulator tokens", () => {
    const capped = observations({
      interactions: {
        ...interaction,
        responder: "simulator",
        asks: 65,
        answered: 65,
        aborted: 0,
        simulator: {
          role: "sim-user", preset: null, roleVerified: true, presetVerified: false,
          inputTokens: null, outputTokens: null,
        },
      },
    });
    expect(parseBenchmarkObservations(capped)).toEqual(capped);
  });

  it("rejects malformed interaction evidence instead of silently dropping it", () => {
    for (const [label, value] of [
      ["missing field", observations({ interactions: { ...interaction, infraError: undefined } as never })],
      ["unknown responder", observations({ interactions: { ...interaction, responder: "human" } as never })],
      ["negative count", observations({ interactions: { ...interaction, asks: -1 } })],
      ["unknown field", observations({ interactions: { ...interaction, rules: 1 } as never })],
      ["negative simulator tokens", observations({ interactions: { ...interaction, simulator: {
        role: "r", preset: null, roleVerified: true, presetVerified: false, inputTokens: -1, outputTokens: null,
      } } })],
      ["long role label", observations({ interactions: { ...interaction, simulator: {
        role: "r".repeat(201), preset: null, roleVerified: true, presetVerified: false, inputTokens: null, outputTokens: null,
      } } })],
    ] as const) {
      expect(parseBenchmarkObservations(value), label).toBeUndefined();
    }
  });
});
