import { describe, expect, it } from "vitest";
import { observeTeamState, teamPendingWork } from "../../src/team/runtime-observe.ts";
import type { TeamEvent, TeamMember, TeamState } from "../../src/team/types.ts";

const now = 1_000;
const delivery = (): NonNullable<TeamMember["delivery"]> => ({
  id: "delivery-1",
  throughSeq: 1,
  startedAt: now,
  ownerPid: process.pid,
  ownerId: "runtime",
  baselineMessageIds: [],
});

function member(overrides: Partial<TeamMember> & { id: string }): TeamMember {
  return {
    roleId: "reviewer",
    status: "active",
    managed: true,
    cursor: 0,
    ...overrides,
  };
}

function event(overrides: Partial<TeamEvent> & { seq: number; sender: string }): TeamEvent {
  return {
    id: `e${overrides.seq}`,
    type: "message",
    content: "private content",
    at: now,
    wake: true,
    ...overrides,
  };
}

function team(overrides: Partial<TeamState> = {}): TeamState {
  return {
    version: 1,
    id: "team-a",
    name: "Team A",
    goal: "private goal",
    ownerSessionId: "owner-session",
    ownerRoleId: "coordinator",
    platformId: "dsh",
    status: "active",
    createdAt: now,
    nextSeq: 10,
    maxTurns: 20,
    turns: 3,
    members: [
      member({ id: "creator", roleId: "coordinator", managed: false, sessionId: "owner-session" }),
      member({ id: "peer", sessionId: "peer-session" }),
    ],
    events: [],
    tasks: [],
    ...overrides,
  };
}

describe("team settlement pending predicate", () => {
  it("treats a managed member delivery as pending work", () => {
    expect(teamPendingWork(team({
      members: [member({ id: "peer", delivery: delivery() })],
    }))).toBe(true);
  });

  it("treats a wake-eligible event past the member cursor as pending", () => {
    expect(teamPendingWork(team({
      members: [member({ id: "peer", cursor: 1 })],
      events: [event({ seq: 2, sender: "creator" })],
    }))).toBe(true);
    // Already consumed, self-sent, non-wake and other-recipient events do not count.
    for (const [label, state] of [
      ["consumed", team({ members: [member({ id: "peer", cursor: 3 })], events: [event({ seq: 2, sender: "creator" })] })],
      ["self", team({ events: [event({ seq: 2, sender: "peer" })] })],
      ["non-wake", team({ events: [event({ seq: 2, sender: "creator", wake: false })] })],
      ["other recipient", team({ events: [event({ seq: 2, sender: "creator", recipient: "someone-else" })] })],
    ] as const) {
      expect(teamPendingWork(state), label).toBe(false);
    }
    expect(teamPendingWork(team({
      events: [event({ seq: 2, sender: "creator", recipient: "peer" })],
    }))).toBe(true);
  });

  it("excludes the unmanaged creator from pending work", () => {
    expect(teamPendingWork(team({
      events: [event({ seq: 2, sender: "peer" })],
      members: [
        member({ id: "creator", roleId: "coordinator", managed: false, sessionId: "owner-session" }),
        member({ id: "peer", cursor: 2 }),
      ],
    }))).toBe(false);
    expect(teamPendingWork(team({
      members: [member({ id: "creator", roleId: "coordinator", managed: false, delivery: delivery() })],
    }))).toBe(false);
  });

  it("treats paused and deleted teams as terminal", () => {
    for (const status of ["paused", "deleted"] as const) {
      expect(teamPendingWork(team({
        status,
        members: [member({ id: "peer", delivery: delivery() })],
        events: [event({ seq: 2, sender: "creator" })],
      }))).toBe(false);
    }
  });

  it("treats a live control operation as pending and a dead owner as terminal", () => {
    expect(teamPendingWork(team({
      control: { id: "c1", ownerPid: process.ppid, ownerId: "other-runtime" },
    }))).toBe(true);
    expect(teamPendingWork(team({
      control: { id: "c2", ownerPid: 2_147_483_647, ownerId: "dead-runtime" },
    }))).toBe(false);
  });

  it("ignores a managed member that is removed, errored or inactive", () => {
    for (const memberState of [
      member({ id: "peer", status: "removed" }),
      member({ id: "peer", error: "failed" }),
      member({ id: "peer", managed: false }),
    ]) {
      const state = team({ members: [memberState], events: [event({ seq: 2, sender: "creator" })] });
      expect(teamPendingWork(state)).toBe(false);
    }
  });
});

