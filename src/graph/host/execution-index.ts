import { randomUUID } from "node:crypto";

import { logEvent, withLogScope } from "../../log/index.ts";
import type {
  OutcomeDispatchEffectKey,
  OutcomeExecutionLookup,
} from "../outcome/dispatch-effects.ts";
import { GraphStore } from "../store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../store/schema.ts";
import type { OutcomeExecutionIdentity } from "../domain/identity.ts";
import { tupleKey } from "../domain/reading.ts";
import type {
  HostDispatchExecution,
  HostExecutionConfirmation,
  HostExecutionNotCreated,
  HostExecutionState,
} from "../store/records.ts";
export type {
  HostDispatchExecution,
  HostDispatchExecutionBase,
  HostExecutionConfirmation,
  HostExecutionNotCreated,
  HostExecutionRefusal,
  HostExecutionRefusalKind,
  HostExecutionState,
} from "../store/records.ts";

// ── Options and record shapes ───────────────────────────────────────────────

/** How long the registry outlives the process that wrote it. */
export type HostExecutionIndexDurability =
  /**
   * The durable host store under `root` (the default): the host can answer for
   * an earlier process's creations, so an unrecorded effect is a real
   * `absent`.
   */
  | "file"
  /**
   * This process only: `created` for what it created, `unknown` for the rest.
   */
  | "memory";

/**
 * What the HOST's platform named the execution it started.
 *
 * AN ALIAS OF ONE SHARED DECLARATION: the outcome contract's
 * `OutcomeExecutionIdentity` owns the shape, and the runtime contract's
 * `HostCompletionExecution` aliases it as well, so a field added there reaches
 * every host registry that names an execution. It is required for `created`: a
 * state that says "the execution exists" without naming it would be a claim the
 * host could not substantiate.
 */
export type HostExecutionIdentity = OutcomeExecutionIdentity;


/** Mint one not-created proof. */
export function hostExecutionNotCreated(reason: string): HostExecutionNotCreated {
  if (typeof reason !== "string" || reason.length === 0) {
    throw new Error(
      "host-execution-index: a not-created proof needs a non-empty reason — refusing to " +
      "release a create right for an unexplained claim",
    );
  }
  return Object.freeze({ kind: "not-created" as const, reason });
}

/**
 * The claim one caller OBSERVED, as a release or a report names it.
 *
 * Both the held answer of {@link HostExecutionIndex.claim} and a row read back
 * satisfy it structurally; it exists so a caller can only ever name a claim it
 * actually saw (the store's conditional update then decides whether that claim
 * is still current).
 */
export interface HostExecutionClaimRef {
  readonly ownerId: string;
  readonly generation: number;
}

/**
 * The answer to "may THIS instance create the execution?".
 *
 * `held` is the explicit refusal the create-once rule needs: the effect is
 * owned by another claim or already exists, and this instance must not hand it
 * to the platform again. The `generation` of the CURRENT claim is reported with
 * either answer, so a caller can name the claim it observed (a proven-absent
 * stale claim is released by exactly that `(ownerId, generation)`).
 */
export type HostExecutionClaim =
  | {
    readonly kind: "claimed";
    readonly ownerId: string;
    /** The generation this store minted for the claim. */
    readonly generation: number;
  }
  | {
    readonly kind: "held";
    readonly state: HostExecutionState;
    readonly ownerId: string;
    readonly generation: number;
    readonly execution?: HostExecutionIdentity;
  };

