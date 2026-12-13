import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createSubLogger } from "../../logger.ts";
import { stateDirFor } from "../../utils/state-paths.ts";
import { readResultSidecar, resultSidecarPath } from "../../dispatch/completion/result-extractor.ts";
import { BACKGROUND_STALE_TIMEOUT_MS } from "../../dispatch/config.ts";
import type { MetricsSnapshot } from "../../dispatch/persistence/metrics.ts";
import type {
  TaskSnapshot,
  ActiveFunction,
  MonitorSnapshot,
  LoopSnapshot,
  GraphSessionSnapshot,
  EngineGraphSnapshot,
  GraphEvent,
  DispatchSummary,
  ConcurrencyStatus,
  NDJSONEvent,
  NotificationState,
  RecoveryMetrics,
  TaskDetail,
} from "./types.ts";
import { readMetricsSnapshot, readMetricsRecentEvents } from "./metrics.ts";
import { readLoopSnapshots, readGraphEvents } from "./graph.ts";
import { readEngineGraphs } from "./engine.ts";
import { tryReadJson, listStateFiles, errorMessage } from "./reader-utils.ts";
import { readNotificationState, readRecoveryMetrics } from "./state.ts";
import { computeDurationMs, computeDispatchSummary, computeConcurrencyStatus } from "./compute.ts";
import {
  epochMsToIso,
  parseCheckpointFile,
  parseDispatchFile,
  parseFunctionStateFile,
  parseProgressFile,
  type DispatchFileRecord,
  type TaskEventStateRecord,
} from "./validation.ts";

const log = createSubLogger("monitor-reader");

export type {
  TaskSnapshot,
  ActiveFunction,
  MonitorSnapshot,
  LoopSnapshot,
  GraphSessionSnapshot,
  EngineGraphSnapshot,
  GraphNodeSnapshot,
  EngineBudgetSnapshot,
  EngineLoopGroupSnapshot,
  GraphEvent,
  DispatchSummary,
  ConcurrencyStatus,
  NDJSONEvent,
  NotificationState,
  RecoveryMetrics,
  TaskDetail,
} from "./types.ts";
export { readMetricsSnapshot, readMetricsRecentEvents } from "./metrics.ts";
export { readLoopSnapshots, readGraphEvents } from "./graph.ts";
export { readEngineGraphs } from "./engine.ts";
export { readNotificationState, readRecoveryMetrics } from "./state.ts";
export { computeDurationMs, computeDispatchSummary, computeConcurrencyStatus } from "./compute.ts";

// ── Progress / checkpoint sidecar parsing ────────────────────────
//
// Pure record validation lives in `validation.ts`; the progress/checkpoint
// helpers are imported there and only file discovery/read is handled here.

/**
 * Read a result sidecar for a read-only monitor surface.
 *
 * `readResultSidecar` returns null for ENOENT and throws every other I/O error
 * (EACCES/EISDIR/...). A missing/unreadable result must not break the whole
 * monitor snapshot or task detail, so log the non-ENOENT error and degrade it
 * to "missing" without throwing.
 */
function readSidecarForDisplay(sidecarPath: string): string | null {
  try {
    return readResultSidecar(sidecarPath);
  } catch (err) {
    log.warn(`Failed to read result sidecar ${sidecarPath}: ${errorMessage(err)}`);
    return null;
  }
}

// ── Task detail reader ────────────────────────────────────────────

/**
 * Read the full result sidecar for a specific task.
 *
 * Uses `resultSidecarPath` + `readResultSidecar` from the result-extractor
 * module. Returns a TaskDetail with the task snapshot, full text (or windowed
 * via offset/limit), total character count, and truncation info.
 *
 * `offset` and `limit` are normalized to non-negative integers; an invalid or
 * non-positive limit yields an empty window rather than a reversed slice.
 *
 * Returns null when the sidecar file does not exist or cannot be read; a
 * non-ENOENT read error is logged and degraded to null.
 */
