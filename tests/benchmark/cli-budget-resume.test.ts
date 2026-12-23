import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dump, load } from "js-yaml";
import { doctorDshRuntime, resolveDshRuntime } from "../../src/benchmark/hosts/dsh.ts";
import { parseBenchmarkRunRecord } from "../../src/benchmark/report.ts";
import { BenchmarkStore } from "../../src/benchmark/store.ts";
import { createDatabaseSync } from "../../src/memory/db-driver.ts";
import type { BenchmarkBudgetLimits, BenchmarkRunRecord, BenchmarkSuite } from "../../src/benchmark/types.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const entry = join(repository, "src", "cli", "main.ts");
const provider = join(repository, "tests", "benchmark", "fixtures", "scripted-dsh-provider.mjs");
const available = doctorDshRuntime().available;
const packageVersion = (JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { version: string }).version;
let root: string;
let suiteDirectory: string;
let env: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-cli-p1-"));
  suiteDirectory = join(root, "fixture-benchmark");
  env = {
    PATH: process.env.PATH ?? "", HOME: join(root, "home"), DSH_HOME: join(root, "dsh"),
    XDG_CONFIG_HOME: join(root, "xdg-config"), XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_CACHE_HOME: join(root, "xdg-cache"), ROLEBOX_CONFIG_DIR: join(root, "config"),
    ROLEBOX_DATA_DIR: join(root, "data"), TMPDIR: join(root, "tmp"),
    ROLEBOX_ENGINE_RECOVERY: "off", ROLEBOX_HOT_RELOAD: "false", NO_COLOR: "1",
  };
  for (const name of ["HOME", "DSH_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "ROLEBOX_CONFIG_DIR", "ROLEBOX_DATA_DIR", "TMPDIR"]) {
    await mkdir(env[name]!, { recursive: true, mode: 0o700 });
  }
  await mkdir(join(env.ROLEBOX_DATA_DIR!, "cache"), { mode: 0o700 });
  await writeFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"),
    JSON.stringify({ latestVersion: packageVersion, checkedAt: new Date().toISOString() }), { mode: 0o600 });
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnProcess([process.execPath, entry, "bench", ...args], {
    cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  let timedOut = false;
  let forced: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => {
    timedOut = true;
    child.kill("SIGTERM");
    forced = setTimeout(() => child.kill("SIGKILL"), 5_000);
  }, 60_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    if (timedOut) throw new Error("Benchmark CLI fixture exceeded its deadline.");
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); clearTimeout(forced); }
}

function jsonOutput<T = Record<string, unknown>>(output: string): T {
  return JSON.parse(output.slice(output.indexOf("{"))) as T;
}

async function initialize(): Promise<void> {
  const initialized = await cli("init", suiteDirectory);
  expect(initialized.code, initialized.stderr).toBe(0);
}

