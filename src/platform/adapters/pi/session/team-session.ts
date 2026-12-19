/**
 * Pi durable team session adapter.
 *
 * Each managed team peer is a Pi child process with a durable native Pi
 * session file (`{workspace}/.rolebox/pi-sessions/native/{sessionId}.jsonl`)
 * and a rolebox sidecar transcript. The shared {@link TeamRuntime} drives
 * member turns through the structural process adapter, while the parent Pi
 * process owns reconciliation and delivery.
 *
 * Team tools run in two places:
 *   - the creator/top-level Pi process owns the full runtime, spawning and
 *     resuming member child processes and acknowledging turns; and
 *   - a member child process opens the shared workspace team store through a
 *     store-only client and can publish events or read status, without starting
 *     a second delivery loop.
 *
 * Member sessions are bound to their assigned top-level role through a durable
 * descriptor and the session-scoped active-role binding. A role change makes
 * the member unauthorized, so the shared runtime pauses the team rather than
 * recording that session's turns under the wrong role.
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createSubLogger, type ILogObj, type Logger } from "../../../../logger.ts";
import { TEAM_MARKER } from "../../../../team/runtime-model.ts";
import { isToolFinishReason } from "../../../../dispatch/completion/completion-detector.ts";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { ISessionClient, SessionActivity } from "../../../ports/session-client.ts";
import type {
  FileDiff,
  Message,
  SessionInfo,
  SessionStatus,
  Todo,
} from "../../../types.ts";
import { childSessionFile } from "./child-session.ts";
import { readPiNativeSessionFile } from "./native-session.ts";
import type { PiProcessAgentConfig } from "./process-session-types.ts";
import { assertPathWithinRoot, isValidSessionId } from "./session-id.ts";
import { hasInFlightToolPart } from "./session-transcript.ts";
import {
  piTeamDescriptorPath,
  readPiTeamDescriptor,
  removePiTeamDescriptor,
  writePiTeamDescriptor,
  type PiTeamSessionDescriptor,
} from "./team-session-descriptor.ts";
import { PiTeamSessionLease } from "./team-session-lease.ts";
import type { PiInteractiveSessionSeam } from "./interactive-session.ts";

/** Prompt prefix added by the Pi child spawn path (`buildSpawnArgs`). */
const PI_TASK_PREFIX = "Task: ";
const TEAM_MARKER_PREFIX = `${PI_TASK_PREFIX}${TEAM_MARKER}`;

/**
 * Structural view of the process-session adapter used by the team adapter.
 * Production passes `PiProcessSessionAdapter`; tests supply a focused double.
 */
export interface PiTeamProcessAdapter {
  setEventBridge?(bridge: IEventBridge): void;
  registerAgentConfig(agentId: string, config: PiProcessAgentConfig): void;
  create(options: {
    directory: string;
    agent?: string;
    agentPreset?: string;
    parentID?: string;
  }): Promise<SessionInfo | null>;
  prompt(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      fromLoop?: boolean;
    },
  ): Promise<{ id: string } | null>;
  promptSync?(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null>;
  messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]>;
  abort(id: string): Promise<boolean>;
  compact?(id: string): Promise<boolean>;
  list?(directory?: string): Promise<SessionInfo[]>;
  get?(id: string, directory?: string): Promise<SessionInfo | null>;
  children?(id: string, directory?: string): Promise<SessionInfo[]>;
  todo?(id: string): Promise<Todo[]>;
  diff?(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]>;
  fork?(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null>;
  status?(id: string, directory?: string): Promise<SessionStatus | null>;
  hasSession(id: string): boolean;
  hasRunningProcess?(id: string): boolean;
  restoreSession(id: string, config?: PiProcessAgentConfig): boolean;
  dropSession?(id: string): boolean;
  confirmStopped?(id: string): Promise<boolean>;
}

