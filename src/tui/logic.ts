/**
 * Pure business logic for the TUI sidebar.
 *
 * Functions are deterministic, side-effect-free, and testable without SolidJS,
 * OpenTUI, or any UI framework. Only imports from type definition modules and
 * utility modules. {@link assembleSessionScope} is the one deliberate
 * exception: it reads the dispatch state directory so scope assembly is
 * testable without the Solid renderer.
 *
 * @module
 */

import { EnginePhase, NodeStatus } from "../constants";
import type {
  MonitorSnapshot,
  TaskSnapshot,
  ActiveFunction,
  LoopSnapshot,
  GraphSessionSnapshot,
  EngineGraphSnapshot,
} from "../platform/state/types.ts";
import { computeSnapshotHealth } from "../platform/state/health.ts";
import { buildSessionScope, type SessionScopeProblem } from "../utils/session-scope";

// ── View tabs ────────────────────────────────────────────────────────────

/**
 * The sidebar's top-level views. The panel has shown ACTIVITY since the
 * activity-first redesign; the Logs tab is the second live surface over the
 * platform's own log files, and the tab model keeps a third one a one-line
 * addition rather than a rewrite of the JSX tree.
 */
export type TuiView = "activity" | "logs";

/** Every view, in tab order. */
export const TUI_VIEWS: readonly TuiView[] = ["activity", "logs"];

/** The next view in tab order, wrapping at the end. */
export function nextView(current: TuiView): TuiView {
  const index = TUI_VIEWS.indexOf(current);
  return TUI_VIEWS[(index + 1) % TUI_VIEWS.length] ?? "activity";
}

/** The previous view in tab order, wrapping at the start. */
export function previousView(current: TuiView): TuiView {
  const index = TUI_VIEWS.indexOf(current);
  return TUI_VIEWS[(index - 1 + TUI_VIEWS.length) % TUI_VIEWS.length] ?? "activity";
}

/**
 * The ONE state a Logs pane polls in: visible and not paused.
 *
 * A hidden pane is not a paused pane — it is not painted at all, which is why
 * the store freezes for it: the sidebar polls the log view only while it is the
 * active tab, and a freeze is what makes that skip cost nothing (the next poll
 * resumes from the position the pane stopped at). The two facts are derived
 * here, once, rather than being re-derived in the JSX and again in the poll.
 */
export function isLogsViewLive(view: TuiView, paused: boolean): boolean {
  return view === "logs" && !paused;
}

/**
 * The keys the Logs pane is driven by, ONE SOURCE for the layer that registers
 * them and the copy that names them.
 *
 * A key is a claim the pane makes to the reader: `hidden — press ctrl+l to
 * open` has to name the key that actually opens it, and the paused banner has
 * to name the key that actually resumes it. Spelling the same key in two files
 * is how that claim goes stale, so `index.tsx` builds its bindings from these
 * constants and `components/Logs.tsx` builds its sentences from them.
 *
 * WHY ctrl-MODIFIED KEYS. The pane is a guest in the host's keymap: the bare
 * keys a reader expects the host to own (`?` help, `r` refresh, `m`, `f`, the
 * arrows) are left alone, and every Logs control carries `ctrl`. The pane is
 * also the only surface that can act on them, so they are inert in the Activity
 * view rather than shadowing a host action.
 */
export const LOGS_TOGGLE_KEY = "ctrl+l";

/** The key that freezes and resumes the stream — shown in the paused banner. */
export const LOGS_PAUSE_KEY = "ctrl+p";

/** The key that raises the level threshold — the opposite of {@link LOGS_LEVEL_LOOSER_KEY}. */
export const LOGS_LEVEL_STRICTER_KEY = "ctrl+up";

/** The key that lowers the level threshold — the one the empty-filtered sentence names. */
export const LOGS_LEVEL_LOOSER_KEY = "ctrl+down";

/** The key that advances the channel filter, then clears it. */
export const LOGS_CHANNEL_KEY = "ctrl+n";

/**
 * The key that follows the newest records again.
 *
 * `ctrl+y` rather than `ctrl+g`: OpenCode v2's default keymap binds `ctrl+g` to
 * `session.first` (navigate to first message) and consumes it before the plugin
 * layer, while the host's default keybind table does not claim plain `ctrl+y`
 * (its line-up binding is `ctrl+alt+y`).
 */
export const LOGS_FOLLOW_KEY = "ctrl+y";


// ── Types ────────────────────────────────────────────────────────────────

export type HealthState = "ACTIVE" | "IDLE" | "NO_STATE" | "STALE" | "ERROR";

export interface HealthParams {
  phase: "loading" | "ready" | "error";
  stateDirPresent: boolean;
  consecutiveFailures: number;
  snapshot: MonitorSnapshot | null;
  sessionScope: Set<string>;
  currentSessionId: string;
  /** A live dispatch error event seen before the next snapshot refresh. */
  liveError?: boolean;
}

