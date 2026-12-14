import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectBenchmarkObservations, type ObservationAccessors } from "../../../src/benchmark/hosts/dsh-observations.ts";
import type { DshHostContext } from "../../../src/benchmark/hosts/dsh-runtime.ts";
import type { LoopState } from "../../../src/loop/types.ts";
import type { TeamRuntimeObservation } from "../../../src/team/runtime-observe.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

function context(sessionIds: string[] = []): DshHostContext {
  return { sessions: { list: () => sessionIds.map(id => ({ id })) } } as unknown as DshHostContext;
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "bench-observations-"));
  roots.push(root);
  return root;
}

function input(overrides: Partial<Parameters<typeof collectBenchmarkObservations>[0]> = {}) {
  return {
    context: context(),
    primarySessionId: "benchmark-primary",
    primaryRoleId: "coordinator",
    workspace: "/tmp/unused",
    turns: { count: 2, completed: 2 },
    tools: { total: 3, errors: 1, byName: new Map([["read", 2], ["edit", 1]]) as Map<string, number> },
    skills: new Set(["skill-b", "skill-a"]),
    references: new Set(["guide"]),
    ...overrides,
  };
}

function loop(overrides: Partial<LoopState> = {}): LoopState {
  return {
    phase: "complete", agent: "coordinator", basePrompt: "private prompt",
    mode: "fresh", total: 2, current: 2, startedAt: 1, updatedAt: 1, roundStartedAt: 1,
    originSessionId: "benchmark-primary", cancelRequested: false, schemaVersion: 1,
    rounds: [{}, {}] as LoopState["rounds"],
    ...overrides,
  };
}

function team(overrides: Partial<TeamRuntimeObservation> = {}): TeamRuntimeObservation {
  return {
    id: "team-a", status: "active", turns: 2, maxTurns: 10,
    members: [
      { id: "m1", roleId: "coordinator", managed: false, session: true, delivery: false, error: false },
      { id: "m2", roleId: "reviewer", managed: true, session: true, delivery: true, error: false },
    ],
    events: 3, peerMessages: 1, pendingWake: 1, inFlightDeliveries: 1,
    tasks: { offered: 1, claimed: 0, completed: 0 },
    ...overrides,
  };
}

