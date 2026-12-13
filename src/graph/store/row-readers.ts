// ── Row, envelope and shape readers shared by the store's table modules ─────
//
// One architecture for reading untrusted SQLite answers:
// - every refusal is classified here (record-model row vs unreadable row vs
//   write validation), so wording/found/problem policy lives in one place;
// - one generic implementation per primitive serves both refusal wordings,
//   keeping the existing observable messages of the ledger/budget readers and
//   the host-record readers unchanged;
// - closed vocabularies and exact-key envelopes are checked without trusting
//   the row or the decoded JSON body.

import { describeValue, hasExactKeys, isRecord } from "../domain/reading.ts";
import { errorText } from "../../utils/error-text.ts";
import {
  GraphStoreFormatError,
  GraphStoreWriteError,
  type GraphStoreWriteProblem,
} from "./errors.ts";
import { GRAPH_STORE_FORMAT_VERSION } from "./schema.ts";

// ── Malformed-row error classification ─────────────────────────────────────

/**
 * Build one malformed-row format refusal with an explicit message and the
 * offending value. Every malformed-row refusal in the store routes through
 * this constructor so `problem`, `path` and `supported` stay uniform.
 */
export function malformedRowRefusal(
  path: string,
  message: string,
  found: unknown = undefined,
): GraphStoreFormatError {
  return new GraphStoreFormatError(
    "malformed-row",
    path,
    message,
    found,
    GRAPH_STORE_FORMAT_VERSION,
  );
}

/** Refuse one row that violates the record model (a hand-edited or foreign file). */
export function malformedRow(
  path: string,
  table: string,
  detail: string,
): GraphStoreFormatError {
  return malformedRowRefusal(
    path,
    `graph-store: a ${table} row of ${path} violates the record model: ${detail}`,
  );
}

/** Refuse one unreadable row detail while keeping the offending value. */
export function unreadableRow(
  path: string,
  table: string,
  detail: string,
  found: unknown,
): GraphStoreFormatError {
  return malformedRowRefusal(
    path,
    `graph-store: a ${table} row of ${path} ${detail} — refusing to read it approximately`,
    found,
  );
}

/** Refuse one unreadable non-row record (an execution binding projection). */
export function unreadableRecord(
  path: string,
  subject: string,
  detail: string,
  found: unknown,
): GraphStoreFormatError {
  return malformedRowRefusal(
    path,
    `graph-store: ${subject} ${detail} — refusing to read it approximately`,
    found,
  );
}

// ── Row readers ─────────────────────────────────────────────────────────────

/** The two established row-reader refusal wordings. */
type RowReaderStyle = "record-model" | "unreadable";

function refuseRow(
  style: RowReaderStyle,
  path: string,
  table: string,
  recordModelDetail: string,
  unreadableDetail: string,
  found: unknown,
): GraphStoreFormatError {
  return style === "record-model"
    ? malformedRow(path, table, recordModelDetail)
    : unreadableRow(path, table, unreadableDetail, found);
}

function readRowValue(
  value: unknown,
  path: string,
  table: string,
  style: RowReaderStyle,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw refuseRow(
      style,
      path,
      table,
      `the driver answered ${describeValue(value)} instead of a row`,
      "is not a row",
      value,
    );
  }
  return value;
}

/** Read one row-shaped answer, or refuse what the driver returned instead. */
export function asRow(
  value: unknown,
  path: string,
  table: string,
): Record<string, unknown> {
  return readRowValue(value, path, table, "record-model");
}

/** Read one host-record row, or refuse what the driver returned instead. */
export function asStoreRow(
  value: unknown,
  path: string,
  table: string,
): Record<string, unknown> {
  return readRowValue(value, path, table, "unreadable");
}

function readTextValue(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
  style: RowReaderStyle,
): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw refuseRow(
      style,
      path,
      table,
      `${column} is ${describeValue(value)}, not a non-empty string`,
      `carries ${column} as ${describeValue(value)}, not a non-empty string`,
      value,
    );
  }
  return value;
}

