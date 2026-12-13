/**
 * Shared temp-tree ownership and teardown for tests.
 *
 * Two kinds of resources need to be released BEFORE a temp tree is removed:
 *
 *  - fixture stores (SQLite/connection-owning objects) registered through
 *    {@link trackFixtureStore}, which would otherwise keep handles open inside
 *    the tree (Windows refuses to remove a tree with open handles);
 *  - slice-owned resources registered through {@link registerTempTreeCleanup},
 *    such as the graph suite's credential-vault registry.
 *
 * This module owns the generic registry so slices no longer need to import
 * `tests/graph/helpers/temp-dirs.ts`; that file re-exports these functions and
 * keeps only its graph-specific openers. Every release step is attempted even
 * when an earlier one throws, and the first failure is rethrown after the tree
 * removal has also been attempted.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/** A connection-owning fixture object this module knows how to release. */
export interface ClosableStore {
  close(): void;
}

/** One store connection a test opened and the teardown still owns. */
interface TrackedStore {
  /** The directory the store was opened over, as the caller named it. */
  readonly root: string;
  readonly store: ClosableStore;
  released: boolean;
}

interface TempTreeCleanupHook {
  readonly name: string;
  cleanup: (root: string) => void;
}

const trackedStores: TrackedStore[] = [];
const cleanupHooks: TempTreeCleanupHook[] = [];

/** Default prefix for directories created by {@link createTempDir}. */
export const TEMP_DIR_PREFIX = "rolebox-test-";

/**
 * Create a fresh OS temp directory under the worker's temp root. The caller
 * owns removal (use {@link removeTempTree} or the temp-workspace helper).
 */
export function createTempDir(prefix: string = TEMP_DIR_PREFIX): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * True when `candidate` is `root` itself or a path inside it. Both sides are
 * resolved and the separator is the platform's, so the check holds on Windows
 * too (where a tree is `C:\\…\\tmp` and a nested store root is `C:\\…\\tmp\\host-store`).
 */
export function isAtOrUnder(candidate: string, root: string): boolean {
  const path = resolve(candidate);
  const base = resolve(root);
  return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
}

/**
 * Register a fixture store whose connection this module's teardown must
 * release before it removes the store's tree, and return the same object:
 *
 *   const origins = trackFixtureStore(root, HostInvocationOrigins.open({ root }));
 *
 * Release is not sticky either: a store that refuses to close leaves the
 * registry immediately, so the next sweep does not retry it.
 */
export function trackFixtureStore<T extends ClosableStore>(root: string, store: T): T {
  trackedStores.push({ root, store, released: false });
  return store;
}

/**
 * Close every tracked store opened at or under `root`; with no argument, every
 * tracked store. Returns how many were closed. Every match is attempted and the
 * FIRST close failure is rethrown once the rest have been attempted, so a store
 * that refuses to close is reported rather than silently left open.
 */
export function closeTrackedFixtureStores(root?: string): number {
  const matches = trackedStores.filter(
    (entry) => !entry.released && (root === undefined || isAtOrUnder(entry.root, root)),
  );
  let closed = 0;
  let firstError: unknown;
  for (const entry of matches) {
    const index = trackedStores.indexOf(entry);
    if (index !== -1) trackedStores.splice(index, 1);
    entry.released = true;
    try {
      entry.store.close();
      closed += 1;
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
  return closed;
}

/**
 * Register a slice-owned resource cleanup that must run before a temp tree is
 * removed. A hook registered under an existing name replaces that hook, so a
 * module re-evaluation does not stack duplicates. Returns an idempotent
 * unregister function.
 */
export function registerTempTreeCleanup(
  name: string,
  cleanup: (root: string) => void,
): () => void {
  const existing = cleanupHooks.find((hook) => hook.name === name);
  const entry: TempTreeCleanupHook = existing ?? { name, cleanup };
  if (existing === undefined) cleanupHooks.push(entry);
  else existing.cleanup = cleanup;
  return () => {
    const index = cleanupHooks.indexOf(entry);
    if (index !== -1) cleanupHooks.splice(index, 1);
  };
}

/**
 * Release every resource owned by a temp tree (tracked fixture stores plus all
 * registered cleanup hooks) without touching the directory itself. Every step
 * is attempted; the first failure is rethrown once all steps have run.
 */
export function releaseTempTreeResources(root: string): void {
  let firstError: unknown;
  try {
    closeTrackedFixtureStores(root);
  } catch (error) {
    firstError = error;
  }
  for (const hook of [...cleanupHooks]) {
    try {
      hook.cleanup(root);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
}

/**
 * Release the fixture stores/resources owned under `dir`, then remove `dir`.
 *
 * Both steps are attempted, and the first failure is rethrown after the other
 * has run: a store that refuses to close must not leave the tree behind, and a
 * tree that refuses to go must not hide the release failure that explains it.
 */
export function removeTempTree(dir: string): void {
  let firstError: unknown;
  try {
    releaseTempTreeResources(dir);
  } catch (error) {
    firstError = error;
  }
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (error) {
    if (firstError === undefined) firstError = error;
  }
  if (firstError !== undefined) throw firstError;
}

/**
 * Remove every pending directory exactly once, reporting the first failure.
 *
 * The pending list is emptied up front (`splice(0)`), so a directory whose
 * removal throws is gone from the list before the throw can reach the caller's
 * `afterEach`: the next sweep retries nothing. All remaining directories are
 * still attempted, and the first error is rethrown at the end.
 */
export function removeTempTrees(dirs: string[]): void {
  const pending = dirs.splice(0);
  let firstError: unknown;
  for (const dir of pending) {
    try {
      removeTempTree(dir);
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined) throw firstError;
}
