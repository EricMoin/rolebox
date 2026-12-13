/**
 * Pure file-system target resolution for the rolebox state watcher.
 *
 * Extracted so the watcher's reconciliation pass (and its recovery while the
 * state root does not exist yet) reads as a small state machine over a pure
 * "which directories should be armed" answer. Failure stays non-fatal: any
 * `existsSync`/`statSync` error is treated as "not a directory", matching the
 * watcher's degrade-to-no-file-signal contract.
 *
 * @module
 */

import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * Directories watched under the state root.
 *
 * The root itself holds `engine-*.json`, `dispatch-*.json` and
 * `metrics-*.json`; the subdirectories hold progress, checkpoint and result
 * files the console reads. Watching a directory that is absent is skipped
 * rather than created: rolebox makes these lazily, and creating one to watch
 * it would be a side effect of merely looking.
 */
export const WATCHED_SUBDIRS = ["", "progress", "checkpoints", "results"] as const;

/** True when `target` currently exists as a directory. */
export function isWatchedDirectory(target: string): boolean {
  try {
    return existsSync(target) && statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Nearest existing directory at or above `target` (undefined at fs root miss). */
export function nearestExistingDirectory(target: string): string | undefined {
  let current = resolve(target);
  for (;;) {
    if (isWatchedDirectory(current)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Directories to keep armed for one reconciliation pass of `root`. */
export interface WatchTargets {
  /** Whether the state root itself exists as a directory right now. */
  readonly rootExists: boolean;
  /** The desired watcher targets (root + existing subdirs, or nearest ancestor). */
  readonly targets: readonly string[];
}

/**
 * Resolve the watcher targets for `root`:
 *
 * - root present → root plus every existing watched subdirectory, in order;
 * - root absent → the nearest existing ancestor (so its creation is observed),
 *   or no targets when no ancestor is watchable.
 */
export function resolveWatchTargets(root: string): WatchTargets {
  const rootExists = isWatchedDirectory(root);
  if (rootExists) {
    const targets: string[] = [root];
    for (const sub of WATCHED_SUBDIRS) {
      if (sub === "") continue;
      const target = join(root, sub);
      if (isWatchedDirectory(target)) targets.push(target);
    }
    return { rootExists, targets };
  }
  const ancestor = nearestExistingDirectory(root);
  return { rootExists, targets: ancestor === undefined ? [] : [ancestor] };
}
