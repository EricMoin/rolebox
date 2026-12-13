import type { DatabaseDriver } from "../../memory/db-driver.ts";
import type {
  ExecutionBindingRecord,
  ExecutionClaim,
  ExecutionConfirmation,
  ExecutionIdentity,
  ExecutionRefusalKind,
  StoreEffectKey,
} from "./records.ts";
import { GraphStoreWriteError, readChangedRowCount } from "./errors.ts";
import { GRAPH_STORE_TABLES } from "./schema.ts";
import { fencedReason, heldClaim, identityOf } from "./store-rows.ts";

export interface ExecutionWriteTransaction {
  changes(): number;
  readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined;
}

export function claimExecutionInTransaction(
  db: DatabaseDriver,
  io: ExecutionWriteTransaction,
  effect: StoreEffectKey,
  ownerId: string,
  now: number,
  leaseMs: number,
): ExecutionClaim {
  // The insert is FIRST and IGNORES a conflict, so the transaction takes
  // the write lock before it reads: a racing instance's insert either wins
  // (this one reads the winner's row and is told "held") or waits on the
  // lock. Inserting after a read would let a deferred transaction see a
  // stale snapshot and fail on promotion instead of answering.
  db.run(
    `INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.executions} (graph_id, effect_id, attempt_id, state, owner_id, owner_generation, execution_id, task_id, claimed_at, updated_at, released_at)
         VALUES (?, ?, ?, 'pending', ?, 1, NULL, NULL, ?, ?, NULL)`,
    effect.graphId,
    effect.effectId,
    effect.attemptId,
    ownerId,
    now,
    now,
  );
  const row = io.readExecution(effect);
  if (row === undefined) {
    throw new GraphStoreWriteError(
      "write-rejected",
      "graph-store: the execution binding for effect " +
      JSON.stringify(effect.effectId) +
      " could not be written or read back — refusing to report a claim this store does not hold",
    );
  }
  if (row.state !== "pending") return heldClaim(row);
  if (row.ownerId === ownerId) {
    return Object.freeze({
      kind: "claimed" as const,
      ownerId,
      generation: row.generation,
    });
  }
  if (row.releasedAt === undefined && row.claimedAt + leaseMs > now) return heldClaim(row);
  // ONE conditional takeover, naming the claim it observed: a racing
  // instance wins or loses this statement, and the generation moves with it.
  db.run(
    `UPDATE ${GRAPH_STORE_TABLES.executions}
            SET owner_id = ?, owner_generation = owner_generation + 1, claimed_at = ?, updated_at = ?, released_at = NULL
          WHERE graph_id = ? AND effect_id = ? AND state = 'pending' AND owner_id = ? AND owner_generation = ? AND released_at IS ` +
    (row.releasedAt === undefined ? "NULL" : "NOT NULL"),
    ownerId,
    now,
    now,
    effect.graphId,
    effect.effectId,
    row.ownerId,
    row.generation,
  );
  if (io.changes() === 1) {
    const claimed = io.readExecution(effect);
    if (claimed === undefined) {
      throw new GraphStoreWriteError(
        "write-rejected",
        "graph-store: the execution binding for effect " +
        JSON.stringify(effect.effectId) +
        " reported one claimed row but could not be read back — refusing to report a claim this store does not hold",
      );
    }
    if (
      claimed.state !== "pending" ||
      claimed.ownerId !== ownerId ||
      claimed.generation !== row.generation + 1
    ) {
      throw new GraphStoreWriteError(
        "invalid-record",
        "graph-store: the execution binding for effect " +
        JSON.stringify(effect.effectId) +
        " was claimed but reads back as owner " +
        JSON.stringify(claimed.ownerId) +
        " generation " +
        String(claimed.generation) +
        " state " +
        JSON.stringify(claimed.state) +
        " — refusing to report a claim this store does not hold",
      );
    }
    return Object.freeze({
      kind: "claimed" as const,
      ownerId,
      generation: claimed.generation,
    });
  }
  const after = io.readExecution(effect);
  if (after === undefined) {
    throw new GraphStoreWriteError(
      "write-rejected",
      "graph-store: the execution binding for effect " +
      JSON.stringify(effect.effectId) +
      " disappeared when its conditional takeover applied to no row — refusing to report a claim this store does not hold",
    );
  }
  return heldClaim(after);
}

export function assertConfirmableExecution(
  effect: StoreEffectKey,
  execution: ExecutionIdentity,
): void {
  if (typeof execution.executionId !== "string" || execution.executionId.length === 0) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: refusing to record effect " +
      JSON.stringify(effect.effectId) +
      " as created without a non-empty host execution id — 'created' is the host's " +
      "confirmed fact, and a state that claims one without naming the execution " +
      "cannot be reconciled against the platform",
    );
  }
}

