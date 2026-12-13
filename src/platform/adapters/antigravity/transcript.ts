/**
 * Local Antigravity transcript JSONL reader.
 *
 * Antigravity persists conversation logs at
 * `<appDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`
 * (where `<appDataDir>` is product-specific: `~/.gemini/antigravity`,
 * `~/.gemini/antigravity-cli`, or `~/.gemini/antigravity-ide`). Lifecycle hooks
 * also report the exact `transcriptPath` in session state.
 *
 * This module resolves the transcript file safely (rejecting path traversal in
 * conversation IDs) and parses JSONL entries into canonical rolebox `Message[]`
 * so `session_read` and `session_search` work natively on Antigravity sessions.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Message, Part } from "../../../session/types.ts";
import { antigravityAppDataDirs } from "../../paths.ts";

export interface TranscriptReadOptions {
  /** Explicit transcript file path (e.g. captured from a hook payload). */
  transcriptPath?: string;
  /** Override default `~/.gemini/antigravity*` app data roots (for tests). */
  appDataDirs?: readonly string[];
  /** Maximum number of trailing messages to return. */
  limit?: number;
}

function defaultAppDataDirs(): string[] {
  return antigravityAppDataDirs();
}

function isSafeConversationId(id: string): boolean {
  return id.length > 0 && !id.includes("/") && !id.includes("\\") && !id.includes("..");
}

/** Locate the JSONL transcript file for a conversation ID, if one exists on disk. */
export function resolveAntigravityTranscriptPath(
  conversationId: string,
  options: Pick<TranscriptReadOptions, "transcriptPath" | "appDataDirs"> = {},
): string | null {
  if (options.transcriptPath && existsSync(options.transcriptPath)) {
    return options.transcriptPath;
  }
  if (!isSafeConversationId(conversationId)) return null;

  const roots = options.appDataDirs ?? defaultAppDataDirs();
  for (const root of roots) {
    const candidate = join(
      root,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function parseTimestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function extractText(entry: Record<string, unknown>): string {
  for (const key of ["text", "content", "message", "output", "response"]) {
    const value = entry[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  if (Array.isArray(entry.parts)) {
    const joined = entry.parts
      .map((part) => {
        if (typeof part === "string") return part;
        const rec = asRecord(part);
        return typeof rec?.text === "string" ? rec.text : "";
      })
      .filter(Boolean)
      .join("\n");
    if (joined) return joined;
  }
  return "";
}

function inferRole(entry: Record<string, unknown>): string {
  if (typeof entry.role === "string" && entry.role.length > 0) {
    const lower = entry.role.toLowerCase();
    if (lower === "user" || lower === "human") return "user";
    if (lower === "assistant" || lower === "model") return "assistant";
    return entry.role;
  }
  const type = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
  const source = typeof entry.source === "string" ? entry.source.toLowerCase() : "";
  if (type.includes("user") || source.startsWith("user")) return "user";
  if (type.includes("tool") || type === "generic") return "tool";
  return "assistant";
}

type TranscriptToolCall = Record<string, unknown> & { name: string };

function asTranscriptToolCall(item: unknown): TranscriptToolCall | null {
  const record = asRecord(item);
  if (!record) return null;
  const name = record.name;
  return typeof name === "string" ? { ...record, name } : null;
}

function extractToolCalls(entry: Record<string, unknown>): TranscriptToolCall[] {
  const list = entry.tool_calls ?? entry.toolCalls;
  if (Array.isArray(list)) {
    return list
      .map((item) => asTranscriptToolCall(item))
      .filter((item): item is TranscriptToolCall => item !== null);
  }
  const single = asTranscriptToolCall(entry.toolCall ?? entry.tool_call);
  return single ? [single] : [];
}

/**
 * Parse an Antigravity `transcript.jsonl` file into canonical rolebox messages.
 * Skips blank or malformed lines without throwing.
 */
export function readAntigravityTranscript(
  conversationId: string,
  options: TranscriptReadOptions = {},
): Message[] {
  const filePath = resolveAntigravityTranscriptPath(conversationId, options);
  if (!filePath) return [];

  let raw: string;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }

  const messages: Message[] = [];
  const lines = raw.split(/\r?\n/);
  let index = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const entry = asRecord(parsed);
    if (!entry) continue;

    const messageID =
      typeof entry.id === "string" && entry.id.length > 0
        ? entry.id
        : typeof entry.step_index === "number" && Number.isFinite(entry.step_index)
          ? `step-${entry.step_index}`
          : `step-${index}`;
    const role = inferRole(entry);
    const created = parseTimestamp(
      entry.timestamp ?? entry.createTime ?? entry.createdAt ?? entry.created_at,
    );
    const parts: Part[] = [];

    const text = extractText(entry);
    if (text) {
      parts.push({
        id: `${messageID}-text`,
        sessionID: conversationId,
        messageID,
        type: "text",
        text,
      });
    }

    const toolCalls = extractToolCalls(entry);
    for (let i = 0; i < toolCalls.length; i++) {
      const toolCall = toolCalls[i]!;
      const toolName = toolCall.name;
      const suffix = toolCalls.length === 1 ? "" : `-${i}`;
      const output =
        typeof toolCall.output === "string"
          ? toolCall.output
          : toolCalls.length === 1 && typeof entry.toolOutput === "string"
            ? entry.toolOutput
            : "";
      parts.push({
        id: `${messageID}-tool${suffix}`,
        sessionID: conversationId,
        messageID,
        type: "tool",
        callID: typeof toolCall.id === "string" ? toolCall.id : `${messageID}-call${suffix}`,
        tool: toolName,
        state: {
          status: "completed",
          input: asRecord(toolCall.args ?? toolCall.arguments) ?? {},
          output,
          title: toolName,
          metadata: {},
          time: { start: created, end: created },
        },
      });
    }

    if (parts.length === 0) continue;

    messages.push({
      info: {
        id: messageID,
        sessionID: conversationId,
        role,
        time: { created },
        ...(typeof entry.agent === "string" ? { agent: entry.agent } : {}),
      },
      parts,
    });
    index++;
  }

  if (options.limit !== undefined && options.limit > 0 && messages.length > options.limit) {
    return messages.slice(-options.limit);
  }
  return messages;
}