export interface PiTeamSessionAdapterOptions {
  /** Realpath'd workspace that owns the team store, descriptors and history. */
  readonly directory: string;
  readonly processes: PiTeamProcessAdapter;
  /** Fresh role configuration (model, prompt, tools, policy) for a role id. */
  readonly resolveRole: (roleId: string) => PiProcessAgentConfig | undefined;
  /** Session-scoped active role lookup (undefined = cold/no recorded choice). */
  readonly roleOf?: (sessionId: string) => string | null | undefined;
  readonly bindRole?: (sessionId: string, roleId: string) => void;
  readonly unbindRole?: (sessionId: string) => void;
  /** Interactive top-level Pi session seam for creator auto-wake. */
  readonly interactive?: PiInteractiveSessionSeam;
  readonly log?: Logger<ILogObj>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function messageText(part: unknown): string | undefined {
  if (!isRecord(part) || part.type !== "text") return undefined;
  return typeof part.text === "string" ? part.text : undefined;
}

/**
 * Strip the spawn path's `Task: ` prefix from a team delivery marker so the
 * shared runtime's marker acknowledgement matches Pi's persisted transcript.
 */
export function normalizePiTeamMessages(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    let changed = false;
    const parts = message.parts.map((part) => {
      const text = messageText(part);
      if (text === undefined || !text.startsWith(TEAM_MARKER_PREFIX)) return part;
      changed = true;
      return { ...part, text: text.slice(PI_TASK_PREFIX.length) };
    });
    return changed ? ({ ...message, parts } as Message) : message;
  });
}

/**
 * Derive Pi member activity from its accumulated transcript:
 *   - an assistant final message is idle (the host turn is over);
 *   - a user message, an unfinished assistant message, a tool-use step with no
 *     follow-up, or a trailing tool result is interrupted (the process ended
 *     mid-turn without a confirmed final turn).
 */
export function classifyPiTeamActivity(messages: readonly Message[]): SessionActivity {
  const last = messages.at(-1);
  if (!last) return "idle";
  const role = last.info?.role;
  if (role === "idle") return "idle";
  if (role === "assistant") {
    if (hasInFlightToolPart(last) || isToolFinishReason(last.info.finish)) {
      return "interrupted";
    }
    if (last.parts.some((part) => part.type === "tool")) return "interrupted";
    if (!last.info.time?.completed && !last.info.finish) return "interrupted";
    return "idle";
  }
  // A trailing user prompt or tool-result message means the turn never
  // reached a confirmed final assistant response.
  return "interrupted";
}

function nativeSessionPath(directory: string, sessionId: string): string | undefined {
  if (!isValidSessionId(sessionId)) return undefined;
  try {
    const base = resolve(directory);
    const root = assertPathWithinRoot(
      base,
      join(base, ".rolebox", "pi-sessions", "native"),
    );
    return assertPathWithinRoot(root, join(root, `${sessionId}.jsonl`));
  } catch {
    return undefined;
  }
}

/** Independent durable team peers backed by Pi child processes. */
export class PiTeamSessionAdapter implements ISessionClient {
  private readonly directory: string;
  private readonly processes: PiTeamProcessAdapter;
  private readonly resolveRole: (roleId: string) => PiProcessAgentConfig | undefined;
  private readonly roleOf?: (sessionId: string) => string | null | undefined;
  private readonly bindRole?: (sessionId: string, roleId: string) => void;
  private readonly unbindRole?: (sessionId: string) => void;
  private readonly interactive?: PiInteractiveSessionSeam;
  private readonly log: Logger<ILogObj>;
  private readonly lease: PiTeamSessionLease;
  private readonly known = new Set<string>();
  private readonly forgetting = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(options: PiTeamSessionAdapterOptions) {
    this.directory = resolve(options.directory);
    this.processes = options.processes;
    this.resolveRole = options.resolveRole;
    this.roleOf = options.roleOf;
    this.bindRole = options.bindRole;
    this.unbindRole = options.unbindRole;
    this.interactive = options.interactive;
    this.log = options.log ?? createSubLogger("pi-team-session");
    this.lease = new PiTeamSessionLease(this.directory);
  }

  /** True when the id is the tracked interactive creator/top-level Pi session. */
  private isInteractive(id: string): boolean {
    const current = this.interactive?.currentSessionId();
    return current !== undefined && current === id;
  }

