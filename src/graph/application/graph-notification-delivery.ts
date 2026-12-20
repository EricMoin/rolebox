/**
 * Durable graph notification DELIVERY engine: capture notification effects in
 * the state transaction, claim leases, send through the transport, renew
 * leases and settle the durable outbox rows.
 */
import { createHash, randomUUID } from "node:crypto";
import { createSubLogger } from "../../logger.ts";
import { logEvent, withLogScope } from "../../log/index.ts";
import { errorText } from "../../utils/error-text.ts";
import { readGraphView, type GraphView } from "../query/graph-query.ts";
import { GraphStore, type PendingNotificationEffect } from "../store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../store/schema.ts";
import type {
  GraphNotification,
  GraphNotificationOptions,
} from "./graph-notification-types.ts";
import { graphRunNotices } from "./graph-run-notices.ts";
import { readDelivery, type Delivery } from "./graph-notification-envelope.ts";

const EFFECT_KIND = "graph-notification";
const EFFECTS = GRAPH_STORE_TABLES.pendingEffects;
const LEASE_MS = 60_000;
const log = createSubLogger("graph:notifications");

function notificationId(graphId: string, runId: string, key: string): string {
  return `notify:${createHash("sha256").update(JSON.stringify([graphId, runId, key])).digest("hex")}`;
}

/** Durable notification effects share the state transaction, but never drive graph execution. */
export class GraphNotifications {
  private readonly store: GraphStore;
  private readonly owner = randomUUID();
  private readonly unreadableGraphs = new Set<string>();
  private readonly now: () => number;
  private readonly retryMs: number;
  private unsubscribe: () => void = () => {};
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly renewTimers = new Set<ReturnType<typeof setInterval>>();
  private active: Promise<void> | undefined;
  private queued = false;
  private captured = false;
  private capturedExternalVersion: number | undefined;
  private closed = false;

  constructor(root: string, private readonly options: GraphNotificationOptions) {
    this.store = GraphStore.openFile(root);
    this.now = options.clock ?? Date.now;
    this.retryMs = options.retryMs ?? 5_000;
    try {
      this.unsubscribe = this.store.observeTransactions({
        beforeCommit: graphIds => { this.captured = this.capture(graphIds); },
        afterCommit: () => { if (this.captured) this.schedule(); },
      });
      if (this.store.all(`SELECT 1 FROM ${GRAPH_STORE_TABLES.origins} LIMIT 1`).length === 0) {
        this.capturedExternalVersion = this.store.externalDataVersion();
      }
      this.timer = setInterval(() => this.schedule(), this.retryMs);
      this.timer.unref();
      this.schedule();
    } catch (error) {
      // A failed constructor must not leak the store borrow, observer or timer.
      if (this.timer !== undefined) clearInterval(this.timer);
      this.unsubscribe();
      this.store.close();
      throw error;
    }
  }

  private write<T>(work: () => T): T {
    // BEGIN IMMEDIATE takes the write lock before the callback's first read.
    // A deferred transaction that reads and then writes must promote its
    // shared lock, which SQLite rejects immediately without waiting on
    // busy_timeout while another process holds the write lock.
    return this.store.transaction(work, "immediate");
  }

  private isOwnedSession(sessionId: string): boolean {
    if (this.options.isOwnedSession !== undefined) {
      try {
        return this.options.isOwnedSession(sessionId);
      } catch {
        return false;
      }
    }
    const owned = this.options.ownedSessionIds ?? this.options.sessionIds;
    if (owned === undefined) return true;
    try {
      const set = typeof owned === "function" ? owned() : owned;
      return set.has(sessionId);
    } catch {
      return false;
    }
  }

  private hasOwnershipFilter(): boolean {
    return this.options.isOwnedSession !== undefined ||
      this.options.ownedSessionIds !== undefined ||
      this.options.sessionIds !== undefined;
  }

  /** Whether an effect's graph belongs to this host's configured session scope. */
  private isOwnedGraph(graphId: string): boolean {
    if (!this.hasOwnershipFilter()) return true;
    const origin = this.store.readInvocationOrigin(graphId);
    return origin !== undefined && this.isOwnedSession(origin.sessionId);
  }

