import { defineTool } from "../platform/ports/tool-factory.ts";
import { z } from "zod";
import type { ISessionClient } from "../platform/ports/session-client.ts";
import type { SearchMatch, SessionInfo, TextPart, ToolPart } from "./types.ts";
import { shortId, getDirectory, searchTexts, extractContext } from "./tool-helpers.ts";
import { mapWithConcurrency } from "./async.ts";
import {
  formatSessionListTable,
  formatSearchResults,
} from "./formatters.ts";

export function createSessionListTool(client: ISessionClient) {
  return defineTool({
    description:
      "List all sessions with optional date range filtering. Returns a markdown table with session IDs, titles, message counts, date ranges, and durations.",
    args: {
      limit: z.number().int().min(1).max(100).optional().default(20)
        .describe("Max sessions to return (default: 20, max: 100)"),
      from_date: z.string().optional()
        .describe("Filter sessions from this date (ISO 8601 format)"),
      to_date: z.string().optional()
        .describe("Filter sessions until this date (ISO 8601 format)"),
      project_path: z.string().optional()
        .describe("Filter by project directory (default: current working directory)"),
    },
    async execute(input, context) {
      const dir = input.project_path || getDirectory(context);
      const sessions = await client.list(dir);

      if (sessions.length === 0) return "No sessions found.";

      let filtered = [...sessions];
      if (input.from_date) {
        const fromMs = new Date(input.from_date).getTime();
        if (!Number.isFinite(fromMs)) {
          return `Invalid from_date: "${input.from_date}" is not a valid ISO 8601 date/time.`;
        }
        filtered = filtered.filter((s) => s.time.created >= fromMs);
      }
      if (input.to_date) {
        const toMs = new Date(input.to_date).getTime();
        if (!Number.isFinite(toMs)) {
          return `Invalid to_date: "${input.to_date}" is not a valid ISO 8601 date/time.`;
        }
        filtered = filtered.filter((s) => s.time.created <= toMs);
      }

      filtered.sort((a, b) => b.time.updated - a.time.updated);
      const limited = filtered.slice(0, input.limit ?? 20);

      const messageCounts: Record<string, number> = {};
      const counts = await mapWithConcurrency(limited, 4, async (session) => {
        const msgs = await client.messages(session.id, { directory: dir });
        return [session.id, msgs.length] as const;
      });
      for (const [id, count] of counts) messageCounts[id] = count;

      return formatSessionListTable(limited, messageCounts);
    },
  });
}

export function createSessionSearchTool(client: ISessionClient) {
  return defineTool({
    description:
      "Full-text search across all session messages. Returns matching results in session/message order with context excerpts and bold match highlights.",
    args: {
      query: z.string().min(1).describe("Search text"),
      session_id: z.string().optional().describe("Search within a specific session only"),
      case_sensitive: z.boolean().optional().default(false).describe("Case-sensitive search"),
      limit: z.number().int().min(1).max(100).optional().default(20)
        .describe("Max results to return (default: 20)"),
      include_tool_output: z.boolean().optional().default(false)
        .describe("Also search in tool call outputs"),
      format: z
        .enum(["markdown", "json"])
        .optional()
        .default("markdown")
        .describe("Output format: 'markdown' for human-readable, 'json' for machine parsing"),
    },
    async execute(input, context) {
      const dir = getDirectory(context);
      const query = input.query;
      const caseSensitive = input.case_sensitive ?? false;
      const maxResults = input.limit ?? 20;

      let sessions: SessionInfo[];
      if (input.session_id) {
        const session = await client.get(input.session_id, dir);
        sessions = session ? [session] : [];
      } else {
        sessions = await client.list(dir);
      }

      if (sessions.length === 0) return "No sessions found.";

      const MAX_SESSIONS_SCANNED = 200;
      const capHit = !input.session_id && sessions.length > MAX_SESSIONS_SCANNED;
      if (capHit) {
        sessions = sessions.slice(0, MAX_SESSIONS_SCANNED);
      }

      const matches: SearchMatch[] = [];
      const matchesForSession = async (session: SessionInfo): Promise<SearchMatch[]> => {
        const remaining = maxResults - matches.length;
        if (remaining <= 0) return [];
        const messages = await client.messages(session.id, { directory: dir });
        const found: SearchMatch[] = [];
        for (const { info, parts } of messages) {
          const textsToSearch: string[] = [];
          for (const part of parts) {
            if (part.type === "text") {
              const tp = part as TextPart;
              if (!tp.ignored) textsToSearch.push(tp.text);
            }
            if (input.include_tool_output && part.type === "tool") {
              const tp = part as ToolPart;
              if (tp.state.status === "completed") {
                textsToSearch.push(String(tp.state.output));
              }
            }
          }
          if (!searchTexts(textsToSearch, query, caseSensitive)) continue;
          const fullText = textsToSearch.join(" ");
          const ctxResult = extractContext(fullText, query, caseSensitive);
          found.push({
            sessionID: session.id,
            sessionTitle: session.title,
            messageID: info.id,
            role: info.role,
            text: ctxResult.match,
            contextBefore: ctxResult.before,
            contextAfter: ctxResult.after,
          });
          if (found.length >= remaining) break;
        }
        return found;
      };

      // Fixed-size batches bound host RPC fan-out while keeping results in
      // session/message order. Each session stops at the batch's remaining
      // budget; the merge below enforces the final maxResults cap.
      const SCAN_CONCURRENCY = 4;
      for (let start = 0; start < sessions.length && matches.length < maxResults; start += SCAN_CONCURRENCY) {
        const batch = sessions.slice(start, start + SCAN_CONCURRENCY);
        const results = await mapWithConcurrency(batch, SCAN_CONCURRENCY, matchesForSession);
        for (const found of results) {
          for (const match of found) {
            if (matches.length >= maxResults) break;
            matches.push(match);
          }
          if (matches.length >= maxResults) break;
        }
      }

      if (matches.length === 0 && capHit) {
        return "No matches found in the first 200 sessions. Try specifying a session_id to narrow the search.";
      }

      const limited = matches.slice(0, maxResults);
      const sessionIds = new Set(limited.map((m) => m.sessionID));

      if (input.format === "json") {
        return JSON.stringify(limited, null, 2);
      }

      let result = formatSearchResults(limited, matches.length, sessionIds.size);
      if (capHit) {
        result += "\n\n(searched first 200 sessions only)";
      }
      return result;
    },
  });
}
