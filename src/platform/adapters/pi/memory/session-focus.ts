/**
 * Agent-curated session focus across Pi context compaction.
 *
 * Mirrors DSH's `## Session focus` semantics: the prompt block describes the
 * ONE memory entry the agent curates for the session instead of copying the
 * host's compaction summary text. Pi compaction entries are read only for
 * their timestamp; their `summary` field is never read, stored or rendered.
 */

import type { MemoryEntry } from "../../../../memory/types.ts";
import type { MemoryStore } from "../../../../memory/store.ts";
import { FOCUS_TAG, FOCUS_TITLE, isSessionFocusEntry } from "./focus-entry.ts";

/** Initial page size for the focus-entry search; doubles until every scope is exhausted. */
const FOCUS_SEARCH_PAGE_SIZE = 50;

/** Safety cap on the growing search limit before failing soft. */
const FOCUS_SEARCH_LIMIT_CAP = 100_000;

/** Content budget for the rendered entry, in code points. */
const DEFAULT_MAX_CHARS = 4000;

/** Marker appended when the entry content exceeds the budget. */
const TRUNCATION_MARKER = "\n\n… (truncated)";

/** Session-id prefix that carries no identity by itself. */
const SESSION_ID_PREFIX = "session-";

/** Number of session-id characters used in the entry title. */
const SHORT_SESSION_CHARS = 8;

/** Parse an entry's `updated_at`, treating an unparseable stamp as oldest. */
export function updatedAtMs(entry: MemoryEntry): number {
  const parsed = Date.parse(entry.updated_at);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Find the most recently updated session-focus entry for a session, as
 * visible to the acting role. The caller owns the store lifetime.
 */
export function readFocusEntryFromStore(
  store: Pick<MemoryStore, "search">,
  sessionId: string,
  roleId: string,
): MemoryEntry | undefined {
  const entries = searchFocusEntries(store, roleId);
  let best: MemoryEntry | undefined;
  let bestUpdated = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (entry.session_id !== sessionId) continue;
    if (!isSessionFocusEntry(entry)) continue;
    if (best !== undefined && updatedAtMs(entry) <= bestUpdated) continue;
    best = entry;
    bestUpdated = updatedAtMs(entry);
  }
  return best;
}

/**
 * Search every visible workspace focus candidate by growing the search limit
 * until each scope returns fewer rows than requested. The memory search ranks
 * by relevance rather than session, so a fixed small limit can omit the
 * current session's entry in a long-lived workspace.
 */
function searchFocusEntries(
  store: Pick<MemoryStore, "search">,
  roleId: string,
): MemoryEntry[] {
  const scopes = roleId
    ? (["workspace", "workspace_role"] as const)
    : (["workspace"] as const);
  let limit = FOCUS_SEARCH_PAGE_SIZE;
  for (;;) {
    const pages = scopes.map(scope =>
      store.search({ query: FOCUS_TITLE, roleId, scope, limit }),
    );
    if (pages.every(page => page.length < limit)) return pages.flat();
    if (limit >= FOCUS_SEARCH_LIMIT_CAP) {
      throw new Error(
        `Session focus search exceeded ${FOCUS_SEARCH_LIMIT_CAP} matching entries`,
      );
    }
    limit = Math.min(limit * 2, FOCUS_SEARCH_LIMIT_CAP);
  }
}

/** Parse a Pi compaction entry timestamp (ISO string or epoch ms). */
export function parseCompactionTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Time (epoch ms) of the latest Pi `compaction` session entry. Only the
 * entry's `timestamp` is read; `summary` and every other field are ignored.
 */
export function lastCompactionTimeFromEntries(entries: readonly unknown[]): number | undefined {
  let latest: number | undefined;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== "compaction") continue;
    const time = parseCompactionTimestamp(record.timestamp);
    if (time === undefined) continue;
    latest = latest === undefined ? time : Math.max(latest, time);
  }
  return latest;
}

