/**
 * Pi Hook Pipeline — `src/platform/adapters/pi/hooks/hook-pipeline.ts`
 *
 * Constructs the full HookDeps for the Pi platform and routes every canonical
 * event emitted by the PiEventBridge through the shared event handler
 * (`src/hooks/event-handler.ts`), mirroring how hook-service.ts wires the
 * opencode platform:
 *
 *   - `session`            = the Pi notification-wrapped session client
 *   - `roleFunctionsMap` / `roleMap` = the shared resolver-registry
 *     role→functions map plus the resolved role map
 *   - `dir`                = process.cwd() on Pi
 *   - `dispatchManager` / `loopManager` = the live Pi instances
 *   - `customHooks`        = CustomHookRegistry populated from each role's
 *     `config.hooks.custom` declarations (hook-service.ts:92-100 pattern)
 *   - `notificationManager` = the S3-wired Pi NotificationManager
 *   - `builtInHooks`       = omitted (the recovery/built-in engine is
 *     opencode-only)
 *
 * The persistent stores (functionRuntime, sessionSignalLedger) are pointed at
 * `dir` and recovered exactly as hook-service.ts:59-66 does, so function and
 * signal state survives restarts on the Pi platform. Callers may inject
 * explicit store instances through `stores`; otherwise the process-shared
 * instances are used because the shared hook handlers currently read them
 * directly. The resolved stores are exposed on the pipeline and flushed on
 * dispose so pipeline-owned state is cleaned up deterministically.
 *
 * Because the pipeline subscribes with `PiEventBridge.on()` (a general
 * handler), it receives every emitted canonical event — including the
 * synthetic `session.status` events produced by wirePiSessionStatusEvents and
 * the adapter's `session.idle`/`session.status` emissions. The five ad-hoc
 * dispatchManager bridge handlers previously wired in pi-extension.ts
 * (session.idle/status/error/deleted/message.updated) are therefore removed:
 * `handleEvent` is the single dispatch path, preventing double-handling.
 *
 * @module
 */

import { CustomHookRegistry } from "../../../../hooks/custom/registry.ts";
import { HookState } from "../../../../hooks/state.ts";
import { handleEvent } from "../../../../hooks/event-handler.ts";
import type { HookDeps } from "../../../../hooks/deps.ts";
import {
  functionRuntime,
  type FunctionRuntimeManager,
} from "../../../../function/runtime-state.ts";
import {
  sessionSignalLedger,
  type SessionSignalLedger,
} from "../../../../signal/session-signal-ledger.ts";
import { MemoryStore } from "../../../../memory/store.ts";
import { createSubLogger } from "../../../../logger.ts";
import type { CanonicalEvent } from "../../../types.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";
import type { DispatchManager } from "../../../../dispatch/core/manager.ts";
import type { LoopCoordinator } from "../../../../loop/coordinator.ts";
import type { NotificationManager } from "../../../../notifications/manager.ts";
import type {
  ResolvedFunction,
  ResolvedRole,
} from "../../../../types.ts";
import type { PiEventBridge } from "./event-bridge.ts";

const log = createSubLogger("pi-hook-pipeline");

// ── Options / result interfaces ─────────────────────────────────────────────

/** Persistent function/signal stores owned by one pipeline wiring. */
export interface PiHookPipelineStores {
  functionRuntime: FunctionRuntimeManager;
  sessionSignalLedger: SessionSignalLedger;
}

export interface PiHookPipelineOptions {
  /** Canonical bridge whose emitted events route into handleEvent. */
  eventBridge: PiEventBridge;
  /** Session client — the Pi notification-wrapped process adapter. */
  session: ISessionClient;
  /** Resolved roles (source of roleFunctionsMap/roleMap and custom hooks). */
  resolvedRoles: ResolvedRole[];
  /** Shared role → functions map (the resolver registry's live binding used by pi-extension.ts). */
  roleFunctionsMap: Map<string, ResolvedFunction[]>;
  /** Live DispatchManager (completion pipeline). */
  dispatchManager: DispatchManager;
  /** Live LoopCoordinator (loop phase suppression for continuations). */
  loopManager: LoopCoordinator;
  /** S3-wired Pi NotificationManager, if notifications are enabled. */
  notificationManager?: NotificationManager;
  /**
   * Resolved subagent registry retained for host adapters that assemble it;
   * the turn-end pipeline no longer consumes it.
   */
  resolvedSubagents?: Map<string, { parentFullId: string }>;
  /** State persistence directory (process.cwd() on Pi). */
  dir: string;
  /**
   * Optional explicit store instances. When omitted the process-shared
   * instances are wired (the shared hook handlers read them directly); an
   * explicit pair isolates wiring/recovery/custom-hook deps/cleanup.
   */
  stores?: {
    functionRuntime?: FunctionRuntimeManager;
    sessionSignalLedger?: SessionSignalLedger;
  };
}

