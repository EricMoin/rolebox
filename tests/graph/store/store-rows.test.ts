/**
 * Direct tests for the extracted host-execution row decoder.
 *
 * The decoder is the strict format gate for one execution binding: state arm,
 * generation, release/refusal invariants, exact error fields and the record's
 * frozen key order. Every illegal row shape is refused by file/path/found.
 */
import { describe, expect, it } from "vitest";
import { decodeExecutionRow } from "../../../src/graph/store/store-rows.ts";
import { GraphStoreFormatError } from "../../../src/graph/store/errors.ts";
import { GRAPH_STORE_FORMAT_VERSION } from "../../../src/graph/store/schema.ts";
import type { GraphStoreFormatProblem } from "../../../src/graph/store/errors.ts";

const FILE = "/synthetic/graph-store.db";

interface RowFields extends Record<string, unknown> {
  graph_id: string;
  effect_id: string;
  attempt_id: string;
  state: unknown;
  owner_id: unknown;
  owner_generation: unknown;
  execution_id: unknown;
  task_id: unknown;
  claimed_at: unknown;
  updated_at: unknown;
  released_at: unknown;
  refused_kind: unknown;
  refused_owner_id: unknown;
  refused_generation: unknown;
  refused_execution_id: unknown;
  refused_at: unknown;
  refused_count: unknown;
}

function row(overrides: Partial<RowFields> = {}): RowFields {
  return {
    graph_id: "graph-1",
    effect_id: "effect-1",
    attempt_id: "work#1",
    state: "pending",
    owner_id: "owner-a",
    owner_generation: 2,
    execution_id: null,
    task_id: null,
    claimed_at: 10,
    updated_at: 20,
    released_at: null,
    refused_kind: null,
    refused_owner_id: null,
    refused_generation: null,
    refused_execution_id: null,
    refused_at: null,
    refused_count: 0,
    ...overrides,
  };
}

function caught(run: () => unknown): GraphStoreFormatError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphStoreFormatError);
    return error as GraphStoreFormatError;
  }
  throw new Error("expected decodeExecutionRow to refuse the row");
}

function refused(error: GraphStoreFormatError, input: {
  problem?: GraphStoreFormatProblem;
  found: unknown;
  includes: readonly string[];
  exact?: string;
}): void {
  expect(error.name).toBe("GraphStoreFormatError");
  expect(error.problem).toBe(input.problem ?? "malformed-row");
  expect(error.path).toBe(FILE);
  expect(error.found).toBe(input.found);
  expect(error.supported).toBe(GRAPH_STORE_FORMAT_VERSION);
  if (input.exact !== undefined) expect(error.message).toBe(input.exact);
  for (const text of input.includes) expect(error.message).toContain(text);
}

function trackedRow(overrides: Partial<RowFields> = {}): {
  value: unknown;
  reads: string[];
} {
  const reads: string[] = [];
  const target = row(overrides);
  const value = new Proxy(target, {
    get(object, property, receiver) {
      reads.push(String(property));
      return Reflect.get(object, property, receiver);
    },
  });
  return { value, reads };
}

