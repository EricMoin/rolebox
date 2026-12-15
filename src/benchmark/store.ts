import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDatabaseSync, type DatabaseDriver } from "../memory/db-driver.ts";
import { canonicalJson } from "./digest.ts";
import type { BenchmarkRunRecord, BenchmarkTrial } from "./types.ts";
import { parseBenchmarkRunRecord } from "./report.ts";

export class BenchmarkStore {
  private readonly db: DatabaseDriver;

  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = createDatabaseSync(join(directory, "benchmark.sqlite"));
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
    this.db.exec("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS trials (run_id TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (run_id, id));");
  }

  create(record: BenchmarkRunRecord): void {
    this.db.run("INSERT INTO runs (id, body) VALUES (?, ?)", record.id, JSON.stringify(record));
  }

  recordTrial(runId: string, trial: BenchmarkTrial): void {
    this.db.run("INSERT INTO trials (run_id, id, body) VALUES (?, ?, ?)", runId, trial.id, JSON.stringify(trial));
  }

  /** Replace one existing trial row atomically (resume rerun; primary key unchanged). */
  replaceTrial(runId: string, trial: BenchmarkTrial): void {
    this.db.transaction(() => {
      this.db.run("DELETE FROM trials WHERE run_id = ? AND id = ?", runId, trial.id);
      this.db.run("INSERT INTO trials (run_id, id, body) VALUES (?, ?, ?)", runId, trial.id, JSON.stringify(trial));
    })();
  }

  /** Persist run-level metadata (budget/progress) without touching trial rows. */
  updateRun(record: BenchmarkRunRecord): void {
    this.db.transaction(() => {
      this.db.run("UPDATE runs SET body = ? WHERE id = ?", JSON.stringify({ ...record, trials: [] }), record.id);
    })();
  }

  finish(record: BenchmarkRunRecord): void {
    this.db.transaction(() => {
      this.db.run("UPDATE runs SET body = ? WHERE id = ?", JSON.stringify({ ...record, trials: [] }), record.id);
    })();
    const temp = join(this.directory, ".run.json.tmp");
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, join(this.directory, "run.json"));
  }

  close(): void { this.db.close(); }
}

interface RawRunRead {
  raw: Record<string, unknown>;
  db: DatabaseDriver;
}

function openRawRun(directory: string, errorMessage: string): RawRunRead {
  const db = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
  try {
    const rows = db.query("SELECT body FROM runs").all() as Array<{ body: string }>;
    if (rows.length !== 1) throw new Error(errorMessage);
    const raw = JSON.parse(rows[0]!.body) as Record<string, unknown>;
    return { raw, db };
  } catch (error) {
    db.close();
    if (error instanceof Error && error.message === errorMessage) throw error;
    throw new Error(errorMessage);
  }
}

function readTrials(db: DatabaseDriver, runId: string): BenchmarkTrial[] {
  return (db.query("SELECT body FROM trials WHERE run_id = ? ORDER BY id").all(runId) as Array<{ body: string }>)
    .map(row => JSON.parse(row.body) as BenchmarkTrial);
}

export function readBenchmarkRun(directory: string): BenchmarkRunRecord {
  const db = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
  try {
    const rows = db.query("SELECT body FROM runs").all() as Array<{ body: string }>;
    if (rows.length !== 1) throw new Error("Expected exactly one benchmark run");
    const raw = JSON.parse(rows[0].body) as Record<string, unknown>;
    if (raw.schemaVersion === 1) throw new Error("Run records from schema v1 are not readable; re-run under v2 and recreate baselines");
    if (raw.schemaVersion !== 2) throw new Error("Unsupported benchmark result schema");
    if (typeof raw.id !== "string" || !Array.isArray(raw.caseIds) || !Number.isInteger(raw.plannedTrials)) {
      throw new Error("Unsupported benchmark result schema");
    }
    const run = raw as unknown as BenchmarkRunRecord;
    run.trials = readTrials(db, run.id);
    if (run.status === "running") run.status = "incomplete";
    return parseBenchmarkRunRecord(run);
  } finally { db.close(); }
}

export interface BenchmarkRunState {
  record: BenchmarkRunRecord;
  /** Stored status preserved (may be "running"). */
  storedStatus: "running" | "completed" | "incomplete";
  runJsonPresent: boolean;
  /** Diagnostic only; SQLite is authoritative. */
  runJsonConsistent: boolean;
}

const resumeReadError = "Benchmark resume could not read the saved run.";

export function readBenchmarkRunState(directory: string): BenchmarkRunState {
  let opened: RawRunRead;
  try {
    opened = openRawRun(directory, resumeReadError);
  } catch (error) {
    if (error instanceof Error && error.message === resumeReadError) throw error;
    throw new Error(resumeReadError);
  }
  const { raw, db } = opened;
  try {
    if (raw.schemaVersion === 1) throw new Error("Run records from schema v1 are not readable; re-run under v2 and recreate baselines");
    if (raw.schemaVersion !== 2) throw new Error("Unsupported benchmark result schema");
    if (typeof raw.id !== "string" || !Array.isArray(raw.caseIds) || !Number.isInteger(raw.plannedTrials)) {
      throw new Error("Unsupported benchmark result schema");
    }
    const run = raw as unknown as BenchmarkRunRecord;
    let trials: BenchmarkTrial[];
    try {
      trials = readTrials(db, run.id);
    } catch {
      throw new Error(resumeReadError);
    }
    run.trials = trials;
    if (run.status !== "running" && run.status !== "completed" && run.status !== "incomplete") {
      throw new Error("Unsupported benchmark result schema");
    }
    const storedStatus = run.status;
    const record = parseBenchmarkRunRecord(run);
    const runJsonPath = join(directory, "run.json");
    const runJsonPresent = existsSync(runJsonPath);
    let runJsonConsistent = false;
    if (runJsonPresent) {
      try {
        const storedJson = JSON.parse(readFileSync(runJsonPath, "utf8")) as unknown;
        runJsonConsistent = canonicalJson(storedJson) === canonicalJson(record);
      } catch {
        runJsonConsistent = false;
      }
    }
    return { record, storedStatus, runJsonPresent, runJsonConsistent };
  } finally {
    db.close();
  }
}
