/**
 * DshSessionAdapter — ISessionClient adapter over the dsh session service
 * (`ctx.sessions`, a `SessionStore` from `@deepseek-ai/dsh-session`).
 *
 * Verified dsh surface (pinned `@deepseek-ai/dsh-session@0.2.2-rc.5`,
 * `docs/dsh-plugin-contract.md` §4.1):
 *
 *   SessionStore: create(id?, options?) → Session | get(id) → Session |
 *   undefined | list() → Session[] (creation order, oldest first) |
 *   fork(source, boundary?, childSessionId?) → Session | flush(session)
 *
 *   Session: id, seq, header (cwd, version, ...), snapshotEvents(fromSeq?,
 *   toSeqExclusive?) → readonly SessionEvent[], eventAt(seq), ownEvents(),
 *   surface, append(type, data, opts), deriveMessages(), requestHeader(),
 *   requestContext()
 *
 *   `Session` does NOT expose a public `events` array on the pinned host.
 *   Every event-log read in this module goes through the shared
 *   {@link sessionEvents} helper, which prefers `snapshotEvents()` and only
 *   falls back to a legacy/fixture `events` property when `snapshotEvents` is
 *   absent. Events carry the `{ type, seq, time: number, data }` envelope.
 *
 * Mapping notes:
 *
 *   - `list(directory)` filters sessions whose `header.cwd` matches the
 *     directory (dsh sessions are global — ids are not directory-scoped).
 *   - `messages` maps `deriveMessages()` dsh messages
 *     (`{ id, role, content: ContentBlock[], source }`) into rolebox
 *     `{ info, parts }` messages; ContentBlocks become text/reasoning/tool
 *     parts. A `tool-result` block is paired with its `tool-call` by call id:
 *     the call part is emitted once with the completed/error outcome, and the
 *     paired result block is not emitted again (so analytics count one tool
 *     part per call, and completed calls are not left marked running).
 *   - `todo` / `diff` are extracted best-effort from the session event log
 *     (`todo/write` latest whole-list snapshot and `tool/result` events; diffs
 *     honor an optional `messageID` boundary and keep the newest diff per file).
 *   - `status` is derived from the event log (`turn/start` / `turn/end`).
 *
 * Structural session shapes live in `session-types.ts`, pure event-log parsing
 * in `session-log.ts`, and message/session projections in `session-mapping.ts`;
 * this module keeps the `ISessionClient` adapter facade.
 *
 * Unsupported operations (dsh has no equivalent on this surface — each is a
 * documented graceful degradation, matching the Pi adapter's approach):
 *
 *   - `prompt` / `promptSync` — prompting is driven by the dsh agent loop
 *     (`ctx.agents` / agent inbox), not the SessionStore; return null.
 *   - `abort` — cancellation lives on `Agent.cancel(...)`, not the
 *     SessionStore; return false.
 *   - `compact` — dsh compaction is a data-level `surfaceOp: 'replace'`
 *     append on the session log, not an API; return false.
 *   - `children` — subagent child sessions are listed through
 *     `ctx.subagents.listChildren`, not the SessionStore; return [].
 *
 * The dsh session service is consumed structurally (duck-typed). This module
 * does NOT import `@deepseek-ai/dsh-session` or any `@deepseek-ai/*` package,
 * and MUST NOT import from an OpenCode host package.
 *
 * @module
 */

import { randomUUID } from "node:crypto";
import type { Logger } from "../../../../logger.ts";
import type { ILogObj } from "../../../../logger.ts";
import { createSubLogger } from "../../../../logger.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";
import { sessionEvents } from "./session-events.ts";
export { sessionEvents } from "./session-events.ts";
export type {
  DshMessageLike,
  DshPromptInjector,
  DshSessionAdapterOptions,
  DshSessionDataHandleLike,
  DshSessionDataLike,
  DshSessionEventLike,
  DshSessionLike,
  DshSessionStoreLike,
} from "./session-types.ts";
import type {
  DshSessionAdapterOptions,
  DshPromptInjector,
  DshSessionDataHandleLike,
  DshSessionDataLike,
  DshSessionLike,
  DshSessionStoreLike,
  DshMessageLike,
} from "./session-types.ts";
import { mapDshMessage, mapDshSessionInfo } from "./session-mapping.ts";
import {
  buildMessageTimes,
  buildToolCallNames,
  buildToolResults,
  collectDiffsFromText,
  eventMessageId,
  extractBlockText,
  isRecord,
  stripTrailingSep,
  toTodo,
} from "./session-log.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../../types.ts";

