import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabaseSync, type DatabaseDriver } from "../../src/memory/db-driver.ts";
import { ensureMemorySchema, hasCurrentMemorySchema } from "../../src/memory/schema.ts";

function countingDriver(inner: DatabaseDriver): { driver: DatabaseDriver; transactions: () => number } {
  let transactions = 0;
  const driver: DatabaseDriver = {
    exec: sql => inner.exec(sql),
    run: (sql, ...params) => inner.run(sql, ...params),
    query: sql => inner.query(sql),
    transaction: (fn, mode) => {
      transactions += 1;
      return inner.transaction(fn, mode);
    },
    close: () => inner.close(),
  };
  return { driver, transactions: () => transactions };
}

describe("memory schema initialization", () => {
  let directory: string;
  let dbPath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "rolebox-memory-schema-"));
    dbPath = join(directory, "memory.db");
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("initializes a fresh database and is a read-only no-op afterwards", () => {
    const raw = createDatabaseSync(dbPath);
    const counted = countingDriver(raw);
    try {
      expect(hasCurrentMemorySchema(counted.driver)).toBe(false);
      ensureMemorySchema(counted.driver);
      expect(counted.transactions()).toBe(1);
      expect(hasCurrentMemorySchema(counted.driver)).toBe(true);

      ensureMemorySchema(counted.driver);
      ensureMemorySchema(counted.driver);
      expect(counted.transactions()).toBe(1);
    } finally {
      raw.close();
    }
  });

  it("detects a schema-qualified attached database read-only", () => {
    const setup = createDatabaseSync(dbPath);
    try {
      ensureMemorySchema(setup);
    } finally {
      setup.close();
    }
    const main = createDatabaseSync(":memory:");
    try {
      main.run("ATTACH DATABASE ? AS project", dbPath);
      expect(hasCurrentMemorySchema(main, "project")).toBe(true);
    } finally {
      main.close();
    }
  });
});
