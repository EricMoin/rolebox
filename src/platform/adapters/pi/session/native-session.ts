/**
 * Native Pi v3 session-file helpers.
 *
 * Current Pi hosts (`@earendil-works/pi-coding-agent` 1.9.x) persist sessions as
 * JSONL files where the first object is a `SessionHeader`
 * (`{ type: "session", version: 3, id, timestamp, cwd, parentSession? }`) and
 * every following line is a typed `SessionEntry` linked by `id` / `parentId`.
 * User-visible messages live in `type: "message"` entries whose `message` field
 * is a host `AgentMessage`.
 *
 * The optional host package is imported lazily (dynamic import) only when a
 * session body is parsed or forked. Module-scope imports stay type-only so
 * loading this adapter never requires the optional Pi peer dependency.
 *
 * @module
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Logger, ILogObj } from "../../../../logger.ts";
import type { Message, MessageInfo, Part } from "../../../../session/types.ts";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** Host module type for the lazily imported Pi SDK. */
export type PiSessionHost = typeof import("@earendil-works/pi-coding-agent");

let hostModulePromise: Promise<PiSessionHost> | undefined;

/** Lazily load the optional Pi host package's public session API. */
export function loadPiSessionHost(): Promise<PiSessionHost> {
  hostModulePromise ??= import("@earendil-works/pi-coding-agent").catch((error: unknown) => {
    hostModulePromise = undefined;
    throw error;
  });
  return hostModulePromise;
}

/** Structural header of a Pi v3 session file. */
export interface PiNativeSessionHeader {
  readonly type: "session";
  readonly version?: number;
  readonly id?: string;
  readonly timestamp?: string;
  readonly cwd?: string;
  readonly parentSession?: string;
}

/** Parsed metadata and canonical messages for one Pi native session file. */
export interface PiNativeSessionData {
  readonly filePath: string;
  readonly header: PiNativeSessionHeader;
  readonly id: string;
  readonly entries: readonly SessionEntry[];
  readonly messages: Message[];
  readonly sessionName?: string;
  readonly parentSessionPath?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly model?: string;
}

// ── Host layout rules ───────────────────────────────────────────────────────

/**
 * Encode an already-normalized absolute cwd the way the host encodes the
 * per-workspace session directory name:
 * `--<path without one leading separator, with /:\ replaced by ->--`.
 *
 * Mirrors `getDefaultSessionDirPath()` in the host's `session-manager.js`.
 */
