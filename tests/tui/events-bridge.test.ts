import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TuiPluginApi } from "@opencode-ai/plugin/tui";

import { createEventBridge } from "../../src/tui/events.ts";

interface MockBridgeHost {
  api: TuiPluginApi;
  notify: ReturnType<typeof vi.fn>;
  cleanups: Array<ReturnType<typeof vi.fn>>;
  lifecycleDispose: (() => void) | undefined;
  signal: AbortSignal;
}

function makeHost(options: {
  workspaceDir: string;
  notify?: boolean;
  attentionEnabled?: boolean;
  onDisposeThrows?: boolean;
}): MockBridgeHost {
  const notify = vi.fn(async () => {});
  const cleanups = [vi.fn(), vi.fn()];
  let cleanupIndex = 0;
  let lifecycleDispose: (() => void) | undefined;
  const controller = new AbortController();
  const api = {
    attention: options.notify === false ? undefined : { notify },
    tuiConfig: options.attentionEnabled === false ? { attention: { enabled: false } } : {},
    event: {
      on: () => cleanups[cleanupIndex++] ?? vi.fn(),
    },
    lifecycle: {
      onDispose: (callback: () => void) => {
        if (options.onDisposeThrows) throw new Error("no lifecycle disposer");
        lifecycleDispose = callback;
      },
      signal: controller.signal,
    },
  } as unknown as TuiPluginApi;
  return {
    api,
    notify,
    cleanups,
    signal: controller.signal,
    get lifecycleDispose() { return lifecycleDispose; },
  };
}

let workspaceDir: string;
let stateDir: string;

function dispatchFile(): string {
  return join(stateDir, "dispatch-one.json");
}

function writeTasks(tasks: unknown[]): void {
  writeFileSync(dispatchFile(), JSON.stringify({ tasks, eventState: {} }));
}

function task(status: string): Record<string, unknown> {
  return {
    id: "task-1",
    status,
    agent: "reviewer",
    startedAt: new Date(0).toISOString(),
    sessionId: "sess-1",
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  workspaceDir = mkdtempSync(join(tmpdir(), "rolebox-tui-bridge-"));
  stateDir = join(workspaceDir, ".rolebox", "state");
  mkdirSync(stateDir, { recursive: true });
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe("createEventBridge lifecycle and baseline", () => {
  it("primes historical state without events or notifications, then emits deltas", async () => {
    writeTasks([task("error")]);
    const host = makeHost({ workspaceDir, attentionEnabled: true });
    const bridge = createEventBridge(host.api, workspaceDir);
    try {
      await vi.advanceTimersByTimeAsync(250);
      expect(bridge.buffer.size).toBe(0);
      expect(host.notify).not.toHaveBeenCalled();
      expect(bridge.attentionEnabled).toBe(true);

      writeTasks([task("completed")]);
      await vi.advanceTimersByTimeAsync(250);
      const completed = bridge.buffer.drain();
      expect(completed).toHaveLength(1);
      expect(completed[0]).toMatchObject({ type: "dispatch_end", taskId: "task-1", status: "completed" });
      expect(host.notify).not.toHaveBeenCalled();

      writeTasks([task("error")]);
      await vi.advanceTimersByTimeAsync(250);
      const failed = bridge.buffer.drain();
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ type: "dispatch_error", taskId: "task-1" });
      await Promise.resolve();
      expect(host.notify).toHaveBeenCalledTimes(1);
    } finally {
      bridge.dispose();
    }
  });

  it("prunes deleted task/function registries so a re-created id emits fresh", async () => {
    writeTasks([task("completed")]);
    writeFileSync(
      join(stateDir, "fnstate-one.json"),
      JSON.stringify({ sessions: [{ sessionId: "sess-1", fns: [{ name: "build", state: { phase: "active" } }] }] }),
    );
    const host = makeHost({ workspaceDir });
    const bridge = createEventBridge(host.api, workspaceDir);
    try {
      expect(bridge.buffer.size).toBe(0);

      // Delete the dispatch file and remove the function: both registries prune.
      rmSync(dispatchFile());
      writeFileSync(join(stateDir, "fnstate-one.json"), JSON.stringify({ sessions: [] }));
      await vi.advanceTimersByTimeAsync(250);
      expect(bridge.buffer.drain()).toHaveLength(0);

      // Re-create with the same ids: without pruning these look like old entries
      // and produce no lifecycle event.
      writeTasks([task("running")]);
      writeFileSync(
        join(stateDir, "fnstate-one.json"),
        JSON.stringify({ sessions: [{ sessionId: "sess-1", fns: [{ name: "build", state: { phase: "active" } }] }] }),
      );
      await vi.advanceTimersByTimeAsync(250);
      const events = bridge.buffer.drain();
      expect(events.some((event) => event.type === "dispatch_start" && event.taskId === "task-1")).toBe(true);
      expect(events.some((event) => event.type === "function_activate" && event.name === "build")).toBe(true);
    } finally {
      bridge.dispose();
    }
  });

  it("reads attention availability from the host API/config", () => {
    const noNotify = makeHost({ workspaceDir, notify: false });
    const disabled = makeHost({ workspaceDir, attentionEnabled: false });
    const missingConfig = makeHost({ workspaceDir, attentionEnabled: true });
    const bridges = [
      createEventBridge(noNotify.api, workspaceDir),
      createEventBridge(disabled.api, workspaceDir),
      createEventBridge(missingConfig.api, workspaceDir),
    ];
    try {
      expect(bridges[0].attentionEnabled).toBe(false);
      expect(bridges[1].attentionEnabled).toBe(false);
      expect(bridges[2].attentionEnabled).toBe(true);
    } finally {
      for (const bridge of bridges) bridge.dispose();
    }
  });

  it("isolates malformed task rows while still tracking valid tasks", async () => {
    writeTasks([null, "not-an-object", task("running")]);
    const host = makeHost({ workspaceDir });
    const bridge = createEventBridge(host.api, workspaceDir);
    try {
      writeTasks([null, task("completed")]);
      await vi.advanceTimersByTimeAsync(250);
      const events = bridge.buffer.drain();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ type: "dispatch_end", taskId: "task-1" });
    } finally {
      bridge.dispose();
    }
  });

  it("disposes subscriptions once across lifecycle and explicit disposal", () => {
    const host = makeHost({ workspaceDir });
    const bridge = createEventBridge(host.api, workspaceDir);
    expect(typeof host.lifecycleDispose).toBe("function");
    host.lifecycleDispose?.();
    bridge.dispose();
    for (const cleanup of host.cleanups) expect(cleanup).toHaveBeenCalledTimes(1);
    expect(getEventListeners(host.signal, "abort")).toHaveLength(0);
  });

  it("falls back to the abort signal only when onDispose registration throws", () => {
    const host = makeHost({ workspaceDir, onDisposeThrows: true });
    const bridge = createEventBridge(host.api, workspaceDir);
    expect(getEventListeners(host.signal, "abort")).toHaveLength(1);
    bridge.dispose();
    for (const cleanup of host.cleanups) expect(cleanup).toHaveBeenCalledTimes(1);
    expect(getEventListeners(host.signal, "abort")).toHaveLength(0);
  });
});