/**
 * ISessionClient adapter for the dsh platform, backed by a structural
 * `SessionStore` (the `ctx.sessions` service).
 */
export class DshSessionAdapter implements ISessionClient {
  private readonly _log: Logger<ILogObj>;
  private readonly _promptInjector?: DshPromptInjector;
  private readonly _sessionData?: DshSessionDataLike;
  private readonly _dataHandles = new Map<string, { data: DshSessionDataHandleLike; detach: () => void }>();
  private readonly _unsubscribeDisposed?: () => void;

  /**
   * @param store   - The dsh `SessionStore` service (`ctx.sessions`).
   * @param options - Optional logger name override + agent-injection seam.
   */
  constructor(
    public readonly store: DshSessionStoreLike,
    options?: DshSessionAdapterOptions,
  ) {
    this._log = createSubLogger(options?.loggerName ?? "dsh-session");
    this._promptInjector = options?.promptInjector;
    this._sessionData = options?.sessionData;
    this._unsubscribeDisposed = options?.onSessionDisposed?.((sessionId) => this.releaseSessionData(sessionId));
  }

  private releaseSessionData(sessionId: string): void {
    const entry = this._dataHandles.get(sessionId);
    if (!entry) return;
    this._dataHandles.delete(sessionId);
    try { entry.detach(); } catch { /* store already detached */ }
    void Promise.resolve(entry.data.close?.()).catch((error: unknown) => {
      this._log.debug("session data close failed", { sessionId, error: error instanceof Error ? error.message : String(error) });
    });
  }

  private publishSessionData(
    data: DshSessionDataHandleLike,
    directory: string | undefined,
    parentID?: string,
  ): SessionInfo | null {
    const prepare = this.store.prepare;
    const enter = this.store.enter;
    const announce = this.store.announce;
    if (!prepare || !enter || !announce) return null;
    let session: DshSessionLike;
    try {
      session = prepare.call(this.store, data, { mode: "create" });
    } catch (error) {
      void Promise.resolve(data.close?.()).catch(() => {});
      throw error;
    }
    return this._finishPublish(session, data, directory, parentID);
  }

  private _finishPublish(
    session: DshSessionLike,
    data: DshSessionDataHandleLike,
    directory: string | undefined,
    parentID?: string,
  ): SessionInfo {
    const enter = this.store.enter!;
    const announce = this.store.announce!;
    const detach = enter.call(this.store, session);
    try {
      announce.call(this.store, session);
    } catch (error) {
      detach();
      void Promise.resolve(data.close?.()).catch(() => {});
      throw error;
    }
    this._dataHandles.set(session.id, { data, detach });
    const info = mapDshSessionInfo(session, directory);
    if (parentID) info.parentID = parentID;
    return info;
  }

  private async createWithSessionData(options: {
    directory: string;
    parentID?: string;
  }): Promise<SessionInfo | null> {
    if (!this._sessionData) return null;
    const id = randomUUID();
    const meta: Record<string, unknown> = {};
    if (options.directory) meta.cwd = options.directory;
    if (options.parentID) meta.parentSession = options.parentID;
    const data = await this._sessionData.create(id, meta);
    return this.publishSessionData(data, options.directory, options.parentID);
  }

  private async forkWithSessionData(
    source: DshSessionLike,
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    const view = source.readonlyView?.();
    if (!view) return null;
    let boundary: number | undefined;
    if (options?.messageID !== undefined) {
      boundary = this.resolveBoundarySeq(source, options.messageID);
    } else if (typeof source.seq === "number" && source.seq > 0) {
      boundary = source.seq - 1;
    }
    if (boundary === undefined) return null;
    const childId = randomUUID();
    const meta = options?.directory ? { cwd: options.directory } : undefined;
    const data = await view.fork(childId, { at: boundary, ...(meta ? { meta } : {}) });
    return this.publishSessionData(data, options?.directory, id);
  }

  // ── Read methods ─────────────────────────────────────────────────────────

