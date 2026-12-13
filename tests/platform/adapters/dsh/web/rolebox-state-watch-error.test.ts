import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The REAL `node:fs`, captured before the mock below replaces the registry entry. */
const realFs = await import("node:fs");

/**
 * What `fs.watch` hands back, reduced to what this module touches: an
 * EventEmitter — so an `'error'` event with no listener is THROWN, exactly as on
 * the real class — with the `close()` the disposer/error recovery must call.
 */
class FakeWatcher extends EventEmitter {
  closeCalls = 0;

  close(): void {
    this.closeCalls += 1;
  }
}

/** Every watcher the mocked `watch` handed out, in creation order. */
const createdWatchers: FakeWatcher[] = [];
/** Every target the module asked to watch. */
const watchedTargets: string[] = [];

vi.doMock("node:fs", () => ({
  ...realFs,
  watch: (target: string, _options: unknown, listener?: () => void) => {
    watchedTargets.push(target);
    const watcher = new FakeWatcher();
    if (listener !== undefined) watcher.on("change", listener);
    createdWatchers.push(watcher);
    return watcher;
  },
}));

// Import AFTER the mock registration: the module under test must receive the
// fake `watch` above, which a static import would prevent.
const { WATCH_DEBOUNCE_MS, watchRoleboxState } = await import(
  "../../../../../src/platform/adapters/dsh/web/watch-rolebox-state.ts"
);

/** A fresh REAL workspace whose state root exists, as the watcher requires. */
function tempWorkspace(): { dir: string; stateDir: string } {
  const dir = realFs.mkdtempSync(join(tmpdir(), "rolebox-watch-error-"));
  try {
    const stateDir = join(dir, ".rolebox", "state");
    realFs.mkdirSync(stateDir, { recursive: true });
    return { dir, stateDir };
  } catch (error) {
    realFs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

beforeEach(() => {
  createdWatchers.length = 0;
  watchedTargets.length = 0;
});

describe("watchRoleboxState — a watcher 'error' event recovers the file edge", () => {
  it("closes the dead watcher, re-arms the same target, and keeps signalling", async () => {
    const { dir, stateDir } = tempWorkspace();
    let signals = 0;
    let dispose: (() => void) | undefined;
    vi.useFakeTimers();
    try {
      dispose = watchRoleboxState(dir, () => {
        signals += 1;
      });
      expect(watchedTargets).toEqual([stateDir]);
      expect(createdWatchers).toHaveLength(1);
      const dead = createdWatchers[0]!;

      // An unlistened 'error' would throw out of the process; recovery must
      // absorb it, close the dead handle and re-arm the target.
      expect(() => dead.emit("error", new Error("EPERM: watch failed"))).not.toThrow();
      expect(dead.closeCalls).toBe(1);
      expect(watchedTargets).toEqual([stateDir, stateDir]);
      expect(createdWatchers).toHaveLength(2);

      const replacement = createdWatchers[1]!;
      replacement.emit("change", "change", "engine-a.json");
      expect(signals).toBe(0);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS - 1);
      expect(signals).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals).toBe(1);

      dispose();
      dispose(); // idempotent, as the disposer's contract states
      expect(dead.closeCalls).toBe(1);
      expect(replacement.closeCalls).toBe(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
      dispose?.();
      realFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("absorbs errors from every initially armed watcher without throwing", () => {
    const { dir, stateDir } = tempWorkspace();
    let dispose: (() => void) | undefined;
    try {
      realFs.mkdirSync(join(stateDir, "progress"), { recursive: true });
      dispose = watchRoleboxState(dir, () => {});
      expect(watchedTargets).toEqual([stateDir, join(stateDir, "progress")]);
      expect(createdWatchers).toHaveLength(2);
      const initial = [...createdWatchers];

      for (const watcher of initial) {
        expect(() => watcher.emit("error", new Error("ENOSPC: watch budget exhausted"))).not.toThrow();
        expect(watcher.closeCalls).toBe(1);
      }
      // Each error re-armed its target.
      expect(createdWatchers).toHaveLength(4);
      expect(watchedTargets).toEqual([
        stateDir,
        join(stateDir, "progress"),
        stateDir,
        join(stateDir, "progress"),
      ]);
    } finally {
      dispose?.();
      realFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-arms the nearest existing ancestor when the watched state root disappeared", () => {
    const { dir, stateDir } = tempWorkspace();
    let dispose: (() => void) | undefined;
    try {
      dispose = watchRoleboxState(dir, () => {});
      const rootWatcher = createdWatchers[0]!;
      expect(watchedTargets).toEqual([stateDir]);

      realFs.rmSync(stateDir, { recursive: true, force: true });
      expect(() => rootWatcher.emit("error", new Error("EPERM: directory removed"))).not.toThrow();

      expect(rootWatcher.closeCalls).toBe(1);
      expect(watchedTargets).toEqual([stateDir, join(dir, ".rolebox")]);
      expect(createdWatchers).toHaveLength(2);
    } finally {
      dispose?.();
      realFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not re-arm after disposal when a late 'error' arrives", () => {
    const { dir, stateDir } = tempWorkspace();
    let dispose: (() => void) | undefined;
    try {
      dispose = watchRoleboxState(dir, () => {});
      const watcher = createdWatchers[0]!;
      dispose();
      expect(watcher.closeCalls).toBe(1);
      expect(watchedTargets).toEqual([stateDir]);

      expect(() => watcher.emit("error", new Error("late error"))).not.toThrow();
      expect(watcher.closeCalls).toBe(1);
      expect(createdWatchers).toHaveLength(1);
      expect(watchedTargets).toEqual([stateDir]);
    } finally {
      dispose?.();
      realFs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
