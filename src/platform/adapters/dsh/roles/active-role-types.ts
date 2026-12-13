/**
 * Shared constants, persisted entry shape, and option types for the DSH
 * ActiveRoleStore sidecar.
 *
 * @module
 */

/** Current on-disk schema version written by the active-role store. */
export const ACTIVE_ROLE_STORE_VERSION = 1;

/** Oldest on-disk schema version this store can migrate forward from. */
export const ACTIVE_ROLE_STORE_MIN_VERSION = 0;

/** Default prune TTL — sessions untouched for longer are dropped (30 days). */
export const DEFAULT_ACTIVE_ROLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Default prune cap — the newest N sessions are retained. */
export const DEFAULT_ACTIVE_ROLE_MAX_SESSIONS = 200;

/**
 * One persisted active-role selection, keyed by `sessionId` in the in-memory
 * map and stored inline in the file's `sessions` array.
 */
export interface ActiveRoleEntry {
  /** The dsh session id this selection applies to. */
  sessionId: string;
  /** Active role id, or `null` for an explicit clear back to the base agent. */
  roleId: string | null;
  /** Epoch ms of the last write for this session (used by pruning). */
  updatedAt: number;
}

/**
 * Options controlling active-role pruning and load.
 */
export interface ActiveRoleStoreOptions {
  /** TTL in ms; entries older than this are pruned. Defaults to 30 days. */
  ttlMs?: number;
  /** Maximum sessions retained. Defaults to 200. */
  maxSessions?: number;
  /**
   * Live-session census — the session ids that still exist in the harness
   * (`ctx.sessions.list()` mapped to ids). May be a snapshot or a provider so
   * a caller can read the census fresh at load time. When supplied, a stale
   * entry whose session is still present is retained (a disposed session that
   * is still reloadable is not deleted); an entry is evicted only when it is
   * absent from the census AND older than the TTL. Omit it to fall back to
   * TTL-only eviction.
   */
  liveSessionIds?: Iterable<string> | (() => Iterable<string>);
}

/** Minimal logger contract used by the split active-role helpers. */
export interface ActiveRoleLogger {
  warn(message: unknown, ...args: unknown[]): void;
}

/** Minimal logger contract for the version-migration diagnostic. */
export interface ActiveRoleInfoLogger {
  info(message: unknown, ...args: unknown[]): void;
}
