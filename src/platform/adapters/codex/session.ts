import { AsyncLocalStorage } from "node:async_hooks";
import { isAbsolute, resolve } from "node:path";
import type { ISessionClient } from "../../ports/session-client.ts";
import type { FileDiff, Message, SessionInfo, SessionStatus, Todo, CanonicalToolDef } from "../../types.ts";
import type { ResolvedRole } from "../../../types.ts";
import { createSubLogger, type ILogObj, type Logger } from "../../../logger.ts";
import { collectCodexAgentDescriptors, type CodexAgentDescriptor } from "./installation/agents.ts";
import {
  CodexAppServerClient, codexAppServerOptions, codexLaunchAuthority, codexRecord,
  type CodexLaunchAuthority, type CodexRecord, type CodexRpc,
} from "./app-server/app-server.ts";
import { CodexMcpToolFactory } from "./mcp/tool-factory.ts";
import { codexRoleToolAllowed } from "./tool-policy.ts";
import { addBoundedSet, setBoundedMap } from "../../collections.ts";
import { createCodexPagination, readCodexNextCursor } from "./pagination.ts";
import { CodexConnectionPool } from "./session/connections.ts";
import {
  projectFilePatches,
  projectMessage as projectMessageRecord,
  projectThread as projectThreadRecord,
  projectThreadStatus,
  selectPatchTurns,
} from "./session/projection.ts";
import {
  DEFAULT_CONNECTION_IDLE_MS,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_TRACKED_THREADS,
  RESOURCE_TOOLS,
  WORKER_TOOLS,
  positiveInteger,
  records,
  text,
  type ClosedThreadState,
  type ManagedThread,
} from "./session/types.ts";
import {
  buildWorkerConfig,
  buildWorkerDescriptors,
  projectDynamicToolResult,
  verifyWorkerToolInventory,
} from "./session/worker.ts";

export interface CodexSessionOptions {
  directory: string;
  roles: readonly ResolvedRole[];
  rpcFactory?: (authority?: CodexLaunchAuthority) => CodexRpc;
  /** Cap on remembered thread-scoped maps/sets (default 500). */
  maxTrackedThreads?: number;
  /** Cap on live execution app-server connections (default 16). */
  maxConnections?: number;
  /** Close an execution connection after this many idle milliseconds (default 60000). */
  connectionIdleMs?: number;
  /** Environment used to resolve the Codex executable command (default process.env). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Optional injected logger (warnings from Codex agent descriptor mapping). */
  logger?: Logger<ILogObj>;
}

export class CodexSessionAdapter implements ISessionClient {
  private reader?: CodexRpc;
  private readerExecutable?: string;
  private readonly connectionPool: CodexConnectionPool;
  private readonly managed = new Map<string, ManagedThread>();
  private readonly authorities = new Map<string, CodexLaunchAuthority>();
  private readonly actors = new Map<string, string>();
  private readonly trustedThreads = new Set<string>();
  private readonly caller = new AsyncLocalStorage<string>();
  private readonly plans = new Map<string, Todo[]>();
  private readonly factory = new CodexMcpToolFactory();
  private descriptors: ReturnType<CodexMcpToolFactory["compileAll"]> = {};
  private closed = false;
  private readonly maxTrackedThreads: number;
  private readonly maxConnections: number;
  private readonly connectionIdleMs: number;
  private readonly descriptorMaps = new Map<string | undefined, Map<string, CodexAgentDescriptor>>();
  private readonly loggedDescriptorWarnings = new Set<string>();
  private readonly log: Logger<ILogObj>;
  /** Lightweight terminal/connection state retained after close (bounded). */
  private readonly closedThreadStates = new Map<string, ClosedThreadState>();

