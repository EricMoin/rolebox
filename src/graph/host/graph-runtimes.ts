import { SqliteAcceptanceLedger } from "../ledger/sqlite-ledger.ts";
import { errorText } from "../../utils/error-text.ts";
import { OutcomeGraphRuntime } from "../outcome/runtime.ts";
import type { OutcomeGraphRuntimeOptions } from "../outcome/runtime-contract.ts";
import { describeStoredReading, readStoredDefinitionSnapshot } from "../persistence/declared-record.ts";
import type { GraphDefinitionFingerprint } from "../store/records.ts";

export interface RunningGraphRuntime {
  readonly runtime: OutcomeGraphRuntime;
  readonly ledger: SqliteAcceptanceLedger;
  readonly declarationDigest: string;
  readonly planRevision: string;
}

interface OpenRuntime extends RunningGraphRuntime {
  readonly graphId: string;
  readonly fingerprint: GraphDefinitionFingerprint;
  pins: number;
  lastUsed: number;
}

/** How many graph runtimes one host caches before evicting the least recent. */
export const HOST_GRAPH_RUNTIME_CACHE_LIMIT = 64;

export interface HostGraphRuntimeLimits {
  /** Cache capacity for idle runtimes; defaults to the exported limit. */
  readonly maxOpen?: number;
}

/**
 * Owns cached runtimes and their ledger handles, including opens still in flight.
 *
 * A cache entry is reference-counted by {@link get} / {@link release}: only an
 * unpinned entry is evicted, so a settlement that is still using an older
 * runtime never has its ledger closed underneath it. The durable definition is
 * verified when the runtime is opened (the row is immutable and the store
 * itself refuses an in-place replacement). Cached access still corroborates the
 * row, but through a cheap identity fingerprint (raw-body hash + identity
 * columns) instead of re-decoding and re-verifying the whole plan each time.
 */
export class HostGraphRuntimes {
  private readonly pending = new Map<string, Promise<OpenRuntime>>();
  private readonly opened = new Map<string, OpenRuntime>();
  private readonly byRuntime = new Map<object, OpenRuntime>();
  private readonly maxOpen: number;
  private sequence = 0;
  private closed = false;

  constructor(
    private readonly storeRoot: string,
    private readonly options: Omit<OutcomeGraphRuntimeOptions, "plan" | "ledger">,
    limits: HostGraphRuntimeLimits = {},
  ) {
    this.maxOpen = Math.max(1, limits.maxOpen ?? HOST_GRAPH_RUNTIME_CACHE_LIMIT);
  }

  async get(graphId: string): Promise<RunningGraphRuntime> {
    this.assertOpen();
    let entry = this.opened.get(graphId);
    if (entry === undefined) {
      let pending = this.pending.get(graphId);
      if (pending === undefined) {
        pending = this.open(graphId).then((opened) => {
          if (this.closed) {
            try {
              opened.ledger.close();
            } catch {
              // The host is already closed; the caller still gets "closed".
            }
            this.assertOpen();
          }
          this.opened.set(graphId, opened);
          this.byRuntime.set(opened, opened);
          this.byRuntime.set(opened.runtime, opened);
          return opened;
        });
        this.pending.set(graphId, pending);
      }
      try {
        entry = await pending;
      } finally {
        if (this.pending.get(graphId) === pending) this.pending.delete(graphId);
      }
      this.assertOpen();
    }
    this.assertDefinitionCurrent(graphId, entry);
    entry.pins += 1;
    entry.lastUsed = ++this.sequence;
    return entry;
  }

  /**
   * Release one lease taken by {@link get}; evict when the cache is over capacity.
   * Accepts either the returned entry or its `runtime` (the completion bridge
   * is handed the latter), and both resolve to the same cache entry.
   */
  release(runtimeOrEntry: object): void {
    const entry = this.byRuntime.get(runtimeOrEntry);
    if (entry === undefined) return;
    if (entry.pins > 0) entry.pins -= 1;
    this.evictOverflow();
  }

