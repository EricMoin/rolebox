import { describe, expect, it } from "vitest";
import { describeValue } from "../../../src/graph/domain/reading.ts";

import {
  GraphStoreFormatError,
  GraphStoreWriteError,
} from "../../../src/graph/store/errors.ts";
import {
  asRow,
  asStoreRow,
  isClosedRecord,
  malformedRow,
  malformedRowRefusal,
  readAmount,
  readClosedText,
  readCount,
  readEpoch,
  readJsonBody,
  readOptionalAmount,
  readOptionalStoreEpoch,
  readOptionalStoreInteger,
  readOptionalStoreText,
  readStoreClosedText,
  readStoreEpoch,
  readStoreInteger,
  readStoreJson,
  readStoreText,
  readText,
  requireEpoch,
  requireIdentifier,
  requireStoreEpoch,
  requireStoreIdentifier,
  unreadableRecord,
  unreadableRow,
} from "../../../src/graph/store/row-readers.ts";
import { GRAPH_STORE_FORMAT_VERSION } from "../../../src/graph/store/schema.ts";

const FILE = "/synthetic/graph-store.db";
const TABLE = "synthetic_rows";

function formatRefusal(run: () => unknown): GraphStoreFormatError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphStoreFormatError);
    return error as GraphStoreFormatError;
  }
  throw new Error("expected a GraphStoreFormatError");
}

function writeRefusal(run: () => unknown): GraphStoreWriteError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphStoreWriteError);
    return error as GraphStoreWriteError;
  }
  throw new Error("expected a GraphStoreWriteError");
}

function expectFormat(
  run: () => unknown,
  expected: {
    readonly message: string;
    readonly found: unknown;
  },
): void {
  const error = formatRefusal(run);
  expect(error.problem).toBe("malformed-row");
  expect(error.path).toBe(FILE);
  expect(error.supported).toBe(GRAPH_STORE_FORMAT_VERSION);
  expect(error.message).toBe(expected.message);
  expect(error.found).toStrictEqual(expected.found);
}

describe("row failure classification", () => {
  it("keeps both malformed-row wordings in the canonical classifier", () => {
    expectFormat(() => {
      throw malformedRow(FILE, TABLE, "status is 7");
    }, {
      message: `graph-store: a ${TABLE} row of ${FILE} violates the record model: status is 7`,
      found: undefined,
    });
    expectFormat(() => {
      throw malformedRowRefusal(FILE, "custom refusal", 42);
    }, { message: "custom refusal", found: 42 });
    expectFormat(() => {
      throw unreadableRow(FILE, TABLE, "carries status as 7, not valid", 7);
    }, {
      message:
        `graph-store: a ${TABLE} row of ${FILE} carries status as 7, not valid ` +
        "— refusing to read it approximately",
      found: 7,
    });
    expectFormat(() => {
      throw unreadableRecord(
        FILE,
        'the execution binding for effect "effect-1"',
        "carries state 7, which is invalid",
        7,
      );
    }, {
      message:
        'graph-store: the execution binding for effect "effect-1" carries state 7, ' +
        "which is invalid — refusing to read it approximately",
      found: 7,
    });
  });
});

