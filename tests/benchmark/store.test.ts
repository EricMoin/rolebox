import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BenchmarkStore, readBenchmarkRun, readBenchmarkRunState } from "../../src/benchmark/store.ts";
import type { BenchmarkRunRecord, BenchmarkTrial } from "../../src/benchmark/types.ts";
import { completedResult, judgeAssertion, matrixRunRecord, observations, role, runRecord, trial } from "./fixtures/records.ts";
import { summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import { createDatabaseSync } from "../../src/memory/db-driver.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
describe("benchmark durable records", () => {
  it("retains committed trials after an interrupted run and rejects duplicate settlement", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-test-")); roots.push(directory);
    const run: BenchmarkRunRecord = {
      ...runRecord([], {
        id: "run", suiteId: "suite", suiteDigest: "a".repeat(64), caseIds: ["case"], repetitions: 1, plannedTrials: 1,
        status: "running",
      }),
      status: "running",
    };
    const trial: BenchmarkTrial = {
      id: "0", caseId: "case", repetition: 0,
      grade: { verdict: "unscored", assertions: [] },
      result: { ...completedResult({ observations: observations() }), status: "infra_error", turns: [], output: "", stopReason: "not_started" },
    };
    const store = new BenchmarkStore(directory);
    try { store.create(run); store.recordTrial(run.id, trial); expect(() => store.recordTrial(run.id, trial)).toThrow(); }
    finally { store.close(); }
    const recovered = readBenchmarkRun(directory);
    expect(recovered.status).toBe("incomplete");
    expect(recovered.trials).toEqual([trial]);
    expect(recovered.roles).toEqual([role("example-role")]);
  });

  it("rejects a v1 run record on read with the migration message", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-v1-test-")); roots.push(directory);
    const run = runRecord([]);
    const store = new BenchmarkStore(directory);
    try {
      store.create({ ...run, schemaVersion: 1 } as unknown as BenchmarkRunRecord);
      store.finish({ ...run, schemaVersion: 1 } as unknown as BenchmarkRunRecord);
    } finally { store.close(); }
    expect(() => readBenchmarkRun(directory)).toThrow("schema v1");
  });

  it("rejects a v2 record whose saved trial evidence no longer validates", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-corrupt-test-")); roots.push(directory);
    const run = runRecord([], { caseIds: ["case"], repetitions: 1, plannedTrials: 1 });
    const trial: BenchmarkTrial = {
      id: "0", caseId: "case", repetition: 0,
      grade: { verdict: "pass", assertions: [{ kind: "equals", passed: true }] },
      result: completedResult({ output: "other", turns: [{ index: 0, output: "expected", chars: 8, truncated: false }] }),
    };
    const store = new BenchmarkStore(directory);
    try {
      store.create(run);
      store.recordTrial(run.id, trial);
      store.finish(run);
    } finally { store.close(); }
    expect(() => readBenchmarkRun(directory)).toThrow("final driven turn");
  });
});