describe("bounded team observation", () => {
  it("reports counters, peer messages, deliveries and task states without content", () => {
    const state = team({
      turns: 4,
      maxTurns: 10,
      members: [
        member({ id: "creator", roleId: "coordinator", managed: false, sessionId: "owner-session" }),
        member({ id: "peer", sessionId: "peer-session", delivery: delivery(), error: "boom" }),
        member({ id: "idle", sessionId: "idle-session" }),
      ],
      events: [
        event({ seq: 1, sender: "peer", type: "message" }),
        event({ seq: 2, sender: "creator", type: "message" }),
        event({ seq: 3, sender: "peer", type: "delivery" }),
      ],
      tasks: [
        { id: "t1", description: "secret", status: "offered" },
        { id: "t2", description: "secret", status: "claimed" },
        { id: "t3", description: "secret", status: "completed" },
      ],
    });
    const observed = observeTeamState(state);
    expect(observed).toEqual({
      id: "team-a",
      status: "active",
      turns: 4,
      maxTurns: 10,
      members: [
        { id: "creator", roleId: "coordinator", sessionId: "owner-session", managed: false, session: true, delivery: false, error: false },
        { id: "peer", roleId: "reviewer", sessionId: "peer-session", managed: true, session: true, delivery: true, error: true },
        { id: "idle", roleId: "reviewer", sessionId: "idle-session", managed: true, session: true, delivery: false, error: false },
      ],
      events: 3,
      peerMessages: 1,
      pendingWake: 1,
      inFlightDeliveries: 1,
      tasks: { offered: 1, claimed: 1, completed: 1 },
    });
    expect(JSON.stringify(observed)).not.toContain("private");
    expect(JSON.stringify(observed)).not.toContain("secret");
  });

  it("counts wake-eligible managed members and reports terminal phases", () => {
    const observed = observeTeamState(team({
      status: "paused",
      members: [member({ id: "peer", cursor: 1 }), member({ id: "idle", cursor: 5 })],
      events: [event({ seq: 2, sender: "creator" }), event({ seq: 3, sender: "idle" })],
    }));
    expect(observed.status).toBe("paused");
    expect(observed.pendingWake).toBe(1);
    // "idle" is a managed member whose own event is excluded from peerMessages
    // only when it is self-sent; the creator's message is unmanaged.
    expect(observed.peerMessages).toBe(1);
  });

  it("reports no session while a member is pending its session bind", () => {
    const observed = observeTeamState(team({ members: [member({ id: "peer" })] }));
    expect(observed.members[0]).toMatchObject({ session: false, delivery: false, error: false });
    // A member without a bound session must not fabricate an empty sessionId.
    expect("sessionId" in observed.members[0]!).toBe(false);
  });

  it("propagates bound member session ids without changing unbound members", () => {
    const observed = observeTeamState(team({
      members: [
        member({ id: "creator", roleId: "coordinator", managed: false, sessionId: "owner-session" }),
        member({ id: "bound", sessionId: "peer-session" }),
        member({ id: "unbound" }),
      ],
    }));
    expect(observed.members.map(member => member.sessionId)).toEqual(["owner-session", "peer-session", undefined]);
    expect(observed.members[0]).toMatchObject({ id: "creator", roleId: "coordinator", sessionId: "owner-session", session: true });
    expect(observed.members[1]).toMatchObject({ id: "bound", roleId: "reviewer", sessionId: "peer-session", session: true });
    expect("sessionId" in observed.members[2]!).toBe(false);
    expect(JSON.stringify(observed)).not.toContain("private");
  });
});