/** Read one TEXT column as a non-empty string. */
export function readText(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): string {
  return readTextValue(row, column, path, table, "record-model");
}

/** Read one TEXT column as a non-empty string, refusing the raw value. */
export function readStoreText(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): string {
  return readTextValue(row, column, path, table, "unreadable");
}

function readEpochValue(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
  style: RowReaderStyle,
): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw refuseRow(
      style,
      path,
      table,
      `${column} is ${describeValue(value)}, not epoch milliseconds (a safe integer)`,
      `carries ${column} as ${describeValue(value)}, not epoch milliseconds`,
      value,
    );
  }
  return value;
}

/** Read one INTEGER column as epoch milliseconds. */
export function readEpoch(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  return readEpochValue(row, column, path, table, "record-model");
}

/** Read one INTEGER column as epoch milliseconds, refusing the raw value. */
export function readStoreEpoch(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  return readEpochValue(row, column, path, table, "unreadable");
}

/**
 * Refuse a row object that does not carry the named column at all.
 *
 * A missing column is a SELECT/row-shape defect, NOT SQL NULL; distinguishing
 * the two keeps a dropped column from being silently read as "no value".
 */
function requireStoreColumn(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(row, column)) {
    throw unreadableRow(path, table, `is missing the ${column} column`, undefined);
  }
}

/** Read one nullable INTEGER timestamp, or `undefined` when SQL NULL. */
export function readOptionalStoreEpoch(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number | undefined {
  requireStoreColumn(row, column, path, table);
  const value = row[column];
  if (value === null) return undefined;
  return readEpochValue(row, column, path, table, "unreadable");
}

/** Read one nullable non-epoch INTEGER, or `undefined` when SQL NULL. */
export function readOptionalStoreInteger(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number | undefined {
  requireStoreColumn(row, column, path, table);
  if (row[column] === null) return undefined;
  return readStoreInteger(row, column, path, table);
}

/** Read one INTEGER column that is not a timestamp, or refuse it by name. */
export function readStoreInteger(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw unreadableRow(
      path,
      table,
      `carries ${column} as ${describeValue(value)}, not a safe integer`,
      value,
    );
  }
  return value;
}

/** Read one nullable TEXT column, or `undefined` when SQL NULL. */
export function readOptionalStoreText(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): string | undefined {
  requireStoreColumn(row, column, path, table);
  const value = row[column];
  if (value === null) return undefined;
  return readTextValue(row, column, path, table, "unreadable");
}

function readJsonValue(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
  style: RowReaderStyle,
): unknown {
  const text = readTextValue(row, column, path, table, style);
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw refuseRow(
      style,
      path,
      table,
      `${column} is not readable JSON (${errorText(error)})`,
      `carries ${column} that is not readable JSON (${errorText(error)})`,
      text,
    );
  }
}

/** Read one JSON body column and parse its TEXT value. */
export function readJsonBody(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): unknown {
  return readJsonValue(row, column, path, table, "record-model");
}

/** Read one JSON body column and parse its TEXT value, refusing the raw text. */
export function readStoreJson(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): unknown {
  return readJsonValue(row, column, path, table, "unreadable");
}

/** One INTEGER column as a non-negative safe integer. */
export function readCount(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  const value = row[column];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw malformedRow(
      path,
      table,
      `${column} is ${describeValue(value)}, not a non-negative safe integer`,
    );
  }
  return value;
}

/** One nullable numeric column: absent stays absent, a value must be finite. */
export function readOptionalAmount(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number | undefined {
  const value = row[column];
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw malformedRow(
      path,
      table,
      `${column} is ${describeValue(value)}, not a finite non-negative number`,
    );
  }
  return value;
}

