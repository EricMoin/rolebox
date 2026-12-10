/**
 * rolebox — TUI sidebar plugin (activity + logs)
 *
 * Cross-process state bridge: reads on-disk state (.rolebox/state/*.json,
 * role.yaml directories) via the synchronous `readMonitorSnapshot()` reader.
 *
 * Registers into the built-in `sidebar_content` host slot. The panel
 * auto-refreshes every 1s and shows one of TWO views:
 *
 *   - ACTIVITY (default) — which role has a function active (role | function
 *     turn N), which agents have been dispatched (• running, · queued, ✗ error),
 *     graph execution progress and loop round progress.
 *   - LOGS — a live tail of the platform's own log files, driven by the same
 *     1s refresh through `readLogView`'s cursor (src/log/view.ts): pausable,
 *     level-filtered, channel-filtered, with a bounded buffer whose dropped
 *     count is reported.
 *
 * No section headers for absent things. No abstract counts. Just the current
 * activity, agent-centric, triage-sorted. When idle, the panel collapses to the
 * pulse.
 *
 * Visual vocabulary adapted from the CLI dashboard (monitor.ts).
 *
 * ── Key bindings ───────────────────────────────────────────────────────────
 *
 * The Logs controls are registered as ONE keymap layer, so a host that unmounts
 * the plugin (or a later plugin that outranks this one) removes them cleanly.
 * The layer claims the Logs keys and NOTHING else — `ctrl+l` (view toggle),
 * `ctrl+p` (pause), `ctrl+up` / `ctrl+down` (level), `ctrl+n` (channel),
 * `ctrl+g` (follow) — so the host's own navigation and bare-key bindings stay
 * exactly as they are: this plugin registers no other key layer, and every Logs
 * key is inert in the Activity view. `logic.ts` owns their spelling, and the
 * pane's own copy names the same constants.
 */

/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule, TuiKeymap } from "@opencode-ai/plugin/tui";
import { createSidebarRenderer } from "./state";
import { createTuiPanelHub, type TuiPanelHub } from "./controller.ts";
import { createEventBridge } from "./events";
import { resolveProjectRoot } from "../utils/project-root.ts";
import {
  LOGS_CHANNEL_KEY,
  LOGS_FOLLOW_KEY,
  LOGS_LEVEL_LOOSER_KEY,
  LOGS_LEVEL_STRICTER_KEY,
  LOGS_PAUSE_KEY,
  LOGS_TOGGLE_KEY,
} from "./logic";

// ── Logs key bindings ───────────────────────────────────────────────────

/** The key that opens the Logs tab and returns to Activity. */
export const LOGS_TOGGLE_BINDING = LOGS_TOGGLE_KEY;

/**
 * Every Logs control, as `key → command`.
 *
 * Built from the constants in `logic.ts` — the same ones the pane's own copy
 * names — so the key a reader is told to press cannot drift from the key this
 * layer registers. Exported so the binding surface is a value a test can read
 * rather than a sequence of literals buried in a registration call: the set of
 * keys the plugin claims is part of its contract with the host.
 *
 * ONLY THESE KEYS ARE CLAIMED. Every other bare key belongs to the host; the
 * removed metrics/filter/help overlays registered nothing else, so this layer
 * cannot shadow a host action outside the Logs controls.
 */
export const LOGS_KEY_BINDINGS: ReadonlyArray<readonly [string, string]> = [
  [LOGS_TOGGLE_KEY, "rolebox.logs.toggle"],
  [LOGS_PAUSE_KEY, "rolebox.logs.pause"],
  [LOGS_LEVEL_STRICTER_KEY, "rolebox.logs.level-stricter"],
  [LOGS_LEVEL_LOOSER_KEY, "rolebox.logs.level-looser"],
  [LOGS_CHANNEL_KEY, "rolebox.logs.channel-next"],
  [LOGS_FOLLOW_KEY, "rolebox.logs.follow"],
];

/** The commands the bindings above dispatch, in the order they are declared. */
export const LOGS_COMMANDS: readonly string[] = LOGS_KEY_BINDINGS.map(([, command]) => command);

/**
 * Register the Logs keymap layer and answer its disposer.
 *
 * `registerLayer` normalizes and compiles the layer, reports a malformed one
 * through its own error channel and answers a no-op disposer instead of
 * throwing (measured in @opentui/keymap's `registerLayer`), so a keymap problem
 * can never stop the panel from mounting — the pane is simply unreachable by
 * key until the layer is fixed.
 */
export interface LogsKeymapTargets {
  toggle(): void;
  pause(): void;
  level(direction: number): void;
  channel(): void;
  follow(): void;
}

const NOOP_TARGETS: LogsKeymapTargets = {
  toggle() {},
  pause() {},
  level() {},
  channel() {},
  follow() {},
};

function targetsOf(hub: TuiPanelHub): LogsKeymapTargets {
  return {
    toggle: () => hub.toggleLogs(),
    pause: () => hub.pauseLogs(),
    level: direction => hub.levelLogs(direction),
    channel: () => hub.channelLogs(),
    follow: () => hub.followLogs(),
  };
}

export function registerLogsKeymap(
  keymap: TuiKeymap,
  onRefresh: () => void = () => {},
  targets: LogsKeymapTargets = NOOP_TARGETS,
): () => void {
  const handlers: Readonly<Record<string, () => void>> = {
    "rolebox.logs.toggle": () => targets.toggle(),
    "rolebox.logs.pause": () => targets.pause(),
    "rolebox.logs.level-stricter": () => targets.level(1),
    "rolebox.logs.level-looser": () => targets.level(-1),
    "rolebox.logs.channel-next": () => targets.channel(),
    "rolebox.logs.follow": () => {
      targets.follow();
      // A follow is a request to see the newest records NOW rather than at the
      // next tick, so it refreshes through the same path the refresh key uses
      // (the pane's poll rides the panel's own cycle).
      onRefresh();
    },
  };
  const bindings = LOGS_KEY_BINDINGS.map(([key, cmd]) => ({ key, cmd }));
  const commands = Object.keys(handlers).map((name) => ({ name, run: handlers[name] }));
  return keymap.registerLayer({ bindings, commands });
}

// ── TUI Plugin ──────────────────────────────────────────────────────────

const roleboxTuiPlugin: TuiPlugin = async (api, _options, _meta) => {
  const workspaceDir = resolveProjectRoot(api.state.path.directory);

  // One hub per plugin instance; mounted sidebar renderers register their own
  // actions and unmounting one never clears another panel's controls.
  const hub = createTuiPanelHub();

  // Create live event bridge for sub-250ms UI updates.
  // Subscribes to opencode host events + fast-polls rolebox state files,
  // and emits attention notifications on error/timeout. The bridge owns its
  // own lifecycle cleanup; the plugin disposer only tears down keymap + hub.
  const eventBridge = createEventBridge(api, workspaceDir);
  hub.setEventBridge(eventBridge);

  // The panel's key controls, in one disposable layer.
  const unregisterKeymap = registerLogsKeymap(api.keymap, () => hub.refresh(), targetsOf(hub));

  api.lifecycle.onDispose(() => {
    unregisterKeymap();
    hub.dispose();
  });

  // Register the sidebar content slot renderer.
  api.slots.register({
    slots: {
      sidebar_content: createSidebarRenderer(workspaceDir, hub),
    },
  });
};

const tuiPluginModule: TuiPluginModule = {
  id: "rolebox-tui",
  tui: roleboxTuiPlugin,
};

export default tuiPluginModule;
