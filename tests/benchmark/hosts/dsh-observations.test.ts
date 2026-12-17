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
    expect(observed.version).toBe(3);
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

describe("benchmark observation interaction projection", () => {
  const question = {
    id: "confirm", header: null, question: "Overwrite?", multiSelect: false, options: ["yes"], truncated: false,
  };
  const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
  function scriptInteraction(): NonNullable<Parameters<typeof collectBenchmarkObservations>[0]>["interaction"] {
    return {
      request: {
        responder: "script", workspace: "/workspace",
        script: { onUnmatched: "error", rules: [{ id: "confirm", match: { questionId: "confirm" }, action: { kind: "answer", selected: ["yes"] } }] },
        context: { caseId: "case-1", turns: ["task"] },
      },
      evidence: {
        responder: "script",
        asks: [{
          sequence: 1, questionIds: ["confirm"], questions: [question], ruleIds: ["confirm"],
          responder: "script", outcome: "answered", answers: [{ id: "confirm", selected: ["yes"] }], durationMs: 1,
        }],
        droppedAsks: 0,
        counts,
      },
    };
  }
  const simulatorRequest = {
    responder: "simulator" as const,
    workspace: "/workspace",
    simulator: {
      provider: "example-provider", model: "model-name", plugins: [], env: [], timeoutMs: 5_000,
      roleId: "sim-user", preset: { id: "sim-preset", source: "suite" as const, digest: "a".repeat(64) },
    },
    simulatorRolesDirectory: "/workspace/roles",
    simulatorPresetsDirectory: "/workspace/presets",
    context: { caseId: "case-1", turns: ["task"] },
  };
  function simulatorAsk(usage?: Record<string, unknown>, sequence = 1): Record<string, unknown> {
    return {
      sequence, questionIds: ["confirm"], questions: [question], ruleIds: [],
      responder: "simulator", outcome: "answered", answers: [{ id: "confirm", selected: ["yes"] }], durationMs: 1,
      simulator: {
        roleId: "sim-user", presetId: "sim-preset", roleVerified: true, presetVerified: true,
        inputTruncated: false, terminationConfirmed: true,
        ...(usage ? { usage } : {}),
      },
    };
  }
  function simulatorEvidence(usage?: Record<string, unknown>): BenchObservationEvidence {
    return {
      responder: "simulator", asks: [simulatorAsk(usage) as never], droppedAsks: 0, counts,
    };
  }
  type BenchObservationEvidence = NonNullable<NonNullable<Parameters<typeof collectBenchmarkObservations>[0]>["interaction"]>["evidence"];

  it("maps only counts and simulator identity from ask evidence", async () => {
    const script = await collectBenchmarkObservations(input({ interaction: scriptInteraction() }));
    expect(script.interactions).toEqual({
      responder: "script", asks: 1, answered: 1, aborted: 0, timedOut: 0,
      cancelled: 0, unmatched: 0, invalid: 0, infraError: 0,
    });
    const simulator = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: simulatorEvidence({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" }),
      },
    }));
    expect(simulator.interactions).toEqual({
      responder: "simulator", asks: 1, answered: 1, aborted: 0, timedOut: 0,
      cancelled: 0, unmatched: 0, invalid: 0, infraError: 0,
      simulator: {
        role: "sim-user", preset: "sim-preset", roleVerified: true, presetVerified: true,
        inputTokens: 9, outputTokens: 4,
      },
    });
    // A configured but unused simulator still reports its identity.
    const zeroAsk = await collectBenchmarkObservations(input({
      interaction: { request: simulatorRequest, evidence: { responder: "simulator", asks: [], droppedAsks: 0, counts: { ...counts, answered: 0 } } },
    }));
    expect(zeroAsk.interactions).toMatchObject({
      asks: 0,
      simulator: { role: "sim-user", preset: "sim-preset", roleVerified: false, presetVerified: false, inputTokens: null, outputTokens: null },
    });
    // A partial usage set is never presented as a total.
    const partial = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: { responder: "simulator", asks: [simulatorAsk() as never, simulatorAsk({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" }) as never], droppedAsks: 0, counts: { ...counts, answered: 2 } },
      },
    }));
    expect(partial.interactions?.simulator).toMatchObject({ inputTokens: null, outputTokens: null });
    // A simulator ask recorded without simulator detail (rejected batch or a
    // pre-start cancellation) still has unobserved usage: the total must stay
    // unknown rather than reporting only the asks that carried a detail.
    const missingDetail = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: {
          responder: "simulator",
          asks: [
            simulatorAsk({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" }) as never,
            {
              sequence: 2, questionIds: ["confirm"], questions: [question], ruleIds: [],
              responder: "simulator", outcome: "invalid", answers: null, durationMs: 1,
            } as never,
          ],
          droppedAsks: 0,
          counts: { ...counts, answered: 1, invalid: 1 },
        },
      },
    }));
    expect(missingDetail.interactions?.simulator).toMatchObject({ inputTokens: null, outputTokens: null });
    // Unconfigured trials carry no interaction section at all.
    expect((await collectBenchmarkObservations(input())).interactions).toBeUndefined();
  });

  it("counts dropped simulator asks and never reports a partial simulator token total", async () => {
    const hostUsage = { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" };
    // All 64 detailed asks carry usable host usage, but the ask omitted by the
    // evidence cap still counts in `asks` and keeps both token totals unknown.
    const capped = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: {
          responder: "simulator",
          asks: Array.from({ length: 64 }, (_, index) => simulatorAsk(hostUsage, index + 1) as never),
          droppedAsks: 1,
          counts: { ...counts, answered: 65 },
        },
      },
    }));
    expect(capped.interactions).toMatchObject({
      responder: "simulator", asks: 65, answered: 65,
      simulator: { inputTokens: null, outputTokens: null },
    });
    // Fewer detailed asks than the cap plus dropped asks still counts every ask.
    const short = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: {
          responder: "simulator",
          asks: [simulatorAsk(hostUsage, 1) as never, simulatorAsk(hostUsage, 2) as never],
          droppedAsks: 2,
          counts: { ...counts, answered: 4 },
        },
      },
    }));
    expect(short.interactions).toMatchObject({ asks: 4, simulator: { inputTokens: null, outputTokens: null } });
    // Dropped asks with no detailed ask at all still count and stay unknown.
    const allDropped = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: { responder: "simulator", asks: [], droppedAsks: 3, counts: { ...counts, answered: 3 } },
      },
    }));
    expect(allDropped.interactions).toMatchObject({ asks: 3, simulator: { inputTokens: null, outputTokens: null } });
    // Script evidence counts dropped asks too and never grows a simulator block.
    const script = scriptInteraction()!;
    const scriptDropped = await collectBenchmarkObservations(input({
      interaction: {
        request: script.request,
        evidence: {
          ...script.evidence,
          droppedAsks: 2,
          counts: { ...counts, answered: 3 },
        },
      },
    }));
    expect(scriptDropped.interactions).toMatchObject({ responder: "script", asks: 3 });
    expect(scriptDropped.interactions).not.toHaveProperty("simulator");
  });

  it("never reports partial, unknown or zero-call simulator coverage as a complete total", async () => {
    const observe = async (usage: Record<string, unknown>) => {
      const observed = await collectBenchmarkObservations(input({
        interaction: { request: simulatorRequest, evidence: simulatorEvidence(usage) },
      }));
      return observed.interactions?.simulator;
    };
    const complete = { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } };
    expect(await observe(complete)).toMatchObject({ inputTokens: 9, outputTokens: 4 });
    // Partial lower bounds, unknown coverage and numeric-looking unavailable usage never sum to a total.
    expect(await observe({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "host", coverage: { started: 2, accounted: 1, status: "partial" } }))
      .toMatchObject({ inputTokens: null, outputTokens: null });
    expect(await observe({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 2, accounted: 0, status: "unknown" } }))
      .toMatchObject({ inputTokens: null, outputTokens: null });
    expect(await observe({ inputTokens: 9, outputTokens: 4, costUsd: null, source: "unavailable" }))
      .toMatchObject({ inputTokens: null, outputTokens: null });
    // Confirmed zero calls is a known zero, and mixes with complete host usage.
    expect(await observe({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 0, accounted: 0, status: "none" } }))
      .toMatchObject({ inputTokens: 0, outputTokens: 0 });
    const mixed = await collectBenchmarkObservations(input({
      interaction: {
        request: simulatorRequest,
        evidence: {
          responder: "simulator",
          asks: [
            simulatorAsk(complete) as never,
            simulatorAsk({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 0, accounted: 0, status: "none" } }) as never,
          ],
          droppedAsks: 0,
          counts: { ...counts, answered: 2 },
        },
      },
    }));
    expect(mixed.interactions?.simulator).toMatchObject({ inputTokens: 9, outputTokens: 4 });
  });

});
