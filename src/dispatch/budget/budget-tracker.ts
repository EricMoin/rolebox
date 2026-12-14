import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatchManagerConfig } from "../config.ts";
import { atomicWriteSync } from "../../function/fs-util.ts";
import { shortHash } from "../../utils/state-paths.ts";
import { createSubLogger } from "../../logger.ts";
import { unrefTimer } from "../core/timer-utils.ts";

// ── Public types ───────────────────────────────────────────────────────────

export interface UsageRecord {
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface BudgetCheckResult {
  exceeded: boolean;
  reason?: string;
}

/**
 * Budget caps are finite positive numbers. NaN, Infinity and non-positive
 * values are treated as "not configured" so a malformed role/env value can
 * never silently disable or invert a cap check.
 */
export function isValidBudgetLimit(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Render a configured budget limit consistently ("unlimited" when not valid). */
export function formatBudgetLimit(value: number | undefined): string {
  return isValidBudgetLimit(value) ? String(value) : "unlimited";
}

/** Render percentage of a valid limit, or "—" when the limit is not configured/invalid. */
export function formatBudgetPercent(value: number, limit: number | undefined): string {
  if (!isValidBudgetLimit(limit)) return "—";
  return `${((value / limit) * 100).toFixed(1)}%`;
}

/** Render remaining budget for a valid limit, or "—" when not configured/invalid. */
export function formatBudgetRemaining(value: number, limit: number | undefined): string {
  if (!isValidBudgetLimit(limit)) return "—";
  const remaining = Math.max(0, limit - value);
  return remaining === 0 ? "0 (exhausted)" : String(remaining);
}

/** A usage counter must be a finite, non-negative number. */
function isValidUsageAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function hasUsage(record: UsageRecord): boolean {
  return record.inputTokens > 0 || record.outputTokens > 0 || record.cost > 0;
}

function restoreUsage(current: UsageRecord, deducted: UsageRecord): UsageRecord {
  return {
    inputTokens: Math.min(Number.MAX_VALUE, current.inputTokens + deducted.inputTokens),
    outputTokens: Math.min(Number.MAX_VALUE, current.outputTokens + deducted.outputTokens),
    cost: Math.min(Number.MAX_VALUE, current.cost + deducted.cost),
  };
}

/** Parse one persisted [key, record] entry, or null when malformed. */
function parseUsageRecord(value: unknown): UsageRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    !isValidUsageAmount(record.inputTokens) ||
    !isValidUsageAmount(record.outputTokens) ||
    !isValidUsageAmount(record.cost)
  ) {
    return null;
  }
  return {
    inputTokens: record.inputTokens,
    outputTokens: record.outputTokens,
    cost: record.cost,
  };
}

// ── BudgetTracker ──────────────────────────────────────────────────────────

/** Debounce window for deferred persistence writes. */
const PERSIST_DEBOUNCE_MS = 200;
/** Upper bound for exponential retry backoff after a failed persist. */
const PERSIST_MAX_RETRY_MS = 30_000;
/** LRU caps bounding long-lived in-memory budget maps. */
const MAX_TRACKED_REQUESTS = 2_000;
const MAX_TRACKED_SESSIONS = 5_000;

/**
 * Tracks token and cost budgets across dispatched sessions within a single
 * plugin lifecycle. State is persisted to disk via debounced writes so it
 * survives plugin restarts.
 *
 * Tracks two levels:
 * - **Request-level**: cumulative usage across all dispatched sessions sharing
 *   the same parent session ID (the "root" request).
 * - **Session-level**: per-session usage for individual dispatched sessions.
 *
 * Budget limits come from DispatchManagerConfig and are checked by the
 * caller (DispatchManager) before launching new tasks and during periodic
 * sampling.
 *
 * Thread-safe for single-process use (no locks needed — in-memory Maps).
 */
export class BudgetTracker {
  private log = createSubLogger("budget");

  /** Per-parent-session cumulative usage (request-level budgets). */
  private requestUsage = new Map<string, UsageRecord>();

  /** Per-dispatch-session usage (session-level budgets). */
  private sessionUsage = new Map<string, UsageRecord>();

  /** The active config used for budget limit checks. */
  private config: DispatchManagerConfig;