describe("benchmark matrix durable records", () => {
  it("round-trips candidate trials through SQLite and run.json without a schema change", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-matrix-test-")); roots.push(directory);
    const run = matrixRunRecord({
      id: "matrix-run", caseIds: ["case"], repetitions: 2,
      candidates: [{ id: "alpha" }, { id: "beta" }],
      judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 },
      caseJudgeAssertions: { case: 1 },
      trial: (value) => {
        value.grade = {
          verdict: "pass",
          assertions: [judgeAssertion(0.8)],
        };
      },
    });
    expect(run.trials).toHaveLength(4);
    const store = new BenchmarkStore(directory);
    try {
      store.create({ ...run, status: "running", trials: [] });
      for (const item of run.trials) store.recordTrial(run.id, item);
      store.finish(run);
    } finally { store.close(); }
    const recovered = readBenchmarkRun(directory);
    expect(recovered).toEqual(run);
    expect(recovered.trials.map((item) => item.candidateId)).toEqual(["alpha", "alpha", "beta", "beta"]);
    expect(recovered.caseJudgeAssertions).toEqual({ case: 1 });
    expect(JSON.parse(await readFile(join(directory, "run.json"), "utf8"))).toEqual(run);
    const db = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
    try {
      const trialColumns = db.query("SELECT name FROM pragma_table_info('trials') AS info ORDER BY cid").all() as Array<{ name: string }>;
      const runColumns = db.query("SELECT name FROM pragma_table_info('runs') AS info ORDER BY cid").all() as Array<{ name: string }>;
      expect(trialColumns.map((column) => column.name)).toEqual(["run_id", "id", "body"]);
      expect(runColumns.map((column) => column.name)).toEqual(["id", "body"]);
      expect(db.query("SELECT COUNT(*) AS count FROM trials").get()).toEqual({ count: 4 });
      expect(db.query("SELECT id, body FROM trials ORDER BY id").all().map((row: any) => {
        const body = JSON.parse(row.body) as BenchmarkTrial;
        return [row.id, body.candidateId, body.caseId, body.repetition];
      })).toEqual([
        ["000000", "alpha", "case", 0],
        ["000001", "alpha", "case", 1],
        ["000002", "beta", "case", 0],
        ["000003", "beta", "case", 1],
      ]);
    } finally { db.close(); }
    const summary = summarizeBenchmarkRun(recovered);
    expect(summary.candidates?.map((entry) => entry.candidateId)).toEqual(["alpha", "beta"]);
    expect(summary.successRate).toBe(1);
    expect(summary.judgeScore).toMatchObject({
      eligible: true, declaredAssertions: 4, scoredAssertions: 4, assertionCoverage: 1,
      observedScore: 0.8, score: 0.8, complete: true,
    });
  });

  it("keeps pre-P1 v2 records readable and derives their judge scores without rewriting evidence", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-legacy-test-")); roots.push(directory);
    // A P0-era v2 record: no caseJudgeAssertions, no candidates, no schedule.
    const legacy = runRecord([{
      id: "0", caseId: "case", repetition: 0,
      result: completedResult({ output: "expected" }),
      grade: {
        verdict: "pass",
        assertions: [{
          kind: "llm_judge", passed: true,
          judge: {
            verdict: "pass", score: 0.75, reason: "Good.", evidence: [],
            outputDigest: "e".repeat(64), inputTruncated: false,
          },
        }],
      },
    }], {
      id: "legacy-run", caseIds: ["case"], repetitions: 1, plannedTrials: 1,
      judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 },
    });
    expect(legacy.caseJudgeAssertions).toBeUndefined();
    expect(legacy.candidates).toBeUndefined();
    expect(legacy.schedule).toBeUndefined();
    const store = new BenchmarkStore(directory);
    try {
      store.create({ ...legacy, status: "running", trials: [] });
      store.recordTrial(legacy.id, legacy.trials[0]!);
      store.finish(legacy);
    } finally { store.close(); }
    const recovered = readBenchmarkRun(directory);
    expect(recovered).toEqual(legacy);
    expect(recovered.trials[0]!.grade.assertions[0]!.judge?.score).toBe(0.75);
    const summary = summarizeBenchmarkRun(recovered);
    expect(summary.successRate).toBe(1);
    expect(summary.passedTrials).toBe(1);
    expect(summary.judgeScore).toMatchObject({
      provenance: "derived", eligible: true, declaredAssertions: 1, scoredAssertions: 1,
      assertionCoverage: 1, observedScore: 0.75, score: 0.75, complete: true,
    });
  });
});


