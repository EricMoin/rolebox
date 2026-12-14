import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createSubLogger } from "../../../../logger.ts";
import type { ISessionClient, SessionActivity } from "../../../ports/session-client.ts";
import type { Message, SessionInfo, SessionStatus } from "../../../types.ts";
import { DshSessionAdapter } from "./session.ts";
export type {
  DshPeerComposition,
  DshTeamAgent,
  DshTeamAgentHandle,
  DshTeamAgentOptions,
  DshTeamAgents,
  DshTeamSessionAdapterOptions,
} from "./team-session-types.ts";
import type {
  AgentSetup,
  DshPeerComposition,
  DshTeamAgent,
  DshTeamAgentHandle,
  DshTeamAgentOptions,
  DshTeamSessionAdapterOptions,
  TeamPrompt,
  TeamSessionDescriptor,
} from "./team-session-types.ts";
import { sessionEvents } from "./session-events.ts";
import type { DshSessionEventLike, DshSessionLike } from "./session.ts";
import { DshTeamSessionLease } from "./team-session-lease.ts";
import { sessionWorkingDirectory } from "./session-directory.ts";
import {
  materializeTeamPeer,
  mapTeamSessionMessages,
  observeTeamEventsActivity,
  removePendingTeamDeliveries,
  requireAgentOptions,
  sameAgentOptions,
  teamSessionMarker,
} from "./team-session-support.ts";
import {
  readTeamDescriptor,
  removeTeamDescriptor,
  teamDescriptorPath,
  writeTeamDescriptor,
} from "./team-session-descriptor.ts";

/** Independent, persistent DSH peers; the ordinary SessionStore cannot drive them. */
export class DshTeamSessionAdapter extends DshSessionAdapter {
  private readonly directory: string;
  private readonly leases: DshTeamSessionLease;
  private readonly handles = new Map<string, DshTeamAgentHandle>();
  private readonly loading = new Map<string, Promise<DshTeamAgent>>();
  private readonly forgetting = new Map<string, Promise<void>>();
  private readonly durableMarkers = new Map<string, string>();
  private readonly readFlushMarkers = new Map<string, string>();
  private readonly requestOptions = new Map<string, {
    agent: DshTeamAgent;
    options?: DshTeamAgentOptions;
    dispose?: () => void;
  }>();
  private readonly creating = new Set<Promise<SessionInfo | null>>();
  /**
   * Team channel. Deliberately not named `_log`: the base adapter already owns
   * a private `_log`, and a subclass cannot redeclare a base class private
   * field.
   */
  private readonly _teamLog = createSubLogger("dsh-team-session");
  private stopped = false;

  constructor(private readonly options: DshTeamSessionAdapterOptions) {
    super(options.sessions);
    this.directory = resolve(options.directory);
    this.leases = new DshTeamSessionLease(this.directory);
  }

  /** True when the session's effective directory resolves to this adapter's workspace. */
  private matchesWorkspace(session: DshSessionLike): boolean {
    const directory = sessionWorkingDirectory(session);
    // A session with no working directory must not be treated as process.cwd().
    if (directory === undefined) return false;
    const resolved = resolve(directory);
    if (resolved === this.directory) return true;
    // Hosts may record a session cwd through a symlink (macOS temp dirs,
    // symlinked project roots) while this adapter owns the realpath'd
    // workspace. Compare the real paths so a creator session is not mistaken
    // for a foreign session and its team delivery silently dropped.
    try { return realpathSync(resolved) === this.directory; }
    catch { return false; }
  }

