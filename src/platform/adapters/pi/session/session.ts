/**
 * PiSessionAdapter — ISessionClient adapter for the Pi (plugin) platform.
 *
 * Pi does NOT expose a programmatic session management API to extensions.
 * Extensions get an ExtensionContext (ctx) which has ctx.sessionManager
 * for the CURRENT session only. This adapter provides graceful degradation
 * for all unsupported operations and filesystem-backed reading for
 * session data by scanning Pi JSONL session files.
 *
 * Pi stores sessions as JSONL files organized by workspace path within
 * the session directory. Each JSONL file represents one session, with one
 * JSON object per line (each line is a message).
 *
 * Session directory structure:
 *   {sessionDir}/{workspace-dir-name}/{sessionId}.jsonl
 *
 * The optional pi host package is imported **type-only**, so the event vocabulary this
 * replayer switches on is compiler-checked while the import erases at build time. This
 * module MUST NOT value-import the host and MUST NOT import from any opencode SDK.
 *
 * @module
 */

import { readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename, extname, dirname, resolve, sep } from "node:path";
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
import type { Part, MessageInfo } from "../../../../session/types.ts";
import type {
  PiJsonEventType,
  PiRuntimeOnlyEventType,
} from "../hooks/event-bridge.ts";
import { readSession } from "./sidecar-persister.ts";
import {
  assertPathWithinRoot,
  assertSafeSessionId,
  isValidSessionId,
} from "./session-id.ts";
import { piPlatformPaths } from "../../../paths.ts";
import { applyPiTranscriptEvent } from "./message-reducer.ts";

/**
 * Resolve the default Pi session directory from `PlatformPaths`
 * (`$PI_CODING_AGENT_DIR/sessions` or `~/.pi/agent/sessions`).
 */
function defaultPiSessionDir(): string {
  return piPlatformPaths().sessionsDir ?? join(homedir(), ".pi", "agent", "sessions");
}

/**
 * Separator character used by Pi to encode paths into
 * workspace directory names.
 */
const PI_PATH_SEPARATOR = ";";

/**
 * Safely expand a file path, handling the ~ prefix.
 */
function expandPath(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) {
    return join(homedir(), p.slice(2));
  }
  if (p.startsWith("~")) {
    return join(homedir(), p.slice(1));
  }
  return p;
}

/**
 * Derive the Pi workspace directory name from an absolute path.
 * Pi replaces path separators with ";" in workspace directory names.
 * E.g., "/path/to/project" becomes ";path;to;project".
 */
function workspaceDirFromPath(absPath: string): string {
  // Normalize, strip leading slash, replace remaining slashes with separator.
  const normalized = absPath.replace(/^\/+/, "");
  const result = PI_PATH_SEPARATOR + normalized.split("/").join(PI_PATH_SEPARATOR);
  return result;
}

/**
 * Return true when a message contains any tool part whose state is
 * 'pending' or 'running' — i.e. an active tool/shell command.
 *
 * Mirrors the tool-part state vocabulary in src/session/types.ts
 * (ToolPart.state.status: "pending" | "running" | "completed" | "error").
 * Used by status() to avoid deriving a false 'idle' while a node executes
 * shell commands, regardless of the message's `time.completed`.
 */
