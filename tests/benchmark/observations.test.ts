import { describe, expect, it } from "vitest";
import { parseBenchmarkObservations, type BenchmarkObservations } from "../../src/benchmark/observations.ts";
import { observations } from "./fixtures/records.ts";

/** One graph topology entry on the single current schema. */
function graph(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "g",
    phase: "complete",
    attempts: 1,
    loops: 0,
    nodes: [],
    edges: [],
    loopGroups: [],
    terminalOutcomes: [],
    ...overrides,
  };
}

describe("bounded observation schema", () => {
  it("accepts a complete bounded observation tree", () => {
    expect(parseBenchmarkObservations(observations())).toEqual(observations());
    const populated = observations({
      tools: { total: 2, errors: 1, byName: { read: 2 } },
      team: { reported: true, teams: 1, members: 2, peerSessions: 1, events: 3, peerMessages: 1, turns: 2, deliveries: 0, errors: 0 },
      graphs: [{
        id: "g", phase: "complete", attempts: 1, loops: 0,
        nodes: [{ id: "n", agent: "worker", status: "settled", outcome: "done" }],
        edges: [], loopGroups: [], terminalOutcomes: [],
      }],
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
    ["version 1 record", { ...observations(), version: 1 }],
    ["version 2 record", { ...observations(), version: 2 }],
    ["unknown version", { ...observations(), version: 4 }],
    ["version 1 old-shape record", { ...observations(), version: 1, graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", status: "settled", outcome: "done" }] }] }],
    ["version 2 graph missing topology", { ...observations(), version: 2, graphs: [{ id: "g", phase: "ready", attempts: 0, loops: 0, nodes: [] }] }],
    ["old graph shape under version 3", { ...observations(), graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", status: "settled", outcome: "done" }] }] }],
    ["missing sessions section", { ...observations(), sessions: undefined }],
    ["missing fileEvents section", { ...observations(), fileEvents: undefined }],
    ["missing trace section", { ...observations(), trace: undefined }],
    ["unknown field", { ...observations(), extra: true }],
    ["negative counter", { ...observations(), turns: { count: -1, completed: 0 } }],
    ["fractional counter", { ...observations(), tools: { total: 1.5, errors: 0, byName: {} } }],
    ["unknown tool record field", { ...observations(), tools: { total: 0, errors: 0, byName: {}, extra: 1 } }],
    ["missing team field", { ...observations(), team: { reported: false } }],
    ["unknown loop phase", { ...observations(), loops: [{ phase: "unknown", agent: "a", total: 0, current: 0, rounds: 0, failed: false }] }],
    ["unknown graph phase", { ...observations(), graphs: [graph({ phase: "paused" })] }],
    ["unknown node status", { ...observations(), graphs: [graph({ nodes: [{ id: "n", agent: "a", status: "failed" }] })] }],
    ["unknown function phase", { ...observations(), functions: { active: ["x"], sessions: 1, states: { x: { phase: "paused", turn: 0, evidence: [], tools: [] } } } }],
    ["label too long", { ...observations(), skills: { loaded: ["x".repeat(201)] } }],
    ["too many loaded skills", { ...observations(), skills: { loaded: Array.from({ length: 65 }, () => "s") } }],
    ["too many graphs", { ...observations(), graphs: Array.from({ length: 33 }, (_, index) => graph({ id: `g${index}` })) }],
    ["too many graph nodes", { ...observations(), graphs: [graph({ nodes: Array.from({ length: 65 }, (_, index) => ({ id: `n${index}`, agent: "a", status: "pending" })) })] }],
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

describe("graph topology schema", () => {
  function topology(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return graph({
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
    });
  }

  function current(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return { ...observations(), ...overrides };
  }

  it("accepts a complete current tree with topology, stop reasons and optional empty graphs", () => {
    for (const stopReason of ["loop-exhausted", "progress-stalled", "unreachable-pending-node", "control-stopped", undefined]) {
      const value = current({
        graphs: [topology(stopReason === undefined ? { stopReason: undefined } : { stopReason })],
      });
      const parsed = parseBenchmarkObservations(value);
      expect(parsed).toEqual(value);
      expect(parsed?.version).toBe(3);
    }
    // A control-stopped graph carries cancelled nodes (the state a trusted
    // run-wide stop records) and remains a valid current-schema observation.
    const cancelled = current({
      graphs: [topology({
        phase: "stopped",
        nodes: [
          { id: "work", agent: "worker", status: "cancelled" },
          { id: "review", agent: "reviewer", status: "settled", outcome: "done" },
        ],
        stopReason: "control-stopped",
      })],
    });
    expect(parseBenchmarkObservations(cancelled)).toEqual(cancelled);
    const empty = current();
    expect(parseBenchmarkObservations(empty)).toEqual(empty);
    expect(parseBenchmarkObservations(empty)?.version).toBe(3);
  });

  it("rejects graphs missing agents or topology arrays", () => {
    const mutations: Array<Record<string, unknown>> = [
      topology({ nodes: [{ id: "work", status: "settled" }] }),
      topology({ nodes: [{ id: "work", agent: "worker", status: "settled", extra: true }] }),
      topology({ edges: undefined }),
      topology({ edges: [{ from: "work", to: "review" }] }),
      topology({ loopGroups: undefined }),
      topology({ loopGroups: [{ id: "l", nodes: ["work"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e" }] }),
      topology({ terminalOutcomes: undefined }),
      topology({ terminalOutcomes: [{ node: "review" }] }),
      topology({ stopReason: "cancelled" }),
      topology({ nodes: [{ id: "work", agent: "worker", status: "stopped" }] }),
      topology({ extra: true }),
    ];
    for (const graph of mutations) {
      expect(parseBenchmarkObservations(current({ graphs: [graph] })), JSON.stringify(graph)).toBeUndefined();
    }
  });

  it("rejects legacy version 1/2 records and old-shape trees even with current topology", () => {
    // Legacy schema versions are rejected outright, including when the shape
    // happens to be current.
    for (const version of [1, 2]) {
      expect(parseBenchmarkObservations(current({ version })), `version ${version}`).toBeUndefined();
      expect(parseBenchmarkObservations(current({ version, graphs: [topology()] })), `version ${version} topology`).toBeUndefined();
    }
    // The old v1 graph shape (no agents, no topology arrays) is rejected under
    // the current version too: there is no silent upgrade.
    const legacyV1 = {
      ...observations(),
      graphs: [{ id: "g", phase: "complete", attempts: 1, loops: 0, nodes: [{ id: "n", status: "settled", outcome: "done" }] }],
    };
    expect(parseBenchmarkObservations(legacyV1)).toBeUndefined();
    // The old v2 tree shape lacks sessions/fileEvents/trace; dropping any of
    // them from the current version is rejected.
    for (const missing of ["sessions", "fileEvents", "trace"] as const) {
      const oldShape = { ...observations() } as Record<string, unknown>;
      delete oldShape[missing];
      expect(parseBenchmarkObservations(oldShape), `missing ${missing}`).toBeUndefined();
    }
  });

  it("enforces every topology cap", () => {
    const mutations: Array<Record<string, unknown>> = [
      topology({ edges: Array.from({ length: 129 }, (_, index) => ({ from: `a${index}`, to: "b", outcome: "done" })) }),
      topology({ loopGroups: Array.from({ length: 17 }, (_, index) => ({
        id: `l${index}`, nodes: ["n"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      })) }),
      topology({ loopGroups: [{
        id: "l", nodes: Array.from({ length: 65 }, (_, index) => `n${index}`),
        maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      }] }),
      topology({ terminalOutcomes: Array.from({ length: 65 }, (_, index) => ({ node: `n${index}`, outcome: "done" })) }),
      topology({ nodes: Array.from({ length: 65 }, (_, index) => ({ id: `n${index}`, agent: "worker", status: "pending" })) }),
      topology({ loopGroups: [{
        id: "l", nodes: ["n"], maxTraversals: -1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      }] }),
      topology({ loopGroups: [{
        id: "l", nodes: ["n"], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: -1,
      }] }),
    ];
    for (const graphValue of mutations) {
      expect(parseBenchmarkObservations(current({ graphs: [graphValue] })), JSON.stringify(graphValue).slice(0, 80)).toBeUndefined();
    }
    const tooManyGraphs = {
      ...current(),
      graphs: Array.from({ length: 33 }, (_, index) => topology({ id: `g${index}` })),
    };
    expect(parseBenchmarkObservations(tooManyGraphs)).toBeUndefined();
    // Labels stay bounded in the topology fields too.
    for (const graphValue of [
      topology({ nodes: [{ id: "work", agent: "a".repeat(201), status: "settled" }] }),
      topology({ edges: [{ from: "a".repeat(201), to: "b", outcome: "done" }] }),
      topology({ loopGroups: [{
        id: "l", nodes: ["a".repeat(201)], maxTraversals: 1, continuationOutcome: "c", exitOutcome: "e", traversals: 0,
      }] }),
      topology({ terminalOutcomes: [{ node: "n", outcome: "o".repeat(201) }] }),
    ]) {
      expect(parseBenchmarkObservations(current({ graphs: [graphValue] }))).toBeUndefined();
    }
  });

  it("rejects reserved record keys in graph topology records too", () => {
    const value = JSON.parse(JSON.stringify(current({
      graphs: [topology()],
      tools: { total: 1, errors: 0, byName: JSON.parse('{"__proto__":1}') },
    }))) as Record<string, unknown>;
    expect(parseBenchmarkObservations(value)).toBeUndefined();
  });
});

describe("trace schema", () => {
  const HASH = "v1:0123456789abcdef";
  function traceTree(overrides: Partial<BenchmarkObservations> = {}): BenchmarkObservations {
    return observations({
      graphs: [{
        id: "graph-a",
        phase: "complete",
        attempts: 1,
        loops: 0,
        nodes: [{ id: "work", agent: "fixture--worker", status: "settled", outcome: "done" }],
        edges: [],
        loopGroups: [],
        terminalOutcomes: [],
        origin: { session: "primary-session", agent: "fixture", relation: "primary" },
      }],
      sessions: [{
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
        tools: { total: 2, errors: 0, byName: { read: 2 } },
        files: {
          reads: 2, writes: 0, deletes: 0, repeatedReads: 1,
          changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 1, errors: 0,
        },
      }, {
        session: "worker-session",
        parent: "primary-session",
        primary: false,
        kind: "subagent",
        relation: "descendant",
        roleId: "fixture",
        roleSource: "graph-node",
        agent: "fixture--worker",
        agentSource: "graph-node",
        lineageSource: "subagent-start",
        graph: { graph: "graph-a", node: "work", attempt: "work#1" },
        tools: { total: 1, errors: 0, byName: { write: 1 } },
        files: {
          reads: 0, writes: 1, deletes: 0, repeatedReads: 0,
          changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
        },
      }],
      fileEvents: [{
        seq: 1,
        at: 10,
        actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
        tool: "read",
        op: "read",
        workspace: true,
        path: "src/impl.ts",
        version: HASH,
        exists: true,
        result: "ok",
        readClass: "repeat",
        fresh: true,
        independent: false,
        lastMutation: {
          seq: 1, session: "worker-session", roleId: "fixture", agent: "fixture--worker",
          op: "write", version: HASH,
        },
      }, {
        seq: 2,
        at: 20,
        actor: { session: "worker-session", roleId: null, agent: null, relation: "unknown" },
        tool: "apply_patch",
        op: "delete",
        workspace: false,
        path: `~external/${"a".repeat(16)}`,
        version: null,
        exists: false,
        result: "error",
      }],
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: true, graphOrigin: true },
        sessions: { total: 2, stored: 2 },
        fileEvents: { total: 2, stored: 2 },
      },
      ...overrides,
    });
  }

  it("accepts a complete current tree with sessions, file events, trace metadata and graph origin", () => {
    const value = traceTree();
    expect(parseBenchmarkObservations(value)).toEqual(value);
    expect(parseBenchmarkObservations(value)?.version).toBe(3);
    // final is an optional boolean on read events; finalReads is required per session.
    const withFinal = JSON.parse(JSON.stringify(value));
    withFinal.fileEvents[0].final = true;
    withFinal.fileEvents[1].final = false;
    expect(parseBenchmarkObservations(withFinal)).toEqual(withFinal);
    const readFinal = JSON.parse(JSON.stringify(value));
    readFinal.sessions[0].files.finalReads = 3;
    expect(parseBenchmarkObservations(readFinal)).toEqual(readFinal);
    // Empty trace sections remain valid, and the graph origin is optional.
    const empty = observations();
    expect(parseBenchmarkObservations(empty)).toEqual(empty);
    const withoutOrigin = JSON.parse(JSON.stringify(value));
    delete withoutOrigin.graphs[0].origin;
    expect(parseBenchmarkObservations(withoutOrigin)).toEqual(withoutOrigin);
    // The old v2 tree (no sessions/fileEvents/trace) is never accepted.
    const legacy = { ...value, version: 2, sessions: undefined, fileEvents: undefined, trace: undefined };
    expect(parseBenchmarkObservations(legacy)).toBeUndefined();
  });

  it("rejects malformed trace sections, enums and nested fields", () => {
    const mutations: Array<[string, (value: any) => void]> = [
      ["missing sessions", value => { delete value.sessions; }],
      ["missing fileEvents", value => { delete value.fileEvents; }],
      ["missing trace", value => { delete value.trace; }],
      ["extra top-level field", value => { value.extra = true; }],
      ["missing trace source", value => { delete value.trace.sources.graphOrigin; }],
      ["trace source non-boolean", value => { value.trace.sources.fsObserved = "yes"; }],
      ["negative trace total", value => { value.trace.fileEvents.total = -1; }],
      ["fractional stored", value => { value.trace.sessions.stored = 1.5; }],
      ["extra trace field", value => { value.trace.extra = 1; }],
      ["unknown origin relation", value => { value.graphs[0].origin.relation = "sibling"; }],
      ["origin missing session", value => { delete value.graphs[0].origin.session; }],
      ["origin extra field", value => { value.graphs[0].origin.extra = true; }],
      ["origin agent too long", value => { value.graphs[0].origin.agent = "a".repeat(201); }],
      ["unknown session kind", value => { value.sessions[0].kind = "worker"; }],
      ["unknown session relation", value => { value.sessions[0].relation = "unknown"; }],
      ["unknown role source", value => { value.sessions[0].roleSource = "guess"; }],
      ["unknown agent source", value => { value.sessions[0].agentSource = "guess"; }],
      ["unknown lineage source", value => { value.sessions[0].lineageSource = "inferred"; }],
      ["session parent missing", value => { delete value.sessions[0].parent; }],
      ["session path label too long", value => { value.sessions[1].session = "s".repeat(201); }],
      ["session role label too long", value => { value.sessions[1].roleId = "r".repeat(201); }],
      ["session tools extra field", value => { value.sessions[0].tools.extra = 1; }],
      ["session tools extra key", value => { value.sessions[0].tools.byName = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`t${index}`, 1])); }],
      ["session files missing counter", value => { delete value.sessions[0].files.errors; }],
      ["session files missing finalReads", value => { delete value.sessions[0].files.finalReads; }],
      ["session files finalReads negative", value => { value.sessions[0].files.finalReads = -1; }],
      ["session files negative", value => { value.sessions[0].files.reads = -1; }],
      ["session graph missing attempt", value => { delete value.sessions[1].graph.attempt; }],
      ["session graph extra field", value => { value.sessions[1].graph.extra = 1; }],
      ["session extra field", value => { value.sessions[0].extra = true; }],
      ["too many sessions", value => { value.sessions = Array.from({ length: 65 }, () => JSON.parse(JSON.stringify(value.sessions[0]))); }],
      ["unknown file op", value => { value.fileEvents[0].op = "rename"; }],
      ["unknown file result", value => { value.fileEvents[0].result = "failed"; }],
      ["unknown read class", value => { value.fileEvents[0].readClass = "again"; }],
      ["file event missing actor", value => { delete value.fileEvents[0].actor; }],
      ["actor missing relation", value => { delete value.fileEvents[0].actor.relation; }],
      ["actor extra field", value => { value.fileEvents[0].actor.extra = 1; }],
      ["negative event seq", value => { value.fileEvents[0].seq = -1; }],
      ["fractional event at", value => { value.fileEvents[0].at = 1.5; }],
      ["event path label too long", value => { value.fileEvents[0].path = "p".repeat(201); }],
      ["event version non-string", value => { value.fileEvents[0].version = 7; }],
      ["event exists non-boolean", value => { value.fileEvents[0].exists = 1; }],
      ["event final non-boolean", value => { value.fileEvents[0].final = "yes"; }],
      ["event extra field", value => { value.fileEvents[0].extra = true; }],
      ["lastMutation delete version missing", value => { delete value.fileEvents[0].lastMutation.version; }],
      ["lastMutation invalid op", value => { value.fileEvents[0].lastMutation.op = "read"; }],
      ["lastMutation extra field", value => { value.fileEvents[0].lastMutation.extra = 1; }],
      ["too many file events", value => { value.fileEvents = Array.from({ length: 257 }, () => JSON.parse(JSON.stringify(value.fileEvents[0]))); }],
    ];
    for (const [label, mutate] of mutations) {
      const value = JSON.parse(JSON.stringify(traceTree()));
      mutate(value);
      expect(parseBenchmarkObservations(value), label).toBeUndefined();
    }
  });

  it("rejects reserved record keys inside per-session tool maps", () => {
    for (const key of ["__proto__", "constructor", "prototype"]) {
      const value = JSON.parse(JSON.stringify(traceTree())) as Record<string, any>;
      value.sessions[0].tools.byName = JSON.parse(`{"${key}":1}`);
      expect(parseBenchmarkObservations(value), key).toBeUndefined();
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

describe("asset-load observation schema", () => {
  function assetEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      seq: 1,
      at: 5,
      actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
      tool: "load_reference",
      loader: "role-reference",
      kind: "reference",
      name: "guide",
      success: true,
      turn: 1,
      step: 0,
      callSeq: 3,
      sessionSeq: 4,
      beforeFirstWrite: true,
      beforeFirstWriteInTurn: true,
      beforeFirstGraphDeclare: false,
      ...overrides,
    };
  }

  function assetSession(overrides: Record<string, unknown> = {}) {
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
      tools: { total: 2, errors: 0, byName: { load_reference: 2 } },
      files: {
        reads: 0, writes: 1, deletes: 0, repeatedReads: 0,
        changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0,
      },
      assets: {
        skills: { ok: 1, failed: 1 },
        references: { ok: 2, failed: 0 },
        beforeFirstWrite: 2,
        beforeFirstWriteInTurn: 1,
        beforeFirstGraphDeclare: 1,
      },
      ...overrides,
    };
  }

  function assetTree(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return observations({
      sessions: [assetSession()] as never,
      assetEvents: [assetEvent(), assetEvent({
        seq: 2, loader: "role-skill", kind: "skill", tool: "load_role_skill", name: "fixture-note",
        success: false, error: "not-found", beforeFirstWrite: false, beforeFirstWriteInTurn: false,
        beforeFirstGraphDeclare: false,
      })] as never,
      trace: {
        sources: { fsObserved: true, subagentStart: true, sessionCreated: false, graphOrigin: true, assetEvents: true },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 0, stored: 0 },
        assetEvents: { total: 2, stored: 2 },
      } as never,
      ...overrides,
    }) as unknown as Record<string, unknown>;
  }

  it("parses a legacy v3 tree without fabricating any asset field", () => {
    const legacy = JSON.parse(JSON.stringify(observations({
      sessions: [{
        session: "primary-session", parent: null, primary: true, kind: "primary", relation: "primary",
        roleId: "fixture", roleSource: "primary-role", agent: "fixture", agentSource: "primary-role",
        lineageSource: "primary",
        tools: { total: 0, errors: 0, byName: {} },
        files: { reads: 0, writes: 0, deletes: 0, repeatedReads: 0, changedReads: 0, freshReads: 0, independentReads: 0, finalReads: 0, errors: 0 },
      }],
      trace: {
        sources: { fsObserved: true, subagentStart: false, sessionCreated: false, graphOrigin: false },
        sessions: { total: 1, stored: 1 },
        fileEvents: { total: 0, stored: 0 },
      },
    })));
    const parsed = parseBenchmarkObservations(legacy);
    expect(parsed).toEqual(legacy);
    expect(parsed?.version).toBe(3);
    expect("assetEvents" in parsed!).toBe(false);
    expect("assetEvents" in parsed!.trace).toBe(false);
    expect("assetEvents" in parsed!.trace.sources).toBe(false);
    expect("assets" in parsed!.sessions[0]!).toBe(false);
  });

  it("accepts and round-trips a full asset telemetry tree", () => {
    const value = assetTree();
    const parsed = parseBenchmarkObservations(value);
    expect(parsed).toEqual(value);
    expect(parsed?.version).toBe(3);
    expect(parsed?.assetEvents?.[0]).toMatchObject({
      actor: { session: "primary-session", roleId: "fixture", agent: "fixture", relation: "primary" },
      loader: "role-reference", kind: "reference", name: "guide", success: true,
      turn: 1, step: 0, callSeq: 3, sessionSeq: 4,
      beforeFirstWrite: true, beforeFirstWriteInTurn: true, beforeFirstGraphDeclare: false,
    });
    expect(parsed?.assetEvents?.[1]).toMatchObject({
      loader: "role-skill", kind: "skill", success: false, error: "not-found",
    });
    // An asset event with only the required fields and a graph binding parses.
    const minimal = assetTree({
      assetEvents: [{
        seq: 1, at: 0,
        actor: { session: "worker", roleId: null, agent: null, relation: "descendant" },
        graph: { graph: "outer", node: "work", attempt: "work#1" },
        tool: "skill", loader: "native-skill", kind: "skill", name: "fixture-note", success: true,
      }],
    });
    expect(parseBenchmarkObservations(minimal)).toEqual(minimal);
  });

  it("rejects malformed asset sections, enums, bounds and reserved keys", () => {
    const mutations: Array<[string, (value: Record<string, any>) => void]> = [
      ["unknown loader", value => { value.assetEvents[0].loader = "other"; }],
      ["unknown kind", value => { value.assetEvents[0].kind = "asset"; }],
      ["unknown error", value => { value.assetEvents[1].error = "not-found\nPRIVATE"; }],
      ["unknown relation", value => { value.assetEvents[0].actor.relation = "sibling"; }],
      ["missing actor", value => { delete value.assetEvents[0].actor; }],
      ["actor extra field", value => { value.assetEvents[0].actor.extra = 1; }],
      ["missing session", value => { delete value.assetEvents[0].actor.session; }],
      ["negative seq", value => { value.assetEvents[0].seq = -1; }],
      ["fractional at", value => { value.assetEvents[0].at = 1.5; }],
      ["non-boolean success", value => { value.assetEvents[0].success = "true"; }],
      ["non-boolean flag", value => { value.assetEvents[0].beforeFirstWrite = 1; }],
      ["fractional turn", value => { value.assetEvents[0].turn = 1.5; }],
      ["extra asset field", value => { value.assetEvents[0].content = "PRIVATE"; }],
      ["graph extra field", value => { value.assetEvents[0].graph = { graph: "g", node: "n", attempt: "a", extra: 1 }; }],
      ["incomplete graph", value => { value.assetEvents[0].graph = { graph: "g", node: "n" }; }],
      ["non-array assetEvents", value => { value.assetEvents = {}; }],
      ["too many asset events", value => {
        value.assetEvents = Array.from({ length: 257 }, (_, index) => ({ ...value.assetEvents[0], seq: index }));
      }],
      ["session assets unknown field", value => { value.sessions[0].assets.extra = 1; }],
      ["session assets missing kind", value => { delete value.sessions[0].assets.skills; }],
      ["session assets negative count", value => { value.sessions[0].assets.skills.ok = -1; }],
      ["session assets extra kind", value => { value.sessions[0].assets.scripts = { ok: 1, failed: 0 }; }],
      ["session assets non-object", value => { value.sessions[0].assets = []; }],
      ["trace asset source non-boolean", value => { value.trace.sources.assetEvents = "yes"; }],
      ["trace asset total negative", value => { value.trace.assetEvents.total = -1; }],
      ["trace asset stored fractional", value => { value.trace.assetEvents.stored = 1.5; }],
      ["trace asset extra field", value => { value.trace.assetEvents.extra = 1; }],
      ["trace asset missing stored", value => { delete value.trace.assetEvents.stored; }],
    ];
    for (const [label, mutate] of mutations) {
      const value = JSON.parse(JSON.stringify(assetTree()));
      mutate(value);
      expect(parseBenchmarkObservations(value), label).toBeUndefined();
    }
    // Asset telemetry does not change the version contract.
    for (const version of [1, 2, 4]) {
      const value = assetTree({ version });
      expect(parseBenchmarkObservations(value), `version ${version}`).toBeUndefined();
    }
    // Reserved record keys are still rejected anywhere in the tree.
    const reserved = JSON.parse(JSON.stringify(assetTree()));
    reserved.sessions[0].assets = JSON.parse('{"__proto__":1,"skills":{"ok":0,"failed":0},"references":{"ok":0,"failed":0},"beforeFirstWrite":0,"beforeFirstWriteInTurn":0,"beforeFirstGraphDeclare":0}');
    expect(parseBenchmarkObservations(reserved)).toBeUndefined();
  });
});
