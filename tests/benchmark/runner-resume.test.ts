import { afterEach, describe, expect, it } from "vitest";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { dump } from "js-yaml";
import { createDatabaseSync } from "../../src/memory/db-driver.ts";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { BenchmarkStore, readBenchmarkRun, readBenchmarkRunState } from "../../src/benchmark/store.ts";
import { parseBenchmarkRunRecord, summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkBudgetLimits, BenchmarkRunRecord, BenchmarkTrial, BenchmarkWorkerRequest, BenchmarkWorkerResult, LoadedBenchmarkSuite } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

interface SuiteTarget {
  root: string;
  directory: string;
  output: string;
  loaded: LoadedBenchmarkSuite;
  reload: () => Promise<LoadedBenchmarkSuite>;
}

async function suiteFixture(options: {
  cases?: string[]; budget?: BenchmarkBudgetLimits; timeoutMs?: number;
} = {}): Promise<SuiteTarget> {
  const root = await mkdtemp(join(tmpdir(), "bench-resume-test-")); roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "suite"));
  const cases = options.cases ?? ["one", "two"];
  await writeFile(join(directory, "cases.jsonl"), cases.map((id) =>
    JSON.stringify({ id, prompt: id, assertions: [{ kind: "equals", value: "yes" }] })).join("\n"));
  const suite: Record<string, unknown> = {
    schemaVersion: 2, id: "suite",
    target: { host: "dsh", role: "./role", teammates: [], provider: "example-provider", model: "model-name" },
    host: { plugins: [], env: [] }, dataset: "cases.jsonl",
    run: {
      repetitions: 1, concurrency: 1, timeoutMs: options.timeoutMs ?? 5_000,
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
    },
  };
  await writeFile(join(directory, "suite.yaml"), dump(suite));
  const reload = () => loadBenchmarkSuite(directory);
  return { root, directory, output: join(root, "runs"), loaded: await reload(), reload };
}

async function workspaceResumeFixture(): Promise<SuiteTarget> {
  const root = await mkdtemp(join(tmpdir(), "bench-resume-workspace-")); roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "suite"), "code-fix");
  const loaded = await loadBenchmarkSuite(directory);
  loaded.cases[0]!.assertions = [{ kind: "equals", value: "Fixed" }];
  return { root, directory, output: join(root, "runs"), loaded, reload: async () => loadBenchmarkSuite(directory) };
}

const completeUsage = (inputTokens: number) => ({
  inputTokens, outputTokens: 0, costUsd: null, source: "host" as const,
  coverage: { started: 1, accounted: 1, status: "complete" as const },
});

function completed(request: BenchmarkWorkerRequest, overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "yes",
    turns: [{ index: 0, output: "yes", chars: 3, truncated: false }], stopReason: "turns_complete",
    usage: completeUsage(0), durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
    ...overrides,
  };
}

async function readState(directory: string): Promise<ReturnType<typeof readBenchmarkRunState>> {
  return readBenchmarkRunState(directory);
}

async function simulateCrashMissingRow(directory: string, record: BenchmarkRunRecord, missingId: string): Promise<void> {
  const db = createDatabaseSync(join(directory, "benchmark.sqlite"));
  try { db.run("DELETE FROM trials WHERE id = ?", missingId); }
  finally { db.close(); }
  const store = new BenchmarkStore(directory);
  try {
    store.updateRun({ ...record, status: "running", trials: [], completedAt: undefined } as unknown as BenchmarkRunRecord);
  } finally { store.close(); }
}