describe("decodeExecutionRow valid arms", () => {
  it("decodes a pending row with fixed key order and freeze", () => {
    const record = decodeExecutionRow(row(), FILE);
    expect(record).toEqual({
      graphId: "graph-1",
      effectId: "effect-1",
      attemptId: "work#1",
      state: "pending",
      ownerId: "owner-a",
      generation: 2,
      claimedAt: 10,
      updatedAt: 20,
    });
    expect(Object.keys(record)).toEqual([
      "graphId", "effectId", "attemptId", "state", "ownerId", "generation", "claimedAt", "updatedAt",
    ]);
    expect(Object.isFrozen(record)).toBe(true);
    expect("releasedAt" in record).toBe(false);
    expect("refused" in record).toBe(false);
    expect("execution" in record).toBe(false);
  });

  it("decodes creating and created rows, normalizing optional execution fields", () => {
    const creating = decodeExecutionRow(row({ state: "creating" }), FILE);
    expect(creating.state).toBe("creating");
    expect("execution" in creating).toBe(false);
    expect(Object.isFrozen(creating)).toBe(true);

    const created = decodeExecutionRow(row({
      state: "created",
      execution_id: "exec-1",
      task_id: "task-1",
    }), FILE);
    expect(created).toEqual({
      graphId: "graph-1",
      effectId: "effect-1",
      attemptId: "work#1",
      state: "created",
      ownerId: "owner-a",
      generation: 2,
      execution: { executionId: "exec-1", taskId: "task-1" },
      claimedAt: 10,
      updatedAt: 20,
    });
    expect(Object.keys(created)).toEqual([
      "graphId", "effectId", "attemptId", "state", "ownerId", "generation",
      "execution", "claimedAt", "updatedAt",
    ]);
    if (created.state !== "created") throw new Error("expected created");
    expect(Object.keys(created.execution)).toEqual(["executionId", "taskId"]);
    expect(Object.isFrozen(created.execution)).toBe(true);
    expect(Object.isFrozen(created)).toBe(true);

    for (const taskId of [null, undefined, ""]) {
      const withoutTask = decodeExecutionRow(row({
        state: "created", execution_id: "exec-1", task_id: taskId,
      }), FILE);
      if (withoutTask.state !== "created") throw new Error("expected created");
      expect(withoutTask.execution).toEqual({ executionId: "exec-1" });
      expect(Object.keys(withoutTask.execution)).toEqual(["executionId"]);
    }
    const withNonStringTask = decodeExecutionRow(row({
      state: "created", execution_id: "exec-1", task_id: 42,
    }), FILE);
    if (withNonStringTask.state !== "created") throw new Error("expected created");
    expect(withNonStringTask.execution).toEqual({ executionId: "exec-1" });
  });

  it("carries releasedAt and a full refusal in stable key order", () => {
    const record = decodeExecutionRow(row({
      released_at: 55,
      refused_kind: "stale-confirmation",
      refused_owner_id: "owner-b",
      refused_generation: 3,
      refused_execution_id: "exec-lost",
      refused_at: 66,
      refused_count: 4,
    }), FILE);
    expect(record).toEqual({
      graphId: "graph-1",
      effectId: "effect-1",
      attemptId: "work#1",
      state: "pending",
      ownerId: "owner-a",
      generation: 2,
      releasedAt: 55,
      refused: {
        kind: "stale-confirmation",
        ownerId: "owner-b",
        generation: 3,
        executionId: "exec-lost",
        at: 66,
        count: 4,
      },
      claimedAt: 10,
      updatedAt: 20,
    });
    expect(Object.keys(record)).toEqual([
      "graphId", "effectId", "attemptId", "state", "ownerId", "generation",
      "releasedAt", "refused", "claimedAt", "updatedAt",
    ]);
    expect(record.refused && Object.keys(record.refused)).toEqual([
      "kind", "ownerId", "generation", "executionId", "at", "count",
    ]);
    expect(Object.isFrozen(record.refused)).toBe(true);
    expect(Object.isFrozen(record)).toBe(true);
  });

  it("projects a NULL refusal generation/task/execution to the documented defaults", () => {
    const record = decodeExecutionRow(row({
      refused_kind: "unproven-failure",
      refused_owner_id: "owner-c",
      refused_generation: null,
      refused_execution_id: null,
      refused_at: 77,
      refused_count: 1,
    }), FILE);
    expect(record.refused).toEqual({
      kind: "unproven-failure",
      ownerId: "owner-c",
      generation: 0,
      at: 77,
      count: 1,
    });
    expect(Object.keys(record.refused!)).toEqual(["kind", "ownerId", "generation", "at", "count"]);
  });
});