describe("row readers", () => {
  it("refuses non-rows with each reader wording", () => {
    expectFormat(() => asRow("row", FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        'the driver answered "row" instead of a row',
      found: undefined,
    });
    expectFormat(() => asStoreRow([], FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} is not a row — refusing to read it approximately`,
      found: [],
    });
    expect(asRow({ graph_id: "g" }, FILE, TABLE)).toEqual({ graph_id: "g" });
    expect(asStoreRow({ graph_id: "g" }, FILE, TABLE)).toEqual({ graph_id: "g" });
  });

  it("reads required text with both wordings and the offending value", () => {
    const row = { graph_id: "g" };
    expect(readText(row, "graph_id", FILE, TABLE)).toBe("g");
    expect(readStoreText(row, "graph_id", FILE, TABLE)).toBe("g");
    for (const value of [undefined, null, "", 7]) {
      const bad = { graph_id: value };
      expectFormat(() => readText(bad, "graph_id", FILE, TABLE), {
        message:
          `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
          `graph_id is ${describeValue(value)}, not a non-empty string`,
        found: undefined,
      });
      const strict = formatRefusal(() => readStoreText(bad, "graph_id", FILE, TABLE));
      expect(strict.path).toBe(FILE);
      expect(strict.found).toBe(value);
      expect(strict.message).toContain("carries graph_id as");
      expect(strict.message).toContain("not a non-empty string");
      expect(strict.message).toContain("refusing to read it approximately");
    }
  });

  it("reads timestamps and integers with the shared predicates", () => {
    expect(readEpoch({ at: 5 }, "at", FILE, TABLE)).toBe(5);
    expect(readStoreEpoch({ at: 5 }, "at", FILE, TABLE)).toBe(5);
    expect(readStoreInteger({ count: -2 }, "count", FILE, TABLE)).toBe(-2);
    expect(readOptionalStoreEpoch({ at: null }, "at", FILE, TABLE)).toBeUndefined();
    expect(readOptionalStoreEpoch({ at: 9 }, "at", FILE, TABLE)).toBe(9);
    expect(readOptionalStoreText({ agent: null }, "agent", FILE, TABLE)).toBeUndefined();
    expect(readOptionalStoreText({ agent: "worker" }, "agent", FILE, TABLE)).toBe("worker");
    expect(readOptionalStoreInteger({ generation: null }, "generation", FILE, TABLE)).toBeUndefined();
    expect(readOptionalStoreInteger({ generation: 3 }, "generation", FILE, TABLE)).toBe(3);
    for (const [run, column] of [
      [() => readOptionalStoreText({}, "agent", FILE, TABLE), "agent"],
      [() => readOptionalStoreEpoch({}, "at", FILE, TABLE), "at"],
      [() => readOptionalStoreInteger({}, "generation", FILE, TABLE), "generation"],
    ] as const) {
      const missing = formatRefusal(run);
      expect(missing.problem).toBe("malformed-row");
      expect(missing.message).toContain("missing the " + column + " column");
    }
    for (const [run, column] of [
      [() => readOptionalStoreText({ agent: undefined }, "agent", FILE, TABLE), "agent"],
      [() => readOptionalStoreEpoch({ at: undefined }, "at", FILE, TABLE), "at"],
      [() => readOptionalStoreInteger({ generation: undefined }, "generation", FILE, TABLE), "generation"],
    ] as const) {
      const error = formatRefusal(run);
      expect(error.found).toBe(undefined);
      expect(error.message).toContain(column);
    }
    const badInteger = formatRefusal(() =>
      readOptionalStoreInteger({ generation: 1.5 }, "generation", FILE, TABLE),
    );
    expect(badInteger.found).toBe(1.5);
    expect(badInteger.message).toContain("not a safe integer");

    expectFormat(() => readEpoch({ at: 1.5 }, "at", FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        "at is 1.5, not epoch milliseconds (a safe integer)",
      found: undefined,
    });
    const strictEpoch = formatRefusal(() => readStoreEpoch({ at: "5" }, "at", FILE, TABLE));
    expect(strictEpoch.found).toBe("5");
    expect(strictEpoch.message).toContain("carries at as \"5\", not epoch milliseconds");
    const safeInteger = formatRefusal(() => readStoreInteger({ n: 1.5 }, "n", FILE, TABLE));
    expect(safeInteger.found).toBe(1.5);
    expect(safeInteger.message).toContain("not a safe integer");
    const optional = formatRefusal(() => readOptionalStoreText({ agent: "" }, "agent", FILE, TABLE));
    expect(optional.found).toBe("");
    expect(optional.message).toContain("not a non-empty string");
  });

  it("parses JSON columns and classifies malformed JSON with each wording", () => {
    const row = { payload: '{"ok":true}', broken: "{nope" };
    expect(readJsonBody(row, "payload", FILE, TABLE)).toEqual({ ok: true });
    expect(readStoreJson(row, "payload", FILE, TABLE)).toEqual({ ok: true });

    const record = formatRefusal(() => readJsonBody(row, "broken", FILE, TABLE));
    expect(record.found).toBeUndefined();
    expect(record.message).toContain("broken is not readable JSON (");
    const strict = formatRefusal(() => readStoreJson(row, "broken", FILE, TABLE));
    expect(strict.found).toBe("{nope");
    expect(strict.message).toContain(
      "carries broken that is not readable JSON (",
    );
    expect(strict.message).toContain("refusing to read it approximately");
  });

  it("validates counts and amounts without floating or negative drift", () => {
    expect(readCount({ n: 0 }, "n", FILE, TABLE)).toBe(0);
    expect(readAmount({ amount: 0.25 }, "amount", FILE, TABLE)).toBe(0.25);
    expect(readOptionalAmount({ checked: null }, "checked", FILE, TABLE)).toBeUndefined();
    expectFormat(() => readCount({ n: -1 }, "n", FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        "n is -1, not a non-negative safe integer",
      found: undefined,
    });
    expectFormat(() => readCount({ n: 1.5 }, "n", FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        "n is 1.5, not a non-negative safe integer",
      found: undefined,
    });
    expectFormat(() => readOptionalAmount({ amount: -1 }, "amount", FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        "amount is -1, not a finite non-negative number",
      found: undefined,
    });
    expectFormat(() => readAmount({ amount: null }, "amount", FILE, TABLE), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        "amount is null where a value is required",
      found: undefined,
    });
  });

  it("checks closed vocabularies through one membership reader", () => {
    const allowed = ["pending", "approved"] as const;
    expect(readClosedText({ status: "approved" }, "status", allowed, FILE, TABLE,
      () => "unused")).toBe("approved");
    expect(readStoreClosedText({ status: "pending" }, "status", allowed, FILE, TABLE,
      () => "unused")).toBe("pending");
    expectFormat(() => readClosedText(
      { status: "other" },
      "status",
      allowed,
      FILE,
      TABLE,
      (value) => `status is ${JSON.stringify(value)}, not a closed status`,
    ), {
      message:
        `graph-store: a ${TABLE} row of ${FILE} violates the record model: ` +
        'status is "other", not a closed status',
      found: undefined,
    });
    const strict = formatRefusal(() => readStoreClosedText(
      { status: "other" },
      "status",
      allowed,
      FILE,
      TABLE,
      (value) => `carries a status of ${JSON.stringify(value)}, not recorded`,
    ));
    expect(strict.found).toBe("other");
    expect(strict.message).toContain('carries a status of "other", not recorded');
    expect(strict.message).toContain("refusing to read it approximately");
  });

  it("accepts only exact closed-key records as envelopes", () => {
    expect(isClosedRecord({ kind: "absent" }, ["kind"])).toBe(true);
    expect(isClosedRecord({ kind: "value", value: null }, ["kind", "value"])).toBe(true);
    expect(isClosedRecord({ kind: "absent", extra: true }, ["kind"])).toBe(false);
    expect(isClosedRecord({}, ["kind"])).toBe(false);
    expect(isClosedRecord([], ["kind"])).toBe(false);
    expect(isClosedRecord(null, ["kind"])).toBe(false);
    expect(isClosedRecord("record", ["kind"])).toBe(false);
  });
});