async function configure(options: {
  cases?: string[];
  mode?: string;
  delayMs?: number;
  budget?: BenchmarkBudgetLimits;
  stallTimeoutMs?: number;
  timeoutMs?: number;
} = {}): Promise<void> {
  const suite = load(await readFile(join(suiteDirectory, "suite.yaml"), "utf8")) as BenchmarkSuite;
  suite.target!.provider = "example-provider";
  suite.target!.model = "scripted";
  suite.host.plugins = [{
    module: provider,
    config: {
      runtimeAnchor: resolveDshRuntime().anchor,
      mode: options.mode ?? "success",
      ...(options.delayMs !== undefined ? { delayMs: options.delayMs } : {}),
    },
  }];
  suite.run = {
    timeoutMs: options.timeoutMs ?? 30_000, repetitions: 1, concurrency: 1,
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    ...(options.stallTimeoutMs !== undefined ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
  };
  await writeFile(join(suiteDirectory, "suite.yaml"), dump(suite));
  const cases = options.cases ?? ["fixture-case"];
  await writeFile(join(suiteDirectory, "cases.jsonl"), cases.map((id) => JSON.stringify({
    id, prompt: "Complete the offline fixture task.",
    assertions: [{ kind: "equals", value: "fixture complete" }],
  })).join("\n"));
}

async function storedRun(directory: string): Promise<BenchmarkRunRecord> {
  return parseBenchmarkRunRecord(JSON.parse(await readFile(join(directory, "run.json"), "utf8")));
}

describe.skipIf(!available || process.platform === "win32")("benchmark CLI budgets, resume and progress", () => {
  it("stops a token-budget-triggered run with exit 2 and records in-flight and unstarted cancellation reasons", async () => {
    await initialize();
    await configure({ cases: ["fixture-case-1", "fixture-case-2", "fixture-case-3"], budget: { inputTokens: 15 } });
    const executed = await cli("run", suiteDirectory);
    expect(executed.code, executed.stderr).toBe(2);
    expect(executed.stdout).toContain("fixture-case-1 #1: completed / pass");
    expect(executed.stdout).toContain("fixture-case-2 #1: cancelled / unscored");
    expect(executed.stdout).toContain("fixture-case-3 #1: cancelled / unscored");
    const output = jsonOutput<{
      directory: string;
      budget?: BenchmarkRunRecord["budget"];
    }>(executed.stdout);
    expect(output.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached", trialId: "000001" },
      trials: { planned: 3, recorded: 3, started: 2, unstarted: 1, cancelled: 2 },
    });
    const directory = output.directory;
    const run = await storedRun(directory);
    expect(run.status).toBe("incomplete");
    expect(run.trials.map((trial) => trial.id)).toEqual(["000000", "000001", "000002"]);
    expect(run.trials[0]!.result.status).toBe("completed");
    expect(run.trials[0]!.grade.verdict).toBe("pass");
    expect(run.trials[1]!.result.status).toBe("cancelled");
    expect(run.trials[1]!.result.interruptionReason).toBe("budget_exceeded");
    expect(run.trials[1]!.grade.verdict).toBe("unscored");
    expect(run.trials[2]!.result).toMatchObject({
      status: "cancelled",
      interruptionReason: "budget_exceeded",
      diagnostic: "Run budget exceeded (inputTokens); trial was not started.",
      turns: [],
      stopReason: "not_started",
      durationMs: 0,
      usage: {
        inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
        coverage: { started: 0, accounted: 0, status: "none" },
      },
    });
    expect(run.trials[2]!.workspace).toBeUndefined();
    expect(run.budget!.observed.total.inputTokens).toBe(20);
    expect(run.budget!.coverage.inputTokens).toMatchObject({ status: "complete", knownEntries: 3, completeEntries: 3 });
    expect(parseBenchmarkRunRecord(run).budget?.status).toBe("exceeded");
  }, 120_000);

  it("fails closed on a cost budget (dsh cost null) and blocks resume with a recorded budget reason", async () => {
    await initialize();
    await configure({ cases: ["fixture-case-1", "fixture-case-2"], budget: { costUsd: 5 } });
    const executed = await cli("run", suiteDirectory);
    expect(executed.code, executed.stderr).toBe(2);
    expect(executed.stdout).toContain("fixture-case-1 #1: completed / pass");
    expect(executed.stdout).toContain("fixture-case-2 #1: cancelled / unscored");
    const output = jsonOutput<{ directory: string; budget?: BenchmarkRunRecord["budget"] }>(executed.stdout);
    expect(output.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension: "costUsd", reason: "usage_unknown", trialId: "000000" },
      trials: { planned: 2, recorded: 2, started: 1, unstarted: 1, cancelled: 1 },
    });
    const directory = output.directory;
    const run = await storedRun(directory);
    expect(run.status).toBe("incomplete");
    expect(run.trials[0]!.result.status).toBe("completed");
    expect(run.trials[0]!.grade.verdict).toBe("pass");
    expect(run.trials[1]!.result).toMatchObject({
      status: "cancelled",
      interruptionReason: "budget_unknown",
      diagnostic: "Run budget could not be verified (costUsd usage unknown); trial was not started.",
      turns: [],
      stopReason: "not_started",
      usage: {
        inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
        coverage: { started: 0, accounted: 0, status: "none" },
      },
    });
    expect(run.budget).toMatchObject({
      status: "unknown",
      coverage: { costUsd: { status: "unknown", knownEntries: 1, completeEntries: 1, unknownEntries: 1 } },
    });

    // Resume with the same cost budget: recomputation from the reused trial is
    // still unknown, so nothing runs, the reason is recorded and exit stays 2.
    const firstResult = JSON.stringify(run.trials[0]!.result);
    const resumed = await cli("run", suiteDirectory, "--resume", directory);
    expect(resumed.code, resumed.stderr).toBe(2);
    const resumedOutput = jsonOutput<{
      directory: string;
      resume: { reusedTrials: number; rerunTrials: number; unstartedTrials: number; budgetBlocked?: { dimension: string; reason: string } };
    }>(resumed.stdout);
    expect(resumedOutput.resume).toMatchObject({
      reusedTrials: 1, rerunTrials: 1, unstartedTrials: 1,
      budgetBlocked: { dimension: "costUsd", reason: "usage_unknown" },
    });
    const after = await storedRun(directory);
    expect(JSON.stringify(after.trials[0]!.result)).toBe(firstResult);
    expect(after.trials[1]!.result).toMatchObject({
      status: "cancelled", interruptionReason: "budget_unknown",
      diagnostic: "Run budget could not be verified (costUsd usage unknown); trial was not started.",
    });
    expect(after.trials).toHaveLength(2);
    expect(after.budget?.status).toBe("unknown");
    expect(after.status).toBe("incomplete");
  }, 120_000);

  it("resumes a crashed run by bare id, reuses completed trials and rejects suite drift", async () => {
    await initialize();
    await configure({ cases: ["fixture-case-1", "fixture-case-2"] });
    const first = await cli("run", suiteDirectory);
    expect(first.code, first.stderr).toBe(0);
    const firstOutput = jsonOutput<{ directory: string }>(first.stdout);
    const directory = firstOutput.directory;
    expect(dirname(directory)).toBe(join(await realpath(env.ROLEBOX_DATA_DIR!), "benchmarks"));
    const record = await storedRun(directory);
    expect(record.status).toBe("completed");
    expect(record.trials.map((trial) => trial.id)).toEqual(["000000", "000001"]);

    // Simulate a crash after the first trial row commit, with the run still marked running.
    const db = createDatabaseSync(join(directory, "benchmark.sqlite"));
    try { db.run("DELETE FROM trials WHERE id = ?", "000001"); }
    finally { db.close(); }
    const store = new BenchmarkStore(directory);
    try {
      store.updateRun({ ...record, status: "running", trials: [], completedAt: undefined } as unknown as BenchmarkRunRecord);
    } finally { store.close(); }

    const resumed = await cli("run", suiteDirectory, "--resume", basename(directory));
    expect(resumed.code, resumed.stderr).toBe(0);
    const resumedOutput = jsonOutput<{
      directory: string;
      resume: { reusedTrials: number; rerunTrials: number; unstartedTrials: number };
    }>(resumed.stdout);
    expect(await realpath(resumedOutput.directory)).toBe(await realpath(directory));
    expect(resumedOutput.resume).toMatchObject({ reusedTrials: 1, rerunTrials: 1, unstartedTrials: 0 });
    const after = await storedRun(directory);
    expect(after.status).toBe("completed");
    expect(after.trials.map((trial) => trial.id)).toEqual(["000000", "000001"]);
    const rows = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
    try { expect(rows.query("SELECT COUNT(*) AS count FROM trials").get()).toEqual({ count: 2 }); }
    finally { rows.close(); }

    // Execution-relevant drift is rejected before mutating the saved run.
    const suitePath = join(suiteDirectory, "suite.yaml");
    const suite = load(await readFile(suitePath, "utf8")) as BenchmarkSuite;
    suite.run.timeoutMs = 6_000;
    await writeFile(suitePath, dump(suite));
    const beforeJson = await readFile(join(directory, "run.json"), "utf8");
    const rejected = await cli("run", suiteDirectory, "--resume", directory);
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("Benchmark resume requires the same suite digest; the suite changed.");
    expect(await readFile(join(directory, "run.json"), "utf8")).toBe(beforeJson);
  }, 120_000);

  it("prints throttled live progress lines, observes a stall without cancelling and records progress evidence", async () => {
    await initialize();
    await configure({ mode: "slow", delayMs: 2_000, stallTimeoutMs: 1_000, timeoutMs: 25_000 });
    const executed = await cli("run", suiteDirectory);
    expect(executed.code, executed.stderr).toBe(0);
    expect(executed.stdout).toContain("fixture-case #1: completed / pass");
    expect(executed.stdout).toMatch(/000000 fixture-case #1: (boot|activate|drive|settle|teardown) /);
    expect(executed.stdout).toContain("STALLED > 1000ms");
    expect(executed.stdout).not.toContain("Complete the offline fixture task.");
    const lines = executed.stdout.split("\n").filter((line) => line.startsWith("000000 fixture-case #1: "));
    expect(lines.length).toBeGreaterThanOrEqual(1);
    expect(lines.length).toBeLessThanOrEqual(12);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(512);

    const output = jsonOutput<{ directory: string }>(executed.stdout);
    const run = await storedRun(output.directory);
    expect(run.status).toBe("completed");
    const trial = run.trials[0]!;
    expect(trial.result.progress).toMatchObject({
      stalled: true, stallTimeoutMs: 1_000,
      last: { phase: expect.any(String), usage: expect.any(Object) },
    });
    expect(trial.result.progress!.snapshots).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(trial.result.progress)).not.toContain("partial progress output");
    expect(JSON.stringify(trial.result.progress)).not.toContain("fixture complete");
    const report = await cli("report", output.directory);
    expect(report.code, report.stderr).toBe(0);
    const html = await readFile(join(output.directory, "report.html"), "utf8");
    expect(html).toContain("Progress: last phase");
    expect(html).toContain("stalled: yes (threshold 1000 ms)");
  }, 120_000);

  it("finalizes a final-settlement budget breach as incomplete with exit 2 and refuses baseline pinning", async () => {
    await initialize();
    // A cost budget cannot be exceeded mid-flight (dsh reports costUsd null), so
    // the stop is first proven at the single trial's settlement.
    await configure({ cases: ["fixture-case-1"], budget: { costUsd: 5 } });
    const executed = await cli("run", suiteDirectory);
    expect(executed.code, executed.stderr).toBe(2);
    const output = jsonOutput<{ directory: string; budget?: BenchmarkRunRecord["budget"] }>(executed.stdout);
    const directory = output.directory;
    const run = await storedRun(directory);
    expect(run.status).toBe("incomplete");
    expect(run.trials).toHaveLength(1);
    expect(run.trials[0]!.result.status).toBe("completed");
    expect(run.trials[0]!.grade.verdict).toBe("pass");
    expect(run.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension: "costUsd", reason: "usage_unknown", trialId: "000000" },
    });
    expect(parseBenchmarkRunRecord(run).status).toBe("incomplete");
    const baseline = await cli("baseline", "set", "budgeted", directory);
    expect(baseline.code).not.toBe(0);
    expect(baseline.stderr).toContain("A benchmark baseline requires a complete scored run");
  }, 120_000);
});