export function readTaskDetail(
  projectDir: string,
  taskId: string,
  offset = 0,
  limit?: number,
): TaskDetail | null {
  const sidecarPath = resultSidecarPath(taskId, projectDir);
  const fullText = readSidecarForDisplay(sidecarPath);
  if (fullText === null) return null;

  const totalChars = fullText.length;
  const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const effectiveLimit = limit === undefined
    ? totalChars
    : Number.isFinite(limit)
      ? Math.max(0, Math.floor(limit))
      : 0;

  // Apply offset/limit window
  let windowText: string;
  let truncated: boolean;

  if (safeOffset >= totalChars) {
    windowText = "";
    truncated = false;
  } else {
    windowText = fullText.slice(safeOffset, safeOffset + effectiveLimit);
    truncated = windowText.length < totalChars - safeOffset;
  }

  // Build a minimal TaskSnapshot for the detail
  const task: TaskSnapshot = {
    id: taskId,
    status: "pending",
    agent: "",
    startedAt: new Date().toISOString(),
    durationMs: 0,
    depth: 0,
    mode: "sync",
    resultFullText: fullText,
    resultTotalChars: totalChars,
  };

  return {
    task,
    fullText: windowText,
    totalChars,
    offset: safeOffset,
    limit: effectiveLimit,
    truncated,
  };
}

// ── Project root resolution ───────────────────────────────────────

// Single shared implementation (normalized, .rolebox marker, home/memory
// guard) re-exported here for the monitor command and the TUI.
export { resolveProjectRoot } from "../../utils/project-root.ts";

// ── Main snapshot reader ──────────────────────────────────────────