/** Inputs to {@link HostExecutionIndex.open}. */
export interface HostExecutionIndexOptions {
  /** The host-owned directory the store file lives in (created 0700 when absent). */
  readonly root: string;
  /** Defaults to `"file"` (see {@link HostExecutionIndexDurability}). */
  readonly durability?: HostExecutionIndexDurability;
  /**
   * This instance's identity inside the store. Defaults to a fresh random id,
   * so two instances in one process are two owners. The owner id alone is NOT
   * the fence — the store's `owner_generation` is — so two processes configured
   * with the same id still cannot apply each other's writes.
   */
  readonly ownerId?: string;
  /**
   * An ALREADY OPEN workspace store to share.
   *
   * Omitted (the default), this registry opens its own connection to
   * `root` — or a private in-memory store for `durability: "memory"` — and owns
   * it: closing the registry closes that connection. A host that assembles
   * several capabilities passes ONE store so all of them address one database
   * and one transaction boundary even in memory mode; the shared store is
   * BORROWED, so closing the registry never closes it — the creator that opened
   * it closes it.
   */
  readonly store?: GraphStore;
  /**
   * How long a `pending` claim stays its owner's before another instance may
   * take it over. A claim that never handed anything to the platform can be
   * abandoned safely, so the lease is what keeps a dead process from blocking a
   * recovery forever. Defaults to one minute.
   */
  readonly leaseMs?: number;
  /** The clock; defaults to `Date.now`. Injected so a lease is testable. */
  readonly now?: () => number;
}

/** The default claim lease. */
export const HOST_EXECUTION_CLAIM_LEASE_MS = 60_000;

/**
 * The generation a caller presents when it holds no claim at all.
 *
 * Zero is unreachable for a real row (`CHECK (owner_generation >= 1)`), so a
 * confirmation or release from a process that never claimed the effect is
 * refused by the store's own predicate instead of becoming an application-level
 * special case.
 */
const NO_CLAIM_GENERATION = 0;

/** Upper bound for this process's claim-token cache. */
const CLAIM_CACHE_LIMIT = 4096;

// ── The registry ────────────────────────────────────────────────────────────

/**
 * The host's record of the dispatch executions it has created, addressed by the
 * stable effect identity the runtime derives from the attempt
 * (`dispatch:<attemptId>`, scoped by graph).
 */
export class HostExecutionIndex {
  private readonly store: GraphStore;
  /** Whether this registry opened (and therefore closes) its store connection. */
  private readonly ownsStore: boolean;
  private readonly durability: HostExecutionIndexDurability;
  private readonly leaseMs: number;
  private readonly now: () => number;
  /**
   * The claims THIS process took, by effect key — the generation each write
   * must present. It is a token, never authority: the store's row decides
   * whether the token is still the current claim, and this map is empty after a
   * restart (a fresh process's confirmation is fenced, not applied).
   */
  private readonly claims = new Map<string, number>();
  /** This instance's owner id inside the store. */
  readonly ownerId: string;

  private constructor(
    store: GraphStore,
    ownsStore: boolean,
    durability: HostExecutionIndexDurability,
    options: HostExecutionIndexOptions,
  ) {
    this.store = store;
    this.ownsStore = ownsStore;
    this.durability = durability;
    this.leaseMs = options.leaseMs ?? HOST_EXECUTION_CLAIM_LEASE_MS;
    this.now = options.now ?? (() => Date.now());
    this.ownerId = options.ownerId ?? randomUUID();
  }

  /** Open one registry over `root`, reading the durable store when present. */
  static open(options: HostExecutionIndexOptions): HostExecutionIndex {
    const durability = options.durability ?? "file";
    const store =
      options.store ??
      (durability === "memory" ? GraphStore.openMemory() : GraphStore.openFile(options.root));
    return new HostExecutionIndex(store, options.store === undefined, durability, options);
  }