  /** Dispose the per-agent request hook and drop the override record. */
  private releaseRequestOptions(id: string): void {
    const entry = this.requestOptions.get(id);
    if (!entry) return;
    this.requestOptions.delete(id);
    try {
      entry.dispose?.();
    } catch (error) {
      this._teamLog.debug("Team session request hook disposer failed", {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private descriptorPath(id: string): string | undefined {
    return teamDescriptorPath(this.directory, id);
  }

  private descriptor(id: string): TeamSessionDescriptor | undefined {
    return readTeamDescriptor(this.directory, id);
  }

  private saveDescriptor(descriptor: TeamSessionDescriptor): void {
    writeTeamDescriptor(this.directory, descriptor);
  }

  private sessionMarker(session: DshSessionLike): string {
    return teamSessionMarker(session);
  }

  private async flush(session: DshSessionLike): Promise<void> {
    if (!this.options.sessions.flush || !await this.options.sessions.flush(session)) {
      throw new Error("DSH did not confirm durable team session storage");
    }
    const marker = this.sessionMarker(session);
    this.durableMarkers.set(session.id, marker);
    this.readFlushMarkers.set(session.id, marker);
  }

  /**
   * Read path: flush only when the in-memory transcript changed since the last
   * durable flush, and never fail the read when durability cannot be
   * confirmed. Write/boundary paths keep the strict {@link flush} failure.
   */
  private async flushForRead(session: DshSessionLike): Promise<void> {
    if (!this.options.sessions.flush) return;
    const marker = this.sessionMarker(session);
    if (this.durableMarkers.get(session.id) === marker) return;
    if (this.readFlushMarkers.get(session.id) === marker) return;
    this.readFlushMarkers.set(session.id, marker);
    try {
      await this.flush(session);
    } catch (error) {
      this._teamLog.debug("Team session read degraded to in-memory transcript", {
        sessionId: session.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private setup(
    descriptor: TeamSessionDescriptor,
    resume: boolean,
    composition?: DshPeerComposition,
    onBound?: (rollback: () => void) => void,
  ): AgentSetup {
    return async (context, agent) => {
      if (this.stopped) throw new Error("DSH team adapter is disposed");
      if (agent.id !== descriptor.sessionId || !this.matchesWorkspace(agent.session)) {
        throw new Error("DSH team session identity or workspace changed");
      }
      const binding = this.options.bindRole(descriptor.sessionId, descriptor.roleId);
      onBound?.(typeof binding === "function"
        ? binding
        : () => this.options.unbindRole?.(descriptor.sessionId));
      // A replay is authorized by TeamRuntime's new delivery, not by an old inbox.
      if (resume) removePendingTeamDeliveries(agent);
      // Compose the peer's own capability set before publication, exactly as the
      // host's gateway does for a new conversation. A rejection rolls the
      // unpublished agent back and fails the spawn instead of degrading silently.
      await composition?.mount(context);
    };
  }

  override async create(input: Parameters<ISessionClient["create"]>[0]): Promise<SessionInfo | null> {
    const creation = this.createPeer(input);
    this.creating.add(creation);
    try { return await creation; } finally { this.creating.delete(creation); }
  }

  private async createPeer(input: Parameters<ISessionClient["create"]>[0]): Promise<SessionInfo | null> {
    if (this.stopped || resolve(input.directory) !== this.directory || !input.agent) return null;
    const role = this.options.resolveRole(input.agent);
    // A role without a usable provider/model would produce a dead peer session;
    // refuse it here so the runtime reports the role instead of a silent no-op.
    if (!role?.agentOptions?.provider || !role.agentOptions.model) return null;
    const id = `rolebox-team-${randomUUID()}`;
    if (!this.leases.acquire(id)) return null;
    let roleRollback: (() => void) | undefined;
    try {
      // Resolve the host composition BEFORE the descriptor is written: a peer
      // that silently loses its capability set must fail creation instead.
      const composition = await this.options.composePeer?.(input.agentPreset, "create");
      if (input.agentPreset !== undefined && composition?.presetId !== input.agentPreset) {
        throw new Error(`DSH cannot apply the team's inherited agent preset ${input.agentPreset}`);
      }
      const descriptor: TeamSessionDescriptor = { version: 1, sessionId: id, roleId: input.agent,
        directory: this.directory, createdAt: Date.now(), agentOptions: role.agentOptions,
        ...(composition ? { agentPreset: composition.presetId } : {}) };
      this.saveDescriptor(descriptor);
      const handle = await materializeTeamPeer(signal => this.options.agents.create({ sessionId: id,
        meta: { cwd: this.directory, ...(composition ? { agentPreset: composition.presetId } : {}) },
        agentOptions: descriptor.agentOptions,
        setup: this.setup(descriptor, false, composition, rollback => { roleRollback = rollback; }),
        signal }));
      this.handles.set(id, handle);
      if (this.stopped) { await handle.dispose(); this.handles.delete(id); throw new Error("DSH team adapter is disposed"); }
      await this.flush(handle.agent.session);
      // The peer exists and is durable; grouping it is best effort, so a
      // Workspace failure must not undo or fail the creation.
      await this.attachWorkspace(id);
      return this.info(descriptor, sessionEvents(handle.agent.session));
    } catch (error) {
      const handle = this.handles.get(id);
      this.handles.delete(id);
      if (handle) {
        try { await handle.dispose(); }
        catch (disposeError) {
          this._teamLog.debug("Team session rollback disposal failed", {
            sessionId: id,
            error: disposeError instanceof Error ? disposeError.message : String(disposeError),
          });
        }
      }
      this.durableMarkers.delete(id);
      this.readFlushMarkers.delete(id);
      this.leases.release(id);
      try { roleRollback?.(); }
      catch (rollbackError) {
        this._teamLog.debug("Team session role rollback failed", {
          sessionId: id,
          error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
      }
      const path = this.descriptorPath(id);
      if (path) {
        try { removeTeamDescriptor(path); }
        catch (removeError) {
          this._teamLog.debug("Team session descriptor rollback failed", {
            sessionId: id,
            error: removeError instanceof Error ? removeError.message : String(removeError),
          });
        }
      }
      throw error;
    }
  }

  private async live(id: string, expectedRole?: string): Promise<DshTeamAgent | undefined> {
    if (this.stopped) return undefined;
    if (this.forgetting.has(id)) throw new Error("DSH team session is being removed");
    const pending = this.loading.get(id);
    if (pending) {
      await pending;
      return this.live(id, expectedRole);
    }
    const descriptor = this.descriptor(id);
    if (!descriptor) return this.options.agents.get(id);
    if (expectedRole && descriptor.roleId !== expectedRole) throw new Error("DSH team member role changed");
    // The role is resolved FRESH on every load so a repaired role.yaml (or a
    // newly registered provider route) reaches an existing member on its next
    // resume instead of being pinned to the options recorded at creation.
    const role = this.options.resolveRole(descriptor.roleId);
    if (!role) throw new Error("DSH team role is no longer available");
    const agentOptions = requireAgentOptions(descriptor.roleId, role);
    const resident = this.options.agents.get(id);
    if (this.options.roleOf) {
      const selected = this.options.roleOf(id);
      if (selected !== descriptor.roleId && (resident || selected !== undefined)) {
        throw new Error("DSH team member's active role changed; restore its assigned role before resuming the team");
      }
    }
    if (!this.leases.acquire(id)) throw new Error("DSH team session is owned by another running host");
    const changed = !sameAgentOptions(descriptor.agentOptions, agentOptions);
    if (resident) {
      try {
        if (!changed) return resident;
        if (resident.status !== "idle") throw new Error("DSH team member must be idle before changing its model");
        if (!this.handles.has(id)) throw new Error("DSH team session handle is not owned by this adapter");
        if (typeof resident.model?.select === "function") {
          resident.model.select({
            provider: agentOptions.provider!,
            model: agentOptions.model!,
            ...(agentOptions.reasoningEffort === undefined ? {} : { reasoningEffort: agentOptions.reasoningEffort }),
          });
        }
        let current = this.requestOptions.get(id);
        if (!current || current.agent !== resident) {
          if (!resident.ctx?.on && typeof resident.model?.select !== "function") {
            throw new Error("DSH host cannot update a resident member's model");
          }
          // A host that swapped the resident agent must not accumulate listeners
          // on the previous one.
          this.releaseRequestOptions(id);
          const override: {
            agent: DshTeamAgent;
            options?: DshTeamAgentOptions;
            dispose?: () => void;
          } = { agent: resident };
          // The driver reuses logged request config. Model selection fixes the
          // route; this hook updates sampling controls without losing the inbox.
          override.dispose = resident.ctx?.on?.("agent/request", async (_payload, next) => {
            const proposed = await next();
            const selected = override.options;
            if (!selected) return proposed;
            if (typeof resident.model?.select === "function") {
              const updated = { ...proposed };
              if (selected.maxTokens === undefined) delete updated.maxTokens;
              else updated.maxTokens = selected.maxTokens;
              return updated;
            }
            const updated = { ...proposed, ...selected };
            if (selected.reasoningEffort === undefined) delete updated.reasoningEffort;
            if (selected.maxTokens === undefined) delete updated.maxTokens;
            return updated;
          });
          this.requestOptions.set(id, override);
          current = override;
        }
        this.saveDescriptor({ ...descriptor, agentOptions });
        current.options = { ...agentOptions };
        return resident;
      } catch (error) {
        // Keep the descriptor and resident agent for a retry, but do not hold
        // the cross-process peer lease after a failed refresh.
        this.leases.release(id);
        throw error;
      }
    }
    const loading = Promise.resolve().then(async () => {
      try {
        // Resolve the recorded preset (or the host default) BEFORE resuming; a
        // host rejection aborts this resume and releases the lease below.
        const composition = await this.options.composePeer?.(descriptor.agentPreset, "resume");
        const composed = composition !== undefined && descriptor.agentPreset !== composition.presetId;
        if (changed || composed) {
          // One rewrite carries both a repaired model and the resolved preset.
          if (changed) descriptor.agentOptions = agentOptions;
          if (composition) descriptor.agentPreset = composition.presetId;
          this.saveDescriptor(descriptor);
        }
        const handle = await materializeTeamPeer(signal => this.options.agents.resume({ resumeSessionId: id, agentOptions: descriptor.agentOptions,
          setup: this.setup(descriptor, true, composition), signal }));
        this.handles.set(id, handle);
        if (this.stopped) { await handle.dispose(); this.handles.delete(id); throw new Error("DSH team adapter is disposed"); }
        await this.flush(handle.agent.session);
        return handle.agent;
      } catch (error) {
        const handle = this.handles.get(id);
        this.handles.delete(id);
        if (handle) {
          try { await handle.dispose(); }
          catch (disposeError) {
            this._teamLog.debug("Team session resume rollback disposal failed", {
              sessionId: id,
              error: disposeError instanceof Error ? disposeError.message : String(disposeError),
            });
          }
        }
        this.leases.release(id);
        throw error;
      }
    }).finally(() => { this.loading.delete(id); });
    this.loading.set(id, loading);
    return loading;
  }

  override async prompt(id: string, input: Parameters<ISessionClient["prompt"]>[1]): Promise<{ id: string } | null> {
    const agent = await this.live(id, input.agent);
    if (this.forgetting.has(id)) throw new Error("DSH team session is being removed");
    if (!agent || !this.matchesWorkspace(agent.session)) return null;
    const text = input.parts.filter(part => part.type === "text").map(part => part.text).join("\n");
    if (!text) return null;
    const message: TeamPrompt = { id: randomUUID(), role: "user", content: [{ type: "text", text }],
      source: { kind: "rolebox", form: "notice", summary: text.split(/\r?\n/, 1)[0].slice(0, 120) } };
    if (input.noReply) agent.inject(message);
    else agent.followup(message);
    await this.flush(agent.session);
    return { id: message.id };
  }

  memberAuthorized(id: string, roleId: string): boolean {
    if (this.stopped) return false;
    const selected = this.options.roleOf?.(id);
    if (this.options.roleOf && selected !== undefined) return selected === roleId;
    if (this.options.roleOf && this.options.agents.get(id)) return false;
    return this.descriptor(id)?.roleId === roleId;
  }

  async prepareResume(id: string, input: { agent: string }): Promise<boolean> {
    if (this.stopped) return false;
    if (this.forgetting.has(id)) throw new Error("DSH team session is being removed");
    const descriptor = this.descriptor(id);
    if (!descriptor) return false;
    if (descriptor.roleId !== input.agent) throw new Error("DSH team member role changed");
    if (this.leases.isOwnedElsewhere(id)) throw new Error("DSH team session is owned by another running host");
    if (!this.memberAuthorized(id, input.agent)) {
      throw new Error("DSH team member's active role changed; restore its assigned role before resuming the team");
    }
    if (!this.leases.acquire(id)) throw new Error("DSH team session is owned by another running host");
    try {
      const resident = this.options.agents.get(id);
      const agent = resident?.status === "running" ? resident : await this.live(id, input.agent);
      if (!agent || !this.matchesWorkspace(agent.session)) {
        this.leases.release(id);
        return false;
      }
      await this.flush(agent.session);
      return true;
    } catch (error) {
      // Failure leaves the descriptor in place for a later resume attempt but
      // must not strand the peer lease for the rest of this process.
      this.leases.release(id);
      throw error;
    }
  }

  override async abort(id: string): Promise<boolean> {
    // The user's owning conversation belongs to the host and is never resumed here.
    if (!this.descriptor(id) || this.stopped || this.leases.isOwnedElsewhere(id)) return false;
    try {
      const agent = this.options.agents.get(id) ?? await this.live(id);
      if (!agent) return false;
      removePendingTeamDeliveries(agent);
      agent.cancel({ kind: "hook", reason: "rolebox team stopped" }, { keepInbox: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([agent.whenIdle(), new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("DSH cancellation timed out")), 10_000);
        })]);
      } finally { if (timer) clearTimeout(timer); }
      if (agent.status !== "idle") {
        this._teamLog.debug("Team session abort did not reach idle", {
          sessionId: id,
          status: agent.status,
        });
        return false;
      }
      await this.flush(agent.session);
      return true;
    } catch (error) {
      this._teamLog.debug("Team session abort failed", {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  /**
   * Release a removed member's team identity. Host-restored peers have no
   * adapter-owned handle, so they keep their session and pending user input.
   * A foreign lease defers cleanup until the owning host releases it.
   */
  async forget(id: string): Promise<void> {
    const path = this.descriptorPath(id);
    if (!path || this.stopped) return;
    const pending = this.forgetting.get(id);
    if (pending) return pending;
    if (!this.descriptor(id) || !this.leases.acquire(id)) return;
    const forgetting = Promise.resolve().then(async () => {
      try {
        await this.loading.get(id)?.catch(() => undefined);
        const handle = this.handles.get(id);
        const resident = this.options.agents.get(id);
        if (handle) {
          this.releaseRequestOptions(id);
          await handle.dispose();
          this.handles.delete(id);
        } else if (resident) {
          this.releaseRequestOptions(id);
          removePendingTeamDeliveries(resident);
          await this.flush(resident.session);
        }
        removeTeamDescriptor(path);
        this.durableMarkers.delete(id);
        this.readFlushMarkers.delete(id);
        this.leases.release(id);
      } catch (error) {
        // Preserve the descriptor/handle for a retry, but release the lease on
        // failure so another host process is not blocked until this one exits.
        this.leases.release(id);
        throw error;
      }
    }).finally(() => { this.forgetting.delete(id); });
    this.forgetting.set(id, forgetting);
    return forgetting;
  }

  /**
   * Attach a team peer session to the host's workspace/grouping accounting.
   *
   * DSH creates durable peers through the agent factory, which skips the
   * gateway `session.create` path that records a session under its Workspace,
   * so the host seam is asked to do the same accounting here. Best effort: a
   * host that cannot attach is logged and the peer keeps running.
   */
  async attachWorkspace(id: string): Promise<void> {
    if (!this.options.attachWorkspace) return;
    try { await this.options.attachWorkspace(id); }
    catch (error) {
      this._teamLog.warn("Team session workspace attach failed", { sessionId: id, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async events(id: string): Promise<readonly DshSessionEventLike[] | undefined> {
    const session = this.options.sessions.get(id);
    if (session) {
      // Flush only when the transcript changed; a failed flush degrades the
      // read to the live in-memory transcript instead of failing history/status.
      await this.flushForRead(session);
      return sessionEvents(session);
    }
    return this.options.readExecutionEvents(id);
  }

  override async status(id: string): Promise<SessionStatus | null> {
    const activity = await this.observeActivity(id);
    return activity === "unknown" ? null : { type: activity === "idle" ? "idle" : "busy" };
  }

  async observeActivity(id: string, directory?: string): Promise<SessionActivity> {
    if (this.stopped || (directory !== undefined && resolve(directory) !== this.directory)) return "unknown";
    const descriptor = this.descriptor(id);
    if (descriptor && this.leases.isOwnedElsewhere(id)) return "running";
    const agent = this.options.agents.get(id);
    if (agent) return agent.status === "running" ? "running" : "idle";
    // User conversations are only awakened after the host restores them.
    if (!descriptor) return "unknown";
    const events = await this.events(id);
    if (!events) return "unknown";
    return observeTeamEventsActivity(events);
  }

  override async messages(id: string, input?: { directory?: string; limit?: number }): Promise<Message[]> {
    const events = await this.events(id);
    if (!events) return [];
    return mapTeamSessionMessages(id, events, input?.limit);
  }

  private info(descriptor: TeamSessionDescriptor, events: readonly DshSessionEventLike[]): SessionInfo {
    return { id: descriptor.sessionId, directory: descriptor.directory, title: descriptor.roleId,
      version: "1", time: { created: descriptor.createdAt, updated: events.at(-1)?.time ?? descriptor.createdAt } };
  }

  override async get(id: string, directory?: string): Promise<SessionInfo | null> {
    const descriptor = this.descriptor(id);
    if (!descriptor) return super.get(id, directory);
    const events = await this.events(id);
    return events ? this.info(descriptor, events) : null;
  }

  async dispose(): Promise<void> {
    this.stopped = true;
    let failure: Error | undefined;
    try {
      await Promise.allSettled(this.creating);
      await Promise.allSettled(this.loading.values());
      await Promise.allSettled(this.forgetting.values());
      const results = await Promise.allSettled([...this.handles.values()].map(handle => handle.dispose()));
      if (results.some(result => result.status === "rejected")) {
        failure = new Error("DSH team agents did not finish disposal");
      }
    } finally {
      this.handles.clear();
      for (const id of [...this.requestOptions.keys()]) this.releaseRequestOptions(id);
      this.requestOptions.clear();
      this.durableMarkers.clear();
      this.readFlushMarkers.clear();
      try { this.leases.dispose(); }
      catch (error) {
        this._teamLog.warn("Team session lease disposal failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        failure ??= new Error("DSH team session lease disposal failed", { cause: error });
      }
    }
    if (failure) throw failure;
  }
}
