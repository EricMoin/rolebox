/**
 * Shared team runtime model: public option/event shapes, durable state
 * helpers, and the process-local runtime registry used to distinguish live
 * owners from abandoned reservations.
 */

import { randomUUID } from "node:crypto";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { CanonicalToolContext, Message } from "../platform/types.ts";
import type { ResolvedRole } from "../types.ts";
import { isToolFinishReason } from "../dispatch/completion/completion-detector.ts";
import type { TeamControl, TeamEvent, TeamMember, TeamState } from "./types.ts";

export const TEAM_MARKER = "[rolebox-team ";
export const MAX_EVENTS = 5000;
export const MAX_MEMBERS = 8;
export const LEASE_MS = 30 * 60_000;

export type TeamActor = Pick<CanonicalToolContext, "sessionID" | "agent">;

export interface TeamRuntimeOptions {
  directory: string;
  platformId: string;
  session: ISessionClient;
  roles: () => ResolvedRole[];
  canPollStatus: boolean;
  /** Capture the creator's current host preset before any peers are scheduled. */
  creatorPreset?: (sessionId: string) => string | undefined;
  /**
   * Reject a role that cannot run a peer turn, returning the reason. Called by
   * {@link TeamRuntime.add} inside the durable update — after the platform,
   * team-state and creator checks, before the member-count checks and any
   * mutation — so an unauthorized or deleted-team call still reports its own
   * error, while a role with no usable provider/model never becomes a dead
   * member.
   */
  memberProblem?: (roleId: string) => string | undefined;
  /**
   * Decide whether a member's host session still carries its assigned role.
   * A session switched to another role no longer represents the member, so the
   * reconciler pauses the team instead of recording that session's turns as
   * team turns. Omitted means the host has no role binding to verify.
   */
  memberAuthorized?: (member: TeamMember) => boolean;
}

export interface SendTeamEvent {
  kind: "message" | "task_offer" | "task_claim" | "task_complete" | "task_release";
  content: string;
  task_id?: string;
  recipient?: string;
  /** Wake peers for this event; task claims never wake. Defaults to true. */
  wake?: boolean;
}

const activeRuntimes = new Set<string>();

/** Register a live runtime so in-process deliveries are not treated as abandoned. */
export function registerTeamRuntime(ownerId: string): void {
  activeRuntimes.add(ownerId);
}

/** Forget a disposed runtime; its in-process reservations become reclaimable. */
export function unregisterTeamRuntime(ownerId: string): void {
  activeRuntimes.delete(ownerId);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** True when a control owner is a live process, and this process when local. */
export function controlOwnerAlive(control: TeamControl): boolean {
  return alive(control.ownerPid) && (control.ownerPid !== process.pid || activeRuntimes.has(control.ownerId));
}

export function appendTeamEvent(state: TeamState, event: Omit<TeamEvent, "seq" | "id" | "at">): TeamEvent {
  const record = { ...event, seq: state.nextSeq++, id: randomUUID(), at: Date.now() };
  state.events.push(record);
  return record;
}

export function memberOf(state: TeamState, actor: TeamActor): TeamMember {
  const member = state.members.find(m => m.status === "active" && m.sessionId === actor.sessionID && m.roleId === actor.agent);
  if (!member) throw new Error("This session and role are not an active member of this team");
  return member;
}

export function ownerOf(state: TeamState, actor: TeamActor): TeamMember {
  const member = memberOf(state, actor);
  if (actor.sessionID !== state.ownerSessionId || actor.agent !== state.ownerRoleId) throw new Error("Only the team creator can change membership or lifecycle");
  return member;
}

export function requireActiveTeam(state: TeamState): void {
  if (state.status !== "active") throw new Error(`Team is ${state.status}`);
}

export function isDeliveryAbandoned(delivery: NonNullable<TeamMember["delivery"]>): boolean {
  return !alive(delivery.ownerPid) || (delivery.ownerPid === process.pid && !activeRuntimes.has(delivery.ownerId));
}

export function teamSessionKey(platformId: string, sessionId: string): string {
  return JSON.stringify([platformId, sessionId]);
}

/**
 * Render a host failure reason for the durable event stream.
 *
 * A dsh `turn/end` carries a structured `{ message, code }` error; other hosts
 * report a plain string. Both are preserved verbatim so an operator can act on
 * the real cause instead of a generic "turn failed".
 */
export function failureText(error: unknown): string {
  if (typeof error === "string") return error.trim() || "Member turn failed";
  if (error !== null && typeof error === "object") {
    const record = error as { message?: unknown; code?: unknown };
    const message = typeof record.message === "string" ? record.message.trim() : "";
    const code = typeof record.code === "string" ? record.code.trim() : "";
    if (message && code) return `${message} (${code})`;
    if (message) return message;
    if (code) return code;
  }
  return "Member turn failed";
}

export function finalMessage(messages: Message[]): Message | undefined {
  let last = messages.at(-1);
  if (last?.info.role === "idle") {
    const outcome = last.info.finish;
    if (!["succeeded", "failed", "interrupted"].includes(outcome ?? "")) return undefined;
    let assistant: Message | undefined;
    for (let index = messages.length - 2; index >= 0; index--) {
      const candidate = messages[index];
      if (candidate.info.role === "user" || candidate.info.role === "idle") break;
      if (candidate.info.role === "assistant") { assistant = candidate; break; }
    }
    // The host's own error survives: an operator needs the real reason, and a
    // generic string would discard the only diagnosis the host produced.
    const error = outcome === "succeeded" ? undefined
      : last.info.error ?? "Host turn failed or was interrupted";
    return { info: { ...last.info, role: "assistant", finish: outcome === "succeeded" ? "stop" : "error",
      ...(error === undefined ? {} : { error }) }, parts: assistant?.parts ?? [] };
  }
  if (!last || last.info.role !== "assistant") return undefined;
  if (last.parts.some(p => p.type === "tool" && "state" in p &&
    ["running", "pending"].includes((p.state as { status?: string })?.status ?? ""))) return undefined;
  // A tool-related finish means the peer's agentic turn is not final, whatever
  // spelling the host uses for it: ask the dispatch completion detector's one
  // /tool/i rule rather than hard-coding names here.
  if (isToolFinishReason(last.info.finish)) return undefined;
  return last.info.time.completed || last.info.finish || last.info.error ? last : undefined;
}