describe("decodeExecutionRow refuses malformed rows", () => {
  it("rejects non-record values with the table and path", () => {
    for (const value of [null, undefined, 3, "row", [], () => {}, true]) {
      const error = caught(() => decodeExecutionRow(value, FILE));
      refused(error, {
        found: value,
        includes: ["host_dispatch_executions", FILE, "not a row"],
      });
    }
  });

  it("reads the effect identity before validating the state", () => {
    for (const column of ["graph_id", "effect_id", "attempt_id"] as const) {
      const value = row({ [column]: undefined });
      const error = caught(() => decodeExecutionRow(value, FILE));
      refused(error, {
        found: undefined,
        includes: ["host_dispatch_executions", FILE, column, "not a non-empty string"],
      });
      const empty = row({ [column]: "" });
      const emptyError = caught(() => decodeExecutionRow(empty, FILE));
      refused(emptyError, {
        found: "",
        includes: [column, "not a non-empty string"],
      });
    }
    for (const column of ["owner_id"] as const) {
      const error = caught(() => decodeExecutionRow(row({ [column]: null }), FILE));
      refused(error, { found: null, includes: [column, "not a non-empty string"] });
    }
  });

  it("refuses an unknown state with the exact structured error", () => {
    for (const state of ["settled", undefined, null, 7]) {
      const error = caught(() => decodeExecutionRow(row({ state }), FILE));
      refused(error, {
        found: state,
        includes: [
          'the execution binding for effect "effect-1"',
          "not pending, creating or created",
        ],
      });
    }
    const error = caught(() => decodeExecutionRow(row({ state: "settled" }), FILE));
    expect(error.message).toBe(
      'graph-store: the execution binding for effect "effect-1" carries state "settled", ' +
      "which is not pending, creating or created — refusing to read it approximately",
    );
  });

  it("enforces a claim generation that is a safe integer >= 1", () => {
    for (const generation of [1.5, "2", null, undefined]) {
      const error = caught(() => decodeExecutionRow(row({ owner_generation: generation }), FILE));
      refused(error, {
        found: generation,
        includes: ["owner_generation", FILE],
      });
    }
    for (const generation of [0, -1]) {
      const error = caught(() => decodeExecutionRow(row({ owner_generation: generation }), FILE));
      refused(error, {
        found: generation,
        includes: ["claim generation"],
      });
      expect(error.message).toBe(
        'graph-store: the execution binding for effect "effect-1" carries claim generation ' +
        `${String(generation)}, which is not a claim this store mints — refusing to read it approximately`,
      );
    }
  });

  it("allows releasedAt only on a pending row and validates its type", () => {
    for (const state of ["creating", "created"] as const) {
      const error = caught(() => decodeExecutionRow(row({
        state,
        execution_id: state === "created" ? "exec-1" : null,
        released_at: 9,
      }), FILE));
      refused(error, {
        found: state,
        includes: [
          'is ' + state + " and carries a release instant",
          "a released claim is pending",
        ],
      });
    }
    for (const releasedAt of [1.5, "1", null]) {
      if (releasedAt === null) continue;
      const error = caught(() => decodeExecutionRow(row({ released_at: releasedAt }), FILE));
      refused(error, {
        found: releasedAt,
        includes: ["released_at", "not epoch milliseconds"],
      });
    }
    expect(decodeExecutionRow(row({ released_at: 1 }), FILE).state).toBe("pending");
  });

  it("validates the created execution identity", () => {
    for (const executionId of [null, undefined, "", 7]) {
      const error = caught(() => decodeExecutionRow(row({
        state: "created",
        execution_id: executionId,
      }), FILE));
      refused(error, {
        found: executionId,
        includes: ["execution_id", "not a non-empty string"],
      });
    }
  });

  it("refuses an execution id on a non-created row", () => {
    for (const state of ["pending", "creating"]) {
      const error = caught(() => decodeExecutionRow(row({
        state,
        execution_id: "exec-1",
      }), FILE));
      refused(error, {
        found: "exec-1",
        includes: [
          "is " + state + " and still carries an execution id",
          "only a created binding names an execution",
        ],
      });
    }
    const error = caught(() => decodeExecutionRow(row({ execution_id: "" }), FILE));
    refused(error, {
      found: "",
      includes: ["execution_id", "not a non-empty string"],
    });
  });

  it("validates claimed/updated timestamps and optional refusal generation", () => {
    for (const column of ["claimed_at", "updated_at"] as const) {
      for (const value of [undefined, null, "1", 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const error = caught(() => decodeExecutionRow(row({ [column]: value }), FILE));
        refused(error, {
          found: value,
          includes: [column, "not epoch milliseconds"],
        });
      }
    }
    const error = caught(() => decodeExecutionRow(row({
      refused_kind: "unproven-failure",
      refused_owner_id: "o",
      refused_generation: 1.5,
      refused_at: 1,
    }), FILE));
    refused(error, { found: 1.5, includes: ["refused_generation", "not epoch milliseconds"] });
  });

  it("refuses half, unknown or incomplete refusal records", () => {
    const halfKind = caught(() => decodeExecutionRow(row({
      refused_kind: "unproven-failure",
      refused_at: null,
    }), FILE));
    refused(halfKind, {
      found: "unproven-failure",
      includes: ["half a refusal record", 'kind "unproven-failure"', "at undefined"],
    });
    const halfAt = caught(() => decodeExecutionRow(row({
      refused_kind: null,
      refused_at: 5,
    }), FILE));
    refused(halfAt, {
      found: 5,
      includes: ["half a refusal record", "kind undefined", "at 5"],
    });

    const unknownKind = caught(() => decodeExecutionRow(row({
      refused_kind: "other",
      refused_at: 5,
    }), FILE));
    refused(unknownKind, {
      found: "other",
      includes: ["records refusal kind", "which this build does not write"],
    });

    const missingOwner = caught(() => decodeExecutionRow(row({
      refused_kind: "stale-confirmation",
      refused_owner_id: null,
      refused_at: 5,
    }), FILE));
    refused(missingOwner, {
      found: "stale-confirmation",
      includes: ["without the owner that asked"],
    });

    for (const [column, value] of [
      ["refused_owner_id", ""],
      ["refused_execution_id", ""],
      ["refused_count", undefined],
    ] as const) {
      const fields: Partial<RowFields> = {
        refused_kind: "stale-confirmation",
        refused_owner_id: "owner",
        refused_at: 5,
        refused_count: 1,
        [column]: value,
      };
      const error = caught(() => decodeExecutionRow(row(fields), FILE));
      refused(error, {
        found: value,
        includes: [column],
      });
    }
  });

  it("short-circuits field reads after the failing stage", () => {
    const stateFail = trackedRow({ state: "settled" });
    caught(() => decodeExecutionRow(stateFail.value, FILE));
    expect(stateFail.reads).toEqual(["graph_id", "effect_id", "attempt_id", "state"]);

    const generationFail = trackedRow({ owner_generation: 0 });
    caught(() => decodeExecutionRow(generationFail.value, FILE));
    expect(generationFail.reads).toEqual([
      "graph_id", "effect_id", "attempt_id", "state", "owner_generation",
    ]);

    const releaseFail = trackedRow({ state: "creating", released_at: 3 });
    caught(() => decodeExecutionRow(releaseFail.value, FILE));
    expect(releaseFail.reads).toEqual([
      "graph_id", "effect_id", "attempt_id", "state", "owner_generation",
      "released_at", "released_at",
    ]);
  });

  it("locks the field read order for valid pending and created rows", () => {
    const pending = trackedRow();
    decodeExecutionRow(pending.value, FILE);
    expect(pending.reads).toEqual([
      "graph_id",
      "effect_id",
      "attempt_id",
      "state",
      "owner_generation",
      "released_at",
      "graph_id",
      "effect_id",
      "attempt_id",
      "owner_id",
      "refused_kind",
      "refused_at",
      "claimed_at",
      "updated_at",
      "execution_id",
    ]);

    const created = trackedRow({ state: "created", execution_id: "exec-1", task_id: "task-1" });
    decodeExecutionRow(created.value, FILE);
    expect(created.reads).toEqual([
      "graph_id",
      "effect_id",
      "attempt_id",
      "state",
      "owner_generation",
      "released_at",
      "graph_id",
      "effect_id",
      "attempt_id",
      "owner_id",
      "refused_kind",
      "refused_at",
      "claimed_at",
      "updated_at",
      "execution_id",
      "task_id",
    ]);
  });

  it("does not mutate the row input", () => {
    const input = row();
    const snapshot = { ...input };
    decodeExecutionRow(input, FILE);
    expect(input).toEqual(snapshot);
  });
});
