/**
 * Direct phase tests for the extracted GraphStore writes: claim, confirm,
 * refusal recording, control decision and approval decision.
 *
 * Each helper receives its database and callbacks explicitly, so these tests
 * observe the decisions, read/write ordering, frozen verdict shapes and
 * structured error text while the public facade keeps owning transactions.
 * Representative happy paths also run against a real in-memory GraphStore so
 * the SQL predicates are verified by SQLite rather than only a fake driver.
 */
import { describe, expect, it } from "vitest";
import type { DatabaseDriver } from "../../../src/memory/db-driver.ts";
import {
  assertConfirmableExecution,
  claimExecutionInTransaction,
  confirmExecutionInTransaction,
  recordExecutionRefusal,
} from "../../../src/graph/store/execution-writes.ts";
import { writeControlDecisionInTransaction } from "../../../src/graph/store/control-writes.ts";
import { decideApprovalRequestInTransaction } from "../../../src/graph/store/approval-writes.ts";
import { GraphStoreWriteError } from "../../../src/graph/store/errors.ts";
import { GraphStore } from "../../../src/graph/store/graph-store.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";
import type {
  ApprovalDecisionWrite,
  ApprovalRequestRecord,
  ControlDecisionRecord,
  RunControlRecord,
  RunControlWrite,
} from "../../../src/graph/ledger/types.ts";
import type {
  ExecutionBindingRecord,
  ExecutionIdentity,
  StoreEffectKey,
} from "../../../src/graph/store/records.ts";
import type { ControlWriteTransaction } from "../../../src/graph/store/control-writes.ts";
import type { ExecutionWriteTransaction } from "../../../src/graph/store/execution-writes.ts";

interface SqlCall { readonly sql: string; readonly params: readonly unknown[] }

function fakeDb(order: string[] = []): { db: DatabaseDriver; calls: SqlCall[] } {
  const calls: SqlCall[] = [];
  const db: DatabaseDriver = {
    exec(): void { throw new Error("unexpected exec"); },
    run(sql: string, ...params: unknown[]): void {
      calls.push({ sql, params });
      order.push("db.run");
    },
    query(): never { throw new Error("unexpected query"); },
    transaction(): never { throw new Error("unexpected transaction"); },
    close(): void {},
  };
  return { db, calls };
}

const EFFECT: StoreEffectKey = Object.freeze({
  graphId: "graph-1",
  effectId: "effect-1",
  attemptId: "work#1",
});

function binding(overrides: Record<string, unknown> = {}): ExecutionBindingRecord {
  return {
    graphId: EFFECT.graphId,
    effectId: EFFECT.effectId,
    attemptId: EFFECT.attemptId,
    state: "pending",
    ownerId: "owner-a",
    generation: 2,
    claimedAt: 10,
    updatedAt: 20,
    ...overrides,
  } as unknown as ExecutionBindingRecord;
}

function createdBinding(overrides: Record<string, unknown> = {}): ExecutionBindingRecord {
  return binding({ state: "created", execution: { executionId: "exec-1" }, ...overrides });
}

function writes(io: {
  reads: StoreEffectKey[];
  changesCalls: number;
}, rows: Array<ExecutionBindingRecord | undefined>, changeValues: readonly number[]): ExecutionWriteTransaction {
  let readIndex = 0;
  let changeIndex = 0;
  return {
    readExecution(effect: StoreEffectKey): ExecutionBindingRecord | undefined {
      io.reads.push(effect);
      return rows[Math.min(readIndex++, rows.length - 1)];
    },
    changes(): number {
      io.changesCalls += 1;
      return changeValues[Math.min(changeIndex++, changeValues.length - 1)] ?? 0;
    },
  };
}

function writeError(run: () => unknown, problem: string, messagePart: string): GraphStoreWriteError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphStoreWriteError);
    const typed = error as GraphStoreWriteError;
    expect(typed.name).toBe("GraphStoreWriteError");
    expect(typed.problem).toBe(problem);
    expect(typed.message).toContain(messagePart);
    return typed;
  }
  throw new Error("expected a GraphStoreWriteError");
}

