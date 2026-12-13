import type { ISessionClient } from "../platform/ports/session-client.ts";
import type {
  SessionInfo,
  SessionStats,
  Todo,
  ToolPart,
} from "./types.ts";

export function shortId(id: string): string {
  if (id.length <= 12) return id;
  return id.slice(0, 12) + "...";
}

export function getDirectory(context: { directory?: string }): string | undefined {
  return context.directory || undefined;
}

export function searchTexts(texts: string[], query: string, caseSensitive: boolean): boolean {
  if (caseSensitive) return texts.some((t) => t.includes(query));
  const lower = query.toLowerCase();
  return texts.some((t) => t.toLowerCase().includes(lower));
}

/**
 * Find a case-insensitive match while mapping lowercased UTF-16 indices back to
 * the original text. `toLowerCase()` can change length (e.g. U+0130 becomes two
 * code units), so indexing the original with a lowercased offset corrupts the
 * match and its surrounding slice.
 */
function findCaseInsensitiveRange(
  text: string,
  query: string,
): { start: number; end: number } | undefined {
  const lowerQuery = query.toLowerCase();
  const starts: number[] = [];
  const ends: number[] = [];
  let lowered = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    const width = code >= 0xd800 && code <= 0xdbff && index + 1 < text.length ? 2 : 1;
    const original = text.slice(index, index + width);
    const lower = original.toLowerCase();
    lowered += lower;
    for (let offset = 0; offset < lower.length; offset++) {
      starts.push(index);
      ends.push(index + width);
    }
    index += width - 1;
  }
  const found = lowered.indexOf(lowerQuery);
  if (found === -1) return undefined;
  const start = starts[found];
  if (start === undefined) return undefined;
  const loweredEnd = found + lowerQuery.length;
  const end = ends[loweredEnd - 1] ?? start;
  return { start, end: Math.max(start, end) };
}

export function extractContext(text: string, query: string, caseSensitive: boolean, window = 80): {
  before: string;
  match: string;
  after: string;
} {
  const range = caseSensitive
    ? (() => {
        const start = text.indexOf(query);
        return start === -1 ? undefined : { start, end: start + query.length };
      })()
    : findCaseInsensitiveRange(text, query);
  if (range === undefined) return { before: "", match: "", after: "" };
  const { start: idx, end: matchEnd } = range;

  const actual = text.slice(idx, matchEnd);
  const start = Math.max(0, idx - window);
  const end = Math.min(text.length, matchEnd + window);
  const before = text.slice(start, idx);
  const after = text.slice(matchEnd, end);

  const trimmedBefore =
    before.length > window / 2 ? "..." + before.slice(-(window / 2)) : before;
  const trimmedAfter =
    after.length > window / 2 ? after.slice(0, window / 2) + "..." : after;

  return { before: trimmedBefore, match: actual, after: trimmedAfter };
}

export async function collectSessionAnalytics(
  client: ISessionClient,
  session: SessionInfo,
  directory?: string,
): Promise<{
  messageCount: number;
  childrenCount: number;
  stats: SessionStats;
  todos: Todo[];
  status: string;
}> {
  const [messages, children, todos, diffs, status] = await Promise.all([
    client.messages(session.id, { directory }),
    client.children(session.id, directory),
    client.todo(session.id, directory),
    client.diff(session.id, { directory }),
    client.status(session.id, directory),
  ]);

  const stats: SessionStats = {
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalReasoningTokens: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalCost: 0,
    toolFrequencies: {},
    modelDistribution: {},
    totalAdditions: 0,
    totalDeletions: 0,
    filesModified: diffs.length,
    diffs,
  };

  for (const { info, parts } of messages) {
    if (info.role === "assistant") {
      stats.totalInputTokens += info.tokens?.input ?? 0;
      stats.totalOutputTokens += info.tokens?.output ?? 0;
      stats.totalReasoningTokens += info.tokens?.reasoning ?? 0;
      stats.totalCacheRead += info.tokens?.cache?.read ?? 0;
      stats.totalCacheWrite += info.tokens?.cache?.write ?? 0;
      stats.totalCost += info.cost ?? 0;

      const modelKey = `${info.providerID ?? "?"}/${info.modelID ?? "?"}`;
      stats.modelDistribution[modelKey] =
        (stats.modelDistribution[modelKey] ?? 0) + 1;
    }

    for (const part of parts) {
      if (part.type === "tool") {
        const tp = part as ToolPart;
        stats.toolFrequencies[tp.tool] =
          (stats.toolFrequencies[tp.tool] ?? 0) + 1;
      }
    }
  }

  for (const diff of diffs) {
    stats.totalAdditions += diff.additions;
    stats.totalDeletions += diff.deletions;
  }

  const statusText = status ? status.type : "unknown";

  return {
    messageCount: messages.length,
    childrenCount: children.length,
    stats,
    todos,
    status: statusText,
  };
}