  /**
   * Take the right to create this effect's execution, or be told it is held.
   *
   * ONE transaction, THREE outcomes: the effect is new (`claimed`), this
   * instance already holds it (`claimed`, idempotent, same generation), or
   * another claim/execution owns it (`held`). The insert, the read and the
   * conditional takeover all run inside the STORE's transaction — which is the
   * caller's when one is open, so a service can claim in the same boundary that
   * commits the effect. A claim released after a PROVEN not-created is taken
   * over immediately, without waiting for its lease.
   */
  claim(effect: OutcomeDispatchEffectKey): HostExecutionClaim {
    const outcome = this.store.claimExecution(
      effect,
      this.ownerId,
      this.now(),
      this.leaseMs,
    );
    if (outcome.kind === "held") return heldClaim(outcome.row);
    const key = executionCacheKeyOf(effect);
    this.claims.delete(key);
    this.claims.set(key, outcome.generation);
    while (this.claims.size > CLAIM_CACHE_LIMIT) {
      const oldest = this.claims.keys().next().value;
      if (oldest === undefined) break;
      this.claims.delete(oldest);
    }
    return Object.freeze({
      kind: "claimed" as const,
      ownerId: outcome.ownerId,
      generation: outcome.generation,
    });
  }

  /**
   * Record that the create request is ABOUT TO BE handed to the platform.
   *
   * Called BEFORE the delivery, never after: the row must say `creating` for
   * the whole window in which the platform may have received the request, so a
   * crash inside that window leaves `unknown` rather than a claim that looks
   * safely retryable.
   *
   * FENCED BY THIS PROCESS'S OWN CLAIM. The generation is the one the store
   * minted for the claim THIS index took; a process that holds no claim (a
   * fresh instance, or one whose claim was taken over) cannot mark anything
   * creating, and neither can a caller naming another owner — the store's
   * conditional update is the decider. Returns `false` when the row did not
   * become this claim's `creating` row.
   */
  markCreating(effect: OutcomeDispatchEffectKey, ownerId: string): boolean {
    const key = executionCacheKeyOf(effect);
    const generation = this.claims.get(key);
    if (generation === undefined || ownerId !== this.ownerId) return false;
    const marked = this.store.markExecutionCreating(
      effect,
      ownerId,
      generation,
      this.now(),
    );
    // The claim this process held is not the row's current one any more
    // (another process took it over): the token is dropped so every later write
    // from here is refused rather than applied to somebody else's row.
    if (!marked) this.claims.delete(key);
    return marked;
  }

  /**
   * Drop this process's claim token for one effect once the attempt it belongs
   * to can never be confirmed again (settled, stopped or superseded).
   */
  forget(effect: OutcomeDispatchEffectKey): void {
    this.claims.delete(executionCacheKeyOf(effect));
  }

  /**
   * Record the host execution the platform CONFIRMED.
   *
   * The boolean view of {@link confirmExecution}: `true` exactly when the row
   * now reads `created` with this execution — a confirmation that was written
   * now, or the idempotent re-report of the one already recorded.
   */
  confirm(effect: OutcomeDispatchEffectKey, execution: HostExecutionIdentity): boolean {
    return isRecorded(this.confirmExecution(effect, execution));
  }

