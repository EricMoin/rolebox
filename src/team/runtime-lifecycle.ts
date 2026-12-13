/**
 * Team lifecycle operations: member removal, team deletion, explicit resume
 * and best-effort host workspace repair.
 */

import { createSubLogger } from "../logger.ts";
import {
  appendTeamEvent,
  isDeliveryAbandoned,
  memberOf,
  ownerOf,
  type TeamActor,
  type TeamRuntimeOptions,
} from "./runtime-model.ts";
import type { TeamRuntimeState } from "./runtime-state.ts";
import type { TeamSessionGateway } from "./runtime-session.ts";
import type { TeamCommands } from "./runtime-commands.ts";
import type { TeamLoop } from "./runtime-loop.ts";

const log = createSubLogger("team");

export class TeamLifecycle {
  constructor(
    private readonly options: TeamRuntimeOptions,
    private readonly state: TeamRuntimeState,
    private readonly sessions: TeamSessionGateway,
    private readonly commands: TeamCommands,
    private readonly loop: TeamLoop,
  ) {}

  async remove(actor: TeamActor, id: string, memberId: string): Promise<void> {
    const state = this.commands.status(actor, id);
    ownerOf(state, actor);
    if (state.status === "deleted") throw new Error("Team is deleted");
    const member = state.members.find(m => m.id === memberId && m.status === "active");
    if (!member || !member.managed) throw new Error("Only a managed member can be removed; use team_delete for the creator");
    const token = this.state.beginControl(actor, id);
    // The host reports the abort this removal requested as a failed turn. That
    // is the intended outcome here, not a member failure to report on resume.
    this.state.removing.add(memberId);
    try {
      const pending = this.state.store.read(id).members.find(m => m.id === memberId)!;
      if (pending.delivery && pending.sessionId && !await this.sessions.abort(pending.sessionId)) {
        throw new Error("Host did not confirm member cancellation; team remains paused");
      }
      this.state.store.update(id, current => {
        if (current.status === "deleted") return;
        const target = current.members.find(m => m.id === memberId)!;
        target.status = "removed";
        delete target.delivery;
        for (const task of current.tasks) {
          if (task.owner === memberId && task.status === "claimed") {
            task.status = "offered";
            delete task.owner;
            delete task.leaseUntil;
            appendTeamEvent(current, { type: "task_release", sender: memberId, taskId: task.id, content: "Member removed; work is available", wake: true });
          }
        }
        appendTeamEvent(current, { type: "member_left", sender: memberId, content: `${target.roleId} left`, wake: false });
        // Membership cancellation leaves the team paused until an active member resumes it.
      });
      const removed = this.state.store.read(id).members.find(m => m.id === memberId);
      if (pending.delivery && pending.sessionId && !removed?.delivery) {
        this.state.store.releaseSession(
          this.state.sessionKey(pending.sessionId),
          pending.delivery.id,
        );
      }
      await this.sessions.forgetMember(removed);
    } finally {
      this.state.removing.delete(memberId);
      this.state.endControl(id, token);
    }
  }

  async delete(actor: TeamActor, id: string): Promise<void> {
    const state = this.commands.status(actor, id);
    ownerOf(state, actor);
    if (state.status === "deleted") return;
    const token = this.state.beginControl(actor, id);
    try {
      const beforeMembers = this.state.store.read(id).members;
      for (const member of beforeMembers) {
        if (member.managed && member.delivery && member.sessionId && !await this.sessions.abort(member.sessionId)) {
          throw new Error("Host did not confirm cancellation; team remains paused");
        }
      }
      this.state.store.update(id, current => {
        if (current.status === "deleted") return;
        appendTeamEvent(current, { type: "team_deleted", sender: memberOf(current, actor).id, content: "Team closed", wake: false });
        current.status = "deleted";
        for (const member of current.members) delete member.delivery;
      });
      for (const member of beforeMembers) {
        if (member.delivery && member.sessionId) {
          this.state.store.releaseSession(
            this.state.sessionKey(member.sessionId),
            member.delivery.id,
          );
        }
      }
      for (const member of this.state.store.read(id).members.filter(m => m.managed)) await this.sessions.forgetMember(member);
    } finally { this.state.endControl(id, token); }
  }

