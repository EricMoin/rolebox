/**
 * Durable team-state coordination: owns the TeamStore connection, lifecycle
 * controls, unbound-delivery cleanup queue, intentional-removal tracking and
 * the runtime's stopped flag.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createSubLogger } from "../logger.ts";
import { TeamStore } from "./store.ts";
import type { TeamMember, TeamState } from "./types.ts";
import {
  appendTeamEvent,
  controlOwnerAlive,
  failureText,
  memberOf,
  ownerOf,
  registerTeamRuntime,
  unregisterTeamRuntime,
  type TeamActor,
  type TeamRuntimeOptions,
} from "./runtime-model.ts";

const log = createSubLogger("team");

interface PendingUnboundDelivery {
  id: string;
  memberId: string;
  deliveryId: string;
}

export class TeamRuntimeState {
  readonly store: TeamStore;
  readonly ownerId = randomUUID();
  /** Members whose intentional removal is aborting a turn right now. */
  readonly removing = new Set<string>();
  private readonly pendingUnboundDeliveries = new Map<string, PendingUnboundDelivery>();
  private stopped = false;

  constructor(private readonly options: Pick<TeamRuntimeOptions, "directory" | "platformId">) {
    this.store = new TeamStore(join(options.directory, ".rolebox", "team"));
    registerTeamRuntime(this.ownerId);
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  stop(): void {
    this.stopped = true;
  }

  assertPlatform(state: TeamState): void {
    if (state.platformId !== this.options.platformId) throw new Error("Team belongs to another host platform");
  }

  sessionKey(sessionId: string): string {
    return JSON.stringify([this.options.platformId, sessionId]);
  }

  /** True while a lifecycle control held by a live runtime is in progress. */
  controlActive(state: TeamState): boolean {
    const control = state.control;
    if (!control) return false;
    return controlOwnerAlive(control);
  }

  beginControl(actor: TeamActor, id: string, resume = false): string {
    return this.store.update(id, state => {
      this.assertPlatform(state);
      if (resume) memberOf(state, actor);
      else ownerOf(state, actor);
      if (state.status === "deleted") throw new Error("Team is deleted");
      if (resume && state.status !== "paused") throw new Error("Only a paused team can resume");
      if (this.controlActive(state)) {
        throw new Error("A team lifecycle operation is still in progress");
      }
      state.status = "paused";
      state.control = { id: randomUUID(), ownerPid: process.pid, ownerId: this.ownerId };
      return state.control.id;
    });
  }

  endControl(id: string, token: string): void {
    this.store.update(id, state => { if (state.control?.id === token) delete state.control; });
    this.drainUnboundDeliveryCleanups(id);
  }

  private tryCleanupUnboundDelivery(key: string, allowControl: boolean): void {
    const pending = this.pendingUnboundDeliveries.get(key);
    if (!pending) return;
    try {
      const applied = this.store.update(pending.id, state => {
        if (!allowControl && this.controlActive(state)) return false;
        if (state.status === "deleted") {
          // Team deletion already dropped every delivery; still refund the
          // reservation whose session never became bound.
          if (state.turns > 0) state.turns--;
          return true;
        }
        const target = state.members.find(m => m.id === pending.memberId);
        if (target && target.delivery?.id === pending.deliveryId && !target.sessionId) {
          delete target.delivery;
          if (state.turns > 0) state.turns--;
        }
        return true;
      });
      if (applied) this.pendingUnboundDeliveries.delete(key);
    } catch (error) {
      log.warn("Team could not clean an unbound member delivery", {
        teamId: pending.id,
        error: failureText(error),
      });
    }
  }

  drainUnboundDeliveryCleanups(teamId: string, allowControl = false): void {
    for (const [key, pending] of [...this.pendingUnboundDeliveries]) {
      if (pending.id === teamId) this.tryCleanupUnboundDelivery(key, allowControl);
    }
  }

  queueUnboundDeliveryCleanup(id: string, memberId: string, deliveryId: string): void {
    const key = `${id}:${deliveryId}`;
    this.pendingUnboundDeliveries.set(key, { id, memberId, deliveryId });
    this.tryCleanupUnboundDelivery(key, false);
  }

  discardDelivery(id: string, member: TeamMember): void {
    const delivery = member.delivery;
    if (!delivery) return;
    const discarded = this.store.update(id, state => {
      const current = state.members.find(m => m.id === member.id)!;
      if (current.delivery?.id !== delivery.id) return false;
      delete current.delivery;
      if (state.turns > 0) state.turns--;
      return true;
    });
    if (discarded && member.sessionId) this.store.releaseSession(this.sessionKey(member.sessionId), delivery.id);
  }

  failMember(id: string, memberId: string, reason: string, clearDelivery = false): void {
    // A member being removed on purpose is not a member that failed.
    if (this.removing.has(memberId)) return;
    const released = this.store.update(id, state => {
      // Lifecycle control owns a paused-team snapshot until it finishes; an
      // event must not mutate members/deliveries/turns underneath it.
      if (this.controlActive(state)) return;
      const member = state.members.find(m => m.id === memberId)!;
      if (state.status === "deleted" || member.status !== "active") return;
      if (member.error === reason && !(clearDelivery && member.delivery)) return;
      member.error = reason;
      const delivery = clearDelivery || !member.sessionId ? member.delivery : undefined;
      if (delivery) {
        delete member.delivery;
        if (state.turns > 0) state.turns--;
      }
      state.status = "paused";
      appendTeamEvent(state, { type: "member_failed", sender: member.id, content: reason, wake: false });
      return delivery && member.sessionId ? { sessionId: member.sessionId, deliveryId: delivery.id } : undefined;
    });
    if (released) this.store.releaseSession(this.sessionKey(released.sessionId), released.deliveryId);
  }

  close(): void {
    unregisterTeamRuntime(this.ownerId);
    this.pendingUnboundDeliveries.clear();
    this.store.close();
  }
}
