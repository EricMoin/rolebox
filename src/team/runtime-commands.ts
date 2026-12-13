/**
 * User/tool-facing team commands that operate on durable state: role listing,
 * team creation, membership, messaging and task claims.
 */

import { randomUUID } from "node:crypto";
import type { TeamEvent, TeamMember, TeamState } from "./types.ts";
import {
  appendTeamEvent,
  LEASE_MS,
  MAX_EVENTS,
  MAX_MEMBERS,
  memberOf,
  ownerOf,
  requireActiveTeam,
  type SendTeamEvent,
  type TeamActor,
  type TeamRuntimeOptions,
} from "./runtime-model.ts";
import type { TeamRuntimeState } from "./runtime-state.ts";
import type { TeamSessionGateway } from "./runtime-session.ts";

export class TeamCommands {
  constructor(
    private readonly options: TeamRuntimeOptions,
    private readonly state: TeamRuntimeState,
    private readonly sessions: TeamSessionGateway,
  ) {}

  isMemberSession(sessionId: string): boolean {
    return !this.state.isStopped && this.state.store.list().some(state => state.platformId === this.options.platformId &&
      state.status === "active" && state.members.some(m => m.status === "active" && m.sessionId === sessionId));
  }

  roles(): Array<{ id: string; name: string; description: string }> {
    return this.options.roles().map(r => ({ id: r.id, name: r.config.name, description: r.config.description ?? "" }));
  }

  assertRole(id: string): void {
    if (!this.roles().some(r => r.id === id)) throw new Error("Unknown top-level role. Use team_list_roles; private subroles cannot join a team");
  }

  create(actor: TeamActor, name: string, goal: string, maxTurns = 40): TeamState {
    this.assertRole(actor.agent);
    if (!actor.sessionID) throw new Error("Team creation requires a host session identity");
    if (this.state.store.list().some(state => state.platformId === this.options.platformId && state.status !== "deleted" &&
      state.members.some(member => member.managed && member.status === "active" && member.sessionId === actor.sessionID))) {
      throw new Error("Team members collaborate within their existing team; ask its creator to add another specialist");
    }
    if (!name.trim() || !goal.trim() || name.length > 200 || goal.length > 16000) throw new Error("Invalid team name or goal");
    if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 100) throw new Error("max_turns must be between 1 and 100");
    const member: TeamMember = { id: randomUUID(), roleId: actor.agent, sessionId: actor.sessionID, status: "active", cursor: 0, managed: false };
    const agentPreset = this.options.creatorPreset?.(actor.sessionID);
    const state: TeamState = {
      version: 1, id: randomUUID(), name, goal, ownerSessionId: actor.sessionID,
      ownerRoleId: actor.agent, platformId: this.options.platformId, status: "active",
      ...(agentPreset === undefined ? {} : { agentPreset }),
      createdAt: Date.now(), nextSeq: 1, maxTurns, turns: 0, members: [member], events: [], tasks: [],
    };
    appendTeamEvent(state, { type: "team_created", sender: member.id, content: goal, wake: false });
    this.state.store.create(state);
    this.sessions.markStatus(actor.sessionID, "busy");
    return state;
  }

  add(actor: TeamActor, id: string, roleId: string): TeamMember {
    this.assertRole(roleId);
    return this.state.store.update(id, state => {
      this.state.assertPlatform(state);
      requireActiveTeam(state);
      const owner = ownerOf(state, actor);
      // The role-model check runs AFTER authorization and team state: a caller
      // who may not change membership, or whose team is paused/deleted, is
      // told that — not a model problem it had no part in. It still runs
      // inside the durable update and before the count checks and any
      // mutation, so a rejected role never records a member that cannot run a
      // turn.
      const problem = this.options.memberProblem?.(roleId);
      if (problem) throw new Error(problem);
      if (state.events.length >= MAX_EVENTS) throw new Error("Team event limit reached; create a new team for further work");
      if (state.members.some(m => m.roleId === roleId && m.status === "active")) throw new Error("Role is already a team member");
      if (state.members.filter(m => m.status === "active").length >= MAX_MEMBERS) throw new Error("Team member limit reached");
      const member: TeamMember = { id: randomUUID(), roleId, status: "active", cursor: 0, managed: true };
      state.members.push(member);
      // Membership is recorded ONLY: adding a peer must not consume a turn.
      // The first woken event starts it, and that delivery prompt already
      // carries the goal, roster and tasks.
      appendTeamEvent(state, { type: "member_joined", sender: owner.id, content: `${roleId} joined`, wake: false });
      return member;
    });
  }

  list(actor: TeamActor, includeDeleted = false): TeamState[] {
    return this.state.store.list().filter(s => s.platformId === this.options.platformId &&
      (includeDeleted || s.status !== "deleted") &&
      s.members.some(m => m.sessionId === actor.sessionID && m.roleId === actor.agent && m.status === "active"));
  }

  status(actor: TeamActor, id: string): TeamState {
    const state = this.state.store.read(id);
    memberOf(state, actor);
    this.state.assertPlatform(state);
    return state;
  }

  send(actor: TeamActor, id: string, input: SendTeamEvent): TeamEvent {
    if (!input.content.trim() || input.content.length > 16000) throw new Error("Event content must contain 1–16000 characters");
    return this.state.store.update(id, state => {
      this.state.assertPlatform(state);
      requireActiveTeam(state);
      const member = memberOf(state, actor);
      if (state.events.length >= MAX_EVENTS) throw new Error("Team event limit reached; create a new team for further work");
      let recipient: string | undefined;
      if (input.recipient) {
        const target = state.members.find(m => m.status === "active" && (m.id === input.recipient || m.roleId === input.recipient));
        if (!target) throw new Error("Recipient is not an active team member");
        if (target.id === member.id) throw new Error("Event recipient is the sender; omit recipient to wake every other member, or name the peer that should receive this event");
        recipient = target.id;
      }
      let taskId = input.task_id;
      if (input.kind === "task_offer") {
        taskId = taskId ?? randomUUID();
        if (state.tasks.some(t => t.id === taskId)) throw new Error("Task ID already exists");
        state.tasks.push({ id: taskId, description: input.content, status: "offered" });
      } else if (input.kind !== "message") {
        const task = state.tasks.find(t => t.id === taskId);
        if (!task) throw new Error("Unknown task ID");
        if (input.kind === "task_claim") {
          if (task.status === "completed") throw new Error("Task is already completed");
          const previous = state.members.find(m => m.id === task.owner);
          if (task.owner && task.owner !== member.id && ((task.leaseUntil ?? 0) > Date.now() || previous?.delivery)) {
            throw new Error("Task is already claimed by another member");
          }
          task.status = "claimed";
          task.owner = member.id;
          task.leaseUntil = Date.now() + LEASE_MS;
        } else {
          if (task.status === "completed") throw new Error("Task is already completed");
          if (task.status !== "claimed") throw new Error("Task is not claimed");
          if (task.owner !== member.id) throw new Error("Only the current task owner can complete or release it");
          task.status = input.kind === "task_complete" ? "completed" : "offered";
          if (input.kind === "task_complete") task.result = input.content;
          else delete task.owner;
          delete task.leaseUntil;
        }
      }
      return appendTeamEvent(state, { type: input.kind, sender: member.id, content: input.content,
        ...(recipient ? { recipient } : {}), ...(taskId ? { taskId } : {}),
        wake: input.kind === "task_claim" ? false : input.wake ?? true });
    });
  }
}
