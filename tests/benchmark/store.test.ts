import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BenchmarkStore, readBenchmarkRun } from "../../src/benchmark/store.ts";
import type { BenchmarkRunRecord, BenchmarkTrial } from "../../src/benchmark/types.ts";
import { completedResult, observations, role, runRecord } from "./fixtures/records.ts";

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
