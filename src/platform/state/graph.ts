import { readFileSync } from "node:fs";
import { tryReadJson, listStateFiles, listNDJSONFiles, errorMessage } from "./reader-utils.ts";
import { createSubLogger } from "../../logger.ts";
import type {
  LoopSnapshot,
  GraphEvent,
  GraphEventType,
} from "./types.ts";
import { finiteNumber, isRecord } from "./validation.ts";

const log = createSubLogger("monitor-reader");

// ── Full graph session with execution state ──────────────────────────

const TERMINAL_LOOP_PHASES = new Set([
  "complete",
  "cancelled",
  "interrupted",
  "error",
]);

const GRAPH_EVENT_TYPES: ReadonlySet<string> = new Set<GraphEventType>([
  "node_dispatched",
  "node_completed",
  "phase_change",
  "budget_update",
  "notification_degraded",
]);

function isGraphEventType(value: unknown): value is GraphEventType {
  return typeof value === "string" && GRAPH_EVENT_TYPES.has(value);
}

/** True when `value` is absent or a finite number. */
function isOptionalFinite(value: unknown): boolean {
  return value === undefined || finiteNumber(value) !== undefined;
}

/**
 * Validate and narrow one `{ id, state }` loop entry. Returns null when the
 * entry is not shaped like a persisted loop record.
 */
function parseLoopEntry(entry: unknown): LoopSnapshot | null {
  if (!isRecord(entry) || !isRecord(entry.state)) return null;
  const st = entry.state;

  const originSessionId =
    typeof st.originSessionId === "string" && st.originSessionId.length > 0
      ? st.originSessionId
      : typeof entry.id === "string" && entry.id.length > 0
        ? entry.id
        : null;
  if (originSessionId === null) return null;

  if (st.phase !== undefined && typeof st.phase !== "string") return null;
  if (st.agent !== undefined && typeof st.agent !== "string") return null;
  if (st.mode !== undefined && typeof st.mode !== "string") return null;
  if (st.errorReason !== undefined && typeof st.errorReason !== "string") return null;
  if (st.activeWorkerSessionId !== undefined && typeof st.activeWorkerSessionId !== "string") {
    return null;
  }
  if (
    !isOptionalFinite(st.current) ||
    !isOptionalFinite(st.total) ||
    !isOptionalFinite(st.startedAt) ||
    !isOptionalFinite(st.updatedAt)
  ) {
    return null;
  }

  const startedAt = finiteNumber(st.startedAt) ?? 0;
  const elapsedMs = startedAt > 0 ? Math.max(0, Date.now() - startedAt) : 0;

  return {
    originSessionId,
    agent: typeof st.agent === "string" ? st.agent : "",
    phase: typeof st.phase === "string" ? st.phase : "unknown",
    current: finiteNumber(st.current) ?? 0,
    total: finiteNumber(st.total) ?? 0,
    mode: typeof st.mode === "string" ? st.mode : "inherit",
    elapsedMs,
    ...(typeof st.errorReason === "string" ? { errorReason: st.errorReason } : {}),
    ...(typeof st.activeWorkerSessionId === "string" && st.activeWorkerSessionId.length > 0
      ? { activeWorkerSessionId: st.activeWorkerSessionId }
      : {}),
  };
}

/**
 * Parse all `loops-{hash}.json` files in the state directory and return
 * LoopSnapshot entries for non-terminal loops only.
 *
 * The loop coordinator persists the full LoopState map via LoopStore.
 * Terminal phases (complete, cancelled, interrupted, error) are excluded.
 * Malformed entries are skipped and counted rather than aborting the file or
 * reader. Returns an empty array when no loop files exist.
 */