export function encodePiWorkspaceDirName(normalizedAbsolutePath: string): string {
  const safePath = `--${normalizedAbsolutePath.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return safePath;
}

const PI_SESSION_FILENAME_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)_(.+)\.jsonl$/;

/**
 * Extract the timestamp prefix and session id encoded in a host session file
 * name (`${ISO-timestamp-with-[:.]->-}_${sessionId}.jsonl`). Legacy/custom file
 * names fall back to the basename without `.jsonl`.
 */
export function parsePiSessionFilename(fileName: string): {
  readonly timestamp?: string;
  readonly id: string;
} {
  const base = basename(fileName);
  const match = PI_SESSION_FILENAME_RE.exec(base);
  if (match) return { timestamp: match[1], id: match[2]! };
  const withoutExt = base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
  return { id: withoutExt };
}

// ── Header discovery ────────────────────────────────────────────────────────

const HEADER_READ_CHUNK = 4096;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeHeader(raw: Record<string, unknown>): PiNativeSessionHeader {
  return {
    type: "session",
    ...(typeof raw.version === "number" ? { version: raw.version } : {}),
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
    ...(typeof raw.timestamp === "string" ? { timestamp: raw.timestamp } : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(typeof raw.parentSession === "string"
      ? { parentSession: raw.parentSession }
      : {}),
  };
}

type HeaderLineResult = "continue" | "invalid" | PiNativeSessionHeader;

function parseHeaderCandidate(line: string): HeaderLineResult {
  if (!line.trim()) return "continue";
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // Match the host's bounded header discovery: malformed lines are skipped.
    return "continue";
  }
  if (!isPlainObject(parsed) || parsed.type !== "session") return "invalid";
  return normalizeHeader(parsed);
}

/**
 * Read a session file's header without loading the whole transcript. Mirrors
 * host discovery: blank/malformed leading lines are skipped; the first parsed
 * JSON object must be the session header.
 */
export function readPiSessionHeader(filePath: string): PiNativeSessionHeader | null {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(HEADER_READ_CHUNK);
    let pending = "";
    let scannedBytes = 0;

    const consume = (line: string): HeaderLineResult | "done-null" => {
      const result = parseHeaderCandidate(line);
      if (result === "invalid") return "done-null";
      return result;
    };

    while (scannedBytes < MAX_HEADER_SCAN_BYTES) {
      const readSize = Math.min(buffer.length, MAX_HEADER_SCAN_BYTES - scannedBytes);
      const bytesRead = readSync(fd, buffer, 0, readSize, null);
      if (bytesRead === 0) {
        pending += decoder.end();
        const result = consume(pending);
        return typeof result === "object" ? result : null;
      }
      scannedBytes += bytesRead;
      pending += decoder.write(buffer.subarray(0, bytesRead));
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex !== -1) {
        const line = pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        const result = consume(line);
        if (result === "done-null") return null;
        if (typeof result === "object") return result;
        newlineIndex = pending.indexOf("\n");
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

// ── Full session parsing and projection ─────────────────────────────────────

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return ms;
  }
  return undefined;
}

function isSessionEntry(value: unknown): value is SessionEntry {
  if (!isPlainObject(value)) return false;
  if (typeof value.type !== "string" || value.type === "session") return false;
  if (typeof value.id !== "string") return false;
  return value.parentId === null || typeof value.parentId === "string";
}

interface ProjectedMessageRecord {
  readonly sourceEntry: SessionEntry;
  readonly message: Record<string, unknown>;
  readonly entryIndex: number;
  readonly messageIndex: number;
  readonly messageCountInEntry: number;
}

interface ToolResultRecord {
  readonly text: string;
  readonly isError: boolean;
  readonly details?: unknown;
  readonly timestampMs: number;
  readonly toolName?: string;
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      texts.push(block.text);
    }
  }
  return texts.join("\n");
}

function resolveMessageTimestampMs(
  message: Record<string, unknown>,
  entry: SessionEntry | undefined,
  header: PiNativeSessionHeader,
): number {
  const messageTs = parseTimestampMs(message.timestamp);
  if (messageTs !== undefined) return messageTs;
  const entryTs = parseTimestampMs(entry?.timestamp);
  if (entryTs !== undefined) return entryTs;
  return parseTimestampMs(header.timestamp) ?? 0;
}

function partBase(
  id: string,
  sessionID: string,
  messageID: string,
): { id: string; sessionID: string; messageID: string } {
  return { id, sessionID, messageID };
}

function buildParts(
  message: Record<string, unknown>,
  role: string,
  context: {
    readonly sessionID: string;
    readonly messageID: string;
    readonly created: number;
    readonly toolResults: ReadonlyMap<string, ToolResultRecord>;
  },
): Part[] {
  const { sessionID, messageID, created, toolResults } = context;
  const content = message.content;
  const parts: Part[] = [];

  const pushText = (text: string): void => {
    const index = parts.length;
    parts.push({
      ...partBase(`${messageID}-p${index}`, sessionID, messageID),
      type: "text",
      text,
      time: { start: created },
    });
  };
  const pushReasoning = (text: string): void => {
    const index = parts.length;
    parts.push({
      ...partBase(`${messageID}-p${index}`, sessionID, messageID),
      type: "reasoning",
      text,
      time: { start: created, end: created },
    });
  };
  const pushContentBlock = (block: unknown): void => {
    if (typeof block === "string") {
      pushText(block);
      return;
    }
    if (!isPlainObject(block)) return;
    const blockType = typeof block.type === "string" ? block.type : undefined;
    if (blockType === "text") {
      pushText(typeof block.text === "string" ? block.text : "");
      return;
    }
    if (blockType === "thinking") {
      pushReasoning(typeof block.thinking === "string" ? block.thinking : "");
      return;
    }
    if (blockType === "toolCall") {
      const index = parts.length;
      const callID =
        typeof block.id === "string" && block.id.length > 0
          ? block.id
          : `call-${index}-${messageID}`;
      const toolName =
        typeof block.name === "string" && block.name.length > 0
          ? block.name
          : "unknown";
      const input = isPlainObject(block.arguments) ? block.arguments : {};
      const result = toolResults.get(callID);
      const state: Record<string, unknown> = result
        ? result.isError
          ? {
              status: "error",
              error: result.text || "Tool execution failed",
              time: {
                start: created,
                end: Math.max(created, result.timestampMs),
              },
            }
          : {
              status: "completed",
              input,
              output: result.text,
              title: result.toolName ?? toolName,
              metadata: isPlainObject(result.details) ? result.details : {},
              time: {
                start: created,
                end: Math.max(created, result.timestampMs),
              },
            }
        : { status: "running", input };
      parts.push({
        ...partBase(`${messageID}-p${index}`, sessionID, messageID),
        type: "tool",
        callID,
        tool: toolName,
        state,
      } as unknown as Part);
      return;
    }
    const index = parts.length;
    parts.push({
      ...block,
      ...partBase(`${messageID}-p${index}`, sessionID, messageID),
      type: blockType ?? "content",
    } as unknown as Part);
  };

  if (typeof content === "string") {
    pushText(content);
  } else if (Array.isArray(content)) {
    for (const block of content) pushContentBlock(block);
  } else if (typeof content === "object" && content !== null) {
    pushContentBlock(content);
  }

  if (parts.length === 0) {
    // Compaction / branch summary synthetic messages carry `summary` instead
    // of `content`; bash execution messages carry `command`/`output`.
    if (typeof message.summary === "string") {
      pushText(message.summary);
    } else if (role === "bashExecution") {
      const output = typeof message.output === "string" ? message.output : "";
      const command = typeof message.command === "string" ? message.command : "";
      pushText(output || command);
    }
  }

  return parts;
}

function convertProjectedMessage(
  record: ProjectedMessageRecord,
  sessionId: string,
  header: PiNativeSessionHeader,
  toolResults: ReadonlyMap<string, ToolResultRecord>,
): Message {
  const { sourceEntry, message } = record;
  const entryId =
    typeof sourceEntry.id === "string" && sourceEntry.id.length > 0
      ? sourceEntry.id
      : `entry-${record.entryIndex}`;
  const messageId =
    record.messageCountInEntry <= 1
      ? entryId
      : `${entryId}#${record.messageIndex}`;
  const rawRole = message.role;
  const role =
    typeof rawRole === "string" && rawRole.length > 0 ? rawRole : "unknown";
  const created = resolveMessageTimestampMs(message, sourceEntry, header);
  const duration =
    typeof message.durationMs === "number" && Number.isFinite(message.durationMs)
      ? Math.max(0, message.durationMs)
      : 0;
  const completed = created + duration;
  const info: MessageInfo = {
    id: messageId,
    sessionID: sessionId,
    role,
    time: { created, completed },
  };
  if (role === "assistant") {
    const provider = typeof message.provider === "string" ? message.provider : undefined;
    const model = typeof message.model === "string" ? message.model : undefined;
    if (provider) info.providerID = provider;
    if (model) {
      info.modelID = model;
      if (provider) info.model = { providerID: provider, modelID: model };
    }
    if (typeof message.stopReason === "string" && message.stopReason.length > 0) {
      info.finish = message.stopReason;
    }
    if (message.stopReason === "error") {
      info.error =
        typeof message.errorMessage === "string" && message.errorMessage.length > 0
          ? message.errorMessage
          : "error";
    }
  }
  return {
    info,
    parts: buildParts(message, role, {
      sessionID: sessionId,
      messageID: messageId,
      created,
      toolResults,
    }),
  };
}

