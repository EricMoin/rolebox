/**
 * TeamRuntime facade.
 *
 * The durable team runtime is split by responsibility:
 * - `runtime-model.ts`: shared types, constants, state helpers and live-runtime registry
 * - `runtime-state.ts`: TeamStore connection, lifecycle controls, pending cleanup, failure recording
 * - `runtime-session.ts`: host session activity/status, transcript, create/prompt/abort/forget gateway
 * - `runtime-commands.ts`: team creation, membership, messaging and task commands
 * - `runtime-loop.ts`: timer, event ingestion, reconciliation and delivery pump
 * - `runtime-lifecycle.ts`: removal, deletion, resume and workspace repair
 *
 * Public API and durable behavior are unchanged.
 */

import type { CanonicalEvent } from "../platform/types.ts";
import type { TeamEvent, TeamMember, TeamState } from "./types.ts";
import type { TeamActor, TeamRuntimeOptions, SendTeamEvent } from "./runtime-model.ts";
import { TeamRuntimeState } from "./runtime-state.ts";
import { TeamSessionGateway } from "./runtime-session.ts";
import { TeamCommands } from "./runtime-commands.ts";
import { TeamLoop } from "./runtime-loop.ts";
import { TeamLifecycle } from "./runtime-lifecycle.ts";
import { observeTeamState, teamPendingWork, type TeamRuntimeObservation } from "./runtime-observe.ts";

export { TEAM_MARKER } from "./runtime-model.ts";
export type { TeamRuntimeOptions, SendTeamEvent } from "./runtime-model.ts";

export class TeamRuntime {
  private readonly state: TeamRuntimeState;
  private readonly sessions: TeamSessionGateway;
  private readonly commands: TeamCommands;
  private readonly loop: TeamLoop;
  private readonly lifecycle: TeamLifecycle;

  constructor(options: TeamRuntimeOptions) {
    this.state = new TeamRuntimeState(options);
    this.sessions = new TeamSessionGateway(options);
    this.commands = new TeamCommands(options, this.state, this.sessions);
    this.loop = new TeamLoop(options, this.state, this.sessions, {
      assertRole: (roleId) => this.commands.assertRole(roleId),
      fail: (id, memberId, reason, clearDelivery) => this.fail(id, memberId, reason, clearDelivery),
    });
    this.lifecycle = new TeamLifecycle(options, this.state, this.sessions, this.commands, this.loop);
  }

  isMemberSession(sessionId: string): boolean {
    return this.commands.isMemberSession(sessionId);
  }

  roles(): Array<{ id: string; name: string; description: string }> {
    return this.commands.roles();
  }

  create(actor: TeamActor, name: string, goal: string, maxTurns = 40): TeamState {
    return this.commands.create(actor, name, goal, maxTurns);
  }

  add(actor: TeamActor, id: string, roleId: string): TeamMember {
    return this.commands.add(actor, id, roleId);
  }

  list(actor: TeamActor, includeDeleted = false): TeamState[] {
    return this.commands.list(actor, includeDeleted);
  }

  status(actor: TeamActor, id: string): TeamState {
    return this.commands.status(actor, id);
  }

  send(actor: TeamActor, id: string, input: SendTeamEvent): TeamEvent {
    return this.commands.send(actor, id, input);
  }

  remove(actor: TeamActor, id: string, memberId: string): Promise<void> {
    return this.lifecycle.remove(actor, id, memberId);
  }

  delete(actor: TeamActor, id: string): Promise<void> {
    return this.lifecycle.delete(actor, id);
  }

  resume(actor: TeamActor, id: string): Promise<string[]> {
    return this.lifecycle.resume(actor, id);
  }

  adoptSessions(): Promise<void> {
    return this.lifecycle.adoptSessions();
  }

  start(): void {
    this.loop.start();
  }

  tick(): Promise<void> {
    return this.loop.tick();
  }

  handleEvent(event: CanonicalEvent): Promise<void> {
    return this.loop.handleEvent(event);
  }

  private fail(id: string, memberId: string, reason: string, clearDelivery = false): void {
    this.state.failMember(id, memberId, reason, clearDelivery);
  }

  /** Bounded evidence for every durable team in this workspace. */
  observe(): TeamRuntimeObservation[] {
    return this.state.store.list().map(observeTeamState);
  }

  /** True while any durable team in this workspace still has managed-member work. */
  pendingWork(): boolean {
    return this.state.store.list().some(teamPendingWork);
  }

  dispose(): Promise<void> {
    return this.loop.dispose();
  }
}