export interface FilteredActivityData {
  fns: ActiveFunction[];
  tasks: TaskSnapshot[];
  graphs: GraphSessionSnapshot[];
  loops: LoopSnapshot[];
  /** Engine-graph (v2) execution snapshots, session-scoped.
   *  Engine graphs carry no graph-level sessionId, so they are surfaced in the
   *  current session's activity view (matching the monitor reader's unfiltered
   *  projection); only the text filter applies. */
  engineGraphs: EngineGraphSnapshot[];
}

export interface FilterParams {
  snapshot: MonitorSnapshot | null;
  stateDirPresent: boolean;
  sessionScope: Set<string>;
  currentSessionId: string;
  filterText: string;
  /** Restrict rows to one dispatch session id, for an embedding view. */
  filterSessionId?: string | null;
  /** Non-empty means only tasks with one of these statuses are returned. */
  activeStatuses?: ReadonlySet<string> | readonly string[];
}

// ── Session scope assembly ──────────────────────────────────────────────

/** Inputs for {@link assembleSessionScope}. */
export interface AssembleSessionScopeParams {
  stateDir: string;
  currentSessionId: string;
  snapshot: MonitorSnapshot;
}

/** The assembled scope plus whether every dispatch source was readable. */
export interface AssembledSessionScope {
  scope: Set<string>;
  complete: boolean;
  problems: SessionScopeProblem[];
}

/**
 * Assemble the activity view's session scope from the dispatch state.
 *
 * Graph-dispatched workers are parented by a graph-scoped key rather than by a
 * session id, so the engine-graph nodes' `dispatchSessionId`s are passed to
 * {@link buildSessionScope} as explicit seeds; its transitive walk then also
 * discovers those workers' own dispatch children.
 */
export function assembleSessionScope(params: AssembleSessionScopeParams): AssembledSessionScope {
  const { stateDir, currentSessionId, snapshot } = params;

  const graphSessionIds: string[] = [];
  for (const graph of snapshot.engineGraphs) {
    for (const node of graph.nodes) {
      if (node.dispatchSessionId) graphSessionIds.push(node.dispatchSessionId);
    }
  }

  const { sessionIds, complete, problems } = buildSessionScope(stateDir, currentSessionId, {
    extraSessionIds: graphSessionIds,
  });

  // Last-resort widening: when nothing widened the scope beyond the current
  // session, adopt every runtime session ID present in the snapshot. The TUI
  // may be loaded in a session that is not a dispatch parent; without this
  // fallback the scope collapses to one session and every filter drops all
  // activity.
  if (sessionIds.size === 1) {
    for (const task of snapshot.tasks) {
      if (task.sessionId) sessionIds.add(task.sessionId);
    }
    for (const fn of snapshot.activeFunctions) {
      sessionIds.add(fn.sessionId);
    }
    for (const graph of snapshot.graphSessions) {
      sessionIds.add(graph.sessionId);
    }
    for (const loop of snapshot.loops) {
      sessionIds.add(loop.originSessionId);
    }
  }

  return { scope: sessionIds, complete, problems };
}

/**
 * The status-seat copy for an incomplete scope.
 *
 * Empty when there is nothing to report; otherwise a header line and the count
 * of unreadable dispatch sources. Every line fits the 40-cell sidebar — the
 * widest is the plural form at 35 cells.
 */
export function scopeHintLines(problems: readonly SessionScopeProblem[]): string[] {
  if (problems.length === 0) return [];
  const noun = problems.length === 1 ? "source" : "sources";
  return ["scope incomplete", `${problems.length} dispatch state ${noun} unreadable`];
}

// ── Health computation ───────────────────────────────────────────────────

/**
 * Compute the health state from raw inputs.
 *
 * Snapshot row semantics come from the shared monitor/TUI evaluator; this
 * wrapper only adds the view's availability layer (loading / absent state
 * directory / stale or failed refresh / a live error seen before the poll).
 */
export function computeHealth(params: HealthParams): HealthState | null {
  const {
    phase,
    stateDirPresent,
    consecutiveFailures,
    snapshot,
    sessionScope,
    currentSessionId,
    liveError,
  } = params;

  if (phase === "loading") return null;
  if (!stateDirPresent) return "NO_STATE";
  if (phase === "error") return "ERROR";
  if (consecutiveFailures > 0) return snapshot ? "STALE" : "ERROR";
  if (!snapshot) return "IDLE";
  if (liveError === true) return "ERROR";
  return computeSnapshotHealth(snapshot, { sessionScope, currentSessionId });
}

// ── Engine-graph phase derivation ─────────────────────────────────────────

/**
 * Derive the effective engine lifecycle phase to display for a graph.
 *
 * A graph with any node in `running` status is never presented as idle: the
 * underlying session is actively executing (e.g. a node running a shell
 * command) even when the engine's persisted phase momentarily reads `idle`
 * (no node advancement is happening while work is in flight). Surface it as
 * `executing` instead of a stale `idle` to avoid false idle flicker.
 */