/**
 * Render the block for an existing session-focus entry — its current content
 * bounded to `maxChars`, plus the update instruction when the agent holds
 * `memory_update`.
 */
export function renderEntryBlock(input: {
  entry: MemoryEntry;
  maxChars: number;
  canUpdate: boolean;
  updateTool: string;
  compactionTime: number | undefined;
}): string {
  const content = input.entry.content.trim();
  const stale = input.compactionTime !== undefined && updatedAtMs(input.entry) < input.compactionTime;
  const compactionAt = input.compactionTime === undefined ? "" : new Date(input.compactionTime).toISOString();
  if (!content) {
    if (!input.canUpdate) return "";
    const fill = `current goal; key facts and decisions; constraints and preferences; what needs attention now; open threads — concise, never the compaction summary or a transcript.`;
    return [
      "## Session focus",
      "",
      stale
        ? `Earlier history was compacted at ${compactionAt}; before continuing, fill the empty session-focus entry \`${input.entry.id}\` with ${input.updateTool}(id=${input.entry.id}): ${fill}`
        : `The session-focus entry \`${input.entry.id}\` is empty. Fill it with ${input.updateTool}(id=${input.entry.id}): ${fill}`,
    ].join("\n");
  }

  const block = ["## Session focus", "", truncateContent(content, input.maxChars)];
  if (input.canUpdate) {
    block.push(
      "",
      stale
        ? `Earlier history was compacted at ${compactionAt}; before continuing refresh this entry with ${input.updateTool}(id=${input.entry.id}) — keep what is still true, add what the compacted context still requires, drop resolved items; never paste the summary or transcript.`
        : `Update it with ${input.updateTool}(id=${input.entry.id}) when the goal, constraints or what needs attention changes.`,
    );
  }
  return block.join("\n");
}

/**
 * Render the create recipe shown while the session has no focus entry. A
 * compaction in the session makes it urgent; otherwise it is stated as a
 * standing convention.
 */
export function renderCreateBlock(input: {
  writeTool: string;
  sessionId: string;
  scope: "workspace_role" | "workspace";
  compactionTime: number | undefined;
}): string {
  const recipe = `write the single session-focus memory entry with ${input.writeTool}: title "${FOCUS_TITLE} — ${shortSession(input.sessionId)}", tags ["${FOCUS_TAG}"], category "note", relevance "high", scope "${input.scope}". Content: current goal; key facts and decisions; constraints and preferences; what needs attention now; open threads. Keep it concise — never the compaction summary or a transcript.`;
  return [
    "## Session focus",
    "",
    input.compactionTime === undefined
      ? `When this task has a goal, constraints or items worth carrying across compaction, ${recipe}`
      : `Earlier history was compacted at ${new Date(input.compactionTime).toISOString()}; before continuing, ${recipe}`,
  ].join("\n");
}

/** Clamp the configured content budget to a positive integer. */
export function contentBudget(maxChars: number | undefined): number {
  return maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
    ? Math.floor(maxChars)
    : DEFAULT_MAX_CHARS;
}

/** Truncate by code points and mark the cut. */
function truncateContent(content: string, maxChars: number): string {
  const points = Array.from(content);
  if (points.length <= maxChars) return content;
  return points.slice(0, maxChars).join("") + TRUNCATION_MARKER;
}

/**
 * Short session label used in the entry title. Pi session ids are commonly
 * UUIDs without a prefix; a dsh-style `session-` prefix is stripped so the
 * title identifies the session, and a prefix-only id falls back to its raw
 * first characters.
 */
function shortSession(sessionId: string): string {
  const stripped = sessionId.startsWith(SESSION_ID_PREFIX)
    ? sessionId.slice(SESSION_ID_PREFIX.length)
    : sessionId;
  const source = stripped.length > 0 ? stripped : sessionId;
  return Array.from(source).slice(0, SHORT_SESSION_CHARS).join("");
}
