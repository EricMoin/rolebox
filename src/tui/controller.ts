/**
 * Per-plugin controller registry for sidebar actions.
 *
 * The TUI host keymap is plugin-wide while a sidebar renderer is mounted per
 * view. The hub keeps one action set per live renderer and dispatches each key
 * to the most recently mounted live renderer; unmounting one panel removes only
 * that panel's actions. No module-level mutable references are shared between
 * plugin instances.
 */

import type { EventBridge } from "./events.ts";

/** Actions a mounted sidebar exposes to the plugin keymap. */
export interface SidebarPanelActions {
  refresh(): void;
  toggleLogs(): void;
  pauseLogs(): void;
  levelLogs(direction: number): void;
  channelLogs(): void;
  followLogs(): void;
}

/** Opaque panel token returned by {@link TuiPanelHub.register}. */
export type SidebarPanelToken = number;

export interface TuiPanelHub {
  register(actions: SidebarPanelActions): () => void;
  current(): SidebarPanelActions | null;
  refresh(): void;
  toggleLogs(): void;
  pauseLogs(): void;
  levelLogs(direction: number): void;
  channelLogs(): void;
  followLogs(): void;
  eventBridge(): EventBridge | null;
  setEventBridge(bridge: EventBridge | null): void;
  dispose(): void;
}

/** Create the hub owned by ONE plugin setup invocation. */
export function createTuiPanelHub(): TuiPanelHub {
  let nextToken = 0;
  let disposed = false;
  let bridge: EventBridge | null = null;
  const panels = new Map<SidebarPanelToken, SidebarPanelActions>();

  const current = (): SidebarPanelActions | null => {
    let newest: SidebarPanelToken | undefined;
    for (const token of panels.keys()) {
      if (newest === undefined || token > newest) newest = token;
    }
    return newest === undefined ? null : panels.get(newest) ?? null;
  };

  const call = (method: keyof SidebarPanelActions, ...args: [] | [number]): void => {
    if (disposed) return;
    const actions = current();
    if (actions === null) return;
    const fn = actions[method] as (...input: typeof args) => void;
    fn(...args);
  };

  return {
    register(actions) {
      if (disposed) return () => {};
      const token = ++nextToken;
      panels.set(token, actions);
      return () => {
        if (panels.get(token) !== actions) return;
        panels.delete(token);
      };
    },
    current,
    refresh() { call("refresh"); },
    toggleLogs() { call("toggleLogs"); },
    pauseLogs() { call("pauseLogs"); },
    levelLogs(direction) { call("levelLogs", direction); },
    channelLogs() { call("channelLogs"); },
    followLogs() { call("followLogs"); },
    eventBridge() { return bridge; },
    setEventBridge(next) {
      if (!disposed) bridge = next;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      panels.clear();
      bridge = null;
    },
  };
}