export function confirmExecutionInTransaction(
  db: DatabaseDriver,
  io: ExecutionWriteTransaction,
  effect: StoreEffectKey,
  ownerId: string,
  generation: number,
  execution: ExecutionIdentity,
  now: number,
): ExecutionConfirmation {
  // THE CONDITIONAL WRITE GOES FIRST, AND THAT ORDER IS THE POINT.
  // A transaction that READS first and writes afterwards has to PROMOTE its
  // shared lock to a reserved one, and while a racing process holds the
  // store's write lock SQLite refuses that promotion IMMEDIATELY — the busy
  // handler never runs — so this statement raised `database is locked` from a
  // real second process instead of waiting its turn. It is the only
  // read-then-write statement on the dispatch path, and the one a claim race
  // exercises hardest. Writing first takes the reserved lock the way
  // `claimExecution`'s leading `INSERT OR IGNORE` does, so a contended
  // confirmation waits on `busy_timeout` and then decides on the row. The
  // WHERE clause is the whole fence: a replayed, conflicting or stale
  // confirmation changes nothing, so the read below still classifies the
  // row the caller was refused by.
  db.run(
    `UPDATE ${GRAPH_STORE_TABLES.executions} SET state = 'created', execution_id = ?, task_id = ?, updated_at = ?
         WHERE graph_id = ? AND effect_id = ? AND owner_id = ? AND owner_generation = ? AND state = 'creating'`,
    execution.executionId,
    execution.taskId ?? null,
    now,
    effect.graphId,
    effect.effectId,
    ownerId,
    generation,
  );
  if (io.changes() === 1) {
    return Object.freeze({ kind: "confirmed" as const, execution: identityOf(execution) });
  }
  // The write applied to NO row, so this call left the row untouched and the
  // read below only classifies WHY it was refused.
  const row = io.readExecution(effect);
  if (row === undefined) return Object.freeze({ kind: "absent" as const });
  const current = row.ownerId === ownerId && row.generation === generation;
  if (current && row.state === "created") {
    if (row.execution.executionId === execution.executionId) {
      return Object.freeze({ kind: "replayed" as const, execution: row.execution });
    }
    recordExecutionRefusal(
      db,
      effect,
      "conflicting-execution",
      ownerId,
      generation,
      execution.executionId,
      now,
      () => io.changes(),
    );
    return Object.freeze({
      kind: "conflict" as const,
      recorded: row.execution,
      reported: identityOf(execution),
    });
  }
  if (!current || row.state !== "creating") {
    recordExecutionRefusal(
      db,
      effect,
      "stale-confirmation",
      ownerId,
      generation,
      execution.executionId,
      now,
      () => io.changes(),
    );
    return Object.freeze({
      kind: "fenced" as const,
      reason: fencedReason(row, ownerId, generation),
      state: row.state,
      ownerId: row.ownerId,
      generation: row.generation,
      attemptedOwnerId: ownerId,
      attemptedGeneration: generation,
    });
  }
  // Unreachable on this transaction's own connection: the write above names
  // exactly this claim and this state, and a failed write still took the
  // reserved lock, so no other process can move the row in between. Kept
  // total — a conditional write that applied to no row is a refusal, never a
  // reported success.
  return Object.freeze({
    kind: "fenced" as const,
    reason:
      "the conditional confirmation applied to no row — the claim stopped being the row's current one",
    state: row.state,
    ownerId: row.ownerId,
    generation: row.generation,
    attemptedOwnerId: ownerId,
    attemptedGeneration: generation,
  });
}

/** Read SQLite's changed-row count strictly, or refuse an unreadable counter. */
function changedRowCount(db: DatabaseDriver): number {
  return readChangedRowCount(
    db.query("SELECT changes() AS changed").get(),
    "the execution refusal write",
  );
}

export function recordExecutionRefusal(
  db: DatabaseDriver,
  effect: StoreEffectKey,
  kind: ExecutionRefusalKind,
  ownerId: string,
  generation: number,
  executionId: string | undefined,
  now: number,
  changed: () => number = () => changedRowCount(db),
): void {
  db.run(
    `UPDATE ${GRAPH_STORE_TABLES.executions}
          SET refused_kind = ?, refused_owner_id = ?, refused_generation = ?, refused_execution_id = ?, refused_at = ?, refused_count = refused_count + 1
        WHERE graph_id = ? AND effect_id = ?`,
    kind,
    ownerId,
    generation >= 1 ? generation : null,
    executionId ?? null,
    now,
    effect.graphId,
    effect.effectId,
  );
  if (changed() !== 1) {
    throw new GraphStoreWriteError(
      "invalid-record",
      "graph-store: the " +
      kind +
      " refusal of effect " +
      JSON.stringify(effect.effectId) +
      " was not recorded because the execution binding does not exist — refusing to report a failure audit this store does not hold",
    );
  }
}