/**
 * Project one selected Pi session entry path into canonical messages using
 * the host's public `buildSessionProjection` API.
 */
function projectedPiMessages(
  host: PiSessionHost,
  entries: readonly SessionEntry[],
  sessionId: string,
  header: PiNativeSessionHeader,
  leafId?: string | null,
): Message[] {
  const projection = host.buildSessionProjection([...entries], leafId);
  const projectedRecords: ProjectedMessageRecord[] = [];
  projection.entries.forEach((projected, entryIndex) => {
    const sourceEntry = projected.sourceEntry;
    const messages = Array.isArray(projected.messages) ? projected.messages : [];
    const plainMessages: Record<string, unknown>[] = [];
    for (const message of messages) {
      if (isPlainObject(message)) plainMessages.push(message);
    }
    plainMessages.forEach((message, messageIndex) => {
      projectedRecords.push({
        sourceEntry,
        message,
        entryIndex,
        messageIndex,
        messageCountInEntry: plainMessages.length,
      });
    });
  });

  const toolResults = new Map<string, ToolResultRecord>();
  for (const record of projectedRecords) {
    if (record.message.role !== "toolResult") continue;
    const callId = record.message.toolCallId;
    if (typeof callId !== "string" || callId.length === 0) continue;
    toolResults.set(callId, {
      text: contentToText(record.message.content),
      isError: record.message.isError === true,
      details: record.message.details,
      timestampMs: resolveMessageTimestampMs(
        record.message,
        record.sourceEntry,
        header,
      ),
      ...(typeof record.message.toolName === "string"
        ? { toolName: record.message.toolName }
        : {}),
    });
  }

  return projectedRecords.map((record) =>
    convertProjectedMessage(record, sessionId, header, toolResults),
  );
}