describe("write-shape refusals", () => {
  it("classifies ledger and store identifier refusals with their problem codes", () => {
    const ledger = writeRefusal(() =>
      requireIdentifier("", "receipt.graphId"));
    expect(ledger.problem).toBe("invalid-batch");
    expect(ledger.message).toBe(
      'acceptance-ledger: receipt.graphId is "", not a non-empty identifier — the batch was not written',
    );
    const custom = writeRefusal(() =>
      requireIdentifier(7, "budget.graphId", "invalid-record", "the budget row was refused", "graph-store"));
    expect(custom.problem).toBe("invalid-record");
    expect(custom.message).toBe(
      "graph-store: budget.graphId is 7, not a non-empty identifier — the budget row was refused",
    );
    const store = writeRefusal(() =>
      requireStoreIdentifier("", "approval.graphId"));
    expect(store.problem).toBe("invalid-record");
    expect(store.message).toBe(
      'graph-store: approval.graphId is "", not a non-empty identifier — the record was not written',
    );
  });

  it("classifies epoch refusals with their problem codes", () => {
    const ledger = writeRefusal(() =>
      requireEpoch("now", "receipt.committedAt"));
    expect(ledger.problem).toBe("invalid-batch");
    expect(ledger.message).toBe(
      'acceptance-ledger: receipt.committedAt is "now", not epoch milliseconds (a safe integer) — the batch was not written',
    );
    const state = writeRefusal(() =>
      requireEpoch(1.5, "graphState.updatedAt", "invalid-graph-state", "the state was not written"));
    expect(state.problem).toBe("invalid-graph-state");
    expect(state.message).toBe(
      "acceptance-ledger: graphState.updatedAt is 1.5, not epoch milliseconds (a safe integer) — the state was not written",
    );
    const store = writeRefusal(() =>
      requireStoreEpoch(null, "run.startedAt"));
    expect(store.problem).toBe("invalid-record");
    expect(store.message).toBe(
      "graph-store: run.startedAt is null, not epoch milliseconds (a safe integer) — the record was not written",
    );
    expect(() => requireStoreIdentifier("ok", "field")).not.toThrow();
    expect(() => requireStoreEpoch(10, "field")).not.toThrow();
  });
});
