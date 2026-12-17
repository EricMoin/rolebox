/** Bounded team runtime evidence and the settlement pending predicate. */

import type { TeamMember, TeamState } from "./types.ts";
import { controlOwnerAlive } from "./runtime-model.ts";

export interface TeamRuntimeObservation {
  id: string;
  status: "active" | "paused" | "deleted";
  turns: number;
  maxTurns: number;
  members: Array<{
    id: string;
    roleId: string;
    sessionId?: string;
    managed: boolean;
    session: boolean;
    delivery: boolean;
    error: boolean;
  }>;
  events: number;
  peerMessages: number;
  pendingWake: number;
  inFlightDeliveries: number;
  tasks: { offered: number; claimed: number; completed: number };
}

function wakeEligible(state: TeamState, member: TeamMember): boolean {
  if (!member.managed || member.status !== "active" || member.error) return false;
  return state.events.some((event) =>
    event.seq > member.cursor && event.wake && event.sender !== member.id
    && (!event.recipient || event.recipient === member.id));
}

/** True when a team has pending managed-member work, a delivery or a live control. */
export function teamPendingWork(state: TeamState): boolean {
  if (state.status !== "active") return false;
  if (state.control && controlOwnerAlive(state.control)) return true;
  return state.members.some((member) => member.managed
    && member.status === "active"
    && (member.delivery !== undefined || wakeEligible(state, member)));
}

export function observeTeamState(state: TeamState): TeamRuntimeObservation {
  const managed = state.members.filter((member) => member.managed);
  return {
    id: state.id,
    status: state.status,
    turns: state.turns,
    maxTurns: state.maxTurns,
    members: state.members.map((member) => ({
      id: member.id,
      roleId: member.roleId,
      ...(member.sessionId !== undefined ? { sessionId: member.sessionId } : {}),
      managed: member.managed,
      session: member.sessionId !== undefined,
      delivery: member.delivery !== undefined,
      error: member.error !== undefined,
    })),
    events: state.events.length,
    peerMessages: state.events.filter((event) => event.type === "message"
      && managed.some((member) => member.id === event.sender)).length,
    pendingWake: managed.filter((member) => wakeEligible(state, member)).length,
    inFlightDeliveries: managed.filter((member) => member.delivery !== undefined).length,
    tasks: {
      offered: state.tasks.filter((task) => task.status === "offered").length,
      claimed: state.tasks.filter((task) => task.status === "claimed").length,
      completed: state.tasks.filter((task) => task.status === "completed").length,
    },
  };
}
