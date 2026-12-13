/**
 * Shared DispatchManager test lifecycle helper.
 *
 * DispatchManager defaults its store directory to `process.cwd()`, so a test
 * manager built without an explicit directory writes into the repository's own
 * `.rolebox/state`. This helper gives every manager a fresh temp store
 * directory and guarantees managers are disposed before their directories are
 * removed (existing dispatch tests repeated this setup/teardown in 15+ files).
 *
 * Use `createDispatchTestHarness()` when the test wants to control teardown, or
 * `useDispatchTestHarness()` to register an `afterEach` hook automatically.
 */

import { afterEach } from "vitest";

import { DispatchManager } from "../../src/dispatch/core/manager.ts";
import { createTempDir, removeTempTree } from "./temp-dirs.ts";

export interface DisposableManager {
  dispose(): unknown;
}

export interface DispatchTestHarnessOptions {
  /** Prefix for store temp directories. Defaults to `rolebox-dispatch-store-`. */
  readonly prefix?: string;
  /**
   * Ignore `manager.dispose()` rejections during teardown. Some tests
   * deliberately induce a failing flush and assert dispose's rejection; those
   * tests can opt in here. Directory removal failures are always reported.
   */
  readonly tolerateDisposeErrors?: boolean;
  /**
   * Extra cleanup run after managers are disposed and before their store
   * directories are removed (e.g. dispose hooks/core watchers).
   */
  readonly onCleanup?: () => void | Promise<void>;
}

export interface DispatchTestHarness {
  /** Snapshot of temp store directories owned by this harness. */
  readonly storeDirs: readonly string[];
  /** Snapshot of managers tracked for disposal. */
  readonly managers: readonly DisposableManager[];
  /** Create and own a fresh temp store directory. */
  tempStoreDir(prefix?: string): string;
  /** Construct a DispatchManager, point it at a fresh temp store, and track it. */
  newManager(...args: ConstructorParameters<typeof DispatchManager>): DispatchManager;
  /** Track an existing manager (and optionally register its store directory for removal). */
  trackManager<T extends DisposableManager>(manager: T, storeDir?: string): T;
  /** Dispose all managers, run onCleanup, then remove owned directories. */
  disposeAll(): Promise<void>;
}

class DispatchHarness implements DispatchTestHarness {
  private readonly prefix: string;
  private readonly tolerateDisposeErrors: boolean;
  private readonly onCleanup: (() => void | Promise<void>) | undefined;
  private readonly dirs: string[] = [];
  private readonly tracked: DisposableManager[] = [];

  constructor(options: DispatchTestHarnessOptions) {
    this.prefix = options.prefix ?? "rolebox-dispatch-store-";
    this.tolerateDisposeErrors = options.tolerateDisposeErrors ?? false;
    this.onCleanup = options.onCleanup;
  }

  get storeDirs(): readonly string[] {
    return [...this.dirs];
  }

  get managers(): readonly DisposableManager[] {
    return [...this.tracked];
  }

  tempStoreDir(prefix?: string): string {
    const dir = createTempDir(prefix ?? this.prefix);
    this.dirs.push(dir);
    return dir;
  }

  newManager(...args: ConstructorParameters<typeof DispatchManager>): DispatchManager {
    const manager = new DispatchManager(...args);
    const dir = this.tempStoreDir();
    try {
      manager.setStoreDirectory(dir);
    } catch (error) {
      try {
        removeTempTree(dir);
      } catch {
        // Keep the construction error primary.
      }
      throw error;
    }
    this.tracked.push(manager);
    return manager;
  }

  trackManager<T extends DisposableManager>(manager: T, storeDir?: string): T {
    this.tracked.push(manager);
    if (storeDir !== undefined && !this.dirs.includes(storeDir)) this.dirs.push(storeDir);
    return manager;
  }

  async disposeAll(): Promise<void> {
    const errors: unknown[] = [];
    const pendingManagers = this.tracked.splice(0);
    for (const manager of pendingManagers) {
      try {
        await manager.dispose();
      } catch (error) {
        if (!this.tolerateDisposeErrors) {
          errors.push(new Error(
            `DispatchManager dispose failed: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ));
        }
      }
    }
    if (this.onCleanup !== undefined) {
      try {
        await this.onCleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    const pendingDirs = this.dirs.splice(0);
    for (const dir of pendingDirs) {
      try {
        removeTempTree(dir);
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `dispatch test teardown failed (${errors.length} error${errors.length === 1 ? "" : "s"}): ` +
          errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
      );
    }
  }
}

/** Create a dispatch test lifecycle tracker. Caller owns calling `disposeAll()`. */
export function createDispatchTestHarness(options: DispatchTestHarnessOptions = {}): DispatchTestHarness {
  return new DispatchHarness(options);
}

/**
 * Create a dispatch test lifecycle tracker and register an `afterEach` hook
 * that disposes all managers/directories after every test.
 */
export function useDispatchTestHarness(options: DispatchTestHarnessOptions = {}): DispatchTestHarness {
  const harness = createDispatchTestHarness(options);
  afterEach(async () => {
    await harness.disposeAll();
  });
  return harness;
}
