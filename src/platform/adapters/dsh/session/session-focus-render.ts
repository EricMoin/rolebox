/**
 * Pure block rendering for the agent-curated session-focus prompt section.
 *
 * Extracted from `session-focus.ts`: the provider keeps context/tool
 * resolution and its fail-soft shell, while block text construction, content
 * truncation and compaction/session-label parsing stay pure and unchanged.
 */

import type { MemoryEntry } from "../../../../memory/types.ts";
import { FOCUS_TAG, FOCUS_TITLE } from "../memory/focus-entry.ts";
import { updatedAtMs } from "./session-focus-store.ts";

/** Content budget for the rendered entry, in code points. */
const DEFAULT_MAX_CHARS = 4000;

/** Marker appended when the entry content exceeds the budget. */
const TRUNCATION_MARKER = "\n\n… (truncated)";

/** dsh's session-id prefix; it carries no identity by itself. */
const SESSION_ID_PREFIX = "session-";

/** Number of session-id characters used in the entry title. */
const SHORT_SESSION_CHARS = 8;

/** dsh session event carrying a completed compaction summary. */
const COMPACTION_SUMMARY_EVENT = "compaction/summary";

/**
 * Time (epoch ms) of the LAST `compaction/summary` event carrying a finite
 * time. The event's `data` (the summary) is never read.
 *
 * @param events - The session's event log.
 * @returns The epoch-ms time, or `undefined` when the session never compacted.
 */
export function lastCompactionTime(events: readonly { type: string; data?: unknown }[]): number | undefined {
  let latest: number | undefined;
  for (const event of events) {
    if (event.type !== COMPACTION_SUMMARY_EVENT) continue;
    const time = "time" in event ? event.time : undefined;
    if (typeof time === "number" && Number.isFinite(time)) latest = time;
  }
  return latest;
}

/**
 * Render the block for an existing session-focus entry — its current content
 * bounded to `maxChars`, plus the update instruction when the agent holds
 * `memory_update`.
 *
 * @param input - The entry, the budget and the tool availability.
 * @returns The block, or `''` for an empty entry the agent cannot update.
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
    // The entry exists but holds no content yet: name it so the agent fills
    // this one instead of creating a duplicate.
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
 * compaction in the session log makes it urgent; otherwise it is stated as a
 * standing convention.
 *
 * @param input - Write tool name, session id, scope and compaction time.
 * @returns The block.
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
 * Short session label used in the entry title.
 *
 * dsh session ids are `session-<uuid>` and the prefix alone is eight
 * characters, so slicing the raw id would make every create recipe read
 * `Session focus — session-` and no title unique. The prefix is stripped
 * first; only an id that is nothing but the prefix falls back to its raw
 * first characters.
 */
function shortSession(sessionId: string): string {
  const stripped = sessionId.startsWith(SESSION_ID_PREFIX)
    ? sessionId.slice(SESSION_ID_PREFIX.length)
    : sessionId;
  const source = stripped.length > 0 ? stripped : sessionId;
  return Array.from(source).slice(0, SHORT_SESSION_CHARS).join("");
}