describe("benchmark checkpoint resume", () => {
  it("treats an already completed fully reusable run as a validated no-op", async () => {
    const target = await suiteFixture();
    let calls = 0;
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => { calls += 1; return completed(request, { durationMs: request.turns[0] === "one" ? 10 : 20 }); },
    });
    expect(first.record.status).toBe("completed");
    expect(calls).toBe(2);
    const runJsonBefore = await readFile(join(first.directory, "run.json"), "utf8");
    const trialRowsBefore = (await readState(first.directory)).record.trials;

    let resumedCalls = 0;
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: first.directory,
      execute: async (request) => { resumedCalls += 1; return completed(request); },
    });
    expect(resumedCalls).toBe(0);
    expect(resumed.resume).toEqual({ directory: first.directory, reusedTrials: 2, rerunTrials: 0, unstartedTrials: 0 });
    expect(resumed.record).toEqual(first.record);
    expect(await readFile(join(first.directory, "run.json"), "utf8")).toBe(runJsonBefore);
    expect((await readState(first.directory)).record.trials).toEqual(trialRowsBefore);
    expect((await readdir(first.directory)).sort()).not.toContain(`.staging`);

    // The same run id resolves under --output as a bare run id.
    const byId = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: basename(first.directory),
      execute: async () => { throw new Error("no worker may start"); },
    });
    expect(byId.record.id).toBe(first.record.id);
    expect(byId.resume).toMatchObject({ reusedTrials: 2, rerunTrials: 0, unstartedTrials: 0 });
  });

  it("reruns a missing row in place with SQLite authoritative over a stale run.json", async () => {
    const target = await suiteFixture();
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request, { durationMs: request.turns[0] === "one" ? 10 : 20 }),
    });
    expect(first.record.status).toBe("completed");
    const directory = first.directory;
    // Simulate a crash after the first row commit: drop the second row, keep the
    // stored run status running and leave a stale run.json behind.
    await simulateCrashMissingRow(directory, first.record, "000001");
    await writeFile(join(directory, "run.json"), "{stale");
    const beforeState = await readState(directory);
    expect(beforeState.record.trials.map((trial) => trial.id)).toEqual(["000000"]);
    expect(beforeState.runJsonConsistent).toBe(false);

    const executed: string[] = [];
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: directory,
      execute: async (request) => {
        executed.push(request.turns[0]!);
        return completed(request, { durationMs: 99 });
      },
    });
    expect(executed).toEqual(["two"]);
    expect(resumed.resume).toEqual({ directory, reusedTrials: 1, rerunTrials: 1, unstartedTrials: 0 });
    expect(resumed.record.status).toBe("completed");
    expect(resumed.record.trials.map((trial) => trial.id)).toEqual(["000000", "000001"]);
    expect(resumed.record.trials[0]!.result.durationMs).toBe(10);
    expect(resumed.record.trials[1]!.result.durationMs).toBe(99);
    expect(JSON.parse(await readFile(join(directory, "plan.json"), "utf8"))).toBeDefined();
    expect(await readFile(join(directory, "run.json"), "utf8")).toBe(`${JSON.stringify(resumed.record, null, 2)}\n`);
    expect(readBenchmarkRun(directory)).toEqual(resumed.record);
    const storedRows = await readState(directory);
    expect(storedRows.record.trials.map((trial) => trial.id)).toEqual(["000000", "000001"]);
    const rowDb = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
    try { expect(rowDb.query("SELECT COUNT(*) AS count FROM trials").get()).toEqual({ count: 2 }); }
    finally { rowDb.close(); }
  });

  it("rebuilds shared setup for a zero-trial crash and rejects a mismatched valid plan", async () => {
    const target = await suiteFixture();
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request),
    });
    const directory = first.directory;
    const store = new BenchmarkStore(directory);
    try {
      store.updateRun({ ...first.record, status: "running", trials: [], completedAt: undefined } as unknown as BenchmarkRunRecord);
    } finally { store.close(); }
    const db = createDatabaseSync(join(directory, "benchmark.sqlite"));
    try { db.run("DELETE FROM trials"); }
    finally { db.close(); }
    await rm(join(directory, "plan.json"));
    await rm(join(directory, "snapshot"), { recursive: true, force: true });
    const executed: string[] = [];
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: directory,
      execute: async (request) => { executed.push(request.turns[0]!); return completed(request, { durationMs: 7 }); },
    });
    expect(executed.sort()).toEqual(["one", "two"]);
    expect(resumed.resume).toEqual({ directory, reusedTrials: 0, rerunTrials: 2, unstartedTrials: 0 });
    expect(resumed.record.status).toBe("completed");
    expect(resumed.record.trials.map((trial) => trial.id)).toEqual(["000000", "000001"]);
    expect(await readFile(join(directory, "snapshot", "roles", "role", "role.yaml"), "utf8"))
      .toBe(await readFile(join(target.directory, "role", "role.yaml"), "utf8"));
    expect(JSON.parse(await readFile(join(directory, "plan.json"), "utf8"))).toMatchObject({ schemaVersion: 2 });

    // A valid plan.json that disagrees with the derived plan is a hard rejection even with zero trials.
    const second = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request),
    });
    const secondDirectory = second.directory;
    const secondStore = new BenchmarkStore(secondDirectory);
    try {
      secondStore.updateRun({ ...second.record, status: "running", trials: [], completedAt: undefined } as unknown as BenchmarkRunRecord);
    } finally { secondStore.close(); }
    const secondDb = createDatabaseSync(join(secondDirectory, "benchmark.sqlite"));
    try { secondDb.run("DELETE FROM trials"); }
    finally { secondDb.close(); }
    await writeFile(join(secondDirectory, "plan.json"), JSON.stringify({ schemaVersion: 2, suiteId: "different" }));
    const beforePlan = await readFile(join(secondDirectory, "plan.json"), "utf8");
    await expect(runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: secondDirectory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same plan");
    expect(await readFile(join(secondDirectory, "plan.json"), "utf8")).toBe(beforePlan);
  });

  it("rejects execution-relevant drift before mutating the saved run", async () => {
    const target = await suiteFixture();
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request, { durationMs: request.turns[0] === "one" ? 10 : 20 }),
    });
    const directory = first.directory;
    const originalJson = await readFile(join(directory, "run.json"), "utf8");
    const originalRows = (await readState(directory)).record.trials;
    const assertUntouched = async () => {
      expect(await readFile(join(directory, "run.json"), "utf8")).toBe(originalJson);
      expect((await readState(directory)).record.trials).toEqual(originalRows);
    };

    // 1. Suite digest change.
    const suitePath = join(target.directory, "suite.yaml");
    const originalSuite = await readFile(suitePath, "utf8");
    const changedSuite = originalSuite.replace("timeoutMs: 5000", "timeoutMs: 6000");
    expect(changedSuite).not.toBe(originalSuite);
    await writeFile(suitePath, changedSuite);
    const changedLoaded = await target.reload();
    await expect(runBenchmark(changedLoaded, {
      outputDirectory: target.output, resumeDirectory: directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same suite digest; the suite changed.");
    await assertUntouched();
    await writeFile(suitePath, originalSuite);

    // 2. Role content drift (role contents are not part of the suite digest).
    const rolePath = join(target.directory, "role", "role.yaml");
    const originalRole = await readFile(rolePath, "utf8");
    await writeFile(rolePath, originalRole.replace(/prompt:.*/, "prompt: changed role prompt"));
    const driftedRoles = await target.reload();
    await expect(runBenchmark(driftedRoles, {
      outputDirectory: target.output, resumeDirectory: directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same roles, presets, judge, interaction or grader configuration.");
    await assertUntouched();
    await writeFile(rolePath, originalRole);

    // 3. Plan mismatch.
    const planPath = join(directory, "plan.json");
    const originalPlan = await readFile(planPath, "utf8");
    const plan = JSON.parse(originalPlan) as { cases: Array<{ prompt: string }> };
    plan.cases[0]!.prompt = "tampered";
    await writeFile(planPath, JSON.stringify(plan));
    await expect(runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same plan; plan.json differs from the current suite. (differing top-level keys: cases)");
    await assertUntouched();
    await writeFile(planPath, originalPlan);
    await rm(planPath);
    await expect(runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same plan; plan.json differs from the current suite.");
    await writeFile(planPath, originalPlan);

    // 4. Saved shared snapshot drift.
    const snapshotRole = join(directory, "snapshot", "roles", "role", "role.yaml");
    const originalSnapshotRole = await readFile(snapshotRole, "utf8");
    await chmod(snapshotRole, 0o600);
    await writeFile(snapshotRole, `${originalSnapshotRole}prompt: tampered snapshot\n`);
    await expect(runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same snapshots and fixtures; saved run inputs are missing or modified.");
    await assertUntouched();
    await writeFile(snapshotRole, originalSnapshotRole);

    // 5. Unconfirmed termination from a fresh aborted run.
    const aborted = await suiteFixture();
    const abortedRun = await runBenchmark(aborted.loaded, {
      outputDirectory: aborted.output,
      execute: async (request) => completed(request, { terminationConfirmed: false }),
    });
    expect(abortedRun.record.trials[0]!.result.terminationConfirmed).toBe(false);
    await expect(runBenchmark(aborted.loaded, {
      outputDirectory: aborted.output, resumeDirectory: abortedRun.directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume cannot continue a run with unconfirmed worker termination; inspect the saved run.");

    // 6. Recorded runtime drift.
    const runtimeTarget = await suiteFixture({ cases: ["one"] });
    const runtimeRun = await runBenchmark(runtimeTarget.loaded, {
      outputDirectory: runtimeTarget.output,
      execute: async (request) => completed(request, { runtime: { dshVersion: "0.0.0", roleboxVersion: "0.0.0" } }),
    });
    await expect(runBenchmark(runtimeTarget.loaded, {
      outputDirectory: runtimeTarget.output, resumeDirectory: runtimeRun.directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same dsh and rolebox runtime versions.");

    // 7. Inconsistent recorded runtime versions.
    const mixedTarget = await suiteFixture();
    const mixedRun = await runBenchmark(mixedTarget.loaded, {
      outputDirectory: mixedTarget.output,
      execute: async (request) => completed(request, {
        runtime: request.turns[0] === "one"
          ? { dshVersion: "1.0.0", roleboxVersion: "1.0.0" }
          : { dshVersion: "2.0.0", roleboxVersion: "2.0.0" },
      }),
    });
    await expect(runBenchmark(mixedTarget.loaded, {
      outputDirectory: mixedTarget.output, resumeDirectory: mixedRun.directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires consistent recorded runtime versions.");

    // 8. Stored trial keys that do not match the saved plan.
    const keyTarget = await suiteFixture();
    const keyRun = await runBenchmark(keyTarget.loaded, {
      outputDirectory: keyTarget.output,
      execute: async (request) => completed(request),
    });
    const keyDirectory = keyRun.directory;
    const keyStore = new BenchmarkStore(keyDirectory);
    const originalTrial: BenchmarkTrial = JSON.parse(JSON.stringify(keyRun.record.trials[0]!)) as BenchmarkTrial;
    try {
      keyStore.replaceTrial(keyRun.record.id, { ...originalTrial, caseId: "two", repetition: 0 });
      keyStore.updateRun({
        ...keyRun.record, status: "running", trials: [], completedAt: undefined,
      } as unknown as BenchmarkRunRecord);
    } finally { keyStore.close(); }
    const keyDb = createDatabaseSync(join(keyDirectory, "benchmark.sqlite"));
    try { keyDb.run("DELETE FROM trials WHERE id = ?", "000001"); }
    finally { keyDb.close(); }
    await expect(runBenchmark(keyTarget.loaded, {
      outputDirectory: keyTarget.output, resumeDirectory: keyDirectory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume found trials that do not match the saved plan.");

    // 9. Stored budget limits that disagree with the suite budget.
    const budgetTarget = await suiteFixture({ budget: { inputTokens: 100 } });
    const budgetRun = await runBenchmark(budgetTarget.loaded, {
      outputDirectory: budgetTarget.output,
      execute: async (request) => completed(request, { usage: completeUsage(10) }),
    });
    const budgetStore = new BenchmarkStore(budgetRun.directory);
    try {
      budgetStore.updateRun({
        ...budgetRun.record,
        budget: { ...budgetRun.record.budget!, limits: { inputTokens: 999 } },
      });
    } finally { budgetStore.close(); }
    await expect(runBenchmark(budgetTarget.loaded, {
      outputDirectory: budgetTarget.output, resumeDirectory: budgetRun.directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same run budget configuration.");

    // 10. Saved run directory basename that does not match its run id.
    const renamed = join(join(directory, ".."), "not-the-run-id");
    await rename(directory, renamed);
    await expect(runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: renamed,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Saved run directory does not match its run id.");
  });

  it("reuses scored completed and task-timeout trials, reruns infra/cancelled trials and never double counts usage", async () => {
    const target = await suiteFixture({ cases: ["one", "two", "three", "four"], budget: { inputTokens: 100 } });
    const executed: string[] = [];
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => {
        const caseId = request.turns[0]!;
        executed.push(caseId);
        const base = {
          completed: completed(request, { usage: completeUsage(10), durationMs: 10 }),
          timeout: completed(request, {
            status: "task_timeout", output: "", turns: [], stopReason: "not_started",
            usage: completeUsage(10), durationMs: 20,
          }),
          infra: completed(request, {
            status: "infra_error", output: "", turns: [], stopReason: "not_started",
            usage: completeUsage(50), durationMs: 30,
          }),
          cancelled: completed(request, {
            status: "cancelled", output: "", turns: [], stopReason: "not_started",
            usage: completeUsage(50), durationMs: 40,
          }),
        };
        return caseId === "one" ? base.completed : caseId === "two" ? base.timeout : caseId === "three" ? base.infra : base.cancelled;
      },
    });
    expect(executed).toEqual(["one", "two", "three", "four"]);
    expect(first.record.status).toBe("incomplete");
    expect(first.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached", trialId: "000003" },
      observed: { total: { inputTokens: 120, outputTokens: 0, costUsd: null } },
    });
    expect(first.record.trials.map((trial) => [trial.id, trial.result.status, trial.grade.verdict])).toEqual([
      ["000000", "completed", "pass"],
      ["000001", "task_timeout", "fail"],
      ["000002", "infra_error", "unscored"],
      ["000003", "cancelled", "unscored"],
    ]);

    const rerunExecuted: string[] = [];
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: first.directory,
      execute: async (request) => {
        rerunExecuted.push(request.turns[0]!);
        return completed(request, { usage: completeUsage(1), durationMs: 91 });
      },
    });
    expect(rerunExecuted).toEqual(["three", "four"]);
    expect(resumed.resume).toEqual({ directory: first.directory, reusedTrials: 2, rerunTrials: 2, unstartedTrials: 0 });
    expect(resumed.record.status).toBe("completed");
    // Reused trials keep their original evidence; rerun trials replaced their rows.
    expect(resumed.record.trials.map((trial) => [trial.id, trial.result.status, trial.result.durationMs])).toEqual([
      ["000000", "completed", 10],
      ["000001", "task_timeout", 20],
      ["000002", "completed", 91],
      ["000003", "completed", 91],
    ]);
    // Reused usage (10+10) + new rerun usage (1+1) = 22; discarded rows are never double counted.
    expect(resumed.record.budget).toMatchObject({
      status: "within",
      elapsedMs: expect.any(Number),
      observed: { total: { inputTokens: 22, outputTokens: 0, costUsd: null } },
      coverage: {
        inputTokens: { status: "complete", knownEntries: 4, completeEntries: 4, partialEntries: 0, unknownEntries: 0 },
      },
      trials: { planned: 4, recorded: 4, started: 4, unstarted: 0, cancelled: 0, reused: 2 },
    });
    expect(resumed.record.budget!.trigger).toBeUndefined();
    expect(parseBenchmarkRunRecord(resumed.record).budget?.status).toBe("within");
    const summary = summarizeBenchmarkRun(resumed.record);
    expect(summary.successRate).toBe(0.75);
    expect(summary.budget).toEqual(resumed.record.budget);
    const db = createDatabaseSync(join(first.directory, "benchmark.sqlite"), { readonly: true });
    try {
      const rows = db.query("SELECT id FROM trials ORDER BY id").all() as Array<{ id: string }>;
      expect(rows.map((row) => row.id)).toEqual(["000000", "000001", "000002", "000003"]);
    } finally { db.close(); }
  });

  it("starts nothing when resume recomputes an exhausted budget and settles unstarted trials with budget reasons", async () => {
    const target = await suiteFixture({ cases: ["one", "two", "three"], budget: { inputTokens: 5 } });
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request, { usage: completeUsage(10) }),
    });
    expect(first.record.status).toBe("incomplete");
    expect(first.record.trials.map((trial) => trial.result.status)).toEqual(["completed", "cancelled", "cancelled"]);
    let called = 0;
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: first.directory,
      execute: async (request) => { called += 1; return completed(request); },
    });
    expect(called).toBe(0);
    expect(resumed.resume).toEqual({
      directory: first.directory, reusedTrials: 1, rerunTrials: 2, unstartedTrials: 2,
      budgetBlocked: { dimension: "inputTokens", reason: "limit_reached" },
    });
    expect(resumed.record.status).toBe("incomplete");
    expect(resumed.record.trials.map((trial) => trial.id)).toEqual(["000000", "000001", "000002"]);
    for (const trial of resumed.record.trials.slice(1)) {
      expect(trial.result.status).toBe("cancelled");
      expect(trial.result.interruptionReason).toBe("budget_exceeded");
      expect(trial.result.diagnostic).toBe("Run budget exceeded (inputTokens); trial was not started.");
      expect(trial.result.durationMs).toBe(0);
    }
    expect(resumed.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached" },
      observed: { total: { inputTokens: 10, outputTokens: 0, costUsd: 0 } },
      trials: { planned: 3, recorded: 3, started: 1, unstarted: 2, cancelled: 2, reused: 1 },
    });
    expect(parseBenchmarkRunRecord(resumed.record).budget?.status).toBe("exceeded");
    const db = createDatabaseSync(join(first.directory, "benchmark.sqlite"), { readonly: true });
    try { expect(db.query("SELECT COUNT(*) AS count FROM trials").get()).toEqual({ count: 3 }); }
    finally { db.close(); }
  });

  it("counts wall time across resume segments without charging downtime and blocks an exhausted wall resume", async () => {
    let clock = 0;
    const target = await suiteFixture({ cases: ["one", "two"], budget: { wallMs: 10_000 } });
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output, now: () => clock,
      execute: async (request) => {
        clock = request.turns[0] === "one" ? 3_000 : 5_000;
        return completed(request, { usage: completeUsage(1) });
      },
    });
    expect(first.record.status).toBe("completed");
    expect(first.record.budget).toMatchObject({ status: "within", elapsedMs: 5_000 });
    const directory = first.directory;
    // Simulate a crash that lost the second row, then resume 95 seconds of downtime later.
    await simulateCrashMissingRow(directory, first.record, "000001");
    clock = 100_000;
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: directory, now: () => clock,
      execute: async (request) => { clock = 101_000; return completed(request, { usage: completeUsage(1) }); },
    });
    expect(resumed.resume).toMatchObject({ reusedTrials: 1, rerunTrials: 1, unstartedTrials: 0 });
    expect(resumed.record.status).toBe("completed");
    expect(resumed.record.budget).toMatchObject({ status: "within", elapsedMs: 6_000 });

    // Exhausted wall budget: resume recomputes blocked, runs nothing, keeps the wall trigger.
    let wallClock = 0;
    const wallTarget = await suiteFixture({ cases: ["one", "two"], budget: { wallMs: 1_000 } });
    const wallRun = await runBenchmark(wallTarget.loaded, {
      outputDirectory: wallTarget.output, now: () => wallClock,
      execute: async (request) => {
        wallClock = 1_500;
        return completed(request, { usage: completeUsage(1) });
      },
    });
    expect(wallRun.record.status).toBe("incomplete");
    expect(wallRun.record.budget).toMatchObject({
      status: "exceeded", trigger: { dimension: "wallMs", reason: "limit_reached" }, elapsedMs: 1_500,
    });
    let wallCalled = 0;
    wallClock = 200_000;
    const wallResumed = await runBenchmark(wallTarget.loaded, {
      outputDirectory: wallTarget.output, resumeDirectory: wallRun.directory, now: () => wallClock,
      execute: async () => { wallCalled += 1; return completed({} as never); },
    });
    expect(wallCalled).toBe(0);
    expect(wallResumed.resume).toMatchObject({
      reusedTrials: 1, rerunTrials: 1, unstartedTrials: 1,
      budgetBlocked: { dimension: "wallMs", reason: "limit_reached" },
    });
    expect(wallResumed.record.trials[1]!.result.diagnostic).toBe("Run budget exceeded (wallMs); trial was not started.");
    expect(wallResumed.record.budget).toMatchObject({ status: "exceeded", elapsedMs: 1_500 });
    expect(parseBenchmarkRunRecord(wallResumed.record).budget?.status).toBe("exceeded");
  });

  it("replaces old artifacts and stale staging directories when rerunning a workspace trial", async () => {
    const target = await workspaceResumeFixture();
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => {
        await writeFile(join(request.workspace, "old.txt"), "old evidence");
        return completed(request, {
          status: "infra_error", output: "", turns: [], stopReason: "not_started",
          usage: completeUsage(1),
        });
      },
    });
    expect(first.record.status).toBe("incomplete");
    expect(first.record.trials[0]!.workspace?.capture).toMatchObject({
      completeness: "partial", trialStatus: "infra_error", reason: "trial_incomplete",
    });
    const directory = first.directory;
    const artifactRoot = join(directory, "artifacts", "000000", "workspace");
    expect(await readFile(join(artifactRoot, "old.txt"), "utf8")).toBe("old evidence");
    // Leftover staging directory from an earlier interrupted materialization.
    await mkdir(join(directory, "artifacts", ".staging-000000-stale"), { recursive: true });
    await writeFile(join(directory, "artifacts", ".staging-000000-stale", "junk.txt"), "junk");

    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      resumeDirectory: directory,
      execute: async (request) => {
        await writeFile(join(request.workspace, "new.txt"), "new evidence");
        return completed(request, { usage: completeUsage(1) });
      },
    });
    expect(resumed.resume).toMatchObject({ reusedTrials: 0, rerunTrials: 1, unstartedTrials: 0 });
    expect(resumed.record.status).toBe("completed");
    const trial = resumed.record.trials[0]!;
    expect(trial.workspace).toMatchObject({
      artifactDirectory: "artifacts/000000/workspace",
      capture: { completeness: "complete", trialStatus: "completed", omittedFiles: 0, omittedBytes: 0 },
    });
    expect(trial.workspace!.changes.map((change) => change.path)).toEqual(["new.txt"]);
    expect(await readdir(join(directory, "artifacts"))).toEqual(["000000"]);
    expect(await readdir(join(directory, "artifacts", "000000", "workspace"))).toEqual(expect.arrayContaining(["new.txt", "src"]));
    await expect(access(join(artifactRoot, "old.txt"))).rejects.toThrow();
    expect(JSON.stringify(trial.workspace)).not.toContain("old.txt");
    expect(parseBenchmarkRunRecord(resumed.record).trials[0]!.workspace?.capture?.completeness).toBe("complete");
  });

  it("rejects modified saved fixtures before any mutation and leaves a completed run resume byte-identical", async () => {
    const target = await workspaceResumeFixture();
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request, { usage: completeUsage(1) }),
    });
    expect(first.record.status).toBe("completed");
    const directory = first.directory;
    const beforeJson = await readFile(join(directory, "run.json"), "utf8");
    const beforeRows = (await readState(directory)).record.trials;
    await writeFile(join(directory, "fixtures", "000000", "workspace", "src", "sum.mjs"), "tampered fixture");
    await expect(runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: directory,
      execute: async () => { throw new Error("must not execute"); },
    })).rejects.toThrow("Benchmark resume requires the same snapshots and fixtures; saved run inputs are missing or modified.");
    expect(await readFile(join(directory, "run.json"), "utf8")).toBe(beforeJson);
    expect((await readState(directory)).record.trials).toEqual(beforeRows);
  });

  it("repairs a missing, corrupt or stale run.json on completed resume without running trials or duplicating rows", async () => {
    let clock = 0;
    const target = await suiteFixture({ cases: ["one", "two"], budget: { inputTokens: 100 } });
    const first = await runBenchmark(target.loaded, {
      outputDirectory: target.output, now: () => clock,
      execute: async (request) => {
        clock += 10;
        return completed(request, { durationMs: request.turns[0] === "one" ? 10 : 20, usage: completeUsage(5) });
      },
    });
    expect(first.record.status).toBe("completed");
    const directory = first.directory;
    const expected = first.record;
    expect(await readFile(join(directory, "run.json"), "utf8")).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    const rowsBefore = JSON.stringify((await readState(directory)).record.trials);
    const rowCount = (): number => {
      const db = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
      try { return (db.query("SELECT COUNT(*) AS count FROM trials").get() as { count: number }).count; }
      finally { db.close(); }
    };
    expect(rowCount()).toBe(2);
    expect(expected.budget?.elapsedMs).toBe(20);

    const corruptions: Array<[string, () => Promise<void>]> = [
      ["missing", async () => { await rm(join(directory, "run.json")); }],
      ["corrupt", async () => { await writeFile(join(directory, "run.json"), "{stale"); }],
      ["stale", async () => { await writeFile(join(directory, "run.json"), JSON.stringify({ ...expected, status: "running", trials: [], completedAt: undefined })); }],
    ];
    // A later wall clock must not advance the saved budget elapsed time or
    // completedAt when the completed run only needs its run.json snapshot repaired.
    clock = 1_000_000;
    for (const [label, corrupt] of corruptions) {
      await corrupt();
      const beforeState = await readState(directory);
      expect(beforeState.runJsonPresent, label).toBe(label !== "missing");
      if (label !== "missing") expect(beforeState.runJsonConsistent, label).toBe(false);
      expect(beforeState.record.status, label).toBe("completed");
      let calls = 0;
      const resumed = await runBenchmark(target.loaded, {
        outputDirectory: target.output, resumeDirectory: directory, now: () => clock,
        execute: async () => { calls += 1; throw new Error("no worker may start"); },
      });
      expect(calls, label).toBe(0);
      expect(resumed.resume, label).toEqual({ directory, reusedTrials: 2, rerunTrials: 0, unstartedTrials: 0 });
      expect(resumed.record, label).toEqual(expected);
      expect(resumed.record.budget?.elapsedMs, label).toBe(20);
      // The repaired snapshot comes from the parsed SQLite record (schema key
      // order), so compare parsed content and the deterministic rewrite shape.
      const repairedJson = await readFile(join(directory, "run.json"), "utf8");
      expect(JSON.parse(repairedJson), label).toEqual(expected);
      expect(repairedJson, label).toBe(`${JSON.stringify(beforeState.record, null, 2)}\n`);
      expect(readBenchmarkRun(directory), label).toEqual(expected);
      expect(JSON.stringify((await readState(directory)).record.trials), label).toBe(rowsBefore);
      expect(rowCount(), label).toBe(2);
      const repaired = await readState(directory);
      expect(repaired.runJsonPresent, label).toBe(true);
      expect(repaired.runJsonConsistent, label).toBe(true);
      expect((await readdir(directory)).some((entry) => entry.startsWith(".staging")), label).toBe(false);
      expect((await readdir(join(directory, "artifacts")).catch(() => [])).length, label).toBe(0);
    }
  });
});