  /**
   * Close and forget every cached runtime, INCLUDING pinned ones: closing the
   * host makes it inert, so no lease may outlive it.
   *
   * Every ledger close is isolated: one failing handle must not leave the rest
   * open or hide which ones failed. All entries are forgotten either way, and
   * the collected failures are rethrown as one `AggregateError` for the host's
   * own close boundary to report. Idempotent.
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const failures: Error[] = [];
    for (const entry of this.opened.values()) {
      try {
        entry.ledger.close();
      } catch (error) {
        failures.push(
          new Error(
            "closing cached runtime for graph " +
              JSON.stringify(entry.graphId) +
              " failed (" +
              errorText(error) +
              ")",
            { cause: error },
          ),
        );
      }
    }
    this.opened.clear();
    this.byRuntime.clear();
    this.pending.clear();
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "outcome-host: one or more cached graph runtimes failed to close: " +
          failures.map((failure) => failure.message).join("; "),
      );
    }
  }

  /** How many runtimes the cache currently holds — a count, never a listing. */
  get size(): number {
    return this.opened.size;
  }

  /** How many cached runtimes still have an outstanding lease. Diagnostic count. */
  get pinnedCount(): number {
    let pinned = 0;
    for (const entry of this.opened.values()) if (entry.pins > 0) pinned += 1;
    return pinned;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("outcome-host: this host has been closed");
  }

  private evictOverflow(): void {
    while (this.opened.size > this.maxOpen) {
      let victim: OpenRuntime | undefined;
      for (const entry of this.opened.values()) {
        if (entry.pins > 0) continue;
        if (victim === undefined || entry.lastUsed < victim.lastUsed) victim = entry;
      }
      if (victim === undefined) return;
      this.opened.delete(victim.graphId);
      this.byRuntime.delete(victim);
      this.byRuntime.delete(victim.runtime);
      victim.ledger.close();
    }
  }

  private assertDefinitionCurrent(graphId: string, entry: OpenRuntime): void {
    const current = entry.ledger.readDefinitionFingerprint(graphId);
    if (
      current === undefined ||
      current.declarationDigest !== entry.declarationDigest ||
      current.planRevision !== entry.planRevision ||
      current.contentDigest !== entry.fingerprint.contentDigest
    ) {
      throw new Error(
        "outcome-host: the stored definition of graph " +
        JSON.stringify(graphId) +
        " is no longer readable in " +
        this.storeRoot +
        " (" +
        (current === undefined
          ? "definition row absent or unreadable"
          : "declaration and plan identity changed after this process opened it (declaration " +
            JSON.stringify(entry.declarationDigest) +
            " -> " +
            JSON.stringify(current.declarationDigest) +
            ", plan revision " +
            JSON.stringify(entry.planRevision) +
            " -> " +
            JSON.stringify(current.planRevision) +
            ")") +
        ") — the run path this process opened is STALE, and nothing is started, " +
        "resumed or settled from a plan the store no longer corroborates",
      );
    }
  }

  private async open(graphId: string): Promise<OpenRuntime> {
    const snapshot = readStoredDefinitionSnapshot(this.storeRoot, graphId);
    const reading = snapshot.reading;
    if (reading.kind !== "ok") {
      throw new Error(
        "outcome-host: graph " +
        JSON.stringify(graphId) +
        " has no readable stored definition in " +
        this.storeRoot +
        " (" +
        describeStoredReading(reading) +
        ") — a declared graph is dispatched only from its SAVED plan, and the " +
        "retired per-graph v2 container is never read as one",
      );
    }
    const plan = reading.declared.plan;
    const ledger = await SqliteAcceptanceLedger.create(this.storeRoot);
    try {
      this.assertOpen();
      const fingerprint = ledger.readDefinitionFingerprint(graphId);
      const opened = snapshot.fingerprint;
      if (
        fingerprint === undefined ||
        opened === undefined ||
        fingerprint.declarationDigest !== opened.declarationDigest ||
        fingerprint.planRevision !== opened.planRevision ||
        fingerprint.contentDigest !== opened.contentDigest
      ) {
        throw new Error(
          "outcome-host: the stored definition of graph " +
          JSON.stringify(graphId) +
          " is no longer readable in " +
          this.storeRoot +
          " (the definition row changed while its run path was opening) — the run path " +
          "this process opened is STALE, and nothing is started, resumed or settled " +
          "from a plan the store no longer corroborates",
        );
      }
      const runtime = new OutcomeGraphRuntime({ ...this.options, plan, ledger });
      return {
        graphId,
        runtime,
        ledger,
        declarationDigest: reading.declared.declarationDigest,
        planRevision: plan.planRevision,
        fingerprint,
        pins: 0,
        lastUsed: ++this.sequence,
      };
    } catch (error) {
      ledger.close();
      throw error;
    }
  }
}
