/**
 * TUI sidebar state management.
 *
 * Creates the SolidJS-reactive sidebar renderer with signals,
 * refresh cycle, health memo, and JSX assembly.
 *
 * The renderer exposes its key actions through a per-plugin
 * {@link TuiPanelHub} instead of module-level mutable references.
 *
 * @module
 */

/** @jsxImportSource @opentui/solid */
import { createSignal, createMemo, onCleanup, createRoot, Show, For, ErrorBoundary, type JSX } from "solid-js";
import { existsSync } from "node:fs";
import { stateDirFor } from "../utils/state-paths";
import { readMonitorSnapshot, readTaskDetail } from "../platform/state/reader.ts";
import {
  readLiveEngineGraphs,
  mergeLiveEngineGraphs,
} from "../platform/state/engine.ts";
import type {
  MonitorSnapshot,
  TaskDetail,
} from "../platform/state/reader.ts";
import {
  type ThemeColors, type HealthState,
  rgbaToCSS, BOLD, DIM, DIM_ITALIC,
  readPackageVersion, agentLeaf, agentRoot,
} from "./helpers";
import {
  renderHeader, renderRule,
  renderPulse, healthDisplay, renderStaleHint, renderRefreshError, renderNoStateBody,
  renderActivity, renderTaskDetailPanel,
  renderLogs,
} from "./components/index";
import { renderScopeHint } from "./components/Pulse";
import type { SessionScopeProblem } from "../utils/session-scope";
import {
  cycleLogsChannel,
  createLogsStore,
  logsDropCounts,
  pollLogsStore,
  setLogsChannel,
  setLogsPaused,
  stepLogsLevel,
  type LogsDropCounts,
  type LogsStore,
} from "./logs";
import type { LogRecord } from "../log/types";
import { watchLogSource } from "../log/watch.ts";
import { createLogger } from "../log/index.ts";
import {
  assembleSessionScope,
  computeFilteredActivity,
  computeHealth,
  isLogsViewLive,
  nextView,
  type TuiView,
} from "./logic";

import { foldGraphSignals, pruneGraphSignals } from "./events";
import { createTuiPanelHub, type TuiPanelHub } from "./controller.ts";
const PACKAGE_VERSION = readPackageVersion();
const log = createLogger("tui");

/** Minimal structural view of the slot context the renderer reads. */
export interface TuiSlotContext {
  theme: { current: unknown };
}

// ── Detail panel constants ─────────────────────────────────────────────
const DETAIL_SCROLL_STEP = 500;

/**
 * How many log records the pane paints.
 *
 * The BUFFER holds up to 500 and the pane paints its newest slice: a sidebar is
 * a few dozen rows tall, so painting the whole buffer would spend the frame on
 * records no reader can see. The buffer keeps them, the counters report them,
 * and this is a presentation choice — not a second cap.
 */
const LOGS_PANE_ROWS = 200;

/**
 * Create the sidebar renderer closure.
 *
 * Returns a function suitable for use as a sidebar_content slot
 */