  private capture(graphIds: readonly string[], listedOrigins = false): boolean {
    let captured = false;
    for (const graphId of graphIds) {
      // OWNERSHIP IS DECIDED BEFORE READING THE DEFINITION OR THE RUN VIEW:
      // a foreign graph is not this host's to inspect, capture or wake for.
      const origin = this.store.readInvocationOrigin(graphId);
      if (origin === undefined) {
        if (this.hasOwnershipFilter() || !listedOrigins) continue;
      } else if (!this.isOwnedSession(origin.sessionId)) {
        continue;
      }
      if (this.store.readDefinition(graphId) === undefined) continue;
      if (origin === undefined) {
        // BOTH READS RUN ON ONE SYNCHRONOUS CONNECTION, so a listed graph id with
        // no origin row means the store answered inconsistently. `{ ...origin }`
        // would spread `undefined` — legal JavaScript — and persist a durable
        // notification whose required `sessionId` is absent, with no throw and no
        // diagnostic; the capture skips the graph and reports it instead. The
        // once-per-unreadable-stretch memory is shared with the view failure
        // below, so an inconsistent graph is named when it appears, not on every
        // pass.
        if (!this.unreadableGraphs.has(graphId)) {
          withLogScope({ graphId }, () =>
            logEvent("notifications.source-unreadable", {
              error: "the store lists this graph's invocation origin but answered no origin record",
            }));
          this.unreadableGraphs.add(graphId);
        }
        continue;
      }
      let graph: GraphView;
      try {
        graph = readGraphView(this.store, graphId);
        this.unreadableGraphs.delete(graphId);
      } catch (error) {
        if (!this.unreadableGraphs.has(graphId)) {
          withLogScope({ graphId }, () =>
            logEvent("notifications.source-unreadable", { error: errorText(error) }));
          this.unreadableGraphs.add(graphId);
        }
        continue;
      }
      for (const run of graph.runs) {
        // The phase is the run view's OWN decode of the persisted body — the
        // versioned reader already ran inside `readGraphView` — so this loop
        // never re-reads the row and asserts `GraphStateRecord.body` (F-03).
        for (const { key, ...notice } of graphRunNotices(
          run,
          run.recordedPhase,
          executionId => this.store.readExecutionObservation(executionId),
        )) {
          const id = notificationId(graphId, run.runId, key);
          const notification: GraphNotification = { id, graphId, runId: run.runId, ...origin, ...notice };
          const delivery: Delivery = { notification, attempts: 0, retryAt: 0 };
          this.store.run(`INSERT INTO ${EFFECTS}
            (graph_id, run_id, effect_id, attempt_id, kind, payload, created_at, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(graph_id, effect_id) DO NOTHING`,
          graphId, run.runId, id, notice.attemptId ?? id, EFFECT_KIND, JSON.stringify(delivery), this.now());
          captured = this.store.changes() > 0 || captured;
        }
      }
    }
    return captured;
  }

  private async captureExternalChanges(): Promise<void> {
    if (this.closed) return;
    const version = this.store.externalDataVersion();
    if (version === this.capturedExternalVersion) return;
    for (const graphId of this.store.invocationOriginGraphIds()) {
      if (this.closed) return;
      // Skip foreign graph ids before opening a write transaction for capture.
      if (!this.isOwnedGraph(graphId)) continue;
      this.write(() => this.capture([graphId], true));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (this.closed) return;
    if (this.store.externalDataVersion() === version) this.capturedExternalVersion = version;
  }

  private startDrain(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.active !== undefined) return this.active;
    this.active = this.drain().finally(() => {
      this.active = undefined;
      if (this.closed) this.store.close();
    });
    return this.active;
  }

  private schedule(): void {
    if (this.closed) return;
    this.queued = true;
    queueMicrotask(() => {
      if (!this.closed) void this.startDrain().catch(error => log.warn("Graph notification delivery deferred", { error: errorText(error) }));
    });
  }