export function readLoopSnapshots(stateDir: string): LoopSnapshot[] {
  const loopFiles = listStateFiles(stateDir, "loops-");
  if (loopFiles.length === 0) return [];

  const snapshots: LoopSnapshot[] = [];

  for (const filePath of loopFiles) {
    const raw = tryReadJson(filePath);
    if (!isRecord(raw) || !Array.isArray(raw.loops)) {
      if (raw !== null) log.warn(`${filePath}: malformed loop file; skipped`);
      continue;
    }

    let rejected = 0;
    for (const entry of raw.loops) {
      const snapshot = parseLoopEntry(entry);
      if (snapshot === null) {
        rejected += 1;
        continue;
      }
      // Skip terminal phases
      if (TERMINAL_LOOP_PHASES.has(snapshot.phase)) continue;
      snapshots.push(snapshot);
    }
    if (rejected > 0) {
      log.warn(`${filePath}: skipped ${rejected} invalid loop entry(s)`);
    }
  }

  return snapshots;
}

/**
 * Parse the durable graph event log (`graph-events-{hash}.ndjson`) files in
 * the state directory and return the most recent {@link GraphEvent}s as typed
 * events, in chronological order.
 *
 * Files are matched with the `graph-events-` prefix (see
 * {@link listNDJSONFiles}). Each line is a standalone JSON record (the writer
 * appends one complete line per event), so the reader treats every line
 * independently: a malformed or incomplete line is skipped without aborting
 * the file or the reader. Events are coalesced across all matched files,
 * ordered by `ts` (ascending), and only the last `maxLines` events are
 * returned (fewer when fewer valid lines exist).
 *
 * Returns an empty array when no files exist or no valid lines are present.
 */
export function readGraphEvents(stateDir: string, maxLines = 20): GraphEvent[] {
  const files = listNDJSONFiles(stateDir, "graph-events-");
  if (files.length === 0 || maxLines <= 0) return [];

  const events: GraphEvent[] = [];

  for (const filePath of files) {
    const raw = tryReadNDJSON(filePath);
    for (const line of raw) {
      const parsed = parseGraphEventLine(line);
      if (parsed) events.push(parsed);
    }
  }

  if (events.length === 0) return [];

  // Chronological order across all graphs; a stable tie-break keeps same-`ts`
  // events in deterministic (sorted file / line) order.
  events.sort((a, b) => a.ts - b.ts || 0);

  return events.length <= maxLines ? events : events.slice(events.length - maxLines);
}

/**
 * Read an `.ndjson` file and split it into its lines. Never throws: a missing
 * or unreadable file degrades to an empty array (the same discipline as
 * {@link tryReadJson}).
 */
function tryReadNDJSON(filePath: string): string[] {
  try {
    const raw = readFileSync(filePath, "utf-8");
    return raw.split("\n");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
    log.warn(`Failed to read ${filePath}: ${errorMessage(err)}`);
    return [];
  }
}

/**
 * Parse a single NDJSON line into a {@link GraphEvent}, or return null when
 * the line is malformed (not valid JSON, missing the required `ts` /
 * `graphId` / `event` fields, or an unknown event kind). Optional fields are
 * carried through only when present and correctly typed.
 */
export function parseGraphEventLine(line: string): GraphEvent | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;

  let record: unknown;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return null; // malformed line — skip
  }
  if (!isRecord(record)) return null;

  const ts = finiteNumber(record.ts);
  if (ts === undefined) return null;
  if (typeof record.graphId !== "string" || record.graphId.length === 0) return null;
  if (!isGraphEventType(record.event)) return null;

  const event: GraphEvent = {
    ts,
    graphId: record.graphId,
    event: record.event,
  };

  if (typeof record.nodeId === "string") event.nodeId = record.nodeId;
  if (typeof record.status === "string") event.status = record.status;
  if (typeof record.signalType === "string") event.signalType = record.signalType;
  if (typeof record.agent === "string") event.agent = record.agent;
  const startedAt = finiteNumber(record.startedAt);
  if (startedAt !== undefined) event.startedAt = startedAt;
  const completedAt = finiteNumber(record.completedAt);
  if (completedAt !== undefined) event.completedAt = completedAt;

  return event;
}
