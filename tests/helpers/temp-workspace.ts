/**
 * Reusable temp-workspace / temp-directory lifecycle helper for tests.
 *
 * A workspace owns one fresh temporary directory, an ordered stack of
 * disposers (e.g. hooks/core/session teardown) and the directory removal
 * itself. `dispose()` always runs the disposers first (LIFO), then releases any
 * tracked fixture stores/registered cleanup hooks, then removes the tree with
 * retries. Every step is attempted even if an earlier one fails; failures are
 * reported together as an `AggregateError` after the tree has been removed.
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach } from "vitest";

import { createTempDir, releaseTempTreeResources } from "./temp-dirs.ts";

export type TempWorkspaceDisposer = () => void | Promise<void>;

export interface DisposableResource {
  dispose(): unknown;
}

export interface TempWorkspaceOptions {
  /** Directory-name prefix passed to `mkdtempSync`. */
  readonly prefix?: string;
}

interface RegisteredDisposer {
  readonly label: string;
  readonly cleanup: TempWorkspaceDisposer;
}

export interface TempWorkspace {
  /** Absolute path to the workspace root. */
  readonly dir: string;
  /** True once disposal has started. */
  readonly disposed: boolean;
  /** Resolve a path inside the workspace (no containment check; caller owns names). */
  path(...segments: string[]): string;
  /**
   * Register a cleanup callback run during `dispose()` in last-registered-first
   * order. Returns an idempotent unregister function.
   */
  onDispose(cleanup: TempWorkspaceDisposer, label?: string): () => void;
  /** Register an object with `dispose()` to be disposed before the tree is removed. */
  trackDisposable<T extends DisposableResource>(resource: T, label?: string): T;
  /**
   * Dispose every registered resource, release fixture stores/cleanup hooks,
   * and remove the directory. Idempotent: concurrent/repeated calls share the
   * same promise. Any failures are aggregated after all cleanup steps run.
   */
  dispose(): Promise<void>;
}

function workspaceDisposeError(workspaceDir: string, errors: readonly unknown[]): AggregateError {
  const message = errors
    .map((error) => (error instanceof Error ? error.message : String(error)))
    .join("; ");
  return new AggregateError(
    errors,
    `temp workspace cleanup failed for ${workspaceDir} (${errors.length} error${errors.length === 1 ? "" : "s"}): ${message}`,
  );
}

class Workspace implements TempWorkspace {
  readonly dir: string;
  private readonly disposers: RegisteredDisposer[] = [];
  private disposePromise: Promise<void> | undefined;
  private isDisposed = false;

  constructor(dir: string) {
    this.dir = dir;
  }

  get disposed(): boolean {
    return this.isDisposed;
  }

  path(...segments: string[]): string {
    return join(this.dir, ...segments);
  }

  onDispose(cleanup: TempWorkspaceDisposer, label = "dispose"): () => void {
    const entry: RegisteredDisposer = { label, cleanup };
    this.disposers.push(entry);
    return () => {
      const index = this.disposers.indexOf(entry);
      if (index !== -1) this.disposers.splice(index, 1);
    };
  }

  trackDisposable<T extends DisposableResource>(resource: T, label?: string): T {
    const name = label ?? resource.constructor?.name ?? "disposable";
    this.onDispose(async () => {
      await resource.dispose();
    }, name);
    return resource;
  }

  dispose(): Promise<void> {
    if (this.disposePromise !== undefined) return this.disposePromise;
    this.isDisposed = true;
    this.disposePromise = this.performDispose();
    return this.disposePromise;
  }

  private async performDispose(): Promise<void> {
    const errors: unknown[] = [];
    const pending = this.disposers.splice(0);
    for (let index = pending.length - 1; index >= 0; index -= 1) {
      const entry = pending[index]!;
      try {
        await entry.cleanup();
      } catch (error) {
        errors.push(new Error(`${entry.label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }));
      }
    }
    try {
      releaseTempTreeResources(this.dir);
    } catch (error) {
      errors.push(error);
    }
    try {
      await rm(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) throw workspaceDisposeError(this.dir, errors);
  }
}

/** Create one owned temp workspace. The caller must eventually call `dispose()`. */
export function createTempWorkspace(options: TempWorkspaceOptions = {}): TempWorkspace {
  return new Workspace(createTempDir(options.prefix ?? "rolebox-workspace-"));
}

/**
 * Run `fn` with an owned workspace and dispose it when the callback settles.
 * If both the callback and disposal fail, both errors are reported together.
 */
export async function withTempWorkspace<T>(
  fn: (workspace: TempWorkspace) => T | Promise<T>,
  options: TempWorkspaceOptions = {},
): Promise<T> {
  const workspace = createTempWorkspace(options);
  let result: T | undefined;
  let fnError: unknown;
  let fnFailed = false;
  try {
    result = await fn(workspace);
  } catch (error) {
    fnFailed = true;
    fnError = error;
  }
  try {
    await workspace.dispose();
  } catch (disposeError) {
    if (fnFailed) {
      throw new AggregateError(
        [fnError, disposeError],
        `temp workspace callback and cleanup both failed for ${workspace.dir}`,
      );
    }
    throw disposeError;
  }
  if (fnFailed) throw fnError;
  return result as T;
}

export interface TempWorkspaces {
  /** Create a workspace owned by this collection. */
  create(options?: TempWorkspaceOptions): TempWorkspace;
  /** Adopt a caller-created directory so this collection removes it on disposal. */
  adopt(dir: string): TempWorkspace;
  /** Dispose every owned workspace, attempting all and aggregating failures. */
  disposeAll(): Promise<void>;
}

/** A collection of temp workspaces for per-test lifecycle management. */
export function createTempWorkspaces(): TempWorkspaces {
  const owned: TempWorkspace[] = [];
  const track = (workspace: TempWorkspace): TempWorkspace => {
    owned.push(workspace);
    return workspace;
  };
  return {
    create(options = {}) {
      return track(createTempWorkspace(options));
    },
    adopt(dir) {
      return track(new Workspace(dir));
    },
    async disposeAll() {
      const pending = owned.splice(0);
      const errors: unknown[] = [];
      for (const workspace of pending) {
        try {
          await workspace.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
        );
      }
    },
  };
}

/**
 * Create a per-file workspace collection and register an `afterEach` hook that
 * disposes every workspace created during the test.
 *
 *   const workspaces = useTempWorkspaces();
 *   it("...", () => {
 *     const workspace = workspaces.create({ prefix: "my-test-" });
 *     ...
 *   });
 */
export function useTempWorkspaces(): TempWorkspaces {
  const workspaces = createTempWorkspaces();
  afterEach(async () => {
    await workspaces.disposeAll();
  });
  return workspaces;
}