/** One required numeric column. */
export function readAmount(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): number {
  const value = readOptionalAmount(row, column, path, table);
  if (value === undefined) {
    throw malformedRow(path, table, `${column} is null where a value is required`);
  }
  return value;
}

// ── Closed vocabularies and exact-key envelopes ────────────────────────────

/**
 * Read one column as a member of the closed vocabulary this format writes.
 *
 * `invalidDetail` owns the shape-specific refusal wording, so each table keeps
 * its named expectation while membership and error classification stay here.
 */
function readClosedValue<T extends string>(
  row: Record<string, unknown>,
  column: string,
  allowed: readonly T[],
  path: string,
  table: string,
  style: RowReaderStyle,
  invalidDetail: (value: unknown) => string,
): T {
  const value = row[column];
  const match = allowed.find((entry) => entry === value);
  if (match !== undefined) return match;
  const detail = invalidDetail(value);
  throw style === "record-model"
    ? malformedRow(path, table, detail)
    : unreadableRow(path, table, detail, value);
}

/** Read one column as the closed vocabulary the record model writes. */
export function readClosedText<T extends string>(
  row: Record<string, unknown>,
  column: string,
  allowed: readonly T[],
  path: string,
  table: string,
  invalidDetail: (value: unknown) => string,
): T {
  return readClosedValue(
    row,
    column,
    allowed,
    path,
    table,
    "record-model",
    invalidDetail,
  );
}

/** Read one column as the closed vocabulary the host rows write. */
export function readStoreClosedText<T extends string>(
  row: Record<string, unknown>,
  column: string,
  allowed: readonly T[],
  path: string,
  table: string,
  invalidDetail: (value: unknown) => string,
): T {
  return readClosedValue(
    row,
    column,
    allowed,
    path,
    table,
    "unreadable",
    invalidDetail,
  );
}

/**
 * Whether one untrusted JSON value is a record carrying exactly `keys` — no
 * more, no fewer. Strict closed-key envelopes use this instead of asserting a
 * record type over parsed JSON.
 */
export function isClosedRecord(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return isRecord(value) && hasExactKeys(value, keys);
}

// ── Write-shape refusals ────────────────────────────────────────────────────

/** Refuse a field that is not a non-empty identifier. */
export function requireIdentifier(
  value: unknown,
  field: string,
  problem: GraphStoreWriteProblem = "invalid-batch",
  consequence = "the batch was not written",
  lead: "acceptance-ledger" | "graph-store" = "acceptance-ledger",
): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new GraphStoreWriteError(
      problem,
      `${lead}: ${field} is ${describeValue(value)}, not a non-empty identifier — ${consequence}`,
    );
  }
  return value;
}

/** Refuse a store record field that is not a non-empty identifier. */
export function requireStoreIdentifier(value: unknown, field: string): void {
  requireIdentifier(
    value,
    field,
    "invalid-record",
    "the record was not written",
    "graph-store",
  );
}

function requireEpochValue(
  value: unknown,
  field: string,
  problem: "invalid-batch" | "invalid-graph-state" | "invalid-effect" | "invalid-record",
  consequence: string,
  lead: "acceptance-ledger" | "graph-store",
): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GraphStoreWriteError(
      problem,
      `${lead}: ${field} is ${describeValue(value)}, not epoch milliseconds (a safe integer) — ${consequence}`,
    );
  }
}

/** Refuse a ledger timestamp that is not epoch milliseconds. */
export function requireEpoch(
  value: unknown,
  field: string,
  problem: "invalid-batch" | "invalid-graph-state" | "invalid-effect" | "invalid-record" =
    "invalid-batch",
  consequence = "the batch was not written",
): void {
  requireEpochValue(value, field, problem, consequence, "acceptance-ledger");
}

/** Refuse a store record timestamp that is not epoch milliseconds. */
export function requireStoreEpoch(value: unknown, field: string): void {
  requireEpochValue(
    value,
    field,
    "invalid-record",
    "the record was not written",
    "graph-store",
  );
}