describe("claimExecutionInTransaction", () => {
  it("claims a fresh row at generation 1 through the real store", () => {
    const store = GraphStore.openMemory();
    try {
      const result = store.claimExecution(EFFECT, "owner-a", 100, 50);
      expect(result).toEqual({ kind: "claimed", ownerId: "owner-a", generation: 1 });
      expect(Object.keys(result)).toEqual(["kind", "ownerId", "generation"]);
      expect(Object.isFrozen(result)).toBe(true);
      expect(store.readExecution(EFFECT)).toEqual({
        graphId: EFFECT.graphId,
        effectId: EFFECT.effectId,
        attemptId: EFFECT.attemptId,
        state: "pending",
        ownerId: "owner-a",
        generation: 1,
        claimedAt: 100,
        updatedAt: 100,
      });
    } finally {
      store.close();
    }
  });

  it("throws write-rejected when the inserted row cannot be read back", () => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [undefined], [0]);
    const error = writeError(
      () => claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 50),
      "write-rejected",
      'the execution binding for effect "effect-1" could not be written or read back',
    );
    expect(error.message).toBe(
      'graph-store: the execution binding for effect "effect-1" could not be written or ' +
      "read back — refusing to report a claim this store does not hold",
    );
    expect(calls).toHaveLength(1);
    expect(ioState.reads).toHaveLength(1);
  });

  it("returns idempotent claimed for the same owner without touching the lease", () => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [binding({ ownerId: "owner-a", generation: 5, claimedAt: 1 })], [0]);
    const result = claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 10);
    expect(result).toEqual({ kind: "claimed", ownerId: "owner-a", generation: 5 });
    expect(calls).toHaveLength(1);
    expect(ioState.changesCalls).toBe(0);
  });

  it.each([
    ["pending", binding({ ownerId: "owner-b", claimedAt: 95 })],
    ["creating", binding({ state: "creating", ownerId: "owner-b", claimedAt: 95 })],
    ["created", createdBinding({ ownerId: "owner-b", claimedAt: 95 })],
  ])("reports a live %s claim as held with the same row reference", (_state, row) => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [row], [0]);
    const result = claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 10);
    expect(result.kind).toBe("held");
    if (result.kind !== "held") throw new Error("expected held");
    expect(result.row).toBe(row);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(ioState.changesCalls).toBe(0);
  });

  it("takes over an expired lease with one conditional update", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const original = binding({ ownerId: "owner-b", generation: 4, claimedAt: 0, releasedAt: undefined });
    const claimed = binding({ ownerId: "owner-a", generation: 5, claimedAt: 100 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    ioState.reads = [];
    const io = writes(ioState, [original, claimed], [1]);
    order.push("before");
    const result = claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 10);
    expect(result).toEqual({ kind: "claimed", ownerId: "owner-a", generation: 5 });
    expect(calls).toHaveLength(2);
    const update = calls[1]!;
    expect(update.sql).toContain("SET owner_id = ?, owner_generation = owner_generation + 1");
    expect(update.sql).toContain("WHERE graph_id = ? AND effect_id = ? AND state = 'pending'");
    expect(update.sql).toContain("AND owner_id = ? AND owner_generation = ? AND released_at IS NULL");
    expect(update.params).toEqual([
      "owner-a", 100, 100, EFFECT.graphId, EFFECT.effectId, "owner-b", 4,
    ]);
    expect(ioState.changesCalls).toBe(1);
    expect(ioState.reads).toEqual([EFFECT, EFFECT]);
    expect(order).toEqual(["before", "db.run", "db.run"]);
  });

  it("takes over a released claim immediately and switches the release predicate", () => {
    const { db, calls } = fakeDb();
    const original = binding({ ownerId: "owner-b", generation: 1, claimedAt: 99, releasedAt: 50 });
    const claimed = binding({ ownerId: "owner-a", generation: 2 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [original, claimed], [1]);
    expect(claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 1_000))
      .toEqual({ kind: "claimed", ownerId: "owner-a", generation: 2 });
    expect(calls[1]!.sql).toContain("AND released_at IS NOT NULL");
  });

  it("treats the lease boundary as expired and an existing owner as idempotent", () => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const boundary = writes(ioState, [
      binding({ ownerId: "owner-b", claimedAt: 90 }),
      binding({ ownerId: "owner-a", generation: 3 }),
    ], [1]);
    expect(claimExecutionInTransaction(db, boundary, EFFECT, "owner-a", 100, 10).kind).toBe("claimed");
    expect(calls).toHaveLength(2);
  });

  it("classifies a lost takeover from the row that actually stands", () => {
    const { db, calls } = fakeDb();
    const original = binding({ ownerId: "owner-b", generation: 2 });
    const after = binding({ state: "creating", ownerId: "owner-c", generation: 8 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [original, after], [0]);
    const result = claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 1);
    expect(result.kind).toBe("held");
    if (result.kind !== "held") throw new Error("expected held");
    expect(result.row).toBe(after);
    expect(ioState.reads).toEqual([EFFECT, EFFECT]);
    expect(calls).toHaveLength(2);
  });

  it("refuses a claim whose stolen or vanished row cannot be read back after a lost takeover", () => {
    const { db, calls } = fakeDb();
    const original = binding({ ownerId: "owner-b", generation: 2 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [original, undefined], [0]);
    const error = writeError(
      () => claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 1),
      "write-rejected",
      "disappeared when its conditional takeover applied to no row",
    );
    expect(error.message).toContain("refusing to report a claim this store does not hold");
    expect(calls).toHaveLength(2);
    expect(ioState.reads).toEqual([EFFECT, EFFECT]);
  });

  it("refuses a claimed takeover that reported a row but cannot be read back", () => {
    const { db, calls } = fakeDb();
    const original = binding({ ownerId: "owner-b", generation: 2 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [original, undefined], [1]);
    writeError(
      () => claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 1),
      "write-rejected",
      "reported one claimed row but could not be read back",
    );
    expect(calls).toHaveLength(2);
    expect(ioState.reads).toEqual([EFFECT, EFFECT]);
  });

  it("refuses a claimed takeover whose read-back does not match the conditional write", () => {
    const { db, calls } = fakeDb();
    const original = binding({ ownerId: "owner-b", generation: 2 });
    const mismatched = binding({ ownerId: "owner-a", generation: 9 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [original, mismatched], [1]);
    writeError(
      () => claimExecutionInTransaction(db, io, EFFECT, "owner-a", 100, 1),
      "invalid-record",
      "refusing to report a claim this store does not hold",
    );
    expect(calls).toHaveLength(2);
  });

  it("propagates read failures without a takeover write", () => {
    const { db, calls } = fakeDb();
    const io: ExecutionWriteTransaction = {
      changes: () => 1,
      readExecution: () => { throw new Error("read failed"); },
    };
    expect(() => claimExecutionInTransaction(db, io, EFFECT, "owner-a", 1, 1))
      .toThrow("read failed");
    expect(calls).toHaveLength(1);
  });
});

