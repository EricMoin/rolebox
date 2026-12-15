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
    ["missing version", { ...observations(), version: 2 }],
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