  /** Also used by lifecycle owners to await delivery without waiting for the retry timer. */
  flush(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.active !== undefined) {
      this.queued = true;
      return this.active;
    }
    return this.startDrain();
  }

  private async drain(): Promise<void> {
    do {
      this.queued = false;
      // A low-level `run` write bypasses the transaction wrapper, so its trigger
      // entry waits in the connection's TEMP dirty-graph journal. This empty
      // transaction is the commit boundary that fires beforeCommit for those
      // entries and clears them (see GraphStore.inTransaction).
      this.write(() => {});
      await this.captureExternalChanges();
      // close() may have closed the store while we yielded; never read or write
      // through it after that (TC-P2-4).
      if (this.closed) return;
      for (const effect of this.store.readPendingNotificationEffects(EFFECT_KIND)) {
        if (this.closed) return;
        // OWNERSHIP IS CHECKED FROM THE EFFECT'S GRAPH ORIGIN BEFORE READING,
        // DECODING OR REFUSING ITS PAYLOAD: a foreign malformed row must stay
        // untouched and pending, not be completed by this host.
        if (!this.isOwnedGraph(effect.graphId)) continue;
        const previous = effect.payload;
        if (previous === undefined) {
          this.refuseEffect(effect, "the payload column is not the TEXT this format writes");
          continue;
        }
        const delivery = readDelivery(previous);
        if (delivery === undefined) {
          this.refuseEffect(effect, "the payload is not the delivery envelope this build writes");
          continue;
        }
        if (!this.isOwnedSession(delivery.notification.sessionId)) continue;
        if (delivery.retryAt > this.now() || (delivery.leaseUntil ?? 0) > this.now()) continue;
        const claimed: Delivery = { ...delivery, owner: this.owner, leaseUntil: this.now() + LEASE_MS };
        let payload = JSON.stringify(claimed);
        const changed = this.write(() => {
          this.store.run(`UPDATE ${EFFECTS} SET status = 'started', payload = ?
            WHERE graph_id = ? AND effect_id = ? AND payload = ? AND status IN ('pending', 'started')`,
          payload, effect.graphId, effect.effectId, previous);
          return this.store.changes();
        });
        if (changed === 0) continue;
        const renew = setInterval(() => {
          if (this.closed) return;
          const next = JSON.stringify({ ...claimed, leaseUntil: this.now() + LEASE_MS });
          try {
            this.write(() => this.store.run(`UPDATE ${EFFECTS} SET payload = ?
              WHERE graph_id = ? AND effect_id = ? AND payload = ? AND status = 'started'`,
            next, effect.graphId, effect.effectId, payload));
            payload = next;
          } catch (error) {
            withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
              logEvent("notifications.lease-renewal-failed", { error: errorText(error) }));
          }
        }, LEASE_MS / 3);
        renew.unref();
        this.renewTimers.add(renew);
        let delivered = false;
        try {
          delivered = this.obsolete(delivery.notification) || await this.options.send(delivery.notification);
        } catch (error) {
          withLogScope({ graphId: delivery.notification.graphId, runId: delivery.notification.runId }, () =>
            logEvent("notifications.delivery-failed", { error: errorText(error) }));
        }
        finally {
          clearInterval(renew);
          this.renewTimers.delete(renew);
        }
        // THE OWNER CLOSED WHILE THE TRANSPORT WAS IN FLIGHT: do not write the
        // delivery result back through a store this instance no longer owns,
        // and never after its handle was released.
        if (this.closed) return;
        const attempts = delivery.attempts + 1;
        const next: Delivery = { notification: delivery.notification, attempts,
          retryAt: delivered ? 0 : this.now() + Math.min(this.retryMs * 2 ** Math.min(attempts - 1, 6), 300_000) };
        this.write(() => this.store.run(`UPDATE ${EFFECTS} SET status = ?, payload = ?
          WHERE graph_id = ? AND effect_id = ? AND payload = ? AND status = 'started'`,
        delivered ? "done" : "pending", JSON.stringify(next), effect.graphId, effect.effectId, payload));
      }
    } while (this.queued && !this.closed);
  }

  /**
   * COMPLETE one effect whose durable payload this build cannot read, REPORTING it.
   *
   * The payload is the ONLY durable record of a delivery's attempts and lease,
   * so a refused row can never be retried honestly: a retry would invent an
   * attempt count and a backoff from a shape nobody checked (that is the
   * `NaN` this replaced). Completing it keeps the drain TOTAL — a row left
   * `pending` would be re-read, and re-refused, on every pass forever — and the
   * report names it, so the loss is visible instead of silent. The row is
   * addressed by its own `rowid`, because the payload it is refused FOR is
   * exactly what cannot be used as a key. The event code is the existing
   * unreadable-source diagnostic: no code for a refused payload is registered,
   * and the registry is outside this node's ownership.
   */
  private refuseEffect(effect: PendingNotificationEffect, reason: string): void {
    const changed = this.write(() => {
      this.store.run(`UPDATE ${EFFECTS} SET status = 'done'
        WHERE rowid = ? AND status IN ('pending', 'started')`, effect.rowId);
      return this.store.changes();
    });
    withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
      logEvent("notifications.source-unreadable", {
        error: `the durable ${EFFECT_KIND} payload could not be read — ${reason}` +
          (changed === 0 ? "; the effect was already settled by another owner" : "; the effect was completed instead of delivered"),
      }));
  }

  private obsolete(notification: GraphNotification): boolean {
    if (notification.kind !== "attention") return false;
    const graph = readGraphView(this.store, notification.graphId);
    const run = graph.current;
    if (run?.runId !== notification.runId || run.phase === "complete" || run.phase === "stopped") return true;
    return !graphRunNotices(
      run,
      run.recordedPhase,
      executionId => this.store.readExecutionObservation(executionId),
    ).some(notice => notificationId(notification.graphId, run.runId, notice.key) === notification.id);
  }

  /**
   * Stop observing, cancel every timer and release the store borrow
   * SYNCHRONOUSLY, even when a drain is awaiting the transport (TC-P2-4).
   *
   * An in-flight drain resumes after `send` settles or rejects, sees `closed`
   * at its next checkpoint and returns without touching the store or writing a
   * delivery result back; the lease-renewal interval is cleared here as well,
   * so a hanging `send` cannot keep the store handle or a timer alive.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    if (this.timer !== undefined) clearInterval(this.timer);
    for (const renew of this.renewTimers) clearInterval(renew);
    this.renewTimers.clear();
    this.store.close();
  }

  /** Re-scan the store (e.g. after an ownership scope refresh on session_start). */
  refresh(): void {
    if (this.closed) return;
    this.capturedExternalVersion = undefined;
    this.schedule();
  }
}
