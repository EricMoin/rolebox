/**
 * PiSessionAdapter — ISessionClient adapter for the Pi (plugin) platform.
 *
 * Pi does NOT expose a programmatic session management API to extensions.
 * Extensions get an ExtensionContext (ctx) which has ctx.sessionManager
 * for the CURRENT session only. This adapter provides graceful degradation
 * for all unsupported operations and filesystem-backed reading for
 * session data by scanning Pi JSONL session files.
 *
 * Current Pi hosts (1.9.x) store one session per JSONL file under the
 * workspace directory derived from the session cwd:
 *   {sessionsRoot}/--{cwd-with-[/\:]→- and one leading separator stripped}--/
 *     {ISO-timestamp-with-[:.]→-}_{sessionId}.jsonl
 * A file starts with a v3 `{type:"session", version:3, id, timestamp, cwd}`
 * header followed by typed entries (`type:"message"`, model_change, compaction,
 * ...). Bodies are parsed with the host's public `parseSessionEntries` and
 * `buildSessionProjection`; forking uses `SessionManager.open` /
 * `createBranchedSession` / `forkFrom`.
 *
 * The native file layout / lookup / read boundary lives in
 * `session-catalog.ts`; pure transcript projections live in
 * `session-transcript.ts`; metadata projection lives in `session-info.ts`.
 *
 * The optional pi host package is imported **type-only** at module scope; its
 * session API is loaded lazily through `loadPiSessionHost()` only when a native
 * session body is read or forked. This module MUST NOT statically value-import
 * the host and MUST NOT import from any opencode SDK.
 *
 * @module
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Logger } from "../../../../logger.ts";
import type { ILogObj } from "../../../../logger.ts";
import { createSubLogger } from "../../../../logger.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../../types.ts";
import { getSidecarPath, readSession } from "./sidecar-persister.ts";
import { isValidSessionId } from "./session-id.ts";
import { applyPiTranscriptEvent } from "./message-reducer.ts";
import {
  loadPiSessionHost,
  parsePiSessionFilename,
  readPiSessionHeader,
  type PiNativeSessionData,
} from "./native-session.ts";
import { PiSessionCatalog, expandPiSessionPath } from "./session-catalog.ts";
import { buildPiSessionInfo } from "./session-info.ts";
import {
  deriveSessionStatus,
  extractDiffsFromMessages,
  extractTodosFromMessages,
  hasInFlightToolPart,
} from "./session-transcript.ts";

export { hasInFlightToolPart };

/**
 * ISessionClient adapter for the Pi platform.
 *
 * Supports read-only session operations via filesystem scanning
 * of Pi's JSONL session directory, plus filesystem-backed forking
 * (copying a session JSONL to a new id). The remaining mutation
 * methods (prompt, promptSync, create, abort) remain unsupported
 * and return null/false.
 */
export class PiSessionAdapter implements ISessionClient {
  private _log: Logger<ILogObj>;
  private readonly _catalog: PiSessionCatalog;
  /**
   * Directory where Pi stores session JSONL files when a string override was
   * supplied. A dynamic provider keeps this undefined and resolves at call
   * time through the catalog.
   */
  public readonly sessionDir?: string;