export function deriveEnginePhase(graph: {
  phase: EnginePhase | "stopped";
  nodeStatusCounts: Record<string, number>;
}): EnginePhase | "stopped" {
  if (graph.phase === "stopped") return "stopped";
  const running = graph.nodeStatusCounts[NodeStatus.Running] ?? 0;
  if (running > 0) return EnginePhase.Executing;
  return graph.phase;
}

// ── Active task filtering and sorting ────────────────────────────────────

/**
 * Status priority ranking for sort order:
 * error/timeout (0), running (1), pending (2), others (3).
 */
function statusRank(status: string): number {
  const rank: Record<string, number> = { error: 0, timeout: 0, running: 1, pending: 2 };
  return rank[status] ?? 3;
}

/**
 * Filter tasks to only active/pending/error/timeout ones within the session
 * scope, then sort by priority (errors first, then running, then pending).
 *
 * Within the same priority, sorts by startedAt (most recent first for errors,
 * earliest first for running/pending).
 */
export function getActiveTasks(
  snapshot: MonitorSnapshot | null,
  sessionScope: Set<string>,
  currentSessionId: string,
): TaskSnapshot[] {
  if (!snapshot) return [];

  return snapshot.tasks
    .filter((t) => {
      if (t.status !== "running" && t.status !== "pending" && t.status !== "error" && t.status !== "timeout") {
        return false;
      }
      const sid = t.sessionId;
      return sid && (sessionScope.has(sid) || sid === currentSessionId);
    })
    .sort((a, b) => {
      const ra = statusRank(a.status);
      const rb = statusRank(b.status);
      if (ra !== rb) return ra - rb;
      if (a.status === "error" || a.status === "timeout") {
        // Most recent errors first
        return b.startedAt.localeCompare(a.startedAt);
      }
      return a.startedAt.localeCompare(b.startedAt);
    });
}

// ── Filtered activity data ──────────────────────────────────────────────

/**
 * Compute the filtered activity data for the activity panel.
 *
 * Combines active functions, active tasks, graphs, and loops — all
 * scoped to the current session and optionally filtered by text.
 */
export function computeFilteredActivity(params: FilterParams): FilteredActivityData {
  const { snapshot, stateDirPresent, sessionScope, currentSessionId, filterText } = params;

  if (!snapshot || !stateDirPresent) {
    return { fns: [], tasks: [], graphs: [], loops: [], engineGraphs: [] };
  }

  const ft = filterText.toLowerCase();
  const filterMatch = (name: string | null | undefined): boolean =>
    ft === "" || (name?.toLowerCase().includes(ft) ?? false);
  const filterSessionId = params.filterSessionId ?? null;
  const activeStatuses: ReadonlySet<string> | undefined = params.activeStatuses === undefined
    ? undefined
    : params.activeStatuses instanceof Set
      ? params.activeStatuses
      : new Set(params.activeStatuses);

  const fns = [...snapshot.activeFunctions]
    .filter((fn) =>
      sessionScope.has(fn.sessionId) &&
      (filterSessionId === null || fn.sessionId === filterSessionId) &&
      filterMatch(fn.name ?? fn.agentId ?? fn.sessionId))
    .sort((a, b) => {
      const aAgent = a.agentId !== null && a.agentId !== undefined;
      const bAgent = b.agentId !== null && b.agentId !== undefined;
      if (aAgent !== bAgent) return aAgent ? -1 : 1;
      const aGated = a.phase !== "active" && a.phase !== "complete";
      const bGated = b.phase !== "active" && b.phase !== "complete";
      if (aGated !== bGated) return aGated ? -1 : 1;
      if (b.continuationCount !== a.continuationCount) return b.continuationCount - a.continuationCount;
      return (a.name ?? "").localeCompare(b.name ?? "");
    });

  const tasks = getActiveTasks(snapshot, sessionScope, currentSessionId)
    .filter((t) =>
      (filterSessionId === null || t.sessionId === filterSessionId) &&
      (activeStatuses === undefined || activeStatuses.size === 0 || activeStatuses.has(t.status)) &&
      filterMatch(t.agent));

  const graphs = snapshot.graphSessions.filter(
    (g) =>
      sessionScope.has(g.sessionId) &&
      (filterSessionId === null || g.sessionId === filterSessionId) &&
      filterMatch(g.sessionId),
  );

  const loops = snapshot.loops.filter(
    (l) =>
      (sessionScope.has(l.originSessionId) || l.originSessionId === currentSessionId) &&
      (filterSessionId === null || l.originSessionId === filterSessionId) &&
      filterMatch((l as { fnName?: string }).fnName),
  );

  // Engine graphs carry no graph-level sessionId, so session scoping is
  // implicit (they are surfaced in this session's view); only the text filter
  // applies, matching on graphId / agentId provenance when present.
  const engineGraphs = snapshot.engineGraphs.filter((g) =>
    filterMatch(g.graphId ?? (g.agentId ? g.agentId : undefined)),
  );

  return { fns, tasks, graphs, loops, engineGraphs };
}