export function hasInFlightToolPart(msg?: Message): boolean {
  if (!msg?.parts) return false;
  return msg.parts.some((p) => {
    if (p.type !== "tool") return false;
    const tool = p as { state?: { status?: string } };
    const status = tool.state?.status;
    return status === "pending" || status === "running";
  });
}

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

  constructor(
    /**
     * Directory where Pi stores session JSONL files. When omitted, resolved at
     * call time from `PlatformPaths` so `$PI_CODING_AGENT_DIR` is honored.
     */
    public readonly sessionDir?: string,
  ) {
    this._resolvedOverride = sessionDir;
    this._log = createSubLogger("pi-session");
  }

  private readonly _resolvedOverride?: string;

  // ── Private helpers ──────────────────────────────────────────────────────

  /**
   * Resolve the session directory, expanding ~ if present.
   */
  private _resolvedDir(): string {
    return expandPath(this._resolvedOverride ?? defaultPiSessionDir());
  }

  /**
   * Get the workspace subdirectory path for a given working directory.
   * When directory is not provided, returns the root session dir.
   */
  private _workspacePath(directory?: string): string {
    const base = this._resolvedDir();
    if (!directory) return base;
    return join(base, workspaceDirFromPath(directory));
  }

  /**
   * Parse a JSONL file into an array of Message objects.
   * Each line of the JSONL file should be a valid JSON object
   * representing a Message (with `info` and `parts` fields).
   * Lines that fail to parse are skipped with a debug log.
   */
  private _parseMessages(filePath: string): Message[] {
    if (!existsSync(filePath)) {
      this._log.debug("Session file not found", { filePath });
      return [];
    }

    const raw = readFileSync(filePath, "utf-8");
    const lines = raw.split("\n").filter((l) => l.trim().length > 0);
    const messages: Message[] = [];

    for (let i = 0; i < lines.length; i++) {
      try {
        const parsed = JSON.parse(lines[i]);
        if (parsed && typeof parsed === "object") {
          messages.push(parsed as Message);
        }
      } catch {
        this._log.debug("Failed to parse JSONL line", {
          filePath,
          line: i + 1,
        });
      }
    }

    return messages;
  }

  /**
   * Build a SessionInfo from parsed messages and session ID.
   * Extracts metadata from the messages: title from first user message,
   * timestamps from first/last messages, model from any message.
   */
  private _buildSessionInfo(
    id: string,
    messages: Message[],
    workspaceDir: string,
    directory?: string,
  ): SessionInfo {
    const first = messages[0];
    const last = messages[messages.length - 1];

    // Derive title from the first user message text.
    let title = id;
    if (first) {
      const userPart = first.parts?.find(
        (p) => p.type === "text" && "text" in p,
      ) as { text?: string } | undefined;
      if (userPart?.text) {
        title = userPart.text.slice(0, 80).replace(/\n/g, " ").trim() || id;
      }
    }

    // Find modelID from the first message that specifies one.
    const firstWithModel = messages.find((m) => m.info?.modelID);
    const version = firstWithModel?.info?.modelID ?? "1.0";

    return {
      id,
      directory: directory ?? workspaceDir,
      parentID: undefined,
      summary: {
        additions: 0,
        deletions: 0,
        files: 0,
        diffs: [],
      },
      title,
      version,
      time: {
        created: first?.info?.time?.created ?? Date.now(),
        updated: last?.info?.time?.created ?? Date.now(),
      },
    };
  }

  /**
   * List all JSONL session files in a given directory.
   * When `recurse` is true (root dir), also scans one level of
   * workspace subdirectories.
   * Returns a generator of { id, filePath } pairs.
   */
  private *_scanSessionFiles(
    scanDir: string,
    recurse?: boolean,
  ): Generator<{ id: string; filePath: string }> {
    if (!existsSync(scanDir)) return;

    const entries = readdirSync(scanDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && extname(entry.name) === ".jsonl") {
        const id = basename(entry.name, ".jsonl");
        yield { id, filePath: join(scanDir, entry.name) };
      }
    }

    // When recursing, scan one level deep into workspace subdirectories.
    if (recurse) {
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const subDir = join(scanDir, entry.name);
        const subEntries = readdirSync(subDir, { withFileTypes: true });
        for (const subEntry of subEntries) {
          if (subEntry.isFile() && extname(subEntry.name) === ".jsonl") {
            const id = basename(subEntry.name, ".jsonl");
            yield { id, filePath: join(subDir, subEntry.name) };
          }
        }
      }
    }
  }

  /**
   * Find a session file by ID across all workspace subdirectories
   * (or within a specific workspace directory if provided).
   *
   * Rejects unsafe session ids and ensures every candidate path stays inside
   * the session root.
   */
  private _findSessionFile(
    id: string,
    directory?: string,
  ): string | null {
    if (!isValidSessionId(id)) {
      this._log.warn("Rejected unsafe session id", { id });
      return null;
    }
    const base = this._resolvedDir();
    if (!existsSync(base)) return null;

    const root = resolve(base);
    const withinRoot = (candidate: string): string | null => {
      try {
        const resolved = assertPathWithinRoot(root, candidate);
        const rel = resolved.slice(root.length + 1);
        // Session files live at `<root>/<workspace>/<id>.jsonl` or `<root>/<id>.jsonl`.
        if (rel.includes(sep) && rel.split(sep).length > 2) return null;
        return resolved;
      } catch {
        this._log.warn("Rejected session file path outside session root", {
          id,
          candidate,
        });
        return null;
      }
    };

    // If directory is specified, check only that workspace dir.
    if (directory) {
      const wsDir = this._workspacePath(directory);
      const candidate = withinRoot(join(wsDir, `${id}.jsonl`));
      if (candidate && existsSync(candidate)) return candidate;
      return null;
    }

    // Otherwise scan all workspace subdirectories.
    const entries = readdirSync(base, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const candidate = withinRoot(join(base, entry.name, `${id}.jsonl`));
      if (candidate && existsSync(candidate)) return candidate;
    }

    return null;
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
   * Fork a session by copying its JSONL file to a new session id within
   * the same workspace directory.
   *
   * When `options.messageID` is provided, the fork keeps only the messages
   * up to and including that message (truncated prefix). When the messageID
   * is not found in the source session, no truncation is applied and all
   * messages are copied.
   *
   * Returns a fresh SessionInfo derived from the copied file, or null only
   * when the source session file does not exist.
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

    const sourceMessages = this._parseMessages(sourcePath);

    // Truncate at the given messageID — keep messages up to and including it.
    let forkMessages = sourceMessages;
    if (options?.messageID) {
      const idx = sourceMessages.findIndex(
        (m) => m.info?.id === options.messageID,
      );
      if (idx === -1) {
        this._log.debug("fork() messageID not found — copying full session", {
          messageID: options.messageID,
        });
      } else {
        forkMessages = sourceMessages.slice(0, idx + 1);
      }
    }

    // Write the fork as a new session file next to the source (same workspace dir).
    const newId = randomUUID();
    const forkPath = join(dirname(sourcePath), `${newId}.jsonl`);
    const lines = forkMessages.map((m) => JSON.stringify(m)).join("\n");
    writeFileSync(forkPath, lines ? lines + "\n" : "", "utf-8");

    const info = this._buildSessionInfo(
      newId,
      forkMessages,
      basename(dirname(forkPath)),
      options?.directory,
    );
    info.parentID = id;

    this._log.debug("fork() created fork", { newId, forkPath });
    return info;
  }

  // ── Filesystem-backed read methods ─────────────────────────────────────

  /**
   * List sessions by scanning Pi JSONL session files.
   *
   * When `directory` is provided, filters to sessions in that workspace.
   * Workspace directories are derived from the path using Pi's path encoding.
   *
   * Returns session metadata derived from the JSONL content.
   */
  async list(directory?: string): Promise<SessionInfo[]> {
    const scanDir = this._workspacePath(directory);
    this._log.debug("list() scanning session directory", { scanDir });

    if (!existsSync(scanDir)) {
      this._log.debug("Session directory does not exist", { scanDir });
      return [];
    }

    const results: SessionInfo[] = [];
    // When scanning root (no directory filter), recurse into workspace subdirs.
    const shouldRecurse = !directory;
    for (const { id, filePath } of this._scanSessionFiles(scanDir, shouldRecurse)) {
      const messages = this._parseMessages(filePath);
      const info = this._buildSessionInfo(
        id,
        messages,
        basename(scanDir),
        directory,
      );
      results.push(info);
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
   * file exists (sub-agent transcripts spawned via `pi --no-session`).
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
        return this._buildSessionInfo(
          id,
          sidecarMessages,
          basename(dirname(this._sidecarPath(id))),
          directory,
        );
      }
      this._log.debug("Session not found", { id });
      return null;
    }

    const messages = this._parseMessages(filePath);
    if (messages.length === 0) return null;

    return this._buildSessionInfo(
      id,
      messages,
      basename(dirname(filePath)),
      directory,
    );
  }

  /**
   * Get messages for a session by parsing its JSONL file.
   * Optionally limits the number of messages returned.
   *
   * Falls back to the retained rolebox sidecar
   * (`.rolebox/pi-sessions/{id}.jsonl`) when the session has no Pi-native
   * session file — this is how sub-agent transcripts survive after their
   * `pi --no-session` child exits (see sidecar-persister.ts).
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

    const messages = this._parseMessages(filePath);
    if (options?.limit && options.limit > 0) {
      return messages.slice(-options.limit);
    }
    return messages;
  }

  /**
   * Get child sessions — unsupported on Pi.
   *
   * Pi stores each session as a single JSONL file where all messages
   * share the same sessionID. There is no parent-child relationship
   * data available in the file format, so this always returns empty.
   */
  async children(
    _id: string,
    _directory?: string,
  ): Promise<SessionInfo[]> {
    this._log.debug("children() is unsupported on Pi — returning []");
    return [];
  }

  /**
   * Get todo items from a session's messages.
   * Searches message parts for structured data with todo-like content.
   */
  async todo(
    id: string,
    directory?: string,
  ): Promise<Todo[]> {
    if (!isValidSessionId(id)) return [];
    this._log.debug("todo() extracting from session", { id });

    const filePath = this._findSessionFile(id, directory);
    if (!filePath) return [];

    const messages = this._parseMessages(filePath);
    const todos: Todo[] = [];

    // Extract any todo-like data from message parts.
    // Pi sessions may store todos as structured part data.
    for (const msg of messages) {
      for (const part of msg.parts ?? []) {
        // Check for structured parts with todo metadata.
        const maybe = part as Record<string, unknown>;
        if (
          maybe.todos !== undefined &&
          Array.isArray(maybe.todos)
        ) {
          for (const t of maybe.todos as Todo[]) {
            if (t && typeof t === "object" && "content" in t) {
              todos.push(t);
            }
          }
        }
      }
    }

    return todos;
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

    const messages = this._parseMessages(filePath);
    const diffs: FileDiff[] = [];

    for (const msg of messages) {
      // If messageID filter is set, skip non-matching messages.
      if (options?.messageID && msg.info?.id !== options.messageID) continue;

      for (const part of msg.parts ?? []) {
        // Check tool parts for file diff data in their output.
        if (part.type === "tool") {
          const toolPart = part as { state?: { output?: string } };
          const output = toolPart.state?.output;
          if (output) {
            try {
              const parsed = JSON.parse(output);
              if (Array.isArray(parsed)) {
                for (const item of parsed) {
                  if (item && typeof item === "object" && "file" in item) {
                    diffs.push({
                      file: item.file ?? "",
                      before: item.before ?? "",
                      after: item.after ?? "",
                      additions: item.additions ?? 0,
                      deletions: item.deletions ?? 0,
                    });
                  }
                }
              }
            } catch {
              // Output is not JSON — not a structured diff.
            }
          }
        }

        // Check for structured parts with diff data.
        const maybe = part as Record<string, unknown>;
        if (maybe.diffs !== undefined && Array.isArray(maybe.diffs)) {
          for (const d of maybe.diffs as FileDiff[]) {
            if (d && typeof d === "object" && "file" in d) {
              diffs.push(d);
            }
          }
        }
      }
    }

    // Deduplicate by file path.
    const seen = new Set<string>();
    return diffs.filter((d) => {
      if (seen.has(d.file)) return false;
      seen.add(d.file);
      return true;
    });
  }

  /**
   * Get the status of a session.
   * Derives status from the session's message content.
   * Returns "idle" for sessions with complete messages,
   * "busy" if the last message has no completion time.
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

    const messages = this._parseMessages(filePath);
    if (messages.length === 0) return null;
    return this._deriveStatus(messages);
  }

  // ── Sidecar fallback (retained sub-agent transcripts) ────────────────────

  /**
   * Resolve the rolebox sidecar path for a session id:
   * `{cwd}/.rolebox/pi-sessions/{id}.jsonl` (the same layout used by
   * sidecar-persister.ts). Unsafe ids are rejected and the resolved path is
   * required to stay inside the sidecar directory.
   */
  private _sidecarPath(id: string): string {
    const safeId = assertSafeSessionId(id);
    const root = join(process.cwd(), ".rolebox", "pi-sessions");
    return assertPathWithinRoot(root, join(root, `${safeId}.jsonl`));
  }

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
      sidecarPath = this._sidecarPath(id);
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
    if (messages.length === 0) return null;
    const lastMsg = messages[messages.length - 1];
    const lastInfo = lastMsg?.info;

    // If the last message still contains an in-flight tool/shell command, the
    // session is actively executing — report busy regardless of that message's
    // completed time. This removes the false 'idle' derivation while a node
    // runs shell commands.
    if (hasInFlightToolPart(lastMsg)) {
      return { type: "busy" };
    }

    // If the last message has completed time, session is likely finished.
    if (lastInfo?.time?.completed) {
      return { type: "idle" };
    }

    // If the last message is from the user and has no response,
    // the session is waiting for input (idle).
    if (lastInfo?.role === "user") {
      return { type: "idle" };
    }

    // Otherwise assume busy (assistant message in progress).
    return { type: "busy" };
  }
}