describe("assertConfirmableExecution", () => {
  it("accepts a non-empty execution id and refuses every other shape", () => {
    expect(() => assertConfirmableExecution(EFFECT, { executionId: "exec" })).not.toThrow();
    for (const executionId of ["", undefined, 7, null]) {
      writeError(
        () => assertConfirmableExecution(EFFECT, { executionId } as unknown as ExecutionIdentity),
        "invalid-record",
        'refusing to record effect "effect-1" as created without a non-empty host execution id',
      );
    }
    writeError(
      () => assertConfirmableExecution(EFFECT, { executionId: "" }),
      "invalid-record",
      "'created' is the host's confirmed fact",
    );
  });
});

describe("confirmExecutionInTransaction", () => {
  it("confirms a creating execution through the real store and returns a normalized frozen verdict", () => {
    const store = GraphStore.openMemory();
    try {
      const claim = store.claimExecution(EFFECT, "owner-a", 100, 50);
      if (claim.kind !== "claimed") throw new Error("expected claimed");
      expect(store.markExecutionCreating(EFFECT, "owner-a", claim.generation, 101)).toBe(true);
      const result = store.confirmExecution(
        EFFECT,
        "owner-a",
        claim.generation,
        { executionId: "exec-1", taskId: "task-1" },
        102,
      );
      expect(result).toEqual({ kind: "confirmed", execution: { executionId: "exec-1", taskId: "task-1" } });
      expect(Object.keys(result)).toEqual(["kind", "execution"]);
      expect(Object.isFrozen(result)).toBe(true);
      if (result.kind !== "confirmed") throw new Error("expected confirmed");
      expect(Object.keys(result.execution)).toEqual(["executionId", "taskId"]);
      expect(Object.isFrozen(result.execution)).toBe(true);
      expect(store.readExecution(EFFECT)).toEqual({
        graphId: EFFECT.graphId,
        effectId: EFFECT.effectId,
        attemptId: EFFECT.attemptId,
        state: "created",
        ownerId: "owner-a",
        generation: 1,
        execution: { executionId: "exec-1", taskId: "task-1" },
        claimedAt: 100,
        updatedAt: 102,
      });
    } finally {
      store.close();
    }
  });

  it("normalizes an absent task id to NULL in SQL and omission in the verdict", () => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [undefined], [1]);
    const result = confirmExecutionInTransaction(db, io, EFFECT, "owner-a", 1, { executionId: "exec" }, 1);
    expect(calls[0]!.params[1]).toBeNull();
    if (result.kind !== "confirmed") throw new Error("expected confirmed");
    expect(result.execution).toEqual({ executionId: "exec" });
    expect(Object.keys(result.execution)).toEqual(["executionId"]);
  });

  it("answers absent without recording a refusal", () => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [undefined], [0]);
    const result = confirmExecutionInTransaction(db, io, EFFECT, "owner-a", 1, { executionId: "exec" }, 2);
    expect(result).toEqual({ kind: "absent" });
    expect(Object.keys(result)).toEqual(["kind"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(ioState.reads).toEqual([EFFECT]);
  });

  it("replays the recorded execution by reference", () => {
    const { db, calls } = fakeDb();
    const recorded = createdBinding({ execution: { executionId: "exec-1", taskId: "t" } });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [recorded], [0]);
    const result = confirmExecutionInTransaction(
      db, io, EFFECT, "owner-a", 2, { executionId: "exec-1", taskId: "t" }, 5,
    );
    expect(result.kind).toBe("replayed");
    if (result.kind !== "replayed") throw new Error("expected replayed");
    expect(result.execution).toBe((recorded as unknown as { execution: unknown }).execution);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("records a conflicting execution refusal and reports both identities", () => {
    const { db, calls } = fakeDb();
    const recorded = createdBinding({ execution: { executionId: "recorded-exec" }, generation: 2 });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [recorded], [0, 1]);
    const reported: ExecutionIdentity = { executionId: "reported-exec", taskId: "task" };
    const result = confirmExecutionInTransaction(db, io, EFFECT, "owner-a", 2, reported, 55);
    expect(result).toEqual({
      kind: "conflict",
      recorded: { executionId: "recorded-exec" },
      reported: { executionId: "reported-exec", taskId: "task" },
    });
    expect(Object.keys(result)).toEqual(["kind", "recorded", "reported"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.sql).toContain("refused_kind = ?, refused_owner_id = ?, refused_generation = ?");
    expect(calls[1]!.params).toEqual([
      "conflicting-execution", "owner-a", 2, "reported-exec", 55, EFFECT.graphId, EFFECT.effectId,
    ]);
  });

  it.each([
    {
      label: "owner mismatch",
      row: createdBinding({
        ownerId: "owner-b",
        generation: 2,
        execution: { executionId: "other" },
      }),
      owner: "owner-a",
      generation: 2,
      reason: 'the row belongs to owner "owner-b" and not to "owner-a"',
    },
    {
      label: "generation mismatch",
      row: createdBinding({
        ownerId: "owner-a",
        generation: 9,
        execution: { executionId: "other" },
      }),
      owner: "owner-a",
      generation: 2,
      reason: "the row belongs to claim 9 of this owner and not to the presented claim 2",
    },
    {
      label: "state not creating",
      row: binding({ ownerId: "owner-a", generation: 2, state: "pending" }),
      owner: "owner-a",
      generation: 2,
      reason: 'the row is "pending", not \'creating\' — a confirmation records the execution a claim handed over',
    },
  ])("fences $label and records stale-confirmation", ({ row, owner, generation, reason }) => {
    const { db, calls } = fakeDb();
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [row], [0, 1]);
    const result = confirmExecutionInTransaction(
      db, io, EFFECT, owner, generation, { executionId: "attempted" }, 77,
    );
    expect(result).toEqual({
      kind: "fenced",
      reason,
      state: (row as unknown as { state: string }).state,
      ownerId: (row as unknown as { ownerId: string }).ownerId,
      generation: (row as unknown as { generation: number }).generation,
      attemptedOwnerId: owner,
      attemptedGeneration: generation,
    });
    expect(Object.keys(result)).toEqual([
      "kind", "reason", "state", "ownerId", "generation", "attemptedOwnerId", "attemptedGeneration",
    ]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.params).toEqual([
      "stale-confirmation", owner, generation, "attempted", 77, EFFECT.graphId, EFFECT.effectId,
    ]);
  });

  it("returns the total fenced verdict without a refusal write on the unreachable arm", () => {
    const { db, calls } = fakeDb();
    const row = binding({ ownerId: "owner-a", generation: 2, state: "creating" });
    const ioState = { reads: [] as StoreEffectKey[], changesCalls: 0 };
    const io = writes(ioState, [row], [0]);
    const result = confirmExecutionInTransaction(
      db, io, EFFECT, "owner-a", 2, { executionId: "attempted" }, 3,
    );
    expect(result.kind).toBe("fenced");
    if (result.kind !== "fenced") throw new Error("expected fenced");
    expect(result.reason).toBe(
      "the conditional confirmation applied to no row — the claim stopped being the row's current one",
    );
    expect(calls).toHaveLength(1);
  });

  it("propagates read failures after the conditional write", () => {
    const { db, calls } = fakeDb();
    const io: ExecutionWriteTransaction = {
      changes: () => 0,
      readExecution: () => { throw new Error("read exploded"); },
    };
    expect(() => confirmExecutionInTransaction(
      db, io, EFFECT, "owner-a", 1, { executionId: "exec" }, 1,
    )).toThrow("read exploded");
    expect(calls).toHaveLength(1);
  });
});

