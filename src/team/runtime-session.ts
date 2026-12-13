/**
 * Host-session boundary for the team runtime. Owns cached session statuses and
 * every ISessionClient interaction (activity/status polling, transcripts,
 * abort, create, prompt, forget and workspace attachment).
 */

import { createSubLogger } from "../logger.ts";
import { withTimeout } from "../dispatch/core/with-timeout.ts";
import type { ISessionClient, SessionActivity } from "../platform/ports/session-client.ts";
import type { Message, SessionInfo } from "../platform/types.ts";
import { failureText, type TeamRuntimeOptions } from "./runtime-model.ts";
import type { TeamMember } from "./types.ts";

const log = createSubLogger("team");

export class TeamSessionGateway {
  private readonly statuses = new Map<string, string>();

  constructor(private readonly options: TeamRuntimeOptions) {}

  markStatus(sessionId: string, status: string): void {
    this.statuses.set(sessionId, status);
  }

  markIdle(sessionId: string): void {
    this.statuses.set(sessionId, "idle");
  }

  async observeActivity(sessionId: string): Promise<SessionActivity | undefined> {
    return await this.options.session.observeActivity?.(sessionId, this.options.directory);
  }

  /** Mirrors the runtime's idle rule across host activity, polling and cached events. */
  async isIdle(sessionId: string): Promise<boolean> {
    if (this.options.session.observeActivity) {
      return await this.options.session.observeActivity(sessionId, this.options.directory) === "idle";
    }
    if (this.options.canPollStatus) {
      const status = await this.options.session.status(sessionId, this.options.directory);
      if (status) { this.statuses.set(sessionId, status.type); return status.type === "idle"; }
      return false;
    }
    return this.statuses.get(sessionId) === "idle";
  }

  messages(sessionId: string): Promise<Message[]> {
    return this.options.session.messages(sessionId, { directory: this.options.directory });
  }

  abort(sessionId: string): Promise<boolean> {
    return this.options.session.abort(sessionId);
  }

  /** Restore a member's existing session before resume; omitted host support is a no-op success. */
  async prepareResume(sessionId: string, roleId: string): Promise<boolean> {
    if (!this.options.session.prepareResume) return true;
    return await this.options.session.prepareResume(sessionId, { agent: roleId });
  }

  async createSession(roleId: string, agentPreset: string | undefined): Promise<SessionInfo | null> {
    return withTimeout(this.options.session.create({
      directory: this.options.directory,
      agent: roleId,
      ...(agentPreset === undefined ? {} : { agentPreset }),
    }), 30_000, "team session creation");
  }

  promptSession(
    sessionId: string,
    request: Parameters<ISessionClient["prompt"]>[1],
  ): Promise<{ id: string } | null> {
    return withTimeout(this.options.session.prompt(sessionId, request), 30_000, "team event delivery");
  }

  get canAttachWorkspace(): boolean {
    return this.options.session.attachWorkspace !== undefined;
  }

  async attachWorkspace(sessionId: string): Promise<void> {
    await this.options.session.attachWorkspace?.(sessionId);
  }

  /** Release a managed member's durable host session identity after it left the team. */
  async forgetMember(member: Pick<TeamMember, "managed" | "sessionId"> | undefined): Promise<void> {
    if (!member?.managed || !member.sessionId || !this.options.session.forget) return;
    try { await this.options.session.forget(member.sessionId); }
    catch (error) { log.warn("Team could not release a removed member session", { error: failureText(error) }); }
  }

  /** Stop and release a just-created session that never became a member's durable identity. */
  async discardUnownedSession(sessionId: string): Promise<void> {
    try {
      const aborted = await this.options.session.abort(sessionId);
      if (!aborted) log.warn("Team could not abort an unbound member session", { sessionId });
    } catch (error) {
      log.warn("Team could not abort an unbound member session", { sessionId, error: failureText(error) });
    }
    await this.forgetMember({ managed: true, sessionId });
  }
}