export function createSidebarRenderer(
  workspaceDir: string,
  hub: TuiPanelHub = createTuiPanelHub(),
) {
  return (
    ctx: TuiSlotContext,
    props: { session_id: string },
  ) =>
    createRoot((dispose) => {
      const [phase, setPhase] = createSignal<"loading" | "ready" | "error">("loading");
      const [snapshot, setSnapshot] = createSignal<MonitorSnapshot | null>(null);
      const [stateDirPresent, setStateDirPresent] = createSignal(false);
      const [consecutiveFailures, setConsecutiveFailures] = createSignal(0);

      const [refreshError, setRefreshError] = createSignal<string | null>(null);
      // Live dispatch-error events observed before the next disk snapshot.
      // task id -> seen-at epoch ms; cleared once the snapshot reflects it or
      // after a short fallback window.
      const [liveErrors, setLiveErrors] = createSignal<ReadonlyMap<string, number>>(new Map());

      // Current session ID — used to filter to only this session's activity.
      // Declared BEFORE the Logs store, which takes it as the view's session
      // identity at construction: a store built from a `const` that is still in
      // its temporal dead zone throws `Cannot access 'currentSessionId' before
      // initialization` while the renderer mounts (measured through the headless
      // renderer, which is how this ordering was found).
      const currentSessionId = props?.session_id ?? "";
      const [sessionScope, setSessionScope] = createSignal<Set<string>>(new Set([currentSessionId]));
      const [scopeProblems, setScopeProblems] = createSignal<readonly SessionScopeProblem[]>([]);

      // ── View tabs and the Logs pane ──────────────────────────────────
      // The Logs view is the second live surface over the platform's own log
      // files. It shares THIS renderer's 1s refresh instead of starting a timer
      // of its own, and it holds only a cursor between polls.
      //
      // NO SESSION NARROWING BY DEFAULT. The host slot hands this renderer a
      // session id, and the Activity view narrows by it — but the records on
      // disk carry no session: no producer in `src/` writes `scope.sessionId`,
      // so a store built with `sessionId: <host session>` filters every record
      // away and paints an empty pane over a full log directory (measured: 6
      // records in the file, 0 in the pane). The Logs view therefore starts on
      // EVERY session. {@link setLogsSession} stays in the data layer for a
      // caller whose source really carries the field.
      const [view, setView] = createSignal<TuiView>("activity");
      const [logPaused, setLogPaused] = createSignal(false);
      const [logFilterText, setLogFilterText] = createSignal("");
      const [logChannels, setLogChannels] = createSignal<readonly string[]>([]);
      const [logRecords, setLogRecords] = createSignal<readonly LogRecord[]>([]);
      const [logSource, setLogSource] = createSignal<string | null>(null);
      const [logSkipped, setLogSkipped] = createSignal(0);
      const [logDropped, setLogDropped] = createSignal<LogsDropCounts>({ dropped: 0, earlierDropped: 0 });
      const [logPending, setLogPending] = createSignal(false);
      const [logError, setLogError] = createSignal<string | null>(null);
      let logsStore: LogsStore = createLogsStore();
      // Reactive mirrors of the store facts the tab line and Logs header both
      // read, so each renderer path observes the same committed filter state.
      const [logChannelCatalog, setLogChannelCatalog] = createSignal<readonly string[]>(logsStore.channels);
      const [logMinLevel, setLogMinLevel] = createSignal(logsStore.filters.minLevel);

      /**
       * Publish a store's state to the signals the pane renders from.
       *
       * The STORE is the pause state (it owns the frozen cursor), and the
       * `logPaused` signal is a mirror of it kept for the places that only need
       * the flag. Both are set here, from the store, so they cannot disagree: a
       * paused pane that does not say it is paused is the one failure mode a
       * live stream must not have.
       */
      function publishLogs(next: LogsStore): void {
        logsStore = next;
        setLogPaused(next.paused);
        setLogSource(next.source === null ? null : next.source.path);
        setLogSkipped(next.skippedLines);
        // ONE mapping for the two counters (logsDropCounts): they are disjoint,
        // so the pane's status line can add them without doubling a loss.
        setLogDropped(logsDropCounts(next.buffer));
        setLogPending(next.pending);
        setLogError(next.error === null ? null : next.error.message);
        setLogChannels(next.filters.channels);
        setLogChannelCatalog(next.channels);
        setLogMinLevel(next.filters.minLevel);
        setLogRecords(next.buffer.records);
      }

      /**
       * One log poll, from the sidebar's own 1s refresh.
       *
       * The store READS only while the Logs tab is open and unpaused; a hidden
       * or paused pane passes `hostPaused`, which freezes the stream at the
       * position it stopped at instead of advancing behind the reader's back —
       * and a frozen poll performs no disk read at all, so the Activity view
       * (where the Logs pane is not painted) costs zero log I/O per tick.
       */
      function pollLogs(): void {
        // `view()` is the reactive read: the poll belongs to the panel's 1s
        // cycle, which runs whether or not the Logs tab is showing, and the
        // freeze is what a hidden tab costs.
        const live = isLogsViewLive(view(), logsStore.paused);
        // ONE store update per tick: a frozen poll answers the very store it was
        // given, so a tab nobody is looking at publishes nothing.
        const polled = pollLogsStore(logsStore, { hostPaused: !live });
        if (polled.store !== logsStore) publishLogs(polled.store);
      }

      function toggleLogs(): void {
        const next = nextView(view());
        setView(next);
        // OPENING THE PANE READS NOW. A hidden pane does not poll — a frozen
        // poll performs no read at all — so without this the Logs tab would
        // paint `no records yet` for up to a full second over a log directory
        // full of records: the pane telling the reader something it has not
        // checked. This is the same read the 1s cycle makes, not a second
        // cadence, and it resumes from the frozen cursor, so nothing is
        // repeated and nothing is skipped.
        if (next === "logs") pollLogs();
      }

      function pauseLogs(): void {
        if (view() !== "logs") return;
        publishLogs(setLogsPaused(logsStore, !logsStore.paused));
      }

      function levelLogs(direction: number): void {
        publishLogs(stepLogsLevel(logsStore, direction));
      }

      function channelLogs(): void {
        const available = logChannelCatalog();
        publishLogs(available.length === 0 ? setLogsChannel(logsStore, "") : cycleLogsChannel(logsStore, available));
      }

      function followLogs(): void {
        // "Follow" is the free-text filter's opposite number: it clears the
        // pane's own narrowing and its pause, so the next poll lands on the
        // newest records — a cursor has nothing to scroll, so this is the whole
        // of "auto-follow" for a tail-style pane.
        setLogFilterText("");
        publishLogs(setLogsPaused(logsStore, false));
      }

      // Task detail panel state
      const [selectedTaskIndex, setSelectedTaskIndex] = createSignal(0);
      const [detailView, setDetailView] = createSignal(false);
      const [detailOffset, setDetailOffset] = createSignal(0);
      const [detailData, setDetailData] = createSignal<TaskDetail | null>(null);

      // Live graph signals, fed from drained graph events for sub-250ms
      // engine-graph signal display:
      //   graphSignals — graphId → most recent ENGINE PHASE (graph_signal only)
      //   nodeSignals  — `${graphId}::${nodeId}` → most recent node status
      // The maps are mutated in place via foldGraphSignals; the signal holds a
      // fresh wrapper to trigger reactivity without copying the whole maps.
      const initialLiveSignals = {
        graphSignals: new Map<string, string>(),
        nodeSignals: new Map<string, string>(),
      };
      const [liveSignals, setLiveSignals] = createSignal(initialLiveSignals);
      let lastGood: MonitorSnapshot | null = null;
      let canceled = false;

      const tc = () => ctx.theme.current as unknown as ThemeColors;

      // ── Helper: read task detail with workspaceDir ──
      function readDetail(taskId: string, offset = 0): void {
        try {
          const result = readTaskDetail(workspaceDir, taskId, offset, DETAIL_SCROLL_STEP);
          setDetailData(result);
        } catch (err) {
          // Keep the last good detail; a failed scroll must not blank the pane.
          log.warn("task detail could not be read", {
            taskId,
            offset,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── Health memo (session-scoped, shared semantics) ──
      const health = createMemo<HealthState | null>(() =>
        computeHealth({
          phase: phase(),
          stateDirPresent: stateDirPresent(),
          consecutiveFailures: consecutiveFailures(),
          snapshot: snapshot(),
          sessionScope: sessionScope(),
          currentSessionId,
          liveError: liveErrors().size > 0,
        }));

      // ── Sync refresh (1s) — drains live events for sub-250ms updates ──
      let refreshFailureCount = 0;
      let lastRefreshFailureReason: string | null = null;
      function refresh(): void {
        try {
          const present = existsSync(stateDirFor(workspaceDir));
          setStateDirPresent(present);

          // Drain the live event buffer — the 250ms poll in events.ts may have
          // detected new activity before the 1s disk snapshot confirms it.
          const bridge = hub.eventBridge();
          const liveEvents = bridge ? bridge.buffer.drain() : [];

          // Fold graph events into the live-signal maps for engine-graph
          // display: graphSignals carries engine phase only (graph_signal),
          // nodeSignals carries per-node status (`${graphId}::${nodeId}`) from
          // graph_node_start (running) / graph_node_end (terminal status).
          const signalMaps = liveSignals();
          let signalsChanged = false;
          if (liveEvents.some((e) =>
            e.type === "graph_signal" || e.type === "graph_node_start" || e.type === "graph_node_end"
          )) {
            const folded = foldGraphSignals(
              liveEvents,
              signalMaps.graphSignals,
              signalMaps.nodeSignals,
            );
            signalsChanged = folded.changed;
          }

          const snap = readMonitorSnapshot(workspaceDir);
          if (canceled) return;

          // Live-source merge (monitor S10): overlay the in-memory graph
          // registry over the disk snapshot — live wins by graphId, and the
          // disk-only remainder keeps the stale-terminal gate (so a dead
          // persisted complete graph is never resurrected). On platforms
          // where the engine never persists (opencode), this is what surfaces
          // a running graph at all; on disk platforms it merges the same
          // scan idempotently (live == disk, empty remainder).
          snap.engineGraphs = mergeLiveEngineGraphs(
            snap.engineGraphs,
            readLiveEngineGraphs(stateDirFor(workspaceDir)),
          );

          // Prune live signals against the current snapshot plus this tick's
          // live events, so finished graphs/nodes do not accumulate forever
          // while a graph that just appeared is kept until the snapshot catches up.
          const keepGraphIds = new Set<string>();
          const keepNodeKeys = new Set<string>();
          for (const graph of snap.engineGraphs) {
            keepGraphIds.add(graph.graphId);
            for (const node of graph.nodes ?? []) {
              keepNodeKeys.add(`${graph.graphId}::${node.nodeId}`);
            }
          }
          for (const event of liveEvents) {
            if (event.type === "graph_signal") {
              keepGraphIds.add(event.graphId);
            } else if (event.type === "graph_node_start" || event.type === "graph_node_end") {
              keepGraphIds.add(event.graphId);
              keepNodeKeys.add(`${event.graphId}::${event.nodeId}`);
            }
          }
          if (pruneGraphSignals(
            signalMaps.graphSignals,
            signalMaps.nodeSignals,
            keepGraphIds,
            keepNodeKeys,
          )) {
            signalsChanged = true;
          }
          if (signalsChanged) {
            setLiveSignals({
              graphSignals: signalMaps.graphSignals,
              nodeSignals: signalMaps.nodeSignals,
            });
          }
          if (present) {
            lastGood = snap;
            const assembled = assembleSessionScope({
              stateDir: stateDirFor(workspaceDir),
              currentSessionId,
              snapshot: snap,
            });
            setSessionScope(assembled.scope);
            setScopeProblems(assembled.problems);
          }
          setSnapshot(present ? snap : (lastGood ?? snap));

          // Buffer live dispatch errors as a short-lived notice until the
          // snapshot reflects the terminal row. They must NOT be folded into
          // the refresh-failure counter: transport health and task health are
          // separate facts.
          const now = Date.now();
          const nextLiveErrors = new Map(liveErrors());
          for (const event of liveEvents) {
            if (event.type === "dispatch_error") nextLiveErrors.set(event.taskId, now);
          }
          for (const [taskId, seenAt] of nextLiveErrors) {
            const task = snap.tasks.find(candidate => candidate.id === taskId);
            if ((task !== undefined && (task.status === "error" || task.status === "timeout")) ||
              now - seenAt > 5_000) {
              nextLiveErrors.delete(taskId);
            }
          }
          setLiveErrors(nextLiveErrors);

          if (refreshFailureCount > 0) {
            log.info("the sidebar state refresh recovered", {
              failedAttempts: refreshFailureCount,
            });
          }
          refreshFailureCount = 0;
          lastRefreshFailureReason = null;
          setConsecutiveFailures(0);
          setRefreshError(null);

          // The Logs pane rides this same 1s cycle — no second timer. It is
          // polled AFTER the activity snapshot is assembled so the two reads
          // stay in the order the pane's own comments describe, and it never
          // touches the state signals the activity view renders from.
          if (!canceled) pollLogs();

          setPhase("ready");
        } catch (err) {
          if (canceled) return;
          refreshFailureCount += 1;
          const reason = err instanceof Error ? err.message : String(err);
          setConsecutiveFailures(refreshFailureCount);
          setRefreshError(reason);
          if (lastRefreshFailureReason !== reason) {
            log.warn("the sidebar state refresh failed", {
              workspaceDir,
              failedAttempts: refreshFailureCount,
              hasLastGoodState: lastGood !== null,
              reason,
            });
          }
          lastRefreshFailureReason = reason;
          setPhase(lastGood ? "ready" : "error");
        }
      }
      refresh();
      const timer = setInterval(refresh, 1000);

      // ── The Logs pane's change edge ──────────────────────────────────────
      // An append to the log source wakes the pane directly, so a record lands
      // in about the watcher's debounce instead of up to a full second later.
      // The 1s tick above STAYS: pollLogs() is cursor-based, so a tick with
      // nothing new costs one incremental scan and no publication, and it is
      // the only safety net on a platform without fs.watch (where
      // watchLogSource degrades to a no-op disposer).
      //
      // NO EXPLICIT SOURCE, deliberately: readLogView resolves the location
      // through resolveLogSource, and the store's filters.logDir is empty
      // in-tree (no UI path sets it), so the watcher observes exactly what the
      // store reads. The bound is that a programmatically overridden
      // logsStore.filters.logDir is NOT watched — that view falls back to the
      // 1s tick.
      const disposeLogWatch = watchLogSource(undefined, () => pollLogs());

      const unregisterPanel = hub.register({
        refresh,
        toggleLogs,
        pauseLogs,
        levelLogs,
        channelLogs,
        followLogs,
      });

      onCleanup(() => {
        canceled = true;
        clearInterval(timer);
        disposeLogWatch();
        unregisterPanel();
        dispose();
      });

      // ── Derived data for Activity component (logic.ts is the only filter path) ──
      const activityData = createMemo(() => computeFilteredActivity({
        snapshot: snapshot(),
        stateDirPresent: stateDirPresent(),
        sessionScope: sessionScope(),
        currentSessionId,
        filterText: "",
      }));

      // ── View tab bar ──
      //
      // One short line, always painted, naming the active view. The sidebar
      // shows ONE view at a time and the reader has to be able to tell which
      // one without guessing: a pane that swaps its whole body silently reads
      // as a bug the first time the Logs tab is opened by mistake.
      function renderViewTabs(): JSX.Element {
        const c = tc();
        const active = view();
        return (
          <text>
            <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{"view "}</span>
            <span style={{ fg: rgbaToCSS(active === "activity" ? c.text : c.textMuted), attributes: active === "activity" ? BOLD : DIM }}
            >{"activity"}</span>
            <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>{" \u00b7 "}</span>
            <span style={{ fg: rgbaToCSS(active === "logs" ? c.text : c.textMuted), attributes: active === "logs" ? BOLD : DIM }}
            >{"logs"}</span>
            {active === "logs" && (
              <span style={{ fg: rgbaToCSS(c.textMuted), attributes: DIM }}>
                {(logPaused() ? "  paused" : "  live") + "  " + logMinLevel()}
              </span>
            )}
          </text>
        );
      }

      // ── Logs pane (view tab `logs`, toggled by the host keymap) ──
      function renderLogsView(): JSX.Element {
        const text = logFilterText().trim().toLowerCase();
        const records = text === ""
          ? logRecords()
          : logRecords().filter((record) => {
              const haystack = [
                record.level,
                record.channel,
                record.message,
                record.code ?? "",
                ...Object.keys(record.scope).map((key) => record.scope[key as keyof typeof record.scope] ?? ""),
              ].join(" ").toLowerCase();
              return haystack.includes(text);
            });
        return renderLogs({
          c: tc(),
          wide: true,
          open: isLogsViewLive(view(), false),
          paused: logPaused(),
          minLevel: logMinLevel(),
          channels: logChannels(),
          availableChannels: logChannelCatalog(),
          source: logSource(),
          records: records.slice(-LOGS_PANE_ROWS),
          skippedLines: logSkipped(),
          shown: records.length,
          total: logRecords().length,
          dropped: logDropped().dropped,
          earlierDropped: logDropped().earlierDropped,
          pending: logPending(),
          error: logError(),
          filterText: logFilterText(),
        });
      }

      // ── Main panel ──
      return (
        <ErrorBoundary
          fallback={<text fg={rgbaToCSS(tc().error)} attributes={DIM_ITALIC}>{"Panel error"}</text>}
        >
          <box paddingX={0} paddingY={0}>
            {renderHeader({
              c: tc(),
              version: PACKAGE_VERSION,
            })}

            <Show when={phase() !== "loading"} fallback={
              <text fg={rgbaToCSS(tc().textMuted)} attributes={DIM_ITALIC}>{"Loading Rolebox\u2026"}</text>
            }>
              {renderRule({ c: tc() })}
              {(() => {
                const h = health();
                const hd = healthDisplay(h, tc());
                const snap = snapshot();
                const conc = snap?.concurrency;
                const showConc = snap !== null && conc !== undefined &&
                  !(conc.limit === 0 && conc.active === 0 && conc.queued === 0);
                return renderPulse({
                  c: tc(),
                  hd,
                  active: conc?.active ?? 0,
                  limit: conc?.limit ?? 0,
                  queued: conc?.queued ?? 0,
                  showConcurrency: showConc,
                });
              })()}

              {renderViewTabs()}

              {view() === "logs" && renderLogsView()}

              {view() === "activity" && health() === "STALE" &&
                renderStaleHint({ c: tc(), isStale: true, reason: refreshError() ?? undefined })}
              {view() === "activity" && health() === "ERROR" && refreshError() !== null &&
                renderRefreshError({ c: tc(), reason: refreshError() ?? "" })}
              {view() === "activity" && stateDirPresent() && scopeProblems().length > 0 && renderScopeHint({ c: tc(), problems: scopeProblems() })}
              {view() === "activity" && !stateDirPresent() && renderNoStateBody({ c: tc(), show: true })}

              {/* When in detail view, show the detail panel instead of activity list */}
              {view() === "activity" && (
              <Show when={detailView() && detailData() !== null} fallback={
                <Show when={snapshot() !== null}>
                  {(() => {
                    const snap = snapshot();
                    const data = activityData();
                    const live = liveSignals();
                    return renderActivity({
                      c: tc(),
                      ...data,
                      snap,
                      sessionScope: sessionScope(),
                      currentSessionId,
                      graphSignals: live.graphSignals,
                      nodeSignals: live.nodeSignals,
                      selectedIndex: selectedTaskIndex(),
                      onSelectTask: (index) => setSelectedTaskIndex(index),
                      onOpenDetail: (index) => {
                        const tasks = activityData().tasks;
                        if (index < tasks.length) {
                          setSelectedTaskIndex(index);
                          setDetailOffset(0);
                          setDetailView(true);
                          readDetail(tasks[index].id, 0);
                        }
                      },
                    });
                  })()}
                </Show>
              }>
                {(() => {
                  const dd = detailData();
                  const idx = selectedTaskIndex();
                  const tasks = activityData().tasks;
                  return renderTaskDetailPanel({
                    c: tc(),
                    detail: dd!,
                    selectedTask: idx < tasks.length ? tasks[idx] : null,
                    offset: detailOffset(),
                    totalChars: dd?.totalChars ?? 0,
                    onClose: () => { setDetailView(false); setDetailData(null); setDetailOffset(0); },
                    onScrollUp: () => { const newOffset = Math.max(0, detailOffset() - DETAIL_SCROLL_STEP); const dd = detailData(); if (dd) { setDetailOffset(newOffset); readDetail(dd.task.id, newOffset); } },
                    onScrollDown: () => { const newOffset = detailOffset() + DETAIL_SCROLL_STEP; const dd = detailData(); if (dd && newOffset < dd.totalChars) { setDetailOffset(newOffset); readDetail(dd.task.id, newOffset); } },
                  });
                })()}
              </Show>
              )}
            </Show>
          </box>
        </ErrorBoundary>
      );
    });
}