  /**
   * Record the host execution the platform CONFIRMED, and say what happened.
   *
   * THE ONE CONDITIONAL WRITE. It presents this process's claim (or the
   * no-claim generation) and the store decides: the row must be `creating`,
   * owned by this owner, at this generation. A confirmation from an expired
   * owner — or from a process that never claimed the effect — writes NOTHING,
   * is reported as `fenced`, and is recorded on the row for diagnosis. The
   * execution id is required and non-empty: `created` is the one state a lookup
   * reports as a fact, so the store refuses to write it without the fact.
   */
  confirmExecution(
    effect: OutcomeDispatchEffectKey,
    execution: HostExecutionIdentity,
  ): HostExecutionConfirmation {
    const generation = this.claims.get(executionCacheKeyOf(effect)) ?? NO_CLAIM_GENERATION;
    const verdict = this.store.confirmExecution(
      effect,
      this.ownerId,
      generation,
      execution,
      this.now(),
    );
    if (verdict.kind === "fenced" || verdict.kind === "conflict") {
      // The refusal IS the report now (the removed sentence was read only here):
      // ids and claim generations only, never a credential or host text.
      if (verdict.kind === "conflict") {
        withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
          logEvent("index.confirmation-refused", {
            kind: "conflict",
            recordedExecutionId: verdict.recorded.executionId,
            reportedExecutionId: verdict.reported.executionId,
          }),
        );
      } else {
        withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () =>
          logEvent("index.confirmation-refused", {
            kind: "fenced",
            attemptedOwnerId: this.ownerId,
            attemptedGeneration: verdict.attemptedGeneration,
            ownerId: verdict.ownerId,
            generation: verdict.generation,
            state: verdict.state,
          }),
        );
      }
    }
    return verdict;
  }

  /**
   * Report a delivery failure for this claim.
   *
   * WITH a proof the claim is RELEASED — the effect is `pending` and `absent`
   * again, and a later recovery may create it exactly once. WITHOUT a proof
   * nothing is released: the row keeps `creating` (every lookup answers
   * `unknown`), the failure is recorded on the row as `unproven-failure`, and
   * this returns `false`. An asynchronous rejection or a timeout is the
   * proof-less case, and it must not license a second create.
   *
   * The two-argument form is what the host's asynchronous failure report calls;
   * it is deliberately the SAFE form.
   */
  release(
    effect: OutcomeDispatchEffectKey,
    ownerId: string,
    proof?: HostExecutionNotCreated,
  ): boolean {
    const key = executionCacheKeyOf(effect);
    const generation = this.claims.get(key) ?? NO_CLAIM_GENERATION;
    if (proof === undefined) {
      this.store.recordUnprovenFailure(effect, ownerId, generation, this.now());
      withLogScope({ graphId: effect.graphId, effectId: effect.effectId }, () => logEvent("index.release-unproven"));
      return false;
    }
    const released = this.store.releaseExecution(
      effect,
      ownerId,
      generation,
      proof,
      this.now(),
    );
    if (released) this.claims.delete(key);
    return released;
  }

  /**
   * Release a claim this process does NOT hold, after the platform PROVED it is
   * stranded: the platform's execution query answered `absent` for this stable
   * effect id, so no execution exists for the claim and re-creating is safe.
   *
   * The write names the claim the caller OBSERVED (`held.ownerId`,
   * `held.generation`) and the store applies it only while that is still the
   * row's claim — a claim taken over in between loses the conditional update
   * and the caller refuses instead of releasing somebody else's live claim.
   */
  releaseStale(
    effect: OutcomeDispatchEffectKey,
    held: HostExecutionClaimRef,
    proof: HostExecutionNotCreated,
  ): boolean {
    const released = this.store.releaseExecution(
      effect,
      held.ownerId,
      held.generation,
      proof,
      this.now(),
    );
    if (released) this.claims.delete(executionCacheKeyOf(effect));
    return released;
  }

  /**
   * Whether an execution for this effect exists, as the host can tell.
   *
   * A durable store answers for every create this host ever performed, so an
   * effect with no row is `absent`. A memory-only store cannot see an earlier
   * process's rows, so it answers `unknown` for everything it does not hold —
   * never `absent` for what it cannot see. A released row answers `absent` to
   * everyone: by the proof that released it, nothing was created.
   */
  lookup(effect: OutcomeDispatchEffectKey): OutcomeExecutionLookup {
    const row = this.read(effect);
    if (row === undefined) {
      if (this.durability === "file") {
        return Object.freeze({ kind: "absent" as const });
      }
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "this host keeps its execution registry in memory only, so it cannot say whether " +
          "graph " +
          JSON.stringify(effect.graphId) +
          " already had an execution for effect " +
          JSON.stringify(effect.effectId) +
          " created by an earlier process",
      });
    }
    if (row.state === "created") {
      // The row NAMES the execution it records: the store's CHECK makes
      // "created without an execution id" unrepresentable and its reader
      // refuses such a row, so there is no nameless `created` to reconcile.
      return Object.freeze({ kind: "created" as const });
    }
    if (row.state === "creating") {
      return Object.freeze({
        kind: "unknown" as const,
        reason:
          "the host handed effect " +
          JSON.stringify(effect.effectId) +
          " to the platform and has no confirmation naming the execution it created, so " +
          "whether it exists is UNKNOWN — a blind retry could run the attempt twice",
      });
    }
    // pending: released under a proof, or a claim that never handed anything to
    // the platform. Neither can have an execution, so the answer is `absent` —
    // for the releaser, for another owner, and for a reader of a dead claim's
    // expired lease alike.
    if (
      row.releasedAt !== undefined ||
      row.ownerId === this.ownerId ||
      row.claimedAt + this.leaseMs <= this.now()
    ) {
      return Object.freeze({ kind: "absent" as const });
    }
    return Object.freeze({
      kind: "unknown" as const,
      reason:
        "another host process (owner " +
        JSON.stringify(row.ownerId) +
        ", claim " +
        String(row.generation) +
        ") holds the create right for effect " +
        JSON.stringify(effect.effectId) +
        " and has not yet handed it to the platform",
    });
  }

  /** One effect's row, or `undefined`. */
  read(effect: OutcomeDispatchEffectKey): HostDispatchExecution | undefined {
    return this.store.readExecution(effect);
  }

  /** Whether this effect has a row at all (any state). */
  has(effect: OutcomeDispatchEffectKey): boolean {
    return this.read(effect) !== undefined;
  }

  /** How many effects this host has rows for. A count, never a listing. */
  get size(): number {
    return this.store.countExecutions();
  }

  /** How many in-process claim tokens this index still holds. Diagnostic count. */
  get claimCount(): number {
    return this.claims.size;
  }

  /**
   * Drop this process's claim tokens and close the underlying store connection
   * when this registry owns it. Idempotent. A borrowed store (passed as
   * `store`) stays open for its owner and the other capabilities sharing it.
   */
  close(): void {
    this.claims.clear();
    if (this.ownsStore) this.store.close();
  }
}