describe("benchmark observation mapping", () => {
  it("maps accessors into bounded evidence with deterministic ordering", async () => {
    const accessors: ObservationAccessors = {
      getLoopStates: () => [
        loop({ originSessionId: "peer", startedAt: 2, phase: "error", rounds: [] as LoopState["rounds"] }),
        loop({ startedAt: 1 }),
      ],
      getTeamSnapshots: () => [team()],
      getHookObservations: () => ({
        roles: [
          { roleId: "reviewer", hooks: [{ name: "b-hook", events: ["event"], invocations: 2, failures: 0 }] },
          { roleId: "coordinator", hooks: [{ name: "a-hook", events: ["tool.execute.after", "event"], invocations: 1, failures: 1 }] },
        ],
      }),
      getFunctionObservations: () => ({
        primary: {
          active: ["checkpoint"],
          states: { checkpoint: { phase: "gated", turn: 2, evidence: ["B", "A", "A"], tools: ["edit", "read", "read"] } },
        },
        sessionsWithActive: 2,
      }),
    };
    const observed = await collectBenchmarkObservations(input({
      context: context(["benchmark-primary", "peer-session", "peer-session"]),
      workspace: await workspace(),
      accessors,
    }));
    expect(observed.version).toBe(1);
    expect(observed.turns).toEqual({ count: 2, completed: 2 });
    expect(observed.tools).toEqual({ total: 3, errors: 1, byName: { edit: 1, read: 2 } });
    expect(observed.team).toEqual({
      reported: true, teams: 1, members: 2, peerSessions: 1, events: 3,
      peerMessages: 1, turns: 2, deliveries: 1, errors: 0,
    });
    // Loops are ordered by start time, not query order; a terminal non-complete
    // phase is a failure.
    expect(observed.loops.map(entry => [entry.phase, entry.rounds, entry.failed])).toEqual([
      ["complete", 2, false],
      ["error", 0, true],
    ]);
    expect(observed.functions).toEqual({
      active: ["checkpoint"],
      sessions: 2,
      states: { checkpoint: { phase: "gated", turn: 2, evidence: ["A", "B"], tools: ["edit", "read"] } },
    });
    expect(observed.hooks).toEqual({
      "a-hook": { roleId: "coordinator", events: ["event", "tool.execute.after"], invocations: 1, failures: 1 },
      "b-hook": { roleId: "reviewer", events: ["event"], invocations: 2, failures: 0 },
    });
    expect(observed.subagents).toEqual({ sessions: 1, graphNodes: 0, teamMembers: 2 });
    expect(observed.skills.loaded).toEqual(["skill-a", "skill-b"]);
    expect(observed.references.loaded).toEqual(["guide"]);
    expect(observed.memory.available).toBe(true);
    expect(JSON.stringify(observed)).not.toContain("private prompt");
  });

  it("sanitizes unsafe record keys, bounds names and folds excess tool names into other", async () => {
    const byName = new Map<string, number>();
    for (let index = 0; index < 140; index++) byName.set(`tool-${index}`, 1);
    byName.set("__proto__", 2);
    byName.set("bad name", 3);
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      tools: { total: 145, errors: 0, byName },
      skills: new Set([`${"s".repeat(300)}\u0000\n`]),
      accessors: {
        getHookObservations: () => ({
          roles: [{ roleId: "r", hooks: [
            { name: "a.b", events: ["event"], invocations: 1, failures: 0 },
            { name: "a_b", events: ["event"], invocations: 2, failures: 0 },
          ] }],
        }),
      },
    }));
    const keys = Object.keys(observed.tools.byName);
    expect(keys.length).toBe(129);
    expect(observed.tools.byName.other).toBeGreaterThan(0);
    expect(keys).toContain("bad_name");
    expect(keys).not.toContain("__proto__");
    expect(observed.skills.loaded[0]!.length).toBeLessThanOrEqual(200);
    expect(observed.skills.loaded[0]).not.toMatch(/[\u0000\n]/);
    expect(Object.keys(observed.hooks)).toEqual(["a_b", "a_b_2"]);
    expect(observed.hooks.a_b!.invocations).toBe(1);
    expect(observed.hooks.a_b_2!.invocations).toBe(2);
  });

  it("degrades each section independently when an accessor fails", async () => {
    const logs: string[] = [];
    const observed = await collectBenchmarkObservations(input({
      workspace: await workspace(),
      log: message => logs.push(message),
      accessors: {
        getTeamSnapshots: () => { throw new Error("team store unavailable"); },
        getLoopStates: () => { throw new Error("loop store unavailable"); },
        getFunctionObservations: () => { throw new Error("function store unavailable"); },
        getHookObservations: () => { throw new Error("hook registry unavailable"); },
      },
    }));
    expect(observed.team.reported).toBe(false);
    expect(observed.team.teams).toBe(0);
    expect(observed.loops).toEqual([]);
    expect(observed.functions).toEqual({ active: [], sessions: 0, states: {} });
    expect(observed.hooks).toEqual({});
    expect(observed.tools.total).toBe(3);
    expect(logs.join(" ")).toContain("team observation failed");
    expect(logs.join(" ")).toContain("loop observation failed");
    expect(logs.join(" ")).toContain("function observation failed");
    expect(logs.join(" ")).toContain("hook observation failed");
  });

  it("works without optional accessors and with an empty session registry", async () => {
    const observed = await collectBenchmarkObservations(input({
      context: { sessions: undefined } as unknown as DshHostContext,
      workspace: await workspace(),
    }));
    expect(observed.team.reported).toBe(false);
    expect(observed.functions).toEqual({ active: [], sessions: 0, states: {} });
    expect(observed.hooks).toEqual({});
    expect(observed.subagents.sessions).toBe(0);
  });
});
