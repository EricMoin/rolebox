/**
 * Shared fixture for tests that drive the real `createPluginHooks` composition.
 *
 * Composition is process-global in two ways: it registers core disposers on the
 * process shutdown coordinator (installing `exit`/`SIGINT`/`SIGTERM` listeners
 * once) and installs the process fatal reporter (`uncaughtException` /
 * `unhandledRejection` listeners once). The fixture owns a temporary workspace,
 * captures services registered on the real `PluginCore`, and on disposal tears
 * the composition down and removes every process listener that appeared while
 * the fixture was active, restoring the shared `hookState` flags.
 */
import { vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPluginHooks, type CreatePluginHooksConfig } from "../../src/core/composition.ts";
import { PluginCore } from "../../src/core/plugin-core.ts";
import type { PluginService } from "../../src/core/service.ts";
import type { CanonicalEvent } from "../../src/platform/types.ts";
import { hookState } from "../../src/hooks/state.ts";
import { removeTempTree } from "../helpers/temp-dirs.ts";
import { makeSessionClient } from "./helpers.ts";

const PROCESS_EVENTS = [
  "uncaughtException",
  "unhandledRejection",
  "exit",
  "SIGINT",
  "SIGTERM",
] as const;
type ProcessEvent = (typeof PROCESS_EVENTS)[number];
type ProcessListener = (...args: unknown[]) => void;

export interface CompositionFixtureOptions {
  /** Directory-name prefix for the fixture-owned temp workspace. */
  readonly prefix?: string;
  /** Overrides for `createPluginHooks`; `directory` is owned by the fixture. */
  readonly config?: Omit<Partial<CreatePluginHooksConfig>, "directory">;
}

export interface CompositionFixture {
  /** Fixture-owned temp workspace passed to `createPluginHooks`. */
  readonly dir: string;
  /** Handler map returned by the real composition. */
  readonly hooks: Record<string, unknown>;
  /** Services registered on the real `PluginCore`, in registration order. */
  readonly registeredServices: readonly PluginService[];
  /** Dispose hooks/content, restore shared process state and remove the workspace. */
  dispose(): Promise<void>;
}

function snapshotProcessListeners(): Map<ProcessEvent, Set<ProcessListener>> {
  const snapshot = new Map<ProcessEvent, Set<ProcessListener>>();
  for (const event of PROCESS_EVENTS) {
    snapshot.set(event, new Set(process.listeners(event) as ProcessListener[]));
  }
  return snapshot;
}

function removeAddedProcessListeners(snapshot: Map<ProcessEvent, Set<ProcessListener>>): void {
  for (const event of PROCESS_EVENTS) {
    const before = snapshot.get(event);
    if (!before) continue;
    for (const listener of process.listeners(event) as ProcessListener[]) {
      if (!before.has(listener)) process.removeListener(event, listener);
    }
  }
}

export async function createCompositionFixture(
  options: CompositionFixtureOptions = {},
): Promise<CompositionFixture> {
  const dir = mkdtempSync(join(tmpdir(), options.prefix ?? "rolebox-composition-"));
  const listenersBefore = snapshotProcessListeners();
  const previousActiveLoopManager = hookState.activeLoopManager;
  const previousShutdownRegistered = hookState.shutdownRegistered;
  const registerSpy = vi.spyOn(PluginCore.prototype, "registerService");
  const configOverrides = options.config ?? {};

  let hooks: Record<string, unknown> | undefined;
  let hooksDisposed = false;
  let cleaned = false;
  let registeredServices: PluginService[] = [];

  const dispose = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    let firstError: unknown;
    const attempt = async (step: () => void | Promise<void>): Promise<void> => {
      try {
        await step();
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    };

    await attempt(async () => {
      if (hooks && !hooksDisposed) await (hooks.dispose as () => Promise<void>)();
    });
    await attempt(() => {
      registerSpy.mockRestore();
    });
    await attempt(() => {
      hookState.activeLoopManager = previousActiveLoopManager;
      hookState.shutdownRegistered = previousShutdownRegistered;
    });
    await attempt(() => {
      removeAddedProcessListeners(listenersBefore);
    });
    await attempt(() => {
      removeTempTree(dir);
    });

    if (firstError !== undefined) throw firstError;
  };

  try {
    const created = await createPluginHooks({
      ...configOverrides,
      resolvedRoles: configOverrides.resolvedRoles ?? [],
      session: configOverrides.session ?? makeSessionClient(),
      roleFunctionsMap: configOverrides.roleFunctionsMap ?? new Map(),
      normalizeEvent: configOverrides.normalizeEvent ?? ((raw) => raw as CanonicalEvent),
      directory: dir,
    });
    const originalDispose = (created as { dispose?: () => Promise<void> }).dispose;
    hooks = { ...(created as Record<string, unknown>) };
    if (typeof originalDispose === "function") {
      hooks.dispose = async () => {
        await originalDispose();
        hooksDisposed = true;
      };
    }
    registeredServices = registerSpy.mock.calls.map(([service]) => service as PluginService);

    return {
      dir,
      hooks,
      registeredServices,
      dispose,
    };
  } catch (error) {
    try {
      await dispose();
    } catch {
      // Preserve the composition failure; cleanup is best-effort here.
    }
    throw error;
  }
}