describe("recordExecutionRefusal", () => {
  it("writes the refusal projection with null normalization", () => {
    const { db, calls } = fakeDb();
    expect(recordExecutionRefusal(
      db, EFFECT, "unproven-failure", "owner-a", 3, "exec-1", 10, () => 1,
    )).toBeUndefined();
    expect(calls[0]!.sql).toContain("refused_count = refused_count + 1");
    expect(calls[0]!.params).toEqual([
      "unproven-failure", "owner-a", 3, "exec-1", 10, EFFECT.graphId, EFFECT.effectId,
    ]);

    recordExecutionRefusal(
      db, EFFECT, "stale-confirmation", "owner-b", 0, undefined, 11, () => 1,
    );
    expect(calls[1]!.params).toEqual([
      "stale-confirmation", "owner-b", null, null, 11, EFFECT.graphId, EFFECT.effectId,
    ]);
  });

  it("refuses a refusal that changed no row instead of silently dropping the audit", () => {
    const { db, calls } = fakeDb();
    writeError(
      () => recordExecutionRefusal(
        db, EFFECT, "unproven-failure", "owner-a", 3, undefined, 10, () => 0,
      ),
      "invalid-record",
      "was not recorded because the execution binding does not exist",
    );
    expect(calls).toHaveLength(1);
  });
});