  constructor(private readonly options: CodexSessionOptions) {
    this.log = options.logger ?? createSubLogger("codex-session");
    this.maxTrackedThreads = positiveInteger(options.maxTrackedThreads, DEFAULT_MAX_TRACKED_THREADS);
    this.maxConnections = positiveInteger(options.maxConnections, DEFAULT_MAX_CONNECTIONS);
    this.connectionIdleMs = positiveInteger(options.connectionIdleMs, DEFAULT_CONNECTION_IDLE_MS);
    this.connectionPool = new CodexConnectionPool({
      maxConnections: this.maxConnections,
      connectionIdleMs: this.connectionIdleMs,
      isClosed: () => this.closed,
      isAuthorityCurrent: key => this.authorityKeyCurrent(key),
      hasActiveTurn: rpc => this.connectionHasActiveTurn(rpc),
      createRpc: authority => this.options.rpcFactory?.(authority) ??
        new CodexAppServerClient(codexAppServerOptions(this.options.directory, authority, this.options.env)),
      attachRpc: rpc => {
        rpc.onNotification((method, params) => this.notification(method, params, rpc));
        rpc.setRequestHandler((_method, params) => this.dynamicCall(params, rpc));
      },
      onRelease: rpc => {
        for (const managed of this.managed.values()) {
          if (managed.rpc === rpc) managed.rpcClosed = true;
        }
      },
    });
  }

  /** Bound managed-thread records, preserving only live/active threads and retaining summaries. */
  private pruneManagedThreads(): void {
    if (this.managed.size <= this.maxTrackedThreads) return;
    const touched = new Set<CodexRpc>();
    for (const [id, managed] of this.managed) {
      if (this.managed.size <= this.maxTrackedThreads) break;
      if (managed.starting === true) continue;
      if (managed.turnId !== undefined && managed.outcome === undefined && !managed.connectionLost) continue;
      this.managed.delete(id);
      setBoundedMap(this.closedThreadStates, id, {
        ...(managed.outcome === undefined ? {} : { outcome: managed.outcome }),
        ...(managed.failureReason === undefined ? {} : { failureReason: managed.failureReason }),
        ...(managed.connectionLost ? { connectionLost: true } : {}),
        ...(managed.turnId === undefined ? {} : { turnId: managed.turnId }),
      }, this.maxTrackedThreads);
      touched.add(managed.rpc);
    }
    for (const rpc of touched) this.connectionPool.refresh(rpc);
  }

  private connectionHasActiveTurn(rpc: CodexRpc): boolean {
    for (const managed of this.managed.values()) {
      if (managed.rpc !== rpc || managed.connectionLost) continue;
      if (managed.starting === true || (managed.turnId !== undefined && managed.outcome === undefined)) return true;
    }
    return false;
  }

  private authorityKeyCurrent(key: string): boolean {
    for (const authority of this.authorities.values()) if (authority.key === key) return true;
    return false;
  }

  rememberInvocation(threadId: string, meta: CodexRecord | undefined): void {
    if (meta?.threadId === threadId) addBoundedSet(this.trustedThreads, threadId, this.maxTrackedThreads);
    const executable = codexRecord(meta?.["codex/sandbox-launcher"])?.codexExecutable;
    if (typeof executable === "string" && isAbsolute(executable)) this.readerExecutable = executable;
    const authority = codexLaunchAuthority(meta);
    if (authority && authority.threadId === threadId) setBoundedMap(this.authorities, threadId, authority, this.maxTrackedThreads);
    else this.authorities.delete(threadId);
    if (!this.closed) this.connectionPool.retireObsolete();
  }

