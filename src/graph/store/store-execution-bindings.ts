import type { DatabaseDriver } from "../../memory/db-driver.ts";
import { dispatchEffectIdOf } from "../domain/dispatch-effect.ts";
import { GraphStoreWriteError, wrapStoreWrite } from "./errors.ts";
import {
  assertConfirmableExecution,
  claimExecutionInTransaction,
  confirmExecutionInTransaction,
  recordExecutionRefusal,
} from "./execution-writes.ts";
import type {
  ExecutionBindingRecord,
  ExecutionClaim,
  ExecutionConfirmation,
  ExecutionIdentity,
  ExecutionNotCreated,
  StoreEffectKey,
} from "./records.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import { decodeExecutionRow } from "./store-rows.ts";
import type { StoreOperations } from "./store-types.ts";

/** Host execution bindings: claims, creation, confirmations and reads. */
export class ExecutionBindingStore {
  private readonly db: DatabaseDriver;
  private readonly filePath: string;
  private readonly ops: StoreOperations;

  constructor(db: DatabaseDriver, filePath: string, ops: StoreOperations) {
    this.db = db;
    this.filePath = filePath;
    this.ops = ops;
  }

  /**
   * Take the right to create this effect's execution, or be told it is held.
   *
   * ONE transaction, THREE outcomes: the effect is new (`claimed`), this
   * instance already holds it (`claimed`, idempotent), or another
   * claim/execution owns it (`held`). A `pending` claim whose lease expired is
   * taken over INSIDE the transaction with a conditional update, so two
   * instances racing for the same stale claim cannot both win. The primary key
   * `(graph_id, effect_id)` is the cross-instance uniqueness the create-once
   * rule needs.
   *
   * THE CLAIM GENERATION IS MINTED HERE. A fresh row starts at 1 and every
   * ownership transition raises it by one, so the generation identifies
   * the CLAIM rather than the owner: a process restarted under the same owner id
   * presents a generation the row has moved past, and every later conditional
   * write it attempts is refused. The claimed answer reports it; the store never
   * hands out a claim without one.
   *
   * A RELEASED CLAIM IS FREE IMMEDIATELY. A claim released after a PROVEN
   * not-created (`released_at` set) can be taken over by the next claimant
   * without waiting for the lease: by the proof that released it, no execution
   * exists and nobody is mid-handoff. A live claim is still taken over only once
   * its lease has lapsed.
   */
  claimExecution(
    effect: StoreEffectKey,
    ownerId: string,
    now: number,
    leaseMs: number,
  ): ExecutionClaim {
    this.ops.assertOpen("claimExecution");
    return wrapStoreWrite("claimExecution", () => this.ops.joinOrBegin(() => claimExecutionInTransaction(
      this.db,
      { changes: () => this.ops.changes(), readExecution: (target) => this.readExecution(target) },
      effect,
      ownerId,
      now,
      leaseMs,
    )));
  }

