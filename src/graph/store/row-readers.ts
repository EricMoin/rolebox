// ── Row readers shared by the store's table modules ─────────────────────────

import { describeValue } from "../domain/reading.ts";
import { GraphStoreWriteError, type GraphStoreWriteProblem } from "./errors.ts";
import { malformedRow } from "./format.ts";

/** Read one row-shaped answer, or refuse what the driver returned instead. */
export function asRow(
  value: unknown,
  path: string,
  table: string,
): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw malformedRow(
      path,
      table,
      `the driver answered ${describeValue(value)} instead of a row`,
    );
  }
  return value as Record<string, unknown>;
}

/** Read one TEXT column as a non-empty string. */
export function readText(
  row: Record<string, unknown>,
  column: string,
  path: string,
  table: string,
): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw malformedRow(
      path,
      table,
      `${column} is ${describeValue(value)}, not a non-empty string`,
    );
  }
  return value;
}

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