  inSession<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    return this.caller.run(threadId, operation);
  }

  setTools(tools: Record<string, CanonicalToolDef>): void {
    this.descriptors = this.factory.compileAll(tools);
  }

  agentOf(threadId?: string): string { return threadId ? this.actors.get(threadId) ?? "" : ""; }

  hasThreadIdentity(threadId: string): boolean {
    return this.trustedThreads.has(threadId) || this.managed.has(threadId);
  }

  async resolveAgent(threadId: string): Promise<string> {
    const known = this.actors.get(threadId);
    if (known !== undefined) return known;
    const thread = await this.readThread(threadId);
    const role = [...this.descriptorMap().values()].find(
      agent => agent.parentId === undefined && agent.nativeName === thread.agentRole,
    )?.roleId ?? "";
    if (!role && typeof thread.agentRole === "string" && thread.agentRole.startsWith("rolebox--")) {
      throw new Error("This native Codex rolebox agent is no longer present in the resolved role tree. Sync and restart Codex.");
    }
    setBoundedMap(this.actors, threadId, role, this.maxTrackedThreads);
    return role;
  }

  assertLaunchable(threadId?: string): CodexLaunchAuthority {
    const authority = threadId ? this.authorities.get(threadId) : undefined;
    if (!authority) throw new Error("Delegated Codex execution requires host-supplied threadId, codex/sandbox-state and codex/sandbox-launcher metadata. Update Codex and restart the rolebox MCP server.");
    return authority;
  }

  executionState(id: string): { kind: "running" | "completed" | "failed" | "unknown"; reason?: string } {
    const state = this.managed.get(id) ?? this.closedThreadStates.get(id);
    if (!state) return { kind: "unknown", reason: "This app-server does not own the execution" };
    if (state.connectionLost && !state.outcome) return { kind: "unknown", reason: "Codex connection lost before a terminal turn event" };
    if (state.outcome === "completed") return { kind: "completed" };
    if (state.outcome) return { kind: "failed", reason: state.failureReason ?? `Codex turn ${state.outcome}` };
    if (state.turnId) return { kind: "running" };
    return { kind: "unknown", reason: "No Codex turn has been accepted" };
  }

  wasInterrupted(id: string): boolean {
    return (this.managed.get(id) ?? this.closedThreadStates.get(id))?.outcome === "interrupted";
  }

  /** Whether an execution lost its owning connection before reporting a terminal turn outcome. */
  wasConnectionLost(id: string): boolean {
    const state = this.managed.get(id) ?? this.closedThreadStates.get(id);
    return state?.connectionLost === true && !state.outcome;
  }

  async wait(id: string): Promise<void> {
    const managed = this.managed.get(id);
    const closedState = this.closedThreadStates.get(id);
    if (!managed && closedState) return;
    if (!managed) throw new Error("Cannot watch a Codex thread owned by another app-server");
    if (managed.outcome || managed.connectionLost) return;
    await new Promise<void>(resolveWait => managed.waiters.add(resolveWait));
  }

  async list(directory?: string): Promise<SessionInfo[]> {
    const rows = await this.pages(this.readRpc(), "thread/list", {
      limit: 100, modelProviders: [],
      sourceKinds: ["cli", "vscode", "exec", "appServer", "subAgent"],
      ...(directory ? { cwd: resolve(directory) } : {}),
    });
    return rows.filter(row => typeof row.id === "string" && typeof row.cwd === "string")
      .filter(row => !directory || resolve(text(row.cwd)) === resolve(directory))
      .map(row => this.projectThread(row));
  }

  async get(id: string, directory?: string): Promise<SessionInfo | null> {
    const thread = await this.readThread(id);
    return this.matchesDirectory(thread, directory) ? this.projectThread(thread) : null;
  }

  async messages(id: string, options?: { directory?: string; limit?: number }): Promise<Message[]> {
    const thread = await this.readThread(id);
    if (!this.matchesDirectory(thread, options?.directory)) return [];
    const turns = await this.turns(id, thread);
    const result = turns.flatMap(turn => records(turn.items).map(item => this.projectMessage(thread, turn, item)).filter(
      (message): message is Message => message !== undefined,
    ));
    if (options?.limit === undefined || options.limit <= 0) return result;
    return result.slice(-options.limit);
  }

  async children(id: string, directory?: string): Promise<SessionInfo[]> {
    return (await this.list(directory)).filter(thread => thread.parentID === id || this.managed.get(thread.id)?.parentID === id);
  }

  async todo(id: string, directory?: string): Promise<Todo[]> {
    if (await this.get(id, directory) === null) return [];
    return this.plans.get(id) ?? [];
  }

  async patches(id: string, options?: { directory?: string; messageID?: string }): Promise<Array<FileDiff & { patch: string }>> {
    const thread = await this.readThread(id);
    if (!this.matchesDirectory(thread, options?.directory)) return [];
    const turns = selectPatchTurns(await this.turns(id, thread), options?.messageID);
    return projectFilePatches(turns);
  }

  async diff(id: string, options?: { directory?: string; messageID?: string }): Promise<FileDiff[]> {
    return this.patches(id, options);
  }

  async fork(id: string, options?: { directory?: string; messageID?: string }): Promise<SessionInfo | null> {
    const thread = await this.readThread(id);
    if (!this.matchesDirectory(thread, options?.directory)) return null;
    const origin = this.caller.getStore() ?? id;
    return this.withExecutionConnection(origin, async rpc => {
      let lastTurnId: string | undefined;
      if (options?.messageID) {
        const turns = await this.turns(id, thread);
        const turn = turns.find(candidate => candidate.id === options.messageID || records(candidate.items).some(item => item.id === options.messageID));
        if (!turn) throw new Error("The Codex message or turn ID was not found");
        if (turn.status === "inProgress") throw new Error("Codex cannot fork an in-progress turn");
        if (turn.id !== options.messageID && records(turn.items).at(-1)?.id !== options.messageID) {
          throw new Error("Codex forks at completed turn boundaries. Use the turn ID or its final message ID.");
        }
        lastTurnId = text(turn.id);
      }
      const result = await rpc.request("thread/fork", {
        threadId: id, cwd: text(thread.cwd),
        // `excludeTurns: true` asks the server to omit turns from the fork, which
        // cannot be combined with a `lastTurnId` fork point. Without a fork point
        // keep the turn-less fork shape; with one, copy turns up to that point.
        excludeTurns: lastTurnId === undefined,
        config: await this.workerConfig(),
        ...(lastTurnId === undefined ? {} : { lastTurnId }),
      });
      const forked = this.requireThread(result);
      await this.verifyWorkerTools(rpc, text(forked.id));
      this.rememberManaged(forked, rpc, this.agentOf(id), id);
      return this.projectThread(forked);
    });
  }

  async status(id: string, directory?: string): Promise<SessionStatus | null> {
    const thread = await this.readThread(id);
    if (!this.matchesDirectory(thread, directory)) return null;
    return projectThreadStatus(thread);
  }

  async prompt(id: string, options: Parameters<ISessionClient["prompt"]>[1]): Promise<{ id: string } | null> {
    const managed = this.managed.get(id);
    if (!managed) throw new Error("rolebox only prompts Codex threads it created; an external UI thread cannot be resumed through a separate app-server");
    if (managed.connectionLost) throw new Error("The owning Codex app-server connection was lost");
    if (managed.rpcClosed) throw new Error("The owning Codex app-server connection was closed");
    if (options.noReply) throw new Error("Codex has no silent prompt equivalent in this adapter");
    if (managed.starting) throw new Error("The Codex thread is already starting a turn");
    if (managed.turnId && !managed.outcome) throw new Error("The Codex thread already has a running turn");
    managed.starting = true;
    managed.interruptRequested = false;
    this.connectionPool.pause(managed.rpc);
    let result: CodexRecord;
    try {
      result = await managed.rpc.request("turn/start", {
        threadId: id,
        input: options.parts.map(part => ({ type: "text", text: part.text, text_elements: [] })),
      });
    } catch (error) {
      managed.starting = false;
      this.connectionPool.refresh(managed.rpc);
      throw error;
    }
    managed.starting = false;
    const turnId = codexRecord(result.turn)?.id;
    if (typeof turnId !== "string") {
      this.connectionPool.refresh(managed.rpc);
      throw new Error("Codex did not acknowledge a turn ID");
    }
    if (managed.turnId !== turnId) {
      managed.turnId = turnId;
      managed.outcome = undefined;
      managed.failureReason = undefined;
      managed.abort = new AbortController();
    }
    this.connectionPool.refresh(managed.rpc);
    if (managed.interruptRequested && !managed.outcome) await this.deliverInterrupt(id, managed);
    return { id: turnId };
  }

  async promptSync(id: string, options: Parameters<ISessionClient["promptSync"]>[1]): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    if (options.signal?.aborted) throw options.signal.reason;
    let abortRequested = false;
    const onAbort = () => {
      if (abortRequested) return;
      abortRequested = true;
      void this.abort(id).catch(() => {});
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.prompt(id, options);
      if (options.signal?.aborted) onAbort();
      await this.wait(id);
      const state = this.executionState(id);
      if (state.kind === "failed") throw new Error(state.reason);
      if (state.kind === "unknown") throw new Error(state.reason ?? "Codex execution state is unknown");
      const messages = await this.messages(id);
      return { parts: messages.filter(message => message.info.role === "assistant").at(-1)?.parts.map(part =>
        ({ type: part.type, ...("text" in part && typeof part.text === "string" ? { text: part.text } : {}) }),
      ) ?? [] };
    } finally { options.signal?.removeEventListener("abort", onAbort); }
  }

  async create(options: Parameters<ISessionClient["create"]>[0]): Promise<SessionInfo | null> {
    const origin = options.parentID ?? this.caller.getStore();
    return this.withExecutionConnection(origin, async rpc => {
      const parent = origin ? await this.readThread(origin) : undefined;
      const descriptor = this.descriptor(options.agent, text(parent?.modelProvider) || undefined);
      const result = await rpc.request("thread/start", {
        cwd: options.directory,
        config: await this.workerConfig(descriptor, text(parent?.reasoningEffort) || undefined),
        ...(descriptor ? { developerInstructions: descriptor.developerInstructions } : {}),
        ...(descriptor?.model ?? parent?.model ? { model: descriptor?.model ?? parent?.model } : {}),
        ...(parent?.modelProvider ? { modelProvider: parent.modelProvider } : {}),
        dynamicTools: this.workerDescriptors(descriptor?.roleId),
      });
      const thread = this.requireThread(result);
      await this.verifyWorkerTools(rpc, text(thread.id));
      this.rememberManaged(thread, rpc, options.agent ?? "", options.parentID);
      return this.projectThread(thread);
    });
  }

  async abort(id: string): Promise<boolean> {
    const managed = this.managed.get(id);
    if (managed?.starting && (!managed.turnId || managed.outcome)) {
      managed.interruptRequested = true;
      return true;
    }
    if (!managed?.turnId || managed.outcome) return false;
    managed.interruptRequested = true;
    await this.deliverInterrupt(id, managed);
    return true;
  }

  private async deliverInterrupt(id: string, managed: ManagedThread): Promise<void> {
    if (!managed.turnId || managed.outcome) return;
    const turnId = managed.turnId;
    const requests = managed.interrupts ??= new Map();
    let pending = requests.get(turnId);
    if (!pending) {
      pending = managed.rpc.request("turn/interrupt", { threadId: id, turnId }).then(() => {
        if (managed.turnId === turnId) managed.interruptRequested = false;
      }).catch(error => { requests.delete(turnId); throw error; });
      requests.set(turnId, pending);
    }
    await pending;
  }

  async compact(id: string): Promise<boolean> {
    const managed = this.managed.get(id);
    if (!managed || managed.rpcClosed) return false;
    await managed.rpc.request("thread/compact/start", { threadId: id });
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.reader?.close();
    this.reader = undefined;
    this.connectionPool.closeAll();
    for (const [id, managed] of this.managed) {
      managed.connectionLost = true;
      managed.abort.abort(new Error("Codex session runtime closed"));
      for (const waiter of managed.waiters) waiter();
      setBoundedMap(this.closedThreadStates, id, {
        ...(managed.outcome === undefined ? {} : { outcome: managed.outcome }),
        ...(managed.failureReason === undefined ? {} : { failureReason: managed.failureReason }),
        connectionLost: managed.connectionLost,
        ...(managed.turnId === undefined ? {} : { turnId: managed.turnId }),
      }, this.maxTrackedThreads);
    }
    this.authorities.clear();
    this.managed.clear();
    this.actors.clear();
    this.trustedThreads.clear();
    this.plans.clear();
    this.descriptorMaps.clear();
    this.loggedDescriptorWarnings.clear();
  }

  private readRpc(): CodexRpc {
    if (this.closed) throw new Error("Codex session runtime closed");
    if (!this.reader) {
      const env = this.options.env ?? process.env;
      const options = codexAppServerOptions(this.options.directory, undefined, env);
      if (!env.ROLEBOX_CODEX_COMMAND?.trim() && this.readerExecutable) options.command = this.readerExecutable;
      this.reader = this.options.rpcFactory?.() ?? new CodexAppServerClient(options);
    }
    return this.reader;
  }

  private withExecutionConnection<T>(origin: string | undefined, operation: (rpc: CodexRpc) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error("Codex session runtime closed");
    const authority = this.assertLaunchable(origin);
    return this.connectionPool.withConnection(authority, operation);
  }

  private async readThread(id: string): Promise<CodexRecord> {
    const managed = this.managed.get(id);
    const rpc = managed && !managed.rpcClosed && !managed.connectionLost ? managed.rpc : this.readRpc();
    const result = await rpc.request("thread/read", { threadId: id, includeTurns: false });
    const thread = this.requireThread(result);
    if (thread.id !== id) throw new Error("Codex returned a different thread identity");
    return thread;
  }

  private requireThread(result: CodexRecord): CodexRecord {
    const thread = codexRecord(result.thread);
    if (!thread || typeof thread.id !== "string" || thread.id.length === 0 ||
      typeof thread.cwd !== "string" || thread.cwd.length === 0 || !isAbsolute(thread.cwd)) {
      throw new Error("Codex returned invalid thread metadata");
    }
    return thread;
  }

  private matchesDirectory(thread: CodexRecord, directory?: string): boolean {
    return directory === undefined || resolve(text(thread.cwd)) === resolve(directory);
  }

  private projectThread(thread: CodexRecord): SessionInfo {
    return projectThreadRecord(thread, this.managed.get(text(thread.id))?.parentID);
  }

  private async pages(rpc: CodexRpc, method: string, params: CodexRecord): Promise<CodexRecord[]> {
    const result: CodexRecord[] = [];
    const pagination = createCodexPagination(method);
    let cursor: string | undefined;
    do {
      const page = await rpc.request(method, { ...params, ...(cursor ? { cursor } : {}) });
      if (!Array.isArray(page.data)) throw new Error(`Codex returned invalid pagination data for ${method}`);
      result.push(...records(page.data));
      cursor = readCodexNextCursor(page, pagination);
    } while (cursor);
    return result;
  }

  private async turns(id: string, thread: CodexRecord): Promise<CodexRecord[]> {
    const managed = this.managed.get(id);
    const rpc = managed && !managed.rpcClosed && !managed.connectionLost ? managed.rpc : this.readRpc();
    if (thread.historyMode === "paginated") {
      const turns = await this.pages(rpc, "thread/turns/list", { threadId: id, limit: 100, sortDirection: "asc", itemsView: "full" });
      for (const turn of turns) {
        if (turn.itemsView !== undefined && turn.itemsView !== "full") {
          const entries = await this.pages(rpc, "thread/items/list", { threadId: id, turnId: turn.id, limit: 100, sortDirection: "asc" });
          turn.items = entries.map(entry => entry.item);
        }
      }
      return turns;
    }
    return records(this.requireThread(await rpc.request("thread/read", { threadId: id, includeTurns: true })).turns);
  }

  private projectMessage(thread: CodexRecord, turn: CodexRecord, item: CodexRecord): Message | undefined {
    return projectMessageRecord(thread, turn, item, id => this.agentOf(id));
  }

  private descriptorMap(modelProvider?: string): Map<string, CodexAgentDescriptor> {
    let map = this.descriptorMaps.get(modelProvider);
    if (!map) {
      const options = modelProvider === undefined ? {} : { modelProvider };
      const collected = collectCodexAgentDescriptors(this.options.roles, options);
      for (const warning of collected.warnings) {
        if (this.loggedDescriptorWarnings.has(warning)) continue;
        this.loggedDescriptorWarnings.add(warning);
        this.log.warn(warning);
      }
      map = new Map(collected.agents.map(agent => [agent.roleId, agent]));
      this.descriptorMaps.set(modelProvider, map);
    }
    return map;
  }

  private descriptor(id?: string, modelProvider?: string): CodexAgentDescriptor | undefined {
    if (!id) return undefined;
    const descriptor = this.descriptorMap(modelProvider).get(id);
    if (!descriptor) throw new Error("The requested Codex rolebox agent is not installed");
    return descriptor;
  }

  private async workerConfig(descriptor?: CodexAgentDescriptor, parentReasoningEffort?: string): Promise<CodexRecord> {
    const result = await this.readRpc().request("config/read", { includeLayers: false, cwd: this.options.directory });
    return buildWorkerConfig(codexRecord(result.config) ?? {}, descriptor, parentReasoningEffort);
  }

  private async verifyWorkerTools(rpc: CodexRpc, threadId: string): Promise<void> {
    await verifyWorkerToolInventory(rpc, threadId);
  }

  private workerDescriptors(roleId?: string): CodexRecord[] {
    return buildWorkerDescriptors(this.descriptors, name => this.toolAllowed(roleId, name));
  }

  private toolAllowed(roleId: string | undefined, name: string): boolean {
    if (name === "graph_submit_outcome") return true;
    const role = roleId ? this.descriptor(roleId) : undefined;
    return role !== undefined && RESOURCE_TOOLS.has(name) && codexRoleToolAllowed(this.options.roles, roleId!, name);
  }

  private rememberManaged(thread: CodexRecord, rpc: CodexRpc, role: string, parentID?: string): void {
    const id = text(thread.id);
    this.managed.set(id, { rpc, role, parentID, thread, abort: new AbortController(), waiters: new Set() });
    this.pruneManagedThreads();
    setBoundedMap(this.actors, id, role, this.maxTrackedThreads);
    this.connectionPool.refresh(rpc);
  }

  private async dynamicCall(params: CodexRecord, rpc?: CodexRpc): Promise<unknown> {
    const id = text(params.threadId);
    const managed = this.managed.get(id);
    const name = text(params.tool);
    if (!managed || managed.rpc !== rpc || managed.connectionLost || !managed.turnId || managed.outcome || !WORKER_TOOLS.has(name) || !this.toolAllowed(managed.role, name) ||
      (params.namespace !== null && params.namespace !== undefined && params.namespace !== "") ||
      params.turnId !== managed.turnId) {
      return { success: false, contentItems: [{ type: "inputText", text: "This tool call is not bound to an authorized rolebox worker" }] };
    }
    const result = await this.inSession(id, () => this.factory.call(name, params.arguments, {
      sessionID: id, messageID: text(params.callId), agent: managed.role,
      directory: text(managed.thread.cwd), worktree: text(managed.thread.cwd), abort: managed.abort.signal,
      metadata() {}, async ask() { throw new Error("Interactive approval is unavailable for Codex graph workers"); },
    }));
    return projectDynamicToolResult(result);
  }

  private notification(method: string, params: CodexRecord, rpc?: CodexRpc): void {
    if (method === "rolebox/connectionClosed") {
      for (const entry of this.managed.values()) {
        if (entry.rpc !== rpc || entry.outcome) continue;
        entry.connectionLost = true;
        entry.abort.abort(new Error("Codex app-server connection lost"));
        for (const waiter of entry.waiters) waiter();
        entry.waiters.clear();
      }
      if (rpc) this.connectionPool.releaseByRpc(rpc);
      return;
    }
    const managed = this.managed.get(text(params.threadId));
    if (!managed || managed.rpc !== rpc) return;
    if (method === "turn/started") {
      const turnId = text(codexRecord(params.turn)?.id);
      if (turnId && turnId !== managed.turnId) {
        managed.turnId = turnId;
        managed.outcome = undefined;
        managed.failureReason = undefined;
        managed.abort = new AbortController();
        this.connectionPool.pause(managed.rpc);
        if (managed.interruptRequested) void this.deliverInterrupt(text(params.threadId), managed).catch(() => {});
      }
    } else if (method === "turn/completed") {
      const turn = codexRecord(params.turn);
      if (managed.turnId && turn?.id !== managed.turnId) return;
      const status = turn?.status;
      managed.outcome = status === "completed" ? "completed" : status === "interrupted" ? "interrupted" : "failed";
      const message = codexRecord(turn?.error)?.message;
      if (managed.outcome === "failed" && typeof message === "string") managed.failureReason = message;
      managed.abort.abort(new Error(`Codex turn ${managed.outcome}`));
      for (const waiter of managed.waiters) waiter();
      managed.waiters.clear();
      this.connectionPool.refresh(managed.rpc);
    } else if (method === "turn/plan/updated") {
      setBoundedMap(this.plans, text(params.threadId), records(params.plan).map((step, index) => ({
        id: String(index), content: text(step.step), status: text(step.status), priority: "medium",
      })), this.maxTrackedThreads);
    }
  }
}