export function readMonitorSnapshot(projectDir: string, tailChars = 0): MonitorSnapshot {
  const stateDir = stateDirFor(projectDir);

  // Scan every state file rather than recomputing a single hashed name: the
  // monitor then surfaces activity even if the writer's directory hash differs
  // (symlinked/worktree paths, legacy files), which is the whole point here.
  const taskById = new Map<string, TaskSnapshot>();
  const sessionAgentMap = new Map<string, string>();
  const liveSessions = new Set<string>();
  const eventStateById = new Map<string, TaskEventStateRecord>();
  // First pass: parse every dispatch file and collect all eventState rows before
  // projecting any task. A task's eventState may live in a different file (hash/
  // legacy/worktree changes), so reading both in one file-local pass would drop
  // the cross-file liveness fields. Sorted file-name order is preserved: later
  // files still win for duplicate task ids and eventState keys.
  const dispatchFiles: DispatchFileRecord[] = [];
  for (const dispatchPath of listStateFiles(stateDir, "dispatch-")) {
    const dispatchRaw = tryReadJson(dispatchPath);
    if (dispatchRaw === null) continue;
    const file = parseDispatchFile(dispatchRaw);
    if (file === null) {
      log.warn(`${dispatchPath}: dispatch state has no tasks array; skipped`);
      continue;
    }
    if (file.rejectedTasks > 0 || file.rejectedEventStates > 0) {
      log.warn(
        `${dispatchPath}: skipped ${file.rejectedTasks} invalid task row(s) and ` +
        `${file.rejectedEventStates} invalid event-state row(s)`,
      );
    }
    if (file.malformedEventState) {
      log.warn(`${dispatchPath}: eventState is not a plain object; skipped`);
    }
    dispatchFiles.push(file);

    // Collect eventState if present
    for (const [taskId, es] of Object.entries(file.eventState)) {
      eventStateById.set(taskId, es);
    }
  }

  // Second pass: project tasks now that every file's eventState is available.
  for (const file of dispatchFiles) {
    for (const st of file.tasks) {
      if (st.sessionId && st.agent) sessionAgentMap.set(st.sessionId, st.agent);
      if (st.sessionId && (st.status === "running" || st.status === "pending")) {
        liveSessions.add(st.sessionId);
      }

      let resultPreview: string | undefined;
      let resultTotalChars: number | undefined;
      if (tailChars > 0) {
        // Try the stored sidecarPath first; fall back to the rebuilt path
        // (same approach as readTaskDetail). The stored path may be empty/stale
        // when materialization hasn't completed, failed, or the project moved.
        let full: string | null = null;
        if (st.result?.sidecarPath) {
          resultTotalChars = st.result.totalChars;
          full = readSidecarForDisplay(st.result.sidecarPath);
        }
        if (full === null) {
          const rebuiltPath = resultSidecarPath(st.id, projectDir);
          full = readSidecarForDisplay(rebuiltPath);
        }
        if (full !== null) {
          resultPreview = full.length > tailChars
            ? full.slice(-tailChars)
            : full;
          if (resultTotalChars === undefined) {
            resultTotalChars = full.length;
          }
        }
      }

      const es = eventStateById.get(st.id);

      // Compute lastActivityAgoMs: the gap between now and the most recent
      // signal of life (progress update, event timestamp, or creation time).
      let lastActivityAgoMs: number | undefined;
      if (es) {
        const createTime = Date.parse(st.startedAt);
        const times = [es.lastProgressUpdate, es.lastEventAt, createTime].filter(
          (time): time is number => Number.isFinite(time),
        );
        if (times.length > 0) {
          lastActivityAgoMs = Date.now() - Math.max(...times);
        }
      }

      taskById.set(st.id, {
        id: st.id,
        status: st.status,
        agent: st.agent,
        description: st.description,
        startedAt: st.startedAt,
        completedAt: st.completedAt,
        durationMs: computeDurationMs(st.startedAt, st.completedAt),
        error: st.error,
        depth: st.depth ?? 0,
        mode: st.mode ?? "background",
        sessionId: st.sessionId,
        resultPreview,
        resultTotalChars,

        // Liveness / event-tracking fields
        lastEventAt: es ? epochMsToIso(es.lastEventAt) : undefined,
        lastProgressUpdate: es ? epochMsToIso(es.lastProgressUpdate) : undefined,
        hasProducedOutput: es ? es.hasProducedOutput : undefined,
        toolCalls: st.toolCalls,
        consecutiveFetchFailures: es ? es.consecutiveFetchFailures : undefined,
        staleTimeoutMs: undefined, // computed below in a second pass
        lastActivityAgoMs,
      });
    }
  }

  // Populate staleTimeoutMs for running/pending tasks.
  // All tasks share the same configured background default since per-task
  // overrides are not persisted in the dispatch file.
  for (const task of taskById.values()) {
    if (task.status === "running" || task.status === "pending") {
      task.staleTimeoutMs = BACKGROUND_STALE_TIMEOUT_MS;
    }
  }

  let activeFunctions: ActiveFunction[] = [];
  const seenFn = new Set<string>();
  for (const fnstatePath of listStateFiles(stateDir, "fnstate-")) {
    const fnstateRaw = tryReadJson(fnstatePath);
    if (fnstateRaw === null) continue;
    const file = parseFunctionStateFile(fnstateRaw);
    if (file === null) {
      log.warn(`${fnstatePath}: function state has no sessions array; skipped`);
      continue;
    }
    if (file.rejectedSessions > 0 || file.rejectedFunctions > 0) {
      log.warn(
        `${fnstatePath}: skipped ${file.rejectedSessions} invalid session row(s) and ` +
        `${file.rejectedFunctions} invalid function row(s)`,
      );
    }
    for (const session of file.sessions) {
      for (const fn of session.fns) {
        if (fn.state.phase === "complete") continue;
        const key = `${session.sessionId}\u0000${fn.name}`;
        if (seenFn.has(key)) continue;
        seenFn.add(key);
        activeFunctions.push({
          sessionId: session.sessionId,
          agentId: null,
          name: fn.name,
          phase: fn.state.phase,
          continuationCount: fn.state.continuationCount ?? 0,
          currentTurn: fn.state.currentTurn,
          activatedAtTurn: fn.state.activatedAtTurn,
          gateSatisfied: fn.state.gateSatisfied,
          cooldownUntilTurn: fn.state.cooldownUntilTurn,
          toolsObserved: fn.state.toolsObserved,
          evidenceObserved: Object.keys(fn.state.evidenceObserved ?? {}),
        });
      }
    }
  }

  for (const af of activeFunctions) {
    af.agentId = sessionAgentMap.get(af.sessionId) ?? null;
  }

  // Keep only active functions whose dispatch session is live. Loops are
  // cross-filtered separately below; legacy graphSessions no longer has rows.
  activeFunctions = activeFunctions.filter((af) => liveSessions.has(af.sessionId));

  // Read optional metrics, notifications, and recovery state
  const metrics = readMetricsSnapshot(stateDir);
  const metricsRecentEvents = readMetricsRecentEvents(stateDir);
  const notifications = readNotificationState(stateDir);
  const recovery = readRecoveryMetrics(stateDir);

  const loops = readLoopSnapshots(stateDir);

  // Engine-graph (v2) and event readers — surfaced unfiltered. An engine graph
  // is a multi-agent primitive: its `graphId` never equals a dispatch task's
  // `sessionId`, and per-node liveness is tracked under `dispatchTaskId` /
  // `dispatchSessionId`, not the graphId. The graph's own `phase` already
  // conveys liveness, so a persisted engine graph is surfaced even when no
  // running dispatch task sessionId equals its graphId.
  //
  // The authoritative graph store is read-only here and may be corrupt or
  // unreadable; degrade that region to empty rather than failing the whole
  // monitor snapshot (readEngineGraphs itself stays strict for direct callers).
  let engineGraphs: EngineGraphSnapshot[] = [];
  try {
    engineGraphs = readEngineGraphs(stateDir);
  } catch (err) {
    log.warn(`engine graph snapshot unavailable: ${errorMessage(err)}`);
  }
  const graphEvents = readGraphEvents(stateDir);
  // Cross-filter loops by live sessions
  const filteredLoops = loops.filter(
    (l) =>
      liveSessions.has(l.originSessionId) ||
      (l.activeWorkerSessionId ? liveSessions.has(l.activeWorkerSessionId) : false),
  );

  // Compute dispatch summary from collected tasks
  const tasks = [...taskById.values()];
  const dispatchSummary = computeDispatchSummary(tasks);

  // Aggregate concurrency status from metrics gauges
  const concurrency = computeConcurrencyStatus(metrics);

  // ── Read progress data ─────────────────────────────────────────
  const progressDir = join(stateDir, "progress");
  let progress: MonitorSnapshot["progress"];
  try {
    const files = readdirSync(progressDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    if (files.length > 0) {
      progress = {};
      for (const file of files) {
        const taskId = file.replace(/\.json$/, "");
        try {
          const raw = tryReadJson(join(progressDir, file));
          const parsed = parseProgressFile(raw);
          if (parsed !== null) progress[taskId] = parsed;
        } catch (err) {
          log.warn(`Failed to read progress file ${file}: ${errorMessage(err)}`);
        }
      }
      if (Object.keys(progress).length === 0) progress = undefined;
    }
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      log.warn(`Failed to read progress directory ${progressDir}: ${errorMessage(err)}`);
    }
  }

  // ── Read checkpoint data ──────────────────────────────────────
  const checkpointDir = join(stateDir, "checkpoints");
  let checkpoints: MonitorSnapshot["checkpoints"];
  try {
    const files = readdirSync(checkpointDir)
      .filter((f) => f.endsWith(".json"))
      .sort();
    if (files.length > 0) {
      checkpoints = {};
      for (const file of files) {
        const taskId = file.replace(/\.json$/, "");
        try {
          const raw = tryReadJson(join(checkpointDir, file));
          const parsed = parseCheckpointFile(raw);
          if (parsed !== null) checkpoints[taskId] = parsed;
        } catch (err) {
          log.warn(`Failed to read checkpoint file ${file}: ${errorMessage(err)}`);
        }
      }
      if (Object.keys(checkpoints).length === 0) checkpoints = undefined;
    }
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      log.warn(`Failed to read checkpoint directory ${checkpointDir}: ${errorMessage(err)}`);
    }
  }

  return {
    projectDir,
    timestamp: new Date().toISOString(),
    tasks,
    activeFunctions,
    loops: filteredLoops,
    // Legacy surface: v2 engine graphs are surfaced via `engineGraphs`; the
    // field is kept as an empty array for existing snapshot consumers.
    graphSessions: [],
    engineGraphs,
    graphEvents,
    dispatchSummary,
    concurrency,
    progress,
    checkpoints,
    metrics: metrics ?? undefined,
    metricsRecentEvents: metricsRecentEvents.length > 0 ? metricsRecentEvents : undefined,
    notifications: notifications ?? undefined,
    recovery: recovery ?? undefined,
  };
}