  async resume(actor: TeamActor, id: string): Promise<string[]> {
    const before = this.commands.status(actor, id);
    if (before.status !== "paused") throw new Error("Only a paused team can resume");
    const token = this.state.beginControl(actor, id, true);
    try {
      for (const member of this.state.store.read(id).members) {
        if (member.status !== "active" || !member.managed || !member.sessionId) continue;
        if (this.options.memberAuthorized && !this.options.memberAuthorized(member)) {
          throw new Error("Member session is no longer the assigned role; restore its assigned role before resuming the team");
        }
        if (!member.error && await this.sessions.observeActivity(member.sessionId) === "running") continue;
        if (!await this.sessions.prepareResume(member.sessionId, member.roleId)) {
          throw new Error("Host could not restore the member session; team remains paused");
        }
        if (this.options.memberAuthorized && !this.options.memberAuthorized(member)) {
          throw new Error("Member session is no longer the assigned role; restore its assigned role before resuming the team");
        }
      }
      // Every managed member is reconciled, not only members holding a
      // delivery: a peer whose turn failed clears its delivery but keeps its
      // cursor, and its host turn may have finished after the pause.
      for (const member of this.state.store.read(id).members) {
        if (member.status !== "active") continue;
        if (!member.managed && !member.delivery) continue;
        await this.loop.reconcile(id, member.id, true);
      }
      // A deliver() whose session creation raced this control could not bind
      // its member; reclaim that reservation before validating deliveries.
      this.state.drainUnboundDeliveryCleanups(id, true);
      const continuing = new Set<string>();
      for (const member of this.state.store.read(id).members) {
        if (member.delivery) {
          if (member.managed && member.sessionId === actor.sessionID) {
            if (!member.delivery.promptId) {
              throw new Error("The caller's delivery is unconfirmed; another team member must reconcile it after this turn ends");
            }
            continuing.add(member.delivery.id);
            continue;
          }
          if (!member.error && member.delivery.promptId && member.sessionId &&
            await this.sessions.observeActivity(member.sessionId) === "running") {
            continuing.add(member.delivery.id);
            continue;
          }
          if (!member.managed && member.sessionId === actor.sessionID) {
            this.state.discardDelivery(id, member);
            continue;
          }
          if (!member.sessionId && isDeliveryAbandoned(member.delivery)) {
            this.state.discardDelivery(id, member);
            continue;
          }
          if (!member.managed || !member.sessionId || !await this.sessions.abort(member.sessionId)) {
            throw new Error("Host has not confirmed the interrupted delivery stopped; team remains paused");
          }
          this.state.discardDelivery(id, member);
          this.sessions.markIdle(member.sessionId);
        }
      }
      const unresolved: string[] = [];
      this.state.store.update(id, state => {
        this.state.assertPlatform(state);
        memberOf(state, actor);
        if (state.status === "deleted") throw new Error("Deleted teams cannot resume");
        if (state.turns >= state.maxTurns && continuing.size === 0) throw new Error("Team turn budget exhausted; create a new team");
        for (const member of state.members) {
          if (member.status === "active" && (member.managed || member.delivery) &&
            this.options.memberAuthorized && !this.options.memberAuthorized(member)) {
            throw new Error("Member session is no longer the assigned role; restore its assigned role before resuming the team");
          }
          if (member.delivery && !continuing.has(member.delivery.id)) throw new Error("A delivery still needs reconciliation; wait for its host turn to end");
          if (member.error) unresolved.push(`${member.roleId}: ${member.error}`);
          delete member.error;
        }
        state.status = "active";
        appendTeamEvent(state, { type: "team_resumed", sender: memberOf(state, actor).id, content: "Resume pending collaboration", wake: false });
      });
      return unresolved;
    } finally { this.state.endControl(id, token); }
  }

  /**
   * Best-effort workspace repair for peers created before the host recorded
   * their workspace (or by a host that never did).
   *
   * A DSH peer is created through the host agent factory, which does not run
   * the gateway accounting that lists a session under its Workspace, so a
   * team's peers can stay outside every workspace group. Only managed peers
   * with a bound session are repaired: the creator is a user session and is
   * never re-attached, and a removed member keeps the placement it had. A host
   * reject is logged and the sweep continues; team state is never mutated.
   */
  async adoptSessions(): Promise<void> {
    if (!this.sessions.canAttachWorkspace) return;
    for (const state of this.state.store.list()) {
      if (state.platformId !== this.options.platformId) continue;
      for (const member of state.members) {
        if (member.status !== "active" || !member.managed || !member.sessionId) continue;
        try { await this.sessions.attachWorkspace(member.sessionId); }
        catch (error) {
          log.warn("Team peer workspace attach failed", { member: member.id, sessionId: member.sessionId,
            error: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
}
