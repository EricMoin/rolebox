import type { DispatchManager } from "../dispatch/core/manager.ts";
import type { LoopCoordinator } from "../loop/coordinator.ts";
import type { LoopStore } from "../loop/loop-store.ts";

/**
 * Mutable state shared by the hook handlers for one host wiring.
 *
 * Handlers receive an explicit instance; the module-level `hookState` below is
 * only the default instance kept for existing host wiring (core services,
 * composition live-view re-exports, and the opencode2 entry). Independent
 * instances never share state. Every reset helper clears the existing
 * Map/Set collections in place so legacy live-view references stay bound to
 * the same collections.
 *
 * Ownership groups:
 * - Runtime caches keyed by the raw workspace directory string. These back the
 *   legacy service caches (`dispatch-service`, `loop-service`) and are read by
 *   `core/composition.ts`; the key is deliberately not path-normalized.
 * - Hook-owned session state keyed by session id. `clearSession` owns the
 *   session.deleted cleanup boundary and must stay narrower than `clearAll`.
 * - Role configuration snapshots keyed by role id, refreshed by
 *   `hook-service`.
 */
export class HookState {
  // Keyed by raw directory path — kept for backward compat (backed by service static caches)
  readonly managerMap = new Map<string, DispatchManager>();
  readonly loopManagerMap = new Map<string, LoopCoordinator>();
  readonly loopStoreMap = new Map<string, LoopStore>();

  activeLoopManager: LoopCoordinator | undefined;

  // Keyed by sessionID — hook-owned session state
  readonly pendingCorrections = new Map<string, string>();
  readonly userMessagedSessions = new Set<string>();
  /** Sessions whose current turn started with a genuine user message (not synthetic). */
  readonly userMessagedThisTurn = new Set<string>();
  readonly sessionAgentRegistry = new Map<string, string>();

  // Keyed by roleId
  readonly roleAutoActivateMap = new Map<string, string[]>();
  readonly roleLockedMap = new Map<string, boolean>();

  readonly autoActivatedSessions = new Set<string>();
  shutdownRegistered = false;

  /**
   * Drop every hook-owned value keyed by a deleted session. Runtime caches and
   * role configuration are outside this session cleanup boundary.
   */
  clearSession(sessionID: string): void {
    this.pendingCorrections.delete(sessionID);
    this.userMessagedSessions.delete(sessionID);
    this.userMessagedThisTurn.delete(sessionID);
    this.sessionAgentRegistry.delete(sessionID);
    this.autoActivatedSessions.delete(sessionID);
  }

  /** Drop role-scoped configuration snapshots for a removed or reloaded role. */
  clearRole(roleId: string): void {
    this.roleAutoActivateMap.delete(roleId);
    this.roleLockedMap.delete(roleId);
  }

  /**
   * Drop cached runtime managers/stores for one directory key. The active loop
   * coordinator is cleared only when it belongs to this directory.
   */
  clearDirectory(directory: string): void {
    const loopManager = this.loopManagerMap.get(directory);
    if (loopManager !== undefined && this.activeLoopManager === loopManager) {
      this.activeLoopManager = undefined;
    }
    this.managerMap.delete(directory);
    this.loopManagerMap.delete(directory);
    this.loopStoreMap.delete(directory);
  }

  /**
   * Clear every collection in place and reset lifecycle flags without replacing
   * any collection object (live-view re-exports stay valid).
   */
  clearAll(): void {
    this.managerMap.clear();
    this.loopManagerMap.clear();
    this.loopStoreMap.clear();
    this.activeLoopManager = undefined;
    this.pendingCorrections.clear();
    this.userMessagedSessions.clear();
    this.userMessagedThisTurn.clear();
    this.sessionAgentRegistry.clear();
    this.roleAutoActivateMap.clear();
    this.roleLockedMap.clear();
    this.autoActivatedSessions.clear();
    this.shutdownRegistered = false;
  }
}

/** Default instance kept for existing host wiring; new call sites should inject their own. */
export const hookState = new HookState();