// ── Internals ───────────────────────────────────────────────────────────────

/**
 * The table this registry writes, as the STORE names it.
 *
 * Exported because a reader of the host layer may want the durable name; the
 * registry itself addresses it through the store's table map, so the name has
 * one definition.
 */
export const HOST_EXECUTION_TABLE = GRAPH_STORE_TABLES.executions;

/**
 * The in-process cache key of one dispatch effect: graph and effect, NEVER the
 * node (a loop round reuses a node id).
 *
 * ONE CACHE-KEY SPELLING: every map that addresses an effect shares this
 * helper, so a change to the separator or the field order in one builder cannot
 * silently miss the other map and be misdiagnosed as an ownership race. The
 * encoding is the shared JSON array tuple key, which is injective for arbitrary
 * string parts — a NUL or separator inside an id cannot collide two keys.
 */
export function executionCacheKeyOf(effect: OutcomeDispatchEffectKey): string {
  return tupleKey([effect.graphId, effect.effectId]);
}

/**
 * The in-process cache key of one attempt: graph and attempt, encoded with the
 * same injective tuple key as the effect cache.
 *
 * ONE CACHE-KEY SPELLING for the completion bridge's binding map; the vault's
 * three-part credential identity has its own derivation
 * (`credentialCacheKeyOf`).
 */
export function attemptCacheKeyOf(identity: {
  readonly graphId: string;
  readonly attemptId: string;
}): string {
  return tupleKey([identity.graphId, identity.attemptId]);
}

/** Whether a confirmation's verdict means the row now reads `created`. */
function isRecorded(verdict: HostExecutionConfirmation): boolean {
  return verdict.kind === "confirmed" || verdict.kind === "replayed";
}

/** The explicit refusal the create-once rule needs, as this layer words it. */
function heldClaim(row: HostDispatchExecution): HostExecutionClaim {
  return Object.freeze({
    kind: "held" as const,
    state: row.state,
    ownerId: row.ownerId,
    generation: row.generation,
    ...(row.execution === undefined ? {} : { execution: row.execution }),
  });
}
