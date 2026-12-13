/**
 * Rolebox state-directory watcher — the file-system edge of the run console's
 * event-driven updates.
 *
 * The console renders a COMPOSED snapshot (`GET /rolebox/status` +
 * `/rolebox/metrics`) that is read from rolebox's own state files: engine
 * graphs, dispatch task files, loop snapshots, progress, checkpoint and result
 * files. Those files are the one surface every producer in the process already
 * writes to — engines, the dispatch adapter, the loop coordinator's
 * persistence — so a watch on the directory is what turns "something moved"
 * into a signal without teaching every subsystem about the UI.
 *
 * It exists BESIDE the in-process hooks (the loop coordinator's persist callback
 * and the graph toolset's terminal observer), not instead of them: those two
 * fire immediately and with a precise reason, while the watcher catches the
 * rest (node-level engine writes, dispatch progress, checkpoints, results) at
 * the cost of a small debounce.
 *
 * A state root that does not exist yet (or a subdirectory created later) must
 * not leave the edge dead for the process lifetime: while the root is absent
 * the watcher arms the nearest existing ancestor and reconciles on every event
 * until the root appears, then arms the root and its existing subdirectories
 * (including newly created ones observed through the root watcher).
 *
 * Failure is never fatal: a platform without `fs.watch`, an unreadable
 * directory, or a directory that does not exist yet all degrade to "no file
 * signal" and the console still updates on the other two edges plus manual
 * refresh. A watcher that emits `'error'` is treated as dead: the handle is
 * closed and removed, and reconciliation re-arms the desired directory (or its
 * nearest existing ancestor while the state root is unavailable).
 *
 * @module
 */

import { watch, type FSWatcher } from "node:fs";
import { resolve } from "node:path";
import { stateDirFor } from "../../../../utils/state-paths.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import {
  isWatchedDirectory,
  resolveWatchTargets,
} from "./state-watch-reconcile.ts";

const log = createSubLogger("dsh-state-watch");

/** Coalescing window for raw file-system events. */
export const WATCH_DEBOUNCE_MS = 120;

/** First retry delay after a pass that left the state root unwatched. */
const INITIAL_RETRY_MS = 250;

/** Upper bound for the reconciliation retry backoff. */
const RETRY_MAX_MS = 5000;

/**
 * Watch rolebox's state directory for changes that could move the snapshot.
 *
 * @param dir - the workspace/project directory (the same value the monitor
 *              route is constructed with); the state root is derived from it
 *              exactly as the readers derive it.
 * @param onChange - called once per debounced burst of file-system events.
 * @returns the disposer closing every watcher (idempotent, never throws).
 */
export function watchRoleboxState(dir: string, onChange: () => void): () => void {
  const root = resolve(stateDirFor(dir));
  const watchers = new Map<string, FSWatcher>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = INITIAL_RETRY_MS;
  let disposed = false;
  let reconciling = false;
  let reconcileAgain = false;

  /**
   * Coalesce a burst of raw events into one call.
   *
   * A single logical write reaches `fs.watch` as several events (create,
   * change, rename-as-atomic-save), and a graph emitting node states arrives as
   * a stream; the caller only needs to know that SOMETHING moved.
   */
  const schedule = (): void => {
    if (disposed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      if (disposed) return;
      try {
        onChange();
      } catch {
        // A throwing observer must not kill the watcher; the next change
        // re-triggers it.
      }
    }, WATCH_DEBOUNCE_MS);
    timer.unref?.();
  };

  const closeWatcher = (target: string): void => {
    const watcher = watchers.get(target);
    if (!watcher) return;
    watchers.delete(target);
    try {
      watcher.close();
    } catch {
      /* already closed */
    }
  };

  const arm = (target: string): void => {
    if (disposed || watchers.has(target)) return;
    if (!isWatchedDirectory(target)) return;
    try {
      const watcher = watch(target, { persistent: false }, () => {
        // A newly created/deleted directory changes what should be watched;
        // reconcile before signalling so a future write has its watcher armed.
        reconcile();
        schedule();
      });
      // AN FSWatcher IS AN EVENTEMITTER, AND AN `error` EVENT WITH NO LISTENER
      // IS THROWN — it is not returned to the caller and not merely logged: it
      // is thrown in whichever process holds the watcher. `fs.watch` reports
      // the ordinary life of a watched state directory that way (the directory
      // removed while it was being watched, a permission error, an exhausted
      // watch budget), so an unlistened watcher turns a routine file-system
      // condition into a crash of whatever process hosts the run console.
      //
      // An errored watcher is dead on the platforms that report it: keeping the
      // handle would leave reconciliation believing the target is armed. Drop
      // and close it, then reconcile to re-arm the current desired target (or
      // schedule the bounded retry while the state root is unavailable).
      const onError = (error: unknown): void => {
        if (disposed) return;
        if (watchers.get(target) === watcher) watchers.delete(target);
        try {
          watcher.close();
        } catch {
          /* already closed */
        }
        log.debug("dsh state watcher failed; re-arming", {
          target,
          error: formatError(error),
        });
        try {
          reconcile();
        } catch (reconcileError) {
          // Never let recovery escape the watcher callback: keep the bounded
          // retry as the fallback instead.
          log.debug("dsh state watcher reconcile after error failed", {
            target,
            error: formatError(reconcileError),
          });
          scheduleRetry();
        }
      };
      watcher.on("error", onError);
      watchers.set(target, watcher);
    } catch {
      // Unsupported platform / exhausted inotify watches / permissions: this
      // edge simply does not report, and the console stays correct.
    }
  };

  const clearRetry = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    retryDelayMs = INITIAL_RETRY_MS;
  };

  const scheduleRetry = (): void => {
    if (disposed || retryTimer !== null) return;
    const delay = retryDelayMs;
    retryDelayMs = Math.min(RETRY_MAX_MS, retryDelayMs * 2);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed) return;
      reconcile();
    }, delay);
    retryTimer.unref?.();
  };

  const reconcile = (): void => {
    if (disposed) return;
    if (reconciling) {
      reconcileAgain = true;
      return;
    }
    reconciling = true;
    let rootReady = false;
    try {
      do {
        reconcileAgain = false;
        const { rootExists, targets } = resolveWatchTargets(root);
        const desired = new Set(targets);
        for (const target of [...watchers.keys()]) {
          if (!desired.has(target)) closeWatcher(target);
        }
        for (const target of desired) {
          if (!watchers.has(target)) arm(target);
        }
        rootReady = rootExists && watchers.has(root);
      } while (reconcileAgain);
    } finally {
      reconciling = false;
    }
    // A bounded-backoff fallback covers the race where the state root appears
    // between the ancestor/root watch transitions. Once the root watcher is
    // live the file-system events drive all further reconciliation.
    if (rootReady) clearRetry();
    else scheduleRetry();
  };

  reconcile();

  return () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    for (const target of [...watchers.keys()]) closeWatcher(target);
  };
}