export interface PiHookPipeline {
  /** The assembled dependency object consumed by the event handlers. */
  deps: HookDeps;
  /** The persistent stores wired for this pipeline. */
  stores: PiHookPipelineStores;
  /** Hook-owned session state (pendingCorrections, sessionAgentRegistry, …). */
  state: HookState;
  /**
   * Route a single canonical event through the full pipeline. This is what
   * the bridge subscription invokes; also exposed for direct callers/tests.
   */
  handleEvent: (event: CanonicalEvent) => Promise<void>;
  /** Remove the bridge subscription (call during shutdown). */
  unsubscribe: () => void;
  /** Dispose the custom-hook registry (call during shutdown). */
  dispose: () => Promise<void>;
}

// ── Pipeline construction ───────────────────────────────────────────────────

/**
 * Build the Pi hook pipeline: wire persistent stores + recovery, assemble the
 * full HookDeps, populate the custom-hook registry, and subscribe the event
 * bridge so every emitted canonical event flows through handleEvent.
 */
export async function createPiHookPipeline(
  options: PiHookPipelineOptions,
): Promise<PiHookPipeline> {
  const {
    eventBridge,
    session,
    resolvedRoles,
    roleFunctionsMap,
    dispatchManager,
    loopManager,
    notificationManager,
    resolvedSubagents,
    dir,
  } = options;

  // ── Persistent store wiring + recovery (hook-service.ts:59-66) ────────
  const stores: PiHookPipelineStores = {
    functionRuntime: options.stores?.functionRuntime ?? functionRuntime,
    sessionSignalLedger: options.stores?.sessionSignalLedger ?? sessionSignalLedger,
  };
  if (dir) {
    stores.functionRuntime.setStoreDirectory(dir);
    stores.sessionSignalLedger.setStoreDirectory(dir);
  }
  stores.functionRuntime.recover();
  stores.sessionSignalLedger.recover();

  // ── Hook state (per-pipeline instance; auto-activate/locked parity) ────
  const state = new HookState();
  for (const resolved of resolvedRoles) {
    if (resolved.config.auto_activate?.length) {
      state.roleAutoActivateMap.set(resolved.id, resolved.config.auto_activate);
    }
    if (resolved.locked !== undefined) {
      state.roleLockedMap.set(resolved.id, resolved.locked);
    }
  }

  // ── Custom hook registry (hook-service.ts:79-100 pattern) ─────────────
  const customHooks = new CustomHookRegistry();
  customHooks.setDeps({
    pendingCorrections: state.pendingCorrections,
    functionRuntime: stores.functionRuntime,
    dispatchManager,
  });
  try {
    for (const role of resolvedRoles) {
      const hookConfigs = role.config.hooks?.custom;
      if (hookConfigs && hookConfigs.length > 0) {
        for (const hook of hookConfigs) {
          // Hook module paths are role-relative (`hooks/probe.mjs`), so resolve
          // them against the declaring role's directory, not the workspace cwd.
          await customHooks.register(hook, role.directory ?? dir);
          log.debug("Registered custom hook for role", {
            role: role.id,
            hook: hook.name,
          });
        }
      }
    }
  } catch (error) {
    // A partially initialized pipeline must not leak already-registered
    // hooks (their onDispose modules, resources, etc.).
    try {
      await customHooks.dispose();
    } catch {
      // Best-effort cleanup; the original registration error wins.
    }
    throw error;
  }

  // ── roleMap ────────────────────────────────────────────────────────────
  const roleMap = new Map(resolvedRoles.map((r) => [r.id, r]));

  // ── HookDeps (builtInHooks intentionally omitted on Pi) ────────────────
  let memoryStore: MemoryStore | undefined;
  const deps: HookDeps = {
    session,
    roleFunctionsMap,
    roleMap,
    dir,
    dispatchManager,
    loopManager,
    customHooks,
    notificationManager,
    resolvedSubagents,
    // Same lazy single-connection contract as HookService: reused across
    // system-prompt transforms and closed with the pipeline.
    memoryStoreProvider: () => {
      if (memoryStore === undefined) memoryStore = MemoryStore.open(dir);
      return memoryStore;
    },
  };
  log.debug("Pi HookDeps assembled", { roles: resolvedRoles.length });

  // ── Route PiEventBridge.emit → handleEvent ─────────────────────────────
  const handler = async (event: CanonicalEvent): Promise<void> => {
    try {
      await handleEvent(event, state, deps);
    } catch (err) {
      log.warn("Pi hook pipeline event handler failed", {
        type: event.type,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };
  const unsubscribe = eventBridge.on(handler);

  return {
    deps,
    stores,
    state,
    handleEvent: handler,
    unsubscribe,
    dispose: async () => {
      unsubscribe();
      // The loop coordinator is owned by the entry; drop the borrowed
      // reference so a disposed pipeline can never hand a stale manager to a
      // later chat-message activation.
      if (state.activeLoopManager !== undefined) {
        state.activeLoopManager = undefined;
      }
      try {
        await customHooks.dispose();
      } catch {
        // best effort — never throw during teardown
      }
      try { memoryStore?.close(); } catch { /* best effort */ }
      memoryStore = undefined;
      try { stores.functionRuntime.flushSync(); } catch { /* best effort */ }
      try { stores.sessionSignalLedger.flushSync(); } catch { /* best effort */ }
    },
  };
}