describe("benchmark durable update and resume state", () => {
  it("updateRun persists run metadata without touching committed trial rows", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-update-")); roots.push(directory);
    const first = trial("one", 0, true);
    const second = trial("one", 1, false);
    const run = runRecord([], { id: "run-update", status: "running", completedAt: undefined });
    const store = new BenchmarkStore(directory);
    try {
      store.create(run);
      store.recordTrial(run.id, first);
      store.recordTrial(run.id, second);
      store.updateRun({
        ...run,
        budget: {
          limits: { inputTokens: 100 }, status: "within", elapsedMs: 42,
          observed: {
            target: { inputTokens: 10, outputTokens: 2, costUsd: null },
            judge: { inputTokens: null, outputTokens: null, costUsd: null },
            simulator: { inputTokens: null, outputTokens: null, costUsd: null },
            total: { inputTokens: 10, outputTokens: 2, costUsd: null },
          },
          coverage: {
            inputTokens: { status: "complete", knownEntries: 1, completeEntries: 1, partialEntries: 0, unknownEntries: 0 },
            outputTokens: { status: "complete", knownEntries: 1, completeEntries: 1, partialEntries: 0, unknownEntries: 0 },
            costUsd: { status: "complete", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 0 },
          },
          trials: { planned: 4, recorded: 2, started: 2, unstarted: 0, cancelled: 0 },
        },
      });
    } finally { store.close(); }
    const state = readBenchmarkRunState(directory);
    expect(state.storedStatus).toBe("running");
    expect(state.runJsonPresent).toBe(false);
    expect(state.runJsonConsistent).toBe(false);
    expect(state.record.budget).toMatchObject({ elapsedMs: 42, limits: { inputTokens: 100 }, status: "within" });
    expect(state.record.trials).toEqual([first, second].sort((left, right) => left.id.localeCompare(right.id)));
    // readBenchmarkRun keeps its historical running -> incomplete projection.
    expect(readBenchmarkRun(directory).status).toBe("incomplete");
    const db = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
    try {
      expect(db.query("SELECT COUNT(*) AS count FROM trials").get()).toEqual({ count: 2 });
      expect(db.query("SELECT COUNT(*) AS count FROM runs").get()).toEqual({ count: 1 });
    } finally { db.close(); }
  });

  it("replaceTrial replaces one row atomically without changing row counts or primary keys", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-replace-")); roots.push(directory);
    const original = trial("one", 0, true);
    const replacement = trial("one", 0, false, {
      result: completedResult({ output: "replacement output", durationMs: 99 }),
      grade: { verdict: "fail", assertions: [{ kind: "equals", passed: false }] },
    });
    const run = runRecord([], { id: "run-replace", status: "running", completedAt: undefined });
    const store = new BenchmarkStore(directory);
    try {
      store.create(run);
      store.recordTrial(run.id, original);
      store.replaceTrial(run.id, replacement);
      expect(() => store.recordTrial(run.id, replacement)).toThrow();
      // Replacing a row that does not exist inserts it once.
      const inserted = trial("one", 1, true);
      store.replaceTrial(run.id, inserted);
      store.finish({
        ...run, status: "incomplete", completedAt: "2026-10-22T00:00:02.000Z",
        trials: [replacement, inserted].sort((left, right) => left.id.localeCompare(right.id)),
      });
    } finally { store.close(); }
    const state = readBenchmarkRunState(directory);
    expect(state.storedStatus).toBe("incomplete");
    expect(state.runJsonPresent).toBe(true);
    expect(state.runJsonConsistent).toBe(true);
    expect(state.record.trials.map((item) => item.id)).toEqual([original.id, trial("one", 1, true).id].sort((left, right) => left.localeCompare(right)));
    expect(state.record.trials[0]!.result.output).toBe("replacement output");
    expect(state.record.trials[0]!.grade.verdict).toBe("fail");
  });

  it("reads raw running state, tolerates stale or corrupt run.json and rejects corrupt storage", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bench-store-state-")); roots.push(directory);
    const run = runRecord([], { id: "run-state", status: "running", completedAt: undefined });
    const store = new BenchmarkStore(directory);
    try {
      store.create(run);
      store.recordTrial(run.id, trial("one", 0, true));
    } finally { store.close(); }
    let state = readBenchmarkRunState(directory);
    expect(state.storedStatus).toBe("running");
    expect(state.runJsonPresent).toBe(false);
    // A stale run.json is a diagnostic only; SQLite remains authoritative.
    await writeFile(join(directory, "run.json"), "{not-json");
    state = readBenchmarkRunState(directory);
    expect(state.storedStatus).toBe("running");
    expect(state.runJsonPresent).toBe(true);
    expect(state.runJsonConsistent).toBe(false);
    expect(state.record.status).toBe("running");
    // Malformed trial JSON is rejected with the fixed resume read error.
    const db = createDatabaseSync(join(directory, "benchmark.sqlite"));
    try { db.run("UPDATE trials SET body = ? WHERE id = ?", "{broken", "one-0"); }
    finally { db.close(); }
    expect(() => readBenchmarkRunState(directory)).toThrow("Benchmark resume could not read the saved run.");
    // v1 run records keep the migration message.
    const legacyDirectory = await mkdtemp(join(tmpdir(), "bench-store-state-v1-")); roots.push(legacyDirectory);
    const legacyStore = new BenchmarkStore(legacyDirectory);
    try { legacyStore.create({ ...run, schemaVersion: 1 } as unknown as BenchmarkRunRecord); }
    finally { legacyStore.close(); }
    expect(() => readBenchmarkRunState(legacyDirectory)).toThrow("schema v1");
  });
});