  constructor(
    /**
     * Directory where Pi stores session JSONL files (the host's `sessions`
     * root, containing one `--<encoded-cwd>--` subdirectory per workspace).
     * When omitted, resolved at call time from `PlatformPaths` so
     * `$PI_CODING_AGENT_DIR` is honored.
     */
    sessionDir?: string | (() => string | undefined),
  ) {
    this.sessionDir = typeof sessionDir === "string" ? sessionDir : undefined;
    this._log = createSubLogger("pi-session");
    this._catalog = new PiSessionCatalog(sessionDir, this._log);
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  /** Resolve the configured session directory (kept for adapter-local callers/tests). */
  private _resolvedDir(): string {
    return this._catalog.resolvedDir();
  }

  private _findSessionFile(
    id: string,
    directory?: string,
  ): string | null {
    return this._catalog.findSessionFile(id, directory);
  }

  private async _readSession(
    filePath: string,
  ): Promise<PiNativeSessionData | null> {
    return this._catalog.readSessionFile(filePath);
  }

  private _resolveParentId(data: PiNativeSessionData): string | undefined {
    const parentSessionPath = data.parentSessionPath;
    if (!parentSessionPath) return undefined;
    const parentPath = expandPiSessionPath(parentSessionPath);
    if (existsSync(parentPath)) {
      const header = readPiSessionHeader(parentPath);
      if (header?.id && header.id.length > 0) return header.id;
    }
    const fromName = parsePiSessionFilename(basename(parentPath)).id;
    return fromName.length > 0 ? fromName : undefined;
  }

  private _buildSessionInfo(
    id: string,
    messages: readonly Message[],
    directory: string | undefined,
    metadata?: {
      createdAt?: number;
      updatedAt?: number;
      model?: string;
      sessionName?: string;
    },
  ): SessionInfo {
    return buildPiSessionInfo(id, messages, directory, metadata);
  }

  private _sessionInfoFromData(
    data: PiNativeSessionData,
    directory?: string,
  ): SessionInfo {
    const headerCwd =
      typeof data.header.cwd === "string" && data.header.cwd.length > 0
        ? data.header.cwd
        : undefined;
    return buildPiSessionInfo(
      data.id,
      data.messages,
      headerCwd ?? directory ?? basename(dirname(data.filePath)),
      {
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        ...(data.model !== undefined ? { model: data.model } : {}),
        ...(data.sessionName !== undefined
          ? { sessionName: data.sessionName }
          : {}),
      },
      this._resolveParentId(data),
    );
  }

  // ── Unsupported methods ─────────────────────────────────────────────────

  /**
   * Pi doesn't allow extensions to prompt sessions — return null.
   */
  async prompt(
    _id: string,
    _options: {
      parts: Array<{ type: string; text: string }>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
    },
  ): Promise<{ id: string } | null> {
    this._log.debug("prompt() is unsupported on Pi — returning null");
    return null;
  }

  /**
   * Pi doesn't allow extensions to prompt sessions — return null.
   */
  async promptSync(
    _id: string,
    _options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    this._log.debug("promptSync() is unsupported on Pi — returning null");
    return null;
  }

  /**
   * Pi manages session lifecycle internally — return null.
   */
  async create(
    _options: {
      directory: string;
      agent?: string;
      parentID?: string;
    },
  ): Promise<SessionInfo | null> {
    this._log.debug("create() is unsupported on Pi — returning null");
    return null;
  }

  /**
   * Pi manages session lifecycle internally — return false.
   */
  async abort(_id: string): Promise<boolean> {
    this._log.debug("abort() is unsupported on Pi — returning false");
    return false;
  }

  /**
   * Pi does not support session compaction — always returns false.
   */
  async compact(_id: string): Promise<boolean> {
    this._log.debug("compact() is unsupported on Pi — returning false");
    return false;
  }

  /**
   * Fork a session by writing a new native host session file in the same
   * workspace directory.
   *
   * Uses the host's `SessionManager.createBranchedSession` for conversations
   * so the fork is a valid current-format v3 session with a timestamp-prefixed
   * file name and `parentSession` header. When `options.messageID` is provided,
   * the fork keeps the branch up to and including that entry; when it is not
   * found, the full active branch is copied.
   *
   * Returns a fresh SessionInfo derived from the new file, or null only when
   * the source session file does not exist / cannot be forked.
   */
  async fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    if (!isValidSessionId(id)) return null;
    this._log.debug("fork() forking session", { id, options });

    const sourcePath = this._findSessionFile(id, options?.directory);
    if (!sourcePath) {
      this._log.debug("fork() source session not found", { id });
      return null;
    }

    let host;
    try {
      host = await loadPiSessionHost();
    } catch (error) {
      this._log.warn("fork() Pi host session API unavailable", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    let manager;
    try {
      manager = host.SessionManager.open(sourcePath, dirname(sourcePath));
    } catch (error) {
      this._log.debug("fork() failed to open source session", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    const header = manager.getHeader();
    if (!header) return null;

    let targetLeafId: string | undefined;
    if (options?.messageID) {
      const target = manager
        .getBranch()
        .find((entry) => entry.id === options.messageID);
      if (target) {
        targetLeafId = target.id;
      } else {
        this._log.debug("fork() messageID not found — copying full session", {
          messageID: options.messageID,
        });
      }
    }

    const leafId = targetLeafId ?? manager.getLeafId() ?? undefined;
    const sessionDir = dirname(sourcePath);
    const targetCwd =
      typeof header.cwd === "string" && header.cwd.length > 0
        ? header.cwd
        : process.cwd();

    let forkPath: string | undefined;
    try {
      if (leafId !== undefined && manager.getEntries().length > 0) {
        forkPath = manager.createBranchedSession(leafId);
      }
      if (!forkPath || !existsSync(forkPath)) {
        if (manager.getEntries().length === 0) {
          const forked = host.SessionManager.forkFrom(
            sourcePath,
            targetCwd,
            sessionDir,
          );
          forkPath = forked.getSessionFile();
        } else {
          // createBranchedSession defers writing when the retained branch has
          // no user/assistant message. Persist the selected branch ourselves in
          // the host v3 format so truncation is still honored.
          const branch = manager.getBranch(leafId);
          if (branch.length === 0) return null;
          const newId = randomUUID();
          const timestamp = new Date().toISOString();
          const fileTimestamp = timestamp.replace(/[:.]/g, "-");
          if (!existsSync(sessionDir)) mkdirSync(sessionDir, { recursive: true });
          forkPath = join(sessionDir, `${fileTimestamp}_${newId}.jsonl`);
          const forkHeader = {
            type: "session",
            version: host.CURRENT_SESSION_VERSION,
            id: newId,
            timestamp,
            cwd: targetCwd,
            parentSession: resolve(sourcePath),
          };
          const lines = [JSON.stringify(forkHeader)];
          for (const entry of branch) {
            lines.push(JSON.stringify(entry));
          }
          writeFileSync(forkPath, lines.join("\n") + "\n", {
            encoding: "utf-8",
            flag: "wx",
          });
        }
      }
    } catch (error) {
      this._log.debug("fork() failed to create fork file", {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    if (!forkPath) return null;
    const data = await this._readSession(forkPath);
    if (!data) return null;
    const info = this._sessionInfoFromData(data, options?.directory);
    info.parentID = id;

    this._log.debug("fork() created fork", { newId: info.id, forkPath });
    return info;
  }

  // ── Filesystem-backed read methods ─────────────────────────────────────

  /**
   * List sessions by scanning Pi JSONL session files.
   *
   * When `directory` is provided, scans only that workspace's encoded
   * directory; otherwise scans the session root and one level of workspace
   * subdirectories. Session ids come from the v3 header.
   */
  async list(directory?: string): Promise<SessionInfo[]> {
    const scanDirs = this._catalog.candidateWorkspaceDirs(directory);
    this._log.debug("list() scanning session directory", { scanDirs });

    const results: SessionInfo[] = [];
    const seenFiles = new Set<string>();
    const shouldRecurse = !directory;
    const root = resolve(this._catalog.resolvedDir());
    for (const scanDir of scanDirs) {
      if (!existsSync(scanDir)) continue;
      for (const filePath of this._catalog.scanSessionFilePaths(scanDir, shouldRecurse)) {
        if (seenFiles.has(filePath)) continue;
        seenFiles.add(filePath);
        const confined = this._catalog.confineSessionPath(filePath, root);
        if (!confined) {
          this._log.warn("Skipping session file path outside session root", { filePath });
          continue;
        }
        const data = await this._readSession(confined);
        if (!data) continue;
        results.push(this._sessionInfoFromData(data, directory));
      }
    }

    // Sort by created time descending (newest first).
    results.sort((a, b) => b.time.created - a.time.created);
    this._log.debug("list() returning sessions", { count: results.length });
    return results;
  }

  /**
   * Get a single session by ID.
   * Searches workspace subdirectories (or a specific directory if provided).
   * Falls back to the retained rolebox sidecar when no Pi-native session
   * file exists (sub-agent transcripts spawned via child processes).
   */
  async get(
    id: string,
    directory?: string,
  ): Promise<SessionInfo | null> {
    if (!isValidSessionId(id)) {
      this._log.warn("get() rejected unsafe session id", { id });
      return null;
    }
    this._log.debug("get() looking up session", { id, directory });

    const filePath = this._findSessionFile(id, directory);
    if (!filePath) {
      const sidecarMessages = await this._messagesFromSidecar(id);
      if (sidecarMessages !== null && sidecarMessages.length > 0) {
        this._log.debug("get() fell back to retained sidecar", { id });
        return this._buildSessionInfo(id, sidecarMessages, directory);
      }
      this._log.debug("Session not found", { id });
      return null;
    }

    const data = await this._readSession(filePath);
    if (!data) return null;
    return this._sessionInfoFromData(data, directory);
  }

  /**
   * Get messages for a session by parsing its JSONL file.
   * Optionally limits the number of messages returned.
   *
   * Falls back to the retained rolebox sidecar
   * (`.rolebox/pi-sessions/{id}.jsonl`) when the session has no Pi-native
   * session file — this is how sub-agent transcripts survive after their
   * child exits (see sidecar-persister.ts).
   */
  async messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    if (!isValidSessionId(id)) {
      this._log.warn("messages() rejected unsafe session id", { id });
      return [];
    }
    this._log.debug("messages() reading session", { id, options });

    const filePath = this._findSessionFile(id, options?.directory);
    if (!filePath) {
      const sidecarMessages = await this._messagesFromSidecar(id);
      if (sidecarMessages !== null) {
        if (options?.limit && options.limit > 0) {
          return sidecarMessages.slice(-options.limit);
        }
        return sidecarMessages;
      }
      this._log.debug("Session not found for messages", { id });
      return [];
    }

    const data = await this._readSession(filePath);
    if (!data) return [];
    const messages = data.messages;
    if (options?.limit && options.limit > 0) {
      return messages.slice(-options.limit);
    }
    return messages;
  }

  /**
   * Get child sessions — unsupported on Pi.
   *
   * Pi stores each session as a single JSONL file; parent linkage lives in the
   * header (`parentSession`) rather than a queryable child list.
   */
  async children(
    _id: string,
    _directory?: string,
  ): Promise<SessionInfo[]> {
    this._log.debug("children() is unsupported on Pi — returning []");
    return [];
  }

  /**
   * Get todo items from a session's transcript.
   * Extracts structured todo lists carried by message/tool payloads.
   */
  async todo(
    id: string,
    directory?: string,
  ): Promise<Todo[]> {
    if (!isValidSessionId(id)) return [];
    this._log.debug("todo() extracting from session", { id });

    const filePath = this._findSessionFile(id, directory);
    if (!filePath) return [];

    const data = await this._readSession(filePath);
    if (!data) return [];
    return extractTodosFromMessages(data.messages);
  }

  /**
   * Get file diffs from a session's messages.
   * Searches message parts for tool call results containing file diffs.
   * Optionally filters by messageID.
   */
  async diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]> {
    if (!isValidSessionId(id)) return [];
    this._log.debug("diff() extracting from session", { id, options });

    const filePath = this._findSessionFile(id, options?.directory);
    if (!filePath) return [];

    const data = await this._readSession(filePath);
    if (!data) return [];
    return extractDiffsFromMessages(data.messages, options?.messageID);
  }

  /**
   * Get the status of a session.
   * Derives status from the session's message content.
   * Returns "idle" for sessions with complete messages,
   * "busy" if the last message has in-flight tool work.
   * Falls back to the retained sidecar for sessions without a
   * Pi-native file (sub-agent transcripts).
   */
  async status(
    id: string,
    directory?: string,
  ): Promise<SessionStatus | null> {
    if (!isValidSessionId(id)) return null;
    this._log.debug("status() for session", { id });

    const filePath = this._findSessionFile(id, directory);
    if (!filePath) {
      const sidecarMessages = await this._messagesFromSidecar(id);
      if (sidecarMessages === null || sidecarMessages.length === 0) return null;
      return this._deriveStatus(sidecarMessages);
    }

    const data = await this._readSession(filePath);
    if (!data || data.messages.length === 0) return null;
    return this._deriveStatus(data.messages);
  }

  // ── Sidecar fallback (retained sub-agent transcripts) ────────────────────

  /**
   * Read messages from the retained rolebox sidecar for a session.
   * Returns `null` when no sidecar exists (session genuinely unknown) or the
   * id is unsafe, otherwise replays the raw pi JSON events into Message
   * objects.
   */
  private async _messagesFromSidecar(id: string): Promise<Message[] | null> {
    if (!isValidSessionId(id)) return null;
    let sidecarPath: string;
    try {
      sidecarPath = getSidecarPath(id);
    } catch {
      this._log.warn("Rejected unsafe session sidecar id", { id });
      return null;
    }
    if (!existsSync(sidecarPath)) return null;

    this._log.debug("Reading messages from retained sidecar", {
      id,
      sidecarPath,
    });
    const events = await readSession(id);
    if (!events || events.length === 0) return [];

    const messages: Message[] = [];
    for (const rawEvent of events) {
      if (typeof rawEvent !== "object" || rawEvent === null || Array.isArray(rawEvent)) continue;
      applyPiTranscriptEvent(messages, rawEvent as Record<string, unknown>);
    }
    return messages;
  }

  /** Derive a SessionStatus from parsed messages (shared by status paths). */
  private _deriveStatus(messages: Message[]): SessionStatus | null {
    return deriveSessionStatus(messages);
  }
}