/**
 * Convert live host session entries (as returned by `sessionManager.getEntries()`)
 * into canonical messages. Returns `null` when the optional host projection API
 * is unavailable or the entries cannot be projected.
 */
export async function messagesFromPiSessionEntries(
  entries: readonly unknown[],
  sessionId: string,
  log?: Logger<ILogObj>,
  leafId?: string | null,
): Promise<Message[] | null> {
  if (!Array.isArray(entries) || sessionId.length === 0) return null;
  const validEntries = entries.filter(isSessionEntry);
  if (validEntries.length === 0) return [];
  let host: PiSessionHost;
  try {
    host = await loadPiSessionHost();
  } catch (error) {
    log?.warn("Pi host session API unavailable", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  try {
    return projectedPiMessages(
      host,
      validEntries,
      sessionId,
      { type: "session", id: sessionId },
      leafId,
    );
  } catch (error) {
    log?.debug("Failed to project Pi session entries", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Parse one Pi native v3 session file using the host's public
 * `parseSessionEntries` + `buildSessionProjection` APIs and map the projected
 * `AgentMessage`s to canonical rolebox messages.
 */
export async function readPiNativeSessionFile(
  filePath: string,
  log?: Logger<ILogObj>,
): Promise<PiNativeSessionData | null> {
  if (!existsSync(filePath)) return null;
  let raw: string;
  let mtimeMs = 0;
  try {
    raw = readFileSync(filePath, "utf-8");
    mtimeMs = statSync(filePath).mtimeMs;
  } catch (error) {
    log?.debug("Failed to read Pi session file", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
  let host: PiSessionHost;
  try {
    host = await loadPiSessionHost();
  } catch (error) {
    log?.warn("Pi host session API unavailable", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  let header: PiNativeSessionHeader;
  let id: string;
  let entries: SessionEntry[];
  let messages: Message[];
  try {
    const parsed = host.parseSessionEntries(raw);
    if (parsed.length === 0) return null;
    const first = parsed[0];
    if (!isPlainObject(first) || first.type !== "session") return null;
    header = normalizeHeader(first);
    id =
      header.id && header.id.length > 0
        ? header.id
        : parsePiSessionFilename(basename(filePath)).id;
    if (!id) return null;
    entries = parsed.slice(1).filter(isSessionEntry);
    messages = projectedPiMessages(host, entries, id, header);
  } catch (error) {
    log?.debug("Failed to parse Pi session entries", {
      filePath,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  let sessionName: string | undefined;
  for (const entry of entries) {
    if (entry.type !== "session_info") continue;
    const rawName = (entry as { name?: unknown }).name;
    sessionName =
      typeof rawName === "string" && rawName.trim().length > 0
        ? rawName.trim()
        : undefined;
  }

  const headerTimestampMs = parseTimestampMs(header.timestamp);
  const headerCreated = headerTimestampMs ?? mtimeMs;
  let lastActivity: number | undefined;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = (entry as { message?: unknown }).message;
    if (!isPlainObject(message)) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const activity =
      typeof message.timestamp === "number" && Number.isFinite(message.timestamp)
        ? message.timestamp
        : parseTimestampMs(entry.timestamp);
    if (activity !== undefined) {
      lastActivity =
        lastActivity === undefined ? activity : Math.max(lastActivity, activity);
    }
  }
  const updatedAt =
    lastActivity !== undefined && lastActivity > 0
      ? lastActivity
      : headerTimestampMs ?? mtimeMs;

  const model =
    messages.find(
      (message) =>
        message.info.role === "assistant" &&
        typeof message.info.modelID === "string" &&
        message.info.modelID.length > 0,
    )?.info.modelID ??
    (() => {
      for (const entry of entries) {
        if (entry.type === "model_change") {
          const modelId = (entry as { modelId?: unknown }).modelId;
          if (typeof modelId === "string" && modelId.length > 0) return modelId;
        }
      }
      return undefined;
    })();

  return {
    filePath,
    header,
    id,
    entries,
    messages,
    ...(sessionName !== undefined ? { sessionName } : {}),
    ...(header.parentSession !== undefined
      ? { parentSessionPath: header.parentSession }
      : {}),
    createdAt: headerCreated,
    updatedAt,
    ...(model !== undefined ? { model } : {}),
  };
}

/** Extract text content from one canonical message for title derivation. */
export function messageText(message: Message): string {
  const texts: string[] = [];
  for (const part of message.parts) {
    if (part.type === "text" && "text" in part) {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.length > 0) texts.push(text);
    }
  }
  return texts.join(" ");
}
