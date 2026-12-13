import { describe, expect, it } from "vitest";
import { createDatabaseSync } from "../../../src/memory/db-driver.ts";
import { GraphStoreFormatError } from "../../../src/graph/store/errors.ts";
import {
  initializeStore,
  requireTableShape,
  verifyStore,
} from "../../../src/graph/store/format.ts";
import { GRAPH_STORE_TABLES } from "../../../src/graph/store/schema.ts";

/** Rebuild one table under the same name with the provided CREATE TABLE SQL. */
function replaceTable(
  db: ReturnType<typeof createDatabaseSync>,
  table: string,
  replacementSql: string,
): void {
  const backup = table + "_old";
  db.exec(`ALTER TABLE ${table} RENAME TO ${backup}`);
  try {
    db.exec(replacementSql);
  } catch (error) {
    db.exec(`ALTER TABLE ${backup} RENAME TO ${table}`);
    throw error;
  }
  db.exec(`DROP TABLE ${backup}`);
}

function expectIncomplete(run: () => void): GraphStoreFormatError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(GraphStoreFormatError);
    const refusal = error as GraphStoreFormatError;
    expect(refusal.problem).toBe("incomplete-store");
    return refusal;
  }
  throw new Error("expected the format gate to refuse the reshaped table");
}

function storedTableSql(
  db: ReturnType<typeof createDatabaseSync>,
  table: string,
): string {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (typeof row !== "object" || row === null || !("sql" in row) || typeof row.sql !== "string") {
    throw new Error("fixture: no stored SQL for " + table);
  }
  return row.sql;
}

describe("format gate — CHECK and UNIQUE constraints are part of the table shape", () => {
  it("accepts the store initialized by this build", () => {
    const db = createDatabaseSync(":memory:");
    try {
      initializeStore(db, ":memory:");
      verifyStore(db, ":memory:");
      for (const role of Object.keys(GRAPH_STORE_TABLES) as Array<keyof typeof GRAPH_STORE_TABLES>) {
        requireTableShape(db, role, ":memory:");
      }
    } finally {
      db.close();
    }
  });

  it("refuses a table whose column CHECK constraint was dropped while columns match", () => {
    const db = createDatabaseSync(":memory:");
    try {
      initializeStore(db, ":memory:");
      const table = GRAPH_STORE_TABLES.receipts;
      // Same column names, types, NOT NULL and primary key as the format, but
      // the decision CHECK is missing.
      replaceTable(
        db,
        table,
        `CREATE TABLE ${table} (
           graph_id TEXT NOT NULL,
           attempt_id TEXT NOT NULL,
           submission_id TEXT NOT NULL,
           plan_revision TEXT NOT NULL,
           proposal_digest TEXT NOT NULL,
           decision TEXT NOT NULL,
           committed_at INTEGER NOT NULL,
           PRIMARY KEY (graph_id, attempt_id, submission_id)
         )`,
      );
      const refusal = expectIncomplete(() => verifyStore(db, ":memory:"));
      expect(refusal.message).toContain(table);
      expect(refusal.message).toContain("CHECK/UNIQUE");
    } finally {
      db.close();
    }
  });

  it("refuses a table that dropped its table-level UNIQUE constraint", () => {
    const db = createDatabaseSync(":memory:");
    try {
      initializeStore(db, ":memory:");
      const table = GRAPH_STORE_TABLES.runs;
      const original = storedTableSql(db, table);
      const withoutUnique = original.replace(/\n\s*UNIQUE \(graph_id, run_seq\),/, "");
      expect(withoutUnique).not.toBe(original);
      replaceTable(db, table, withoutUnique);
      const refusal = expectIncomplete(() => verifyStore(db, ":memory:"));
      expect(refusal.message).toContain(table);
      expect(refusal.message).toContain("CHECK/UNIQUE");
    } finally {
      db.close();
    }
  });

  it("refuses a table that dropped a table-level CHECK constraint", () => {
    const db = createDatabaseSync(":memory:");
    try {
      initializeStore(db, ":memory:");
      const table = GRAPH_STORE_TABLES.executions;
      const original = storedTableSql(db, table);
      const withoutCheck = original.replace(
        /,\n\s*CHECK \(\(state = 'created'\) = \(execution_id IS NOT NULL\)\)/,
        "",
      );
      expect(withoutCheck).not.toBe(original);
      replaceTable(db, table, withoutCheck);
      const refusal = expectIncomplete(() => requireTableShape(db, "executions", ":memory:"));
      expect(refusal.message).toContain(table);
    } finally {
      db.close();
    }
  });
});
