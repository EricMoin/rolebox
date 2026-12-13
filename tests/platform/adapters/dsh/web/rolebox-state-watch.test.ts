/**
 * Rolebox state-directory watcher tests.
 *
 * The watcher turns "a state file changed" into a debounced signal so the
 * console refetches without polling. These tests still resolve real directory
 * layouts through the production reconciliation code, but replace the platform
 * `node:fs.watch` handle with a controllable EventEmitter double and drive the
 * debounce window with fake timers:
 *   - raw events can be delivered deterministically instead of waiting for a
 *     real operating-system watcher (which is slow and platform-timing bound),
 *   - the exact debounce boundary is asserted (no wall-clock sleeps), and
 *   - every watcher armed/closed by the module can be inspected.
 * The real watcher's directory-error behaviour is covered in
 * `rolebox-state-watch-error.test.ts`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** The REAL `node:fs`, captured before the mock below replaces `watch`. */
const realFs = await import("node:fs");

/** What `fs.watch` hands back, reduced to what the module touches. */
class FakeWatcher extends EventEmitter {
  closeCalls = 0;
  private readonly onClose: () => void;

  constructor(onClose: () => void) {
    super();
    this.onClose = onClose;
  }

  close(): void {
    this.closeCalls += 1;
    this.onClose();
  }
}

/** Every watcher the mocked `watch` handed out, in creation order. */
const createdWatchers: FakeWatcher[] = [];
/** Every target the module asked to watch, in creation order. */
const watchedTargets: string[] = [];
/** Currently armed watcher per target (closed watchers are removed). */
const activeWatchers = new Map<string, FakeWatcher>();
/** Temporary workspaces created by a test, removed after every test. */
const roots: string[] = [];

vi.doMock("node:fs", () => ({
  ...realFs,
  watch: (target: string, _options: unknown, listener?: (...args: unknown[]) => void) => {
    const watcher = new FakeWatcher(() => {
      if (activeWatchers.get(target) === watcher) activeWatchers.delete(target);
    });
    if (listener !== undefined) watcher.on("change", listener);
    createdWatchers.push(watcher);
    watchedTargets.push(target);
    activeWatchers.set(target, watcher);
    return watcher;
  },
}));

// Import AFTER the mock registration: the module under test must receive the
// controllable `watch` above, which a static import would prevent.
const { WATCH_DEBOUNCE_MS, watchRoleboxState } = await import(
  "../../../../../src/platform/adapters/dsh/web/watch-rolebox-state.ts"
);

function makeWorkspace(prefix: string): { dir: string; stateDir: string } {
  const dir = realFs.mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return { dir, stateDir: join(resolve(dir), ".rolebox", "state") };
}

function watcherFor(target: string): FakeWatcher {
  const watcher = activeWatchers.get(target);
  if (watcher === undefined) throw new Error(`no active watcher armed for ${target}`);
  return watcher;
}

function emitChange(target: string): void {
  watcherFor(target).emit("change", "change", "engine-a.json");
}

beforeEach(() => {
  createdWatchers.length = 0;
  watchedTargets.length = 0;
  activeWatchers.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  for (const root of roots.splice(0)) {
    realFs.rmSync(root, { recursive: true, force: true });
  }
});

describe("watchRoleboxState", () => {
  it("signals once per burst of state-file writes", async () => {
    const { dir, stateDir } = makeWorkspace("rolebox-watch-");
    realFs.mkdirSync(stateDir, { recursive: true });

    const signals: number[] = [];
    const dispose = watchRoleboxState(dir, () => signals.push(Date.now()));
    try {
      // Three raw events inside one coalescing window are one signal: the
      // console needs to know THAT something moved, not how many times.
      emitChange(stateDir);
      emitChange(stateDir);
      emitChange(stateDir);
      expect(signals).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS - 1);
      expect(signals).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals).toHaveLength(1);

      // A later event after the window is a second distinct signal.
      emitChange(stateDir);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
      expect(signals).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  it("stops signalling once disposed", async () => {
    const { dir, stateDir } = makeWorkspace("rolebox-watch-off-");
    realFs.mkdirSync(stateDir, { recursive: true });

    const signals: number[] = [];
    const dispose = watchRoleboxState(dir, () => signals.push(Date.now()));
    const watcher = watcherFor(stateDir);
    dispose();
    dispose(); // idempotent

    expect(watcher.closeCalls).toBe(1);
    expect(activeWatchers.size).toBe(0);

    try {
      // Even a late raw event after disposal must not schedule a signal.
      watcher.emit("change", "change", "engine-a.json");
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS * 2);
      expect(signals).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      dispose();
    }
  });

  it("arms the nearest existing ancestor and starts watching once the state directory appears", async () => {
    const { dir, stateDir } = makeWorkspace("rolebox-watch-late-");
    const signals: number[] = [];
    const dispose = watchRoleboxState(dir, () => signals.push(Date.now()));
    try {
      // No .rolebox/state at boot: the watcher must not go permanently dead.
      // It arms the nearest existing ancestor instead of the missing root.
      expect(signals).toHaveLength(0);
      expect(watchedTargets).toEqual([resolve(dir)]);
      const ancestor = watcherFor(resolve(dir));

      realFs.mkdirSync(stateDir, { recursive: true });
      // The ancestor observes the new directory, reconciles, and arms the root.
      ancestor.emit("change", "rename", ".rolebox");
      expect(ancestor.closeCalls).toBe(1);
      expect(activeWatchers.has(stateDir)).toBe(true);
      expect(watchedTargets).toEqual([resolve(dir), stateDir]);

      // That same event is debounced into one signal...
      expect(signals).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
      expect(signals).toHaveLength(1);

      // ...and once the root exists, later writes are delivered by the root watcher.
      emitChange(stateDir);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
      expect(signals).toHaveLength(2);
      // The reconciliation retry timer was cleared once the root was armed.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      dispose();
    }
  });

  it("signals changes under the results subdirectory", async () => {
    const { dir, stateDir } = makeWorkspace("rolebox-watch-results-");
    const resultsDir = join(stateDir, "results");
    realFs.mkdirSync(resultsDir, { recursive: true });
    const signals: number[] = [];
    const dispose = watchRoleboxState(dir, () => signals.push(Date.now()));
    try {
      expect(activeWatchers.has(stateDir)).toBe(true);
      expect(activeWatchers.has(resultsDir)).toBe(true);

      watcherFor(resultsDir).emit("change", "rename", "task-1.txt");
      expect(signals).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS - 1);
      expect(signals).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals).toHaveLength(1);
    } finally {
      dispose();
    }
  });

  it("never lets a throwing observer break the watcher", async () => {
    const { dir, stateDir } = makeWorkspace("rolebox-watch-throw-");
    realFs.mkdirSync(stateDir, { recursive: true });

    let calls = 0;
    const dispose = watchRoleboxState(dir, () => {
      calls += 1;
      throw new Error("observer blew up");
    });
    const watcher = watcherFor(stateDir);
    try {
      emitChange(stateDir);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
      expect(calls).toBe(1);

      // Still alive after the throw: the second window is observed too.
      watcher.emit("change", "change", "engine-b.json");
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
      expect(calls).toBe(2);

      dispose();
      watcher.emit("change", "change", "engine-c.json");
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS * 2);
      expect(calls).toBe(2);
    } finally {
      dispose();
    }
  });
});