  /** Directory hash for state-file naming. */
  private dirHash: string;

  /** Workspace directory for state file storage. */
  private directory: string;

  // ── Debounce fields for deferred persistence ────────────────────────
  private _dirty = false;
  private _debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private _flushFailures = 0;

  constructor(config: DispatchManagerConfig, directory: string) {
    this.config = config;
    this.directory = directory;
    this.dirHash = shortHash(directory);
    this.restore();
  }

  /**
   * Update the config reference (called when config changes at runtime).
   */
  setConfig(config: DispatchManagerConfig): void {
    this.config = config;
  }

  /**
   * Retarget persistence to a different workspace directory.
   *
   * Pending dirty state is flushed to the previous location first (best
   * effort). The in-memory maps are then replaced with state restored from
   * the new directory so budget usage never leaks across workspaces.
   */
  setDirectory(directory: string): void {
    if (this.directory === directory) return;
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._dirty) {
      const flushed = this._flushDirty();
      if (!flushed.ok) {
        this.log.warn("Budget state persist failed while switching directories", flushed.error);
      }
    }
    this._dirty = false;
    this._flushFailures = 0;
    this.directory = directory;
    this.dirHash = shortHash(directory);
    this.reset();
    this.restore();
  }

  /**
   * Record token/cost usage for a dispatched session.
   *
   * @param sessionId       The dispatched session ID
   * @param parentSessionId The parent (request) session ID
   * @param tokens          Input and output token counts
   * @param cost            Estimated or actual cost in USD
   */
  recordUsage(
    sessionId: string,
    parentSessionId: string,
    tokens: { input: number; output: number },
    cost: number,
  ): void {
    if (typeof sessionId !== "string" || sessionId.length === 0 ||
        typeof parentSessionId !== "string" || parentSessionId.length === 0 ||
        !isValidUsageAmount(tokens?.input) ||
        !isValidUsageAmount(tokens?.output) ||
        !isValidUsageAmount(cost)) {
      this.log.warn("Ignoring invalid budget usage sample", {
        taskId: typeof sessionId === "string" ? sessionId.slice(0, 12) : "?",
      });
      return;
    }
    const existingSession = this.sessionUsage.get(sessionId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    };
    const nextSession: UsageRecord = {
      inputTokens: existingSession.inputTokens + tokens.input,
      outputTokens: existingSession.outputTokens + tokens.output,
      cost: existingSession.cost + cost,
    };
    const existingRequest = this.requestUsage.get(parentSessionId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    };
    const nextRequest: UsageRecord = {
      inputTokens: existingRequest.inputTokens + tokens.input,
      outputTokens: existingRequest.outputTokens + tokens.output,
      cost: existingRequest.cost + cost,
    };
    if (
      !Number.isFinite(nextSession.inputTokens) ||
      !Number.isFinite(nextSession.outputTokens) ||
      !Number.isFinite(nextSession.cost) ||
      !Number.isFinite(nextRequest.inputTokens) ||
      !Number.isFinite(nextRequest.outputTokens) ||
      !Number.isFinite(nextRequest.cost)
    ) {
      this.log.warn("Ignoring budget usage sample that would overflow counters", {
        taskId: sessionId.slice(0, 12),
      });
      return;
    }
    this.setTrackedUsage(this.sessionUsage, sessionId, nextSession, MAX_TRACKED_SESSIONS, "session");
    this.setTrackedUsage(this.requestUsage, parentSessionId, nextRequest, MAX_TRACKED_REQUESTS, "request");

    this.log.debug(
      `recordUsage session=${sessionId.slice(0, 12)} parent=${parentSessionId.slice(0, 12)} ` +
      `in=${tokens.input} out=${tokens.output} cost=${cost.toFixed(6)}`,
      { tag: "budget", taskId: sessionId },
    );

    // Trigger debounced persistence
    this._debouncedPersist();
  }

  /**
   * Get cumulative usage for a request (parent session).
   */
  getRequestUsage(parentSessionId: string): UsageRecord {
    return this.requestUsage.get(parentSessionId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    };
  }

  /**
   * Get cumulative usage for a specific dispatched session.
   */
  getSessionUsage(sessionId: string): UsageRecord {
    return this.sessionUsage.get(sessionId) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cost: 0,
    };
  }

  /**
   * Check whether the request-level budget has been exceeded for the given
   * parent session. Returns { exceeded: true, reason } if any configured
   * limit is breached.
   */
  isRequestBudgetExceeded(
    parentSessionId: string,
    config: DispatchManagerConfig = this.config,
  ): BudgetCheckResult {
    const usage = this.getRequestUsage(parentSessionId);
    const maxInput = config.maxInputTokensPerRequest;
    const maxOutput = config.maxOutputTokensPerRequest;
    const maxCost = config.maxCostPerRequest;

    if (isValidBudgetLimit(maxInput) && usage.inputTokens >= maxInput) {
      return {
        exceeded: true,
        reason: `Request input token budget exhausted: ${usage.inputTokens} >= ${maxInput}`,
      };
    }

    if (isValidBudgetLimit(maxOutput) && usage.outputTokens >= maxOutput) {
      return {
        exceeded: true,
        reason: `Request output token budget exhausted: ${usage.outputTokens} >= ${maxOutput}`,
      };
    }

    if (isValidBudgetLimit(maxCost) && usage.cost >= maxCost) {
      return {
        exceeded: true,
        reason: `Request cost budget exhausted: ${usage.cost.toFixed(6)} >= ${maxCost}`,
      };
    }

    return { exceeded: false };
  }

  /**
   * Check whether the per-session budget has been exceeded for the given
   * dispatched session. Returns { exceeded: true, reason } if any configured
   * limit is breached.
   */
  isSessionBudgetExceeded(
    sessionId: string,
    config: DispatchManagerConfig = this.config,
  ): BudgetCheckResult {
    const usage = this.getSessionUsage(sessionId);
    const maxInput = config.maxInputTokensPerSession;
    const maxCost = config.maxCostPerSession;

    if (isValidBudgetLimit(maxInput) && usage.inputTokens >= maxInput) {
      return {
        exceeded: true,
        reason: `Session input token budget exhausted: ${usage.inputTokens} >= ${maxInput}`,
      };
    }

    if (isValidBudgetLimit(maxCost) && usage.cost >= maxCost) {
      return {
        exceeded: true,
        reason: `Session cost budget exhausted: ${usage.cost.toFixed(6)} >= ${maxCost}`,
      };
    }

    return { exceeded: false };
  }

  /**
   * Remove tracking data for a completed/cleaned-up session.
   * Triggers debounced persistence so deleted sessions do not resurrect on
   * restart.
   */
  removeSession(sessionId: string): void {
    if (this.sessionUsage.delete(sessionId)) {
      this._debouncedPersist();
    }
  }

  /**
   * Remove tracking data for a completed request (parent session).
   * Triggers debounced persistence so cleared request budgets do not survive
   * on disk after the parent session is gone.
   */
  removeRequest(parentSessionId: string): void {
    if (this.requestUsage.delete(parentSessionId)) {
      this._debouncedPersist();
    }
  }

  /**
   * Reset usage for a specific dispatched session, subtracting its recorded
   * token/cost from the parent request's cumulative usage. Used by task-retry
   * with reset_budget=true so the retry does not count the old session's usage.
   *
   * Returns a rollback callback that adds back the amounts this reset removed.
   * Other usage can be recorded while the retry is waiting for the host.
   */
  resetSessionUsage(sessionId: string, parentSessionId: string): () => void {
    const session = this.sessionUsage.get(sessionId);
    if (!session) return () => {};

    const sessionUsage = this.sessionUsage;
    const parent = this.getRequestUsage(parentSessionId);
    const deducted: UsageRecord = {
      inputTokens: Math.min(parent.inputTokens, session.inputTokens),
      outputTokens: Math.min(parent.outputTokens, session.outputTokens),
      cost: Math.min(parent.cost, session.cost),
    };
    const remaining: UsageRecord = {
      inputTokens: parent.inputTokens - deducted.inputTokens,
      outputTokens: parent.outputTokens - deducted.outputTokens,
      cost: parent.cost - deducted.cost,
    };
    if (hasUsage(remaining)) {
      this.requestUsage.set(parentSessionId, remaining);
    } else {
      this.requestUsage.delete(parentSessionId);
    }

    sessionUsage.delete(sessionId);

    this.log.debug(
      "resetSessionUsage session=" + sessionId.slice(0, 12) +
      " parent=" + parentSessionId.slice(0, 12) +
      " in=" + session.inputTokens + " out=" + session.outputTokens +
      " cost=" + session.cost.toFixed(6),
    );

    this._debouncedPersist();

    let rolledBack = false;
    return () => {
      if (rolledBack || sessionUsage !== this.sessionUsage) return;
      rolledBack = true;
      const restoredSession = restoreUsage(this.getSessionUsage(sessionId), session);
      this.setTrackedUsage(sessionUsage, sessionId, restoredSession, MAX_TRACKED_SESSIONS, "session");
      if (hasUsage(deducted)) {
        const restoredRequest = restoreUsage(this.getRequestUsage(parentSessionId), deducted);
        this.setTrackedUsage(this.requestUsage, parentSessionId, restoredRequest, MAX_TRACKED_REQUESTS, "request");
      }
      this._debouncedPersist();
    };
  }

  /**
   * Reset all tracking data. Called on plugin teardown or full reset.
   */
  reset(): void {
    // A retry from the old ledger may still complete after a workspace switch.
    this.requestUsage = new Map();
    this.sessionUsage = new Map();
  }

  /** Insert/refresh a usage record and enforce a bounded LRU map size. */
  private setTrackedUsage(
    map: Map<string, UsageRecord>,
    key: string,
    value: UsageRecord,
    maxEntries: number,
    label: string,
  ): void {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size <= maxEntries) return;
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      this.log.warn(`Evicted oldest budget ${label} entry (cap ${maxEntries})`);
    }
  }

  /**
   * Dispose the tracker — flushes pending dirty state (best effort), clears
   * the debounce timer and resets in-memory state.
   * Called during DispatchManager.dispose().
   */
  dispose(): void {
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
      this._debounceTimer = null;
    }
    if (this._dirty) {
      const flushed = this._flushDirty();
      if (!flushed.ok) {
        this.log.warn("Budget state persist failed during dispose", flushed.error);
      }
    }
    this._dirty = false;
    this._flushFailures = 0;
    this.reset();
  }

  // ── Persistence ─────────────────────────────────────────────────────────

  /**
   * Path to the budget state file on disk.
   */
  private statePath(): string {
    return join(this.directory, ".rolebox", "state", `budget-${this.dirHash}.json`);
  }

  /**
   * Serialize current usage Maps to disk using atomic write pattern
   * (.tmp + renameSync) to prevent file corruption from partial writes.
   */
  persist(): void {
    const data = JSON.stringify({
      version: 1,
      requestUsage: [...this.requestUsage.entries()],
      sessionUsage: [...this.sessionUsage.entries()],
    });
    atomicWriteSync(this.statePath(), data);
  }

  /**
   * Restore usage Maps from disk. Called from the constructor and
   * {@link setDirectory}. If the file does not exist or is corrupt, starts
   * fresh with empty Maps.
   */
  restore(): void {
    let raw: string;
    try {
      raw = readFileSync(this.statePath(), "utf-8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      const record = parsed as Record<string, unknown>;
      if (record.version !== 1) return;
      this.requestUsage = this.parseUsageMap(record.requestUsage, "requestUsage");
      this.sessionUsage = this.parseUsageMap(record.sessionUsage, "sessionUsage");
      this.log.debug("restored budget from disk", {
        requestSessions: this.requestUsage.size,
        dispatchSessions: this.sessionUsage.size,
      });
    } catch {
      // Corrupt file — start fresh
      this.log.warn("Budget state file is corrupt; starting with empty usage");
    }
  }

  /** Parse and validate one persisted usage map, dropping malformed entries. */
  private parseUsageMap(raw: unknown, label: string): Map<string, UsageRecord> {
    const result = new Map<string, UsageRecord>();
    if (raw === undefined) return result;
    if (!Array.isArray(raw)) {
      this.log.warn(`Budget state ${label} is not an array; ignoring it`);
      return result;
    }
    let dropped = 0;
    for (const entry of raw) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || entry[0].length === 0) {
        dropped++;
        continue;
      }
      const usage = parseUsageRecord(entry[1]);
      if (!usage) {
        dropped++;
        continue;
      }
      result.set(entry[0], usage);
    }
    if (dropped > 0) {
      this.log.warn(`Dropped ${dropped} malformed budget ${label} entr${dropped === 1 ? "y" : "ies"}`);
    }
    const cap = label === "sessionUsage" ? MAX_TRACKED_SESSIONS : MAX_TRACKED_REQUESTS;
    while (result.size > cap) {
      const oldest = result.keys().next().value;
      if (oldest === undefined) break;
      result.delete(oldest);
    }
    return result;
  }

  /**
   * Debounced persist: sets dirty flag, restarts the 200ms timer.
   * The timer callback flushes to disk when no new calls arrive within the
   * debounce window. A failed write keeps the dirty flag and retries with
   * exponential backoff so a disk/permission error can neither terminate the
   * host from a timer callback nor silently drop usage.
   */
  private _debouncedPersist(): void {
    this._dirty = true;
    this._flushFailures = 0;
    this._armPersistTimer(PERSIST_DEBOUNCE_MS);
  }

  private _armPersistTimer(delayMs: number): void {
    if (this._debounceTimer !== null) {
      clearTimeout(this._debounceTimer);
    }
    this._debounceTimer = setTimeout(() => {
      this._debounceTimer = null;
      if (!this._dirty) return;
      const flushed = this._flushDirty();
      if (flushed.ok) return;
      const retryDelay = Math.min(
        PERSIST_DEBOUNCE_MS * 2 ** Math.min(this._flushFailures - 1, 10),
        PERSIST_MAX_RETRY_MS,
      );
      this.log.warn(
        `Budget state persist failed; retrying in ${retryDelay}ms (attempt ${this._flushFailures})`,
        flushed.error,
      );
      this._armPersistTimer(retryDelay);
    }, delayMs);
    unrefTimer(this._debounceTimer);
  }

  /** Write dirty state to disk; clears dirty only after a successful write. */
  private _flushDirty():
    | { ok: true }
    | { ok: false; error: unknown } {
    if (!this._dirty) return { ok: true };
    try {
      this.persist();
      this._dirty = false;
      this._flushFailures = 0;
      return { ok: true };
    } catch (error) {
      this._flushFailures += 1;
      return { ok: false, error };
    }
  }

  /**
   * Get a human-readable budget status summary for a parent session.
   */
  getStatus(parentSessionId: string): string {
    const usage = this.getRequestUsage(parentSessionId);
    const lines: string[] = [];

    lines.push("### Budget Status");
    lines.push("");
    lines.push("**Request-level (cumulative across all dispatched sessions):**");
    lines.push(`| Metric | Current | Limit | % Used |`);
    lines.push(`|--------|---------|-------|--------|`);
    lines.push(
      `| Input Tokens | ${usage.inputTokens} | ${formatBudgetLimit(this.config.maxInputTokensPerRequest)} | ` +
      `${formatBudgetPercent(usage.inputTokens, this.config.maxInputTokensPerRequest)} |`,
    );
    lines.push(
      `| Output Tokens | ${usage.outputTokens} | ${formatBudgetLimit(this.config.maxOutputTokensPerRequest)} | ` +
      `${formatBudgetPercent(usage.outputTokens, this.config.maxOutputTokensPerRequest)} |`,
    );
    lines.push(
      `| Cost (USD) | ${usage.cost.toFixed(6)} | ${formatBudgetLimit(this.config.maxCostPerRequest)} | ` +
      `${formatBudgetPercent(usage.cost, this.config.maxCostPerRequest)} |`,
    );
    lines.push("");

    // Show per-session budgets
    lines.push("**Per-session limits:**");
    lines.push(`| Session Metric | Limit |`);
    lines.push(`|----------------|-------|`);
    lines.push(`| Input Tokens | ${formatBudgetLimit(this.config.maxInputTokensPerSession)} |`);
    lines.push(`| Cost (USD) | ${formatBudgetLimit(this.config.maxCostPerSession)} |`);

    return lines.join("\n");
  }
}