  private async readInteractiveMessages(id: string): Promise<Message[]> {
    const interactive = this.interactive;
    if (!interactive || !this.isInteractive(id)) return [];
    if (typeof interactive.messages === "function") {
      try {
        const messages = await interactive.messages();
        if (Array.isArray(messages) && messages.length > 0) return messages;
      } catch (error) {
        this.log.debug("Pi team interactive session read failed", {
          sessionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const path = interactive.filePath?.();
    if (path) {
      try {
        const data = await readPiNativeSessionFile(path, this.log);
        if (data && data.messages.length > 0) return data.messages;
      } catch (error) {
        this.log.debug("Pi team interactive native session read failed", {
          sessionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return [];
  }

  private descriptor(id: string): PiTeamSessionDescriptor | undefined {
    return readPiTeamDescriptor(this.directory, id);
  }

  private saveDescriptor(descriptor: PiTeamSessionDescriptor): void {
    writePiTeamDescriptor(this.directory, descriptor);
  }

  private roleConfig(roleId: string): PiProcessAgentConfig | undefined {
    const config = this.resolveRole(roleId);
    if (!config) return undefined;
    const model = typeof config.model === "string" ? config.model.trim() : "";
    if (!model || model === "default") return undefined;
    return {
      ...config,
      tools: Array.isArray(config.tools) ? [...config.tools] : [],
      teamMember: true,
      teamWorkspace: this.directory,
    };
  }

  private running(id: string): boolean {
    return this.processes.hasRunningProcess?.(id) === true;
  }

  private nativeHistoryExists(id: string): boolean {
    const path = nativeSessionPath(this.directory, id);
    return path !== undefined && existsSync(path);
  }

  private roleChangedError(): Error {
    return new Error(
      "Pi team member's active role changed; restore its assigned role before resuming the team",
    );
  }

  private checkSelection(descriptor: PiTeamSessionDescriptor): void {
    const selected = this.roleOf?.(descriptor.sessionId);
    if (selected !== undefined && selected !== descriptor.roleId) {
      throw this.roleChangedError();
    }
  }

  /**
   * The interactive creator is an unmanaged member with no descriptor, so its
   * expected role comes from the delivery request (`input.agent`) and is checked
   * against the tracked active role before any prompt is injected.
   */
  private checkInteractiveSelection(id: string, expectedRole: string | undefined): void {
    if (expectedRole === undefined) return;
    const selected = this.roleOf?.(id);
    if (selected !== undefined) {
      if (selected !== expectedRole) throw this.roleChangedError();
      return;
    }
    const active =
      typeof this.interactive?.activeAgent === "function"
        ? this.interactive.activeAgent()
        : undefined;
    // `null` is the base-agent fallback when the session has no recorded
    // selection; explicit clears are already caught by roleOf returning null.
    if (typeof active === "string" && active !== expectedRole) throw this.roleChangedError();
  }

  private bind(descriptor: PiTeamSessionDescriptor): void {
    this.bindRole?.(descriptor.sessionId, descriptor.roleId);
  }

  async create(input: Parameters<ISessionClient["create"]>[0]): Promise<SessionInfo | null> {
    if (this.stopped) return null;
    if (resolve(input.directory) !== this.directory || !input.agent) return null;
    const roleId = input.agent;
    const config = this.roleConfig(roleId);
    if (!config) return null;
    this.processes.registerAgentConfig(roleId, config);
    const info = await this.processes.create({ directory: this.directory, agent: roleId });
    if (!info) return null;
    const id = info.id;
    if (!isValidSessionId(id)) {
      this.processes.dropSession?.(id);
      throw new Error("Pi team session id is invalid");
    }
    let bound = false;
    try {
      await childSessionFile(this.directory, id);
      const descriptor: PiTeamSessionDescriptor = {
        version: 1,
        sessionId: id,
        roleId,
        directory: this.directory,
        createdAt: Date.now(),
      };
      this.saveDescriptor(descriptor);
      if (!this.lease.acquire(id)) {
        throw new Error("Pi team session is owned by another running host");
      }
      this.bind(descriptor);
      bound = true;
      this.known.add(id);
      return { ...info, directory: this.directory, title: roleId };
    } catch (error) {
      if (bound) this.unbindRole?.(id);
      this.lease.release(id);
      const path = piTeamDescriptorPath(this.directory, id);
      if (path) {
        try {
          removePiTeamDescriptor(path);
        } catch (removeError) {
          this.log.debug("Pi team descriptor rollback failed", {
            sessionId: id,
            error: removeError instanceof Error ? removeError.message : String(removeError),
          });
        }
      }
      this.processes.dropSession?.(id);
      throw error;
    }
  }

  async prompt(
    id: string,
    input: Parameters<ISessionClient["prompt"]>[1],
  ): Promise<{ id: string } | null> {
    if (this.stopped) return null;
    if (this.forgetting.has(id)) throw new Error("Pi team session is being removed");
    const descriptor = this.descriptor(id);
    if (!descriptor) {
      if (!this.isInteractive(id)) return null;
      if (typeof this.interactive?.prompt !== "function") return null;
      this.checkInteractiveSelection(id, input.agent);
      const text = input.parts?.map((part) => part.text).join("\n") ?? "";
      return this.interactive.prompt({
        sessionId: id,
        text,
        noReply: input.noReply === true,
      });
    }
    const requestedRole = input.agent ?? descriptor.roleId;
    if (requestedRole !== descriptor.roleId) {
      throw new Error("Pi team member role changed");
    }
    this.checkSelection(descriptor);
    const config = this.roleConfig(descriptor.roleId);
    if (!config) {
      throw new Error(
        `Pi team member role "${descriptor.roleId}" has no usable model; set model in its role.yaml or select a model in Pi`,
      );
    }
    if (this.lease.isOwnedElsewhere(id)) {
      throw new Error("Pi team session is owned by another running host");
    }
    if (!this.lease.acquire(id)) {
      throw new Error("Pi team session is owned by another running host");
    }
    try {
      this.processes.registerAgentConfig(descriptor.roleId, config);
      if (!this.processes.hasSession(id) && !this.processes.restoreSession(id, config)) {
        throw new Error("Pi team session could not be restored");
      }
      if (!this.nativeHistoryExists(id)) {
        throw new Error("Pi team session history is unavailable");
      }
      this.bind(descriptor);
      this.known.add(id);
      const response = await this.processes.prompt(id, {
        ...input,
        agent: descriptor.roleId,
      });
      return response ? { id: response.id } : null;
    } catch (error) {
      this.lease.release(id);
      throw error;
    }
  }

  private async readNativeMessages(id: string): Promise<Message[] | undefined> {
    const path = nativeSessionPath(this.directory, id);
    if (!path || !existsSync(path)) return undefined;
    try {
      const data = await readPiNativeSessionFile(path, this.log);
      return data?.messages;
    } catch (error) {
      this.log.debug("Pi team native session read failed", {
        sessionId: id,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  async messages(
    id: string,
    input?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    if (this.stopped) return [];
    const descriptor = this.descriptor(id);
    if (!descriptor) {
      if (this.isInteractive(id)) {
        if (input?.directory !== undefined && resolve(input.directory) !== this.directory) {
          return [];
        }
        const raw = await this.readInteractiveMessages(id);
        const limited =
          input?.limit && input.limit > 0 ? raw.slice(-input.limit) : raw;
        return normalizePiTeamMessages(limited);
      }
      if (!this.processes.hasSession(id)) return [];
      return normalizePiTeamMessages(await this.processes.messages(id, input));
    }
    if (!this.processes.hasSession(id)) {
      this.processes.restoreSession(id, this.roleConfig(descriptor.roleId));
    }
    let messages = await this.processes.messages(id, input);
    if (messages.length === 0) {
      const native = await this.readNativeMessages(id);
      if (native && native.length > 0) {
        messages =
          input?.limit && input.limit > 0 ? native.slice(-input.limit) : native;
      }
    }
    return normalizePiTeamMessages(messages);
  }

  async observeActivity(
    id: string,
    directory?: string,
  ): Promise<SessionActivity> {
    if (this.stopped) return "unknown";
    if (directory !== undefined && resolve(directory) !== this.directory) {
      return "unknown";
    }
    const descriptor = this.descriptor(id);
    if (!descriptor) {
      if (!this.isInteractive(id)) return "unknown";
      const busy = this.interactive?.isBusy(id);
      if (busy === true) return "running";
      if (busy === false) return "idle";
      return "unknown";
    }
    if (this.lease.isOwnedElsewhere(id)) return "running";
    if (this.running(id)) return "running";
    if (!this.processes.hasSession(id)) {
      this.processes.restoreSession(id, this.roleConfig(descriptor.roleId));
    }
    const messages = await this.messages(id);
    if (messages.length === 0) return "idle";
    return classifyPiTeamActivity(messages);
  }

  async status(
    id: string,
    directory?: string,
  ): Promise<SessionStatus | null> {
    const activity = await this.observeActivity(id, directory);
    if (activity === "unknown") return null;
    return { type: activity === "idle" ? "idle" : "busy" };
  }

  async prepareResume(id: string, input: { agent: string }): Promise<boolean> {
    if (this.stopped) return false;
    if (this.forgetting.has(id)) throw new Error("Pi team session is being removed");
    const descriptor = this.descriptor(id);
    if (!descriptor) return false;
    if (descriptor.roleId !== input.agent) {
      throw new Error("Pi team member role changed");
    }
    if (this.lease.isOwnedElsewhere(id)) {
      throw new Error("Pi team session is owned by another running host");
    }
    this.checkSelection(descriptor);
    if (!this.nativeHistoryExists(id)) return false;
    if (!this.lease.acquire(id)) {
      throw new Error("Pi team session is owned by another running host");
    }
    try {
      const config = this.roleConfig(descriptor.roleId);
      if (!config) {
        throw new Error(
          `Pi team member role "${descriptor.roleId}" has no usable model; set model in its role.yaml or select a model in Pi`,
        );
      }
      this.processes.registerAgentConfig(descriptor.roleId, config);
      if (!this.processes.hasSession(id) && !this.processes.restoreSession(id, config)) {
        this.lease.release(id);
        return false;
      }
      this.bind(descriptor);
      this.known.add(id);
      return true;
    } catch (error) {
      this.lease.release(id);
      throw error;
    }
  }

  memberAuthorized(id: string, roleId: string): boolean {
    if (this.stopped) return false;
    const descriptor = this.descriptor(id);
    if (!descriptor) {
      if (!this.isInteractive(id)) return false;
      const selected = this.roleOf?.(id);
      if (this.roleOf && selected !== undefined) return selected === roleId;
      return true;
    }
    if (descriptor.roleId !== roleId) return false;
    const selected = this.roleOf?.(id);
    if (this.roleOf && selected !== undefined) return selected === roleId;
    return true;
  }

  async abort(id: string): Promise<boolean> {
    if (this.stopped) return false;
    let descriptor: PiTeamSessionDescriptor | undefined;
    try {
      descriptor = this.descriptor(id);
    } catch {
      return false;
    }
    if (!descriptor) return false;
    if (this.lease.isOwnedElsewhere(id)) return false;
    if (this.running(id)) {
      const aborted = await this.processes.abort(id);
      if (!aborted) return false;
      if (this.processes.confirmStopped) {
        const stopped = await this.processes.confirmStopped(id);
        if (!stopped) return false;
      }
      return !this.running(id);
    }
    return !this.running(id);
  }

  async forget(id: string): Promise<void> {
    if (this.stopped) return;
    const pending = this.forgetting.get(id);
    if (pending) return pending;
    const path = piTeamDescriptorPath(this.directory, id);
    if (!path) return;
    const descriptor = this.descriptor(id);
    if (!descriptor) return;
    if (this.lease.isOwnedElsewhere(id)) return;
    if (!this.lease.acquire(id)) return;
    const task = Promise.resolve()
      .then(async () => {
        try {
          if (this.running(id)) {
            await this.processes.abort(id);
            await this.processes.confirmStopped?.(id);
          }
          if (!this.running(id)) this.processes.dropSession?.(id);
          this.known.delete(id);
          this.unbindRole?.(id);
          removePiTeamDescriptor(path);
        } finally {
          this.lease.release(id);
        }
      })
      .finally(() => {
        this.forgetting.delete(id);
      });
    this.forgetting.set(id, task);
    return task;
  }

  async get(
    id: string,
    directory?: string,
  ): Promise<SessionInfo | null> {
    if (this.stopped) return null;
    if (directory !== undefined && resolve(directory) !== this.directory) return null;
    const descriptor = this.descriptor(id);
    if (!descriptor) return null;
    return {
      id,
      directory: this.directory,
      title: descriptor.roleId,
      version: "1",
      time: { created: descriptor.createdAt, updated: Date.now() },
    };
  }

  async list(directory?: string): Promise<SessionInfo[]> {
    return (await this.processes.list?.(directory)) ?? [];
  }

  async children(id: string, directory?: string): Promise<SessionInfo[]> {
    return (await this.processes.children?.(id, directory)) ?? [];
  }

  async todo(id: string): Promise<Todo[]> {
    return (await this.processes.todo?.(id)) ?? [];
  }

  async diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]> {
    return (await this.processes.diff?.(id, options)) ?? [];
  }

  async fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    return (await this.processes.fork?.(id, options)) ?? null;
  }

  async promptSync(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    return (await this.processes.promptSync?.(id, options)) ?? null;
  }

  async compact(_id: string): Promise<boolean> {
    return false;
  }

  async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const aborts = [...this.known].map(async (id) => {
      if (!this.running(id)) return;
      await this.processes.abort(id);
      await this.processes.confirmStopped?.(id);
    });
    await Promise.allSettled(aborts);
    await Promise.allSettled([...this.forgetting.values()]);
    for (const id of this.known) this.unbindRole?.(id);
    this.known.clear();
    try {
      this.lease.dispose();
    } catch (error) {
      this.log.warn("Pi team session lease disposal failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export type { PiTeamSessionDescriptor };