  /**
   * List sessions, optionally filtered to a working directory.
   * dsh sessions are global; when `directory` is provided only sessions whose
   * `header.cwd` matches it are returned.
   */
  async list(directory?: string): Promise<SessionInfo[]> {
    const sessions = this.store.list();
    const infos = sessions
      .filter(
        (s) => directory === undefined || this.matchesDirectory(s, directory),
      )
      .map((s) => mapDshSessionInfo(s, directory));
    infos.sort((a, b) => b.time.created - a.time.created);
    this._log.debug("list() returning sessions", { count: infos.length });
    return infos;
  }

  /**
   * Get a single session by ID. dsh session ids are global, so `directory`
   * is ignored for lookup (it only labels the returned SessionInfo).
   */
  async get(
    id: string,
    directory?: string,
  ): Promise<SessionInfo | null> {
    this._log.debug("get() looking up session", { id });
    const session = this.store.get(id);
    if (!session) return null;
    return mapDshSessionInfo(session, directory);
  }

  /**
   * Get messages for a session by mapping `deriveMessages()` into rolebox
   * `{ info, parts }` messages. ContentBlocks become text / reasoning / tool
   * parts. Unparseable sessions return [].
   */
  async messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    const session = this.store.get(id);
    if (!session) return [];

    let dshMessages: DshMessageLike[];
    try {
      dshMessages = session.deriveMessages();
    } catch (err) {
      this._log.debug("deriveMessages() failed", {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }

    const messageTimes = buildMessageTimes(sessionEvents(session));
    // rc.6 `ToolResultBlock` has no `name` (types.d.ts:68-74); resolve the
    // label and outcome by pairing each result's `toolCallId` with its
    // `tool-call`, so one tool part per call carries the completed/error state
    // instead of emitting a second part that double-counts analytics.
    const toolCallNames = buildToolCallNames(dshMessages);
    const toolResults = buildToolResults(dshMessages);
    const messages: Message[] = [];
    for (const m of dshMessages) {
      // The pinned host derives a tool result as its own `role: "tool"`
      // message carrying the top-level `toolCallId`; it is merged into the
      // paired tool-call part, so skip the standalone message. An unpaired
      // tool-role message is preserved with its own role by mapDshMessage.
      if (
        m.role === "tool" &&
        typeof m.toolCallId === "string" &&
        toolCallNames.has(m.toolCallId)
      ) {
        continue;
      }
      messages.push(
        mapDshMessage(m, id, messageTimes, toolCallNames, toolResults, this._log),
      );
    }
    if (options?.limit && options.limit > 0) {
      return messages.slice(-options.limit);
    }
    return messages;
  }

  /**
   * Get child sessions — unsupported on the dsh SessionStore.
   * Subagent child sessions are listed through `ctx.subagents.listChildren`
   * (a different service), so this always returns [].
   */
  async children(
    _id: string,
    _directory?: string,
  ): Promise<SessionInfo[]> {
    this._log.debug("children() is unsupported on dsh SessionStore — returning []");
    return [];
  }

  /**
   * Get todo items from the LATEST valid `todo/write` snapshot in the session
   * event log (`dsh-plugin-contract.md` §4.1 log-only event types).
   *
   * A `todo/write` event is a whole-list snapshot (`@deepseek-ai/dsh-tool-todo`
   * appends one per write and readers take the newest), not a delta, so older
   * snapshots are ignored rather than concatenated into history.
   */
  async todo(
    id: string,
    _directory?: string,
  ): Promise<Todo[]> {
    const session = this.store.get(id);
    if (!session) return [];

    const events = sessionEvents(session);
    for (let index = events.length - 1; index >= 0; index--) {
      const evt = events[index];
      if (evt.type !== "todo/write") continue;
      const data = evt.data;
      // rc.6 declares `todo/write` data as `{ todos: TodoItem[] }`
      // (dsh-session/lib/types/types.d.ts:315-317). Anything else is ignored.
      if (!isRecord(data) || !Array.isArray(data.todos)) continue;
      const todos: Todo[] = [];
      data.todos.forEach((item, itemIndex) => {
        const todo = toTodo(item, itemIndex);
        if (todo) todos.push(todo);
      });
      return todos;
    }
    return [];
  }

  /**
   * Get file diffs by scanning `tool/result` events up to an optional message
   * boundary, parsing their tool-result text output for JSON `{ file, before,
   * after, ... }` entries (mirrors the Pi adapter's diff extraction). When a
   * file is changed more than once, the newest diff wins.
   */
  async diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]> {
    const session = this.store.get(id);
    if (!session) return [];

    let boundarySeq: number | undefined;
    if (options?.messageID !== undefined) {
      boundarySeq = this.resolveBoundarySeq(session, options.messageID);
      if (boundarySeq === undefined) {
        this._log.debug("diff() messageID did not resolve to an event seq", {
          id,
          messageID: options.messageID,
        });
        return [];
      }
    }

    const diffsByFile = new Map<string, FileDiff>();
    for (const evt of sessionEvents(session)) {
      if (evt.type !== "tool/result") continue;
      if (
        boundarySeq !== undefined &&
        (typeof evt.seq !== "number" || evt.seq > boundarySeq)
      ) {
        continue;
      }
      const data = isRecord(evt.data) ? evt.data : {};
      const message = isRecord(data.message) ? data.message : {};
      const content = message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!isRecord(block)) continue;
        if (block.type === "tool-result") {
          collectDiffsFromText(extractBlockText(block.content), diffsByFile);
        } else if (block.type === "text" && typeof block.text === "string") {
          // Pinned host tool-role result messages carry text blocks directly.
          collectDiffsFromText(block.text, diffsByFile);
        }
      }
    }

    return [...diffsByFile.values()];
  }

  /**
   * Get the status of a session, derived from its event log: the last
   * `turn/start`/`turn/end` pair decides `busy` vs `idle`. Unknown sessions
   * return null.
   */
  async status(
    id: string,
    _directory?: string,
  ): Promise<SessionStatus | null> {
    const session = this.store.get(id);
    if (!session) return null;

    let lastStart = -1;
    let lastEnd = -1;
    sessionEvents(session).forEach((e, i) => {
      if (e.type === "turn/start") lastStart = i;
      if (e.type === "turn/end") lastEnd = i;
    });

    // No turn recorded at all → idle (nothing in flight).
    if (lastStart === -1) return { type: "idle" };
    return lastEnd > lastStart ? { type: "idle" } : { type: "busy" };
  }

  // ── Mutation methods ──────────────────────────────────────────────────────

  /**
   * Fork a session. The new session's id is assigned by dsh; the fork's
   * `parentID` is set to the source id. When `options.messageID` is provided
   * it is resolved to the rc.6 fork boundary — the inclusive source event
   * `seq` of the event carrying that message id (`types/index.d.ts:413`;
   * `lib/index.js:1858-1861`). An id that matches no event is refused
   * (`null`) rather than silently forking at the source's last event.
   */
  async fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    this._log.debug("fork() forking session", { id, options });
    const source = this.store.get(id);
    if (!source) {
      this._log.debug("fork() source session not found", { id });
      return null;
    }

    if (typeof this.store.fork !== "function") {
      try {
        return await this.forkWithSessionData(source, id, options);
      } catch (err) {
        this._log.warn("fork() failed", {
          id,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      }
    }

    let boundary: number | undefined;
    if (options?.messageID !== undefined) {
      boundary = this.resolveBoundarySeq(source, options.messageID);
      if (boundary === undefined) {
        this._log.debug("fork() messageID did not resolve to an event seq", {
          id,
          messageID: options.messageID,
        });
        return null;
      }
    }

    try {
      const forked = this.store.fork(source, boundary);
      const info = mapDshSessionInfo(forked, options?.directory);
      info.parentID = id;
      return info;
    } catch (err) {
      this._log.warn("fork() failed", {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Create a new session via the dsh SessionStore.
   *
   * rc.6 folds `meta.cwd` / `meta.parentSession` into the persisted
   * `SessionHeader` (`types/types.d.ts:84-100`; `lib/index.js:1653-1663`); a
   * top-level `{directory}` is ignored. `directory` is therefore forwarded as
   * `meta.cwd` — so `header.cwd`, and thus `list(directory)` filtering, agree —
   * and `parentID` as `meta.parentSession` for durable lineage across reload.
   * Both are also recorded on the returned SessionInfo. Returns null when dsh
   * rejects creation.
   */
  async create(options: {
    directory: string;
    agent?: string;
    parentID?: string;
  }): Promise<SessionInfo | null> {
    this._log.debug("create() creating session", { options });
    try {
      if (typeof this.store.create !== "function") {
        return await this.createWithSessionData(options);
      }
      const meta: { cwd?: string; parentSession?: string } = {};
      if (options.directory) meta.cwd = options.directory;
      if (options.parentID) meta.parentSession = options.parentID;
      const createOptions = Object.keys(meta).length > 0 ? { meta } : undefined;
      const session = this.store.create(undefined, createOptions);
      const info = mapDshSessionInfo(session, options.directory);
      // Mirror the durable `header.parentSession` recorded above.
      if (options.parentID) info.parentID = options.parentID;
      return info;
    } catch (err) {
      this._log.debug("create() failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * Abort a running session — unsupported on the dsh SessionStore.
   * dsh cancellation lives on the agent (`Agent.cancel(cause, opts)`), which
   * is not reachable through this surface; return false.
   */
  async abort(_id: string): Promise<boolean> {
    this._log.debug("abort() is unsupported on dsh SessionStore — returning false");
    return false;
  }

  /**
   * Compact a session's context — unsupported. dsh compaction is a
   * data-level `surfaceOp: 'replace'` append on the session log, not a
   * SessionStore API; return false.
   */
  async compact(_id: string): Promise<boolean> {
    this._log.debug("compact() is unsupported on dsh SessionStore — returning false");
    return false;
  }

  /**
   * Prompt a session asynchronously (fire-and-forget).
   *
   * The dsh SessionStore has no `prompt`: prompting is driven by the live
   * agent loop. When the adapter was constructed with a {@link DshPromptInjector}
   * (the plugin wires one from the optional `ctx.agents` live-agent registry),
   * this routes the prompt's text into the target session's agent — the dsh
   * equivalent of opencode/Pi's `sessionClient.prompt` used by graph-notify to
   * deliver a `<system-reminder>` to the orchestrator. The injector selects the
   * delivery member from `options.noReply` (matching opencode/Pi
   * `triggerTurn = !noReply`): `true` uses the non-waking `inject` member,
   * `false` uses a waking `steer`/`followup` member, `undefined` keeps the
   * legacy best-effort preference (rc.6 runtime-types.d.ts:110-132).
   *
   * No injector (or an injection that fails / finds no live agent) degrades
   * cleanly: the reminder is dropped the same way a missing emperor session is
   * dropped (the graph notification source logs a degraded marker), and the
   * adapter returns `null` to signal the caller no prompt was enqueued.
   */
  async prompt(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      fromLoop?: boolean;
    },
  ): Promise<{ id: string } | null> {
    if (this._promptInjector) {
      const text = (options.parts ?? [])
        .map((p) => (typeof p.text === "string" ? p.text : ""))
        .join("");
      if (text) {
        try {
          const result = await this._promptInjector.inject(id, text, {
            agent: options.agent,
            noReply: options.noReply,
          });
          if (result) {
            this._log.debug("prompt() injected via dsh agent seam", { id });
            return result;
          }
        } catch (err) {
          this._log.debug("prompt() injector failed", {
            id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    this._log.debug("prompt() degraded to null on dsh", { id, hasInjector: this._promptInjector !== undefined });
    return null;
  }

  /**
   * Prompt a session synchronously — unsupported (see `prompt`); return null.
   */
  async promptSync(
    _id: string,
    _options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    this._log.debug("promptSync() is unsupported on dsh SessionStore — returning null");
    return null;
  }

  // ── Mapping helpers ───────────────────────────────────────────────────────

  /**
   * Resolve a rolebox message id to the rc.6 fork boundary — the inclusive
   * source event `seq` of the event that carries that message. rc.6 `fork`
   * takes a numeric seq, not a message id (`types/index.d.ts:413`;
   * `lib/index.js:1858-1861`), so a caller's `messageID` must be mapped
   * through the event log first. Scans the REAL rc.6 event data shapes
   * (`types/types.d.ts:262,278,306`) via {@link eventMessageId}.
   *
   * @returns The matching event's `seq`, or `undefined` when no event carries
   *   the given message id (the caller decides how to degrade).
   */
  private resolveBoundarySeq(
    session: DshSessionLike,
    messageID: string,
  ): number | undefined {
    for (const evt of sessionEvents(session)) {
      if (
        eventMessageId(evt) === messageID &&
        typeof evt.seq === "number" &&
        Number.isSafeInteger(evt.seq) &&
        evt.seq >= 0
      ) {
        return evt.seq;
      }
    }
    return undefined;
  }

  /** True when the session's `header.cwd` matches the given directory. */
  private matchesDirectory(session: DshSessionLike, directory: string): boolean {
    const cwd = session.header?.cwd;
    if (typeof cwd !== "string") return false;
    return stripTrailingSep(cwd) === stripTrailingSep(directory);
  }
}