  /**
   * Record that the create request is ABOUT TO BE handed to the platform.
   *
   * Called BEFORE the delivery, never after: the row must say `creating` for
   * the whole window in which the platform may have received the request, so a
   * crash inside that window leaves `unknown` rather than a claim that looks
   * safely retryable.
   *
   * FENCED BY THE CLAIM. The row must be THIS `(owner_id, owner_generation)`'s
   * pending claim: a superseded claim cannot hand anything over, and the
   * conditional update is what decides. A claim that was released is re-armed
   * here too (`released_at` is cleared in the same statement), because handing a
   * request over is exactly what a released claim has not done yet.
   */
  markExecutionCreating(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): boolean {
    this.ops.assertOpen("markExecutionCreating");
    return wrapStoreWrite("markExecutionCreating", () => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.executions}
            SET state = 'creating', released_at = NULL, updated_at = ?
          WHERE graph_id = ? AND effect_id = ? AND owner_id = ? AND owner_generation = ? AND state = 'pending'`,
        now,
        effect.graphId,
        effect.effectId,
        ownerId,
        generation,
      );
      return this.ops.changes() === 1;
    });
  }

  /**
   * Record the host execution the platform CONFIRMED.
   *
   * The execution id is required and non-empty: `created` is the one state a
   * lookup reports as a fact, so it may only be written with the fact — the
   * store's own CHECK makes the alternative unrepresentable.
   *
   * FENCED, AND THE REFUSAL IS KEPT. The conditional update names the CLAIM
   * that is confirming — `(owner_id, owner_generation)` — and the row
   * must be that claim's `creating` row. A confirmation from an owner whose
   * claim was taken over, or from a process that never held one, writes NOTHING;
   * the attempt (kind, owner, generation, execution id, instant) is recorded on
   * the row with `refused_count` raised, so a stale write is diagnosable after
   * the fact instead of being dropped on the floor.
   *
   * The verdict distinguishes the idempotent re-report (`replayed`: the same
   * execution the row already records) from a DIVERGENT execution (`conflict`:
   * two executions for one stable effect id, reported and recorded rather than
   * overwritten).
   */
  confirmExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    execution: ExecutionIdentity,
    now: number,
  ): ExecutionConfirmation {
    this.ops.assertOpen("confirmExecution");
    assertConfirmableExecution(effect, execution);
    return wrapStoreWrite("confirmExecution", () => this.ops.joinOrBegin(() => confirmExecutionInTransaction(
      this.db,
      { changes: () => this.ops.changes(), readExecution: (target) => this.readExecution(target) },
      effect,
      ownerId,
      generation,
      execution,
      now,
    )));
  }

  /**
   * Record a delivery failure that proved NOTHING about whether an execution
   * exists, WITHOUT touching the claim.
   *
   * The row stays exactly as it was — `creating`, every lookup answering
   * `unknown` — and the failure is recorded as an `unproven-failure` refusal so
   * the reason a re-dispatch did not happen is durable rather than inferred. An
   * asynchronous rejection and a timeout take this path; only a proven
   * not-created releases the claim (see {@link releaseExecution}).
   */
  recordUnprovenFailure(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    now: number,
  ): void {
    this.ops.assertOpen("recordUnprovenFailure");
    wrapStoreWrite("recordUnprovenFailure", () => recordExecutionRefusal(
      this.db,
      effect,
      "unproven-failure",
      ownerId,
      generation,
      undefined,
      now,
    ));
  }

  /**
   * Drop this claim after a delivery that PROVED no execution was created.
   *
   * THE PROOF IS AN ARGUMENT, NOT A CONVENTION. There is no overload without it and this method refuses one at runtime, so a caller
   * cannot drop a create right on an unproven failure: an asynchronous rejection
   * or a timeout has to report itself with {@link recordUnprovenFailure}, which
   * keeps the claim.
   *
   * THE ROW IS KEPT, NOT DELETED. Its identity, its confirmed-execution history
   * and its refusal record stay readable, the claim becomes `pending` with
   * `released_at` set (every reader answers `absent`), and the generation moves
   * on. Keeping the row is what fences a LATE confirmation from the claim this
   * release ended: it presents the old generation, the store finds a newer one,
   * and the write is refused and recorded rather than binding a second
   * execution. A `created` row is never released — that execution exists.
   */
  releaseExecution(
    effect: StoreEffectKey,
    ownerId: string,
    generation: number,
    proof: ExecutionNotCreated,
    now: number,
  ): boolean {
    this.ops.assertOpen("releaseExecution");
    if (proof === undefined || proof.kind !== "not-created") {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: refusing to release the create right of effect " +
        JSON.stringify(effect.effectId) +
        " without a not-created proof — 'the create failed' and 'no execution exists' are " +
        "different facts, and only the second one licenses a later create",
      );
    }
    return wrapStoreWrite("releaseExecution", () => {
      this.db.run(
        `UPDATE ${GRAPH_STORE_TABLES.executions}
            SET state = 'pending', released_at = ?, owner_generation = owner_generation + 1, execution_id = NULL, task_id = NULL, updated_at = ?
          WHERE graph_id = ? AND effect_id = ? AND owner_id = ? AND owner_generation = ? AND state IN ('pending', 'creating')`,
        now,
        now,
        effect.graphId,
        effect.effectId,
        ownerId,
        generation,
      );
      return this.ops.changes() === 1;
    });
  }

  /** One effect's binding row, or `undefined`. */
  readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined {
    this.ops.assertOpen("readExecution");
    const row = this.db
      .query(
        `SELECT graph_id, effect_id, attempt_id, state, owner_id, owner_generation, execution_id, task_id, claimed_at, updated_at,
                released_at, refused_kind, refused_owner_id, refused_generation, refused_execution_id, refused_at, refused_count
         FROM ${GRAPH_STORE_TABLES.executions} WHERE graph_id = ? AND effect_id = ?`,
      )
      .get(effect.graphId, effect.effectId);
    if (row === undefined || row === null) return undefined;
    return decodeExecutionRow(row, this.filePath);
  }

  /** Eligible worker bindings in graph order, with pending dispatches before accepted attempts. */
  readWorkerExecutions(): readonly ExecutionBindingRecord[] {
    this.ops.assertOpen("readWorkerExecutions");
    const tables = GRAPH_STORE_TABLES;
    const rows = this.db.query(`
      WITH candidates AS (
        SELECT p.graph_id, p.effect_id, 0 AS source, p.created_at AS instant, p.effect_id AS ordering
        FROM ${tables.pendingEffects} p
        WHERE p.status IN ('pending', 'started') AND (
          p.run_id = (SELECT r.run_id FROM ${tables.runs} r WHERE r.graph_id = p.graph_id ORDER BY r.run_seq DESC LIMIT 1)
          OR NOT EXISTS (SELECT 1 FROM ${tables.runs} r WHERE r.graph_id = p.graph_id)
        )
        UNION ALL
        SELECT a.graph_id, ? || a.attempt_id, 1, a.accepted_at, a.attempt_id
        FROM ${tables.acceptedEvents} a
      )
      SELECT e.* FROM candidates c
      INNER JOIN ${tables.definitions} d ON d.graph_id = c.graph_id
      INNER JOIN ${tables.executions} e ON e.graph_id = c.graph_id AND e.effect_id = c.effect_id
      ORDER BY c.graph_id, c.source, c.instant, c.ordering
    `).all(dispatchEffectIdOf(""));
    const records = rows.map(row => decodeExecutionRow(row, this.filePath));
    records.sort((left, right) => left.graphId < right.graphId ? -1 : left.graphId > right.graphId ? 1 : 0);
    return Object.freeze(records);
  }
}