describe("writeControlDecisionInTransaction", () => {
  function decision(overrides: Partial<ControlDecisionRecord> = {}): ControlDecisionRecord {
    return {
      graphId: "graph-1",
      runId: "run-1",
      nodeId: "work",
      attemptId: "work#1",
      command: "cancel",
      reason: "decision reason",
      decidedAt: 100,
      decidedBy: { sessionId: "decider", agentId: "decider-agent" },
      ...overrides,
    } as ControlDecisionRecord;
  }

  function runControl(overrides: Partial<RunControlRecord> = {}): RunControlRecord {
    return {
      graphId: "graph-1",
      runId: "run-1",
      command: "cancel",
      reason: "run reason",
      decidedAt: 101,
      ...overrides,
    };
  }

  function transaction(options: {
    changes: number;
    raced?: ControlDecisionRecord;
    competing?: ControlDecisionRecord;
    runControl?: RunControlRecord;
    order: string[];
    db: DatabaseDriver;
    calls?: Array<unknown[]>;
  }): ControlWriteTransaction {
    return {
      db: options.db,
      changes() {
        options.order.push("changes");
        return options.changes;
      },
      readControlCommandDecision(...args) {
        options.order.push("readControlCommandDecision");
        options.calls?.push(args);
        return options.raced;
      },
      readStoppingControlDecision(...args) {
        options.order.push("readStoppingControlDecision");
        options.calls?.push(args);
        return options.competing;
      },
      readRunControlOf(...args) {
        options.order.push("readRunControlOf");
        options.calls?.push(args);
        return options.runControl;
      },
    };
  }

  it("records the decision and the stored run fact using the decision's fields", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const key = decision();
    const stored = runControl({ reason: "stored reason" });
    const write: RunControlWrite = {
      decision: key,
      runControl: runControl({ decidedBy: { sessionId: "run-session" } }),
    };
    const tx = transaction({ changes: 1, order, db, runControl: stored });
    const result = writeControlDecisionInTransaction(tx, write);
    expect(result).toEqual({ kind: "recorded", decision: key, runControl: stored });
    expect(result.kind).toBe("recorded");
    if (result.kind !== "recorded") throw new Error("expected recorded");
    expect(result.decision).toBe(key);
    expect(result.runControl).toBe(stored);
    expect(Object.keys(result)).toEqual(["kind", "decision", "runControl"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(order).toEqual(["db.run", "changes", "db.run", "readRunControlOf"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sql).toContain(`INSERT OR IGNORE INTO ${GRAPH_STORE_TABLES.controlDecisions}`);
    expect(calls[0]!.sql).toContain("WHERE NOT EXISTS");
    expect(calls[0]!.sql).toContain("AND command <> ?");
    expect(calls[0]!.params).toEqual([
      key.graphId, key.runId, key.nodeId, key.attemptId, key.command, key.reason,
      key.decidedAt, "decider", "decider-agent", null,
      key.graphId, key.attemptId, key.command,
      key.graphId, key.runId, key.nodeId, key.attemptId, key.command,
    ]);
    expect(calls[1]!.sql).toContain(`UPDATE ${GRAPH_STORE_TABLES.runs}`);
    expect(calls[1]!.sql).toContain("AND control_command IS NULL");
    expect(calls[1]!.params).toEqual([
      "cancel", "run reason", 101, "run-session", null, "graph-1", "run-1",
    ]);
  });

  it("records a decision without claiming the run and reports the standing fact", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const key = decision({ command: "failure", reason: "node failed" });
    const existing = runControl({ command: "cancel", reason: "earlier cancel" });
    const tx = transaction({ changes: 1, order, db, runControl: existing });
    const result = writeControlDecisionInTransaction(tx, { decision: key });
    expect(result).toEqual({ kind: "recorded", decision: key, runControl: existing });
    expect(Object.keys(result)).toEqual(["kind", "decision", "runControl"]);
    expect(order).toEqual(["db.run", "changes", "readRunControlOf"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.params.slice(6, 10)).toEqual([100, "decider", "decider-agent", null]);
  });

  it("throws invalid-record when a claimed run has no control fact to report", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const key = decision();
    const tx = transaction({ changes: 1, order, db, runControl: undefined });
    writeError(
      () => writeControlDecisionInTransaction(tx, { decision: key, runControl: runControl() }),
      "invalid-record",
      'control decision for graph "graph-1" was recorded, but the store holds no run control fact',
    );
    expect(order).toEqual(["db.run", "changes", "db.run", "readRunControlOf"]);
    expect(calls).toHaveLength(2);
  });

  it("classifies a lost insert as replayed from the command-specific read", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const raced = decision({ reason: "persisted" });
    const control = runControl();
    const txCalls: unknown[][] = [];
    const tx = transaction({
      changes: 0, order, db, raced, runControl: control, calls: txCalls,
    });
    const result = writeControlDecisionInTransaction(tx, { decision: decision() });
    expect(result).toEqual({ kind: "replayed", decision: raced, runControl: control });
    expect(Object.keys(result)).toEqual(["kind", "decision", "runControl"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(order).toEqual(["db.run", "changes", "readControlCommandDecision", "readRunControlOf"]);
    expect(calls).toHaveLength(1);
    expect(txCalls).toEqual([
      ["graph-1", "run-1", "work", "work#1", "cancel"],
      ["graph-1", "run-1"],
    ]);
  });

  it("classifies a competing stopping command as conflict", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const competing = decision({ command: "timeout", reason: "timed out" });
    const control = runControl();
    const txCalls: unknown[][] = [];
    const tx = transaction({
      changes: 0, order, db, competing, runControl: control, calls: txCalls,
    });
    const result = writeControlDecisionInTransaction(tx, { decision: decision() });
    expect(result).toEqual({ kind: "conflict", existing: competing, runControl: control });
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.existing).toBe(competing);
    expect(Object.keys(result)).toEqual(["kind", "existing", "runControl"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(order).toEqual([
      "db.run", "changes", "readControlCommandDecision", "readStoppingControlDecision", "readRunControlOf",
    ]);
    expect(calls).toHaveLength(1);
    expect(txCalls[1]).toEqual(["graph-1", "run-1", "work", "work#1", "cancel"]);
  });

  it("classifies an accepted-but-missing decision as settled", () => {
    const order: string[] = [];
    const { db, calls } = fakeDb(order);
    const control = runControl();
    const tx = transaction({ changes: 0, order, db, runControl: control });
    const result = writeControlDecisionInTransaction(tx, { decision: decision() });
    expect(result).toEqual({ kind: "settled", attemptId: "work#1", runControl: control });
    expect(Object.keys(result)).toEqual(["kind", "attemptId", "runControl"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(order).toEqual([
      "db.run", "changes", "readControlCommandDecision", "readStoppingControlDecision", "readRunControlOf",
    ]);
    expect(calls).toHaveLength(1);
  });

  it("propagates a read failure before any second write", () => {
    const { db, calls } = fakeDb();
    const tx: ControlWriteTransaction = {
      db,
      changes: () => 0,
      readControlCommandDecision: () => { throw new Error("read exploded"); },
      readStoppingControlDecision: () => undefined,
      readRunControlOf: () => undefined,
    };
    expect(() => writeControlDecisionInTransaction(tx, { decision: decision() }))
      .toThrow("read exploded");
    expect(calls).toHaveLength(1);
  });
});

describe("decideApprovalRequestInTransaction", () => {
  const approvalBase = {
    graphId: "graph-1",
    runId: "run-1",
    nodeId: "work",
    attemptId: "work#1",
    reason: "please approve",
    requestedAt: 10,
    approverSessionId: "approver",
    expiresAt: 100,
    authority: { policyId: "policy", revision: "1", digest: "digest", mode: "independent-review" as const },
  };

  function request(overrides: Record<string, unknown> = {}): ApprovalRequestRecord {
    return { ...approvalBase, status: "pending", ...overrides } as unknown as ApprovalRequestRecord;
  }

  const writeApprove: ApprovalDecisionWrite = {
    graphId: "graph-1",
    runId: "run-1",
    nodeId: "work",
    attemptId: "work#1",
    command: "approve",
    reason: "looks good",
    decidedAt: 50,
    decidedBy: { sessionId: "approver", agentId: "approver-agent" },
  };

  function readSequence(responses: readonly (ApprovalRequestRecord | undefined)[]) {
    let index = 0;
    const reads: Array<[string, string]> = [];
    return {
      reads,
      readApprovalRequest(graphId: string, attemptId: string): ApprovalRequestRecord | undefined {
        reads.push([graphId, attemptId]);
        return responses[Math.min(index++, responses.length - 1)];
      },
    };
  }

  it("writes the lock first and returns absent", () => {
    const { db, calls } = fakeDb();
    const read = readSequence([undefined]);
    const result = decideApprovalRequestInTransaction(db, read.readApprovalRequest, writeApprove);
    expect(result).toEqual({ kind: "absent" });
    expect(Object.keys(result)).toEqual(["kind"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain(`UPDATE ${GRAPH_STORE_TABLES.approvalRequests}`);
    expect(calls[0]!.sql).toContain("SET status = status");
    expect(calls[0]!.params).toEqual(["graph-1", "work#1"]);
    expect(read.reads).toEqual([["graph-1", "work#1"]]);
  });

  it.each([
    ["runId", { runId: "other-run" }],
    ["nodeId", { nodeId: "other-node" }],
    ["approverSessionId", { approverSessionId: "other-session" }],
  ])("refuses an identity mismatch on %s", (_field, override) => {
    const { db, calls } = fakeDb();
    const read = readSequence([request(override)]);
    writeError(
      () => decideApprovalRequestInTransaction(db, read.readApprovalRequest, writeApprove),
      "invalid-record",
      "approval decision does not match the authorized attempt and principal",
    );
    expect(calls).toHaveLength(1);
    expect(read.reads).toHaveLength(1);
  });

  it("replays the identical decision by reference", () => {
    const { db, calls } = fakeDb();
    const existing = request({
      status: "approved",
      decidedBy: { sessionId: "approver" },
      decidedAt: 50,
      decisionReason: "looks good",
    });
    const read = readSequence([existing]);
    const result = decideApprovalRequestInTransaction(db, read.readApprovalRequest, writeApprove);
    expect(result).toEqual({ kind: "replayed", request: existing });
    expect(result.kind).toBe("replayed");
    if (result.kind !== "replayed") throw new Error("expected replayed");
    expect(result.request).toBe(existing);
    expect(Object.keys(result)).toEqual(["kind", "request"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("reports a terminal opposite decision as conflict", () => {
    const { db, calls } = fakeDb();
    const existing = request({ status: "rejected", decidedBy: { sessionId: "approver" }, decidedAt: 1, decisionReason: "no" });
    const read = readSequence([existing]);
    const result = decideApprovalRequestInTransaction(db, read.readApprovalRequest, writeApprove);
    expect(result).toEqual({ kind: "conflict", request: existing });
    expect(result.kind).toBe("conflict");
    if (result.kind !== "conflict") throw new Error("expected conflict");
    expect(result.request).toBe(existing);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("materializes expiry at the deadline boundary and returns the expired row", () => {
    const { db, calls } = fakeDb();
    const expired = request({ status: "expired", decidedAt: 100, decisionReason: "expired" });
    const read = readSequence([request({ expiresAt: 100 }), expired]);
    const result = decideApprovalRequestInTransaction(db, read.readApprovalRequest, {
      ...writeApprove,
      decidedAt: 100,
    });
    expect(result).toEqual({ kind: "expired", request: expired });
    expect(result.kind).toBe("expired");
    if (result.kind !== "expired") throw new Error("expected expired");
    expect(result.request).toBe(expired);
    expect(Object.keys(result)).toEqual(["kind", "request"]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.sql).toContain("SET status = 'expired', decided_at = ?, decision_reason = ?");
    expect(calls[1]!.params).toEqual([
      100, "the approval deadline passed before a decision was recorded", "graph-1", "work#1",
    ]);
    expect(read.reads).toHaveLength(2);
  });

  it("throws when the expired row disappears on re-read", () => {
    const { db, calls } = fakeDb();
    const read = readSequence([request({ expiresAt: 10 }), undefined]);
    writeError(
      () => decideApprovalRequestInTransaction(db, read.readApprovalRequest, { ...writeApprove, decidedAt: 11 }),
      "invalid-record",
      'the approval request of attempt "work#1" disappeared between the expiry and the read',
    );
    expect(calls).toHaveLength(2);
    expect(read.reads).toHaveLength(2);
  });

  it.each([
    ["approve", "approved", "approver-agent"],
    ["reject", "rejected", null],
  ] as const)("records a %s decision with the stored row as the verdict", (command, status, agent) => {
    const { db, calls } = fakeDb();
    const decided = request({
      status,
      decidedBy: { sessionId: "approver" },
      decidedAt: 50,
      decisionReason: "decision",
    });
    const read = readSequence([request({ expiresAt: 101 }), decided]);
    const write: ApprovalDecisionWrite = {
      ...writeApprove,
      command,
      decidedAt: 50,
      decidedBy: agent === null
        ? { sessionId: "approver" }
        : { sessionId: "approver", agentId: "approver-agent" },
    };
    const result = decideApprovalRequestInTransaction(db, read.readApprovalRequest, write);
    expect(result).toEqual({ kind: "decided", request: decided });
    expect(result.kind).toBe("decided");
    if (result.kind !== "decided") throw new Error("expected decided");
    expect(result.request).toBe(decided);
    expect(Object.isFrozen(result)).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.sql).toContain(`SET status = ?, decided_by_session = ?, decided_by_agent = ?, decided_at = ?`);
    expect(calls[1]!.params).toEqual([
      status, "approver", agent, 50, "looks good", "graph-1", "work#1",
    ]);
  });

  it.each([
    ["missing row", undefined],
    ["mismatched status", request({
      status: "pending",
    })],
  ])("throws when the decision did not land (%s)", (_label, after) => {
    const { db, calls } = fakeDb();
    const read = readSequence([request({ expiresAt: 101 }), after]);
    writeError(
      () => decideApprovalRequestInTransaction(db, read.readApprovalRequest, writeApprove),
      "invalid-record",
      'approval decision "approve" for attempt "work#1" did not land although the request was pending',
    );
    expect(calls).toHaveLength(2);
    expect(read.reads).toHaveLength(2);
  });
});
