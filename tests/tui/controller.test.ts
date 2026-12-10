import { describe, expect, it, vi } from "vitest";
import { createTuiPanelHub, type SidebarPanelActions } from "../../src/tui/controller.ts";
import type { EventBridge } from "../../src/tui/events.ts";

function actions(label: string, calls: string[]): SidebarPanelActions {
  return {
    refresh() { calls.push(`${label}:refresh`); },
    toggleLogs() { calls.push(`${label}:toggle`); },
    pauseLogs() { calls.push(`${label}:pause`); },
    levelLogs(direction) { calls.push(`${label}:level:${direction}`); },
    channelLogs() { calls.push(`${label}:channel`); },
    followLogs() { calls.push(`${label}:follow`); },
  };
}

describe("TUI panel hub", () => {
  it("dispatches to the newest live panel and falls back after unmount", () => {
    const hub = createTuiPanelHub();
    const calls: string[] = [];
    const removeFirst = hub.register(actions("first", calls));
    const removeSecond = hub.register(actions("second", calls));

    hub.refresh();
    hub.levelLogs(-1);
    expect(calls).toEqual(["second:refresh", "second:level:-1"]);

    removeSecond();
    hub.refresh();
    expect(calls.at(-1)).toBe("first:refresh");
    removeSecond();
    expect(hub.current()).not.toBeNull();
    removeFirst();
    hub.refresh();
    expect(calls.filter(call => call === "first:refresh")).toHaveLength(1);
    expect(hub.current()).toBeNull();
  });

  it("isolates hubs and clears bridge/dispatch state on dispose", () => {
    const first = createTuiPanelHub();
    const second = createTuiPanelHub();
    const calls: string[] = [];
    first.register(actions("one", calls));
    second.register(actions("two", calls));
    const bridge = { buffer: {} } as EventBridge;
    first.setEventBridge(bridge);
    expect(first.eventBridge()).toBe(bridge);
    expect(second.eventBridge()).toBeNull();

    first.dispose();
    first.refresh();
    first.setEventBridge(bridge);
    expect(first.eventBridge()).toBeNull();
    expect(first.current()).toBeNull();
    expect(first.register(actions("late", calls))()).toBeUndefined();
    second.refresh();
    expect(calls).toEqual(["two:refresh"]);
  });

  it("ignores a stale unregister token after the panel was cleared", () => {
    const hub = createTuiPanelHub();
    const calls: string[] = [];
    const remove = hub.register(actions("panel", calls));
    vi.spyOn(hub, "dispose");
    hub.dispose();
    expect(() => remove()).not.toThrow();
    expect(hub.current()).toBeNull();
  });
});
