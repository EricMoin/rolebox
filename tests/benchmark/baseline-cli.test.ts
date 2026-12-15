import { spawnProcess } from "../../scripts/node-process.ts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BenchmarkBaselineInfo } from "../../src/benchmark/baseline.ts";
import type { BenchmarkComparison, BenchmarkMatrixComparison } from "../../src/benchmark/compare.ts";
import { BenchmarkStore, readBenchmarkRun } from "../../src/benchmark/store.ts";
import { compositeRoleDigest } from "../../src/benchmark/digest.ts";
import type { BenchmarkRunRecord } from "../../src/benchmark/types.ts";
import { matrixRunRecord } from "./fixtures/records.ts";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const entry = process.env.ROLEBOX_BENCH_TEST_ENTRY ? resolve(process.env.ROLEBOX_BENCH_TEST_ENTRY) : join(repository, "src", "cli", "main.ts");
const packageVersion = (JSON.parse(await readFile(join(repository, "package.json"), "utf8")) as { version: string }).version;
let root: string;
let env: Record<string, string>;
let cacheContents: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rolebox-benchmark-baseline-cli-"));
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
  cacheContents = JSON.stringify({ latestVersion: packageVersion, checkedAt: new Date().toISOString() });
  await writeFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"), cacheContents, { mode: 0o600 });
});

afterEach(async () => {
  try { expect(await readFile(join(env.ROLEBOX_DATA_DIR!, "cache", "version-check.json"), "utf8")).toBe(cacheContents); }
  finally { await rm(root, { recursive: true, force: true }); }
});

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = spawnProcess([process.execPath, entry, "bench", ...args], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const deadline = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, 20_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    if (timedOut) throw new Error("Benchmark baseline CLI fixture exceeded its deadline.");
    return { code, stdout, stderr };
  } finally { clearTimeout(deadline); }
}

async function savedRun(name: string, options: { passes?: boolean[]; incomplete?: boolean; suiteDigest?: string; caseId?: string; missingRuntime?: boolean } = {}): Promise<string> {
  const caseId = options.caseId ?? "case";
  const passes = options.passes ?? [true, true];
  const roles = [{ id: "role", digest: (name === "baseline" ? "b" : "c").repeat(64) }];
  const record: BenchmarkRunRecord = {
    schemaVersion: 2, id: name, suiteId: "offline-suite", suiteDigest: options.suiteDigest ?? "a".repeat(64),
    primaryRoleId: "role", roles, roleDigest: compositeRoleDigest(roles),
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z", status: options.incomplete ? "incomplete" : "completed",
    isolation: "trusted-process", plannedTrials: passes.length, repetitions: passes.length, caseIds: [caseId],
    trials: passes.map((passed, repetition) => ({
      id: `trial-${repetition}`, caseId, repetition,
      result: {
        protocolVersion: 2, status: "completed", output: "offline fixture output",
        turns: [{ index: 0, output: "offline fixture output", chars: 22, truncated: false }], stopReason: "turns_complete",
        activation: { roleId: "role", provider: "example-provider", model: "scripted", promptDigest: "d".repeat(64) },
        ...(options.missingRuntime ? {} : { runtime: { dshVersion: "fixture-runtime", roleboxVersion: "fixture-rolebox" } }),
        usage: { source: "host", inputTokens: 10, outputTokens: 5, costUsd: null },
        durationMs: 100, terminationConfirmed: true,
      },
      grade: { verdict: passed ? "pass" : "fail", assertions: [{ kind: "equals", passed }] },
    })),
  };
  if (options.incomplete) record.trials.pop();
  const directory = join(root, name);
  const store = new BenchmarkStore(directory);
  try {
    store.create({ ...record, status: "running", trials: [] });
    for (const trial of record.trials) store.recordTrial(record.id, trial);
    store.finish(record);
  } finally { store.close(); }
  await writeFile(join(directory, "plan.json"), "{\"fixture\":true}\n");
  await mkdir(join(directory, "snapshot"));
  await writeFile(join(directory, "snapshot", "role.yaml"), "name: fixture\n");
  return directory;
}

describe("benchmark baseline and comparison CLI", () => {
  it("captures independent baselines, lists names and retains revisions after their source runs are deleted", async () => {
    const first = await savedRun("baseline", { passes: [false, true] });
    const second = await savedRun("candidate");
    const set = await cli("baseline", "set", "stable", first);
    expect(set.code, set.stderr).toBe(0);
    const captured = JSON.parse(set.stdout) as BenchmarkBaselineInfo & { summary: { successRate: number } };
    expect(captured).toMatchObject({ name: "stable", revision: 1, runId: "baseline", summary: { successRate: 0.5 } });
    expect(captured.recordDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(set.stdout).not.toContain("offline fixture output");
    await rm(first, { recursive: true });
    const show = await cli("baseline", "show", "stable");
    expect(show.code, show.stderr).toBe(0);
    expect(JSON.parse(show.stdout)).toEqual(captured);
    const comparison = await cli("compare", second, "--baseline", "stable");
    expect(comparison.code, comparison.stderr).toBe(0);
    expect(JSON.parse(comparison.stdout)).toMatchObject({ mode: "historical", successRateDelta: 0.5, baseline: { runId: "baseline" } });

    const moved = await cli("baseline", "set", "stable", second);
    expect(moved.code, moved.stderr).toBe(0);
    expect(JSON.parse(moved.stdout)).toMatchObject({ name: "stable", revision: 2, runId: "candidate" });
    const history = await cli("baseline", "history", "stable");
    expect(history.code, history.stderr).toBe(0);
    expect((JSON.parse(history.stdout) as BenchmarkBaselineInfo[]).map(({ revision, runId }) => ({ revision, runId })))
      .toEqual([{ revision: 1, runId: "baseline" }, { revision: 2, runId: "candidate" }]);
    const list = await cli("baseline", "list");
    expect(list.code, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([expect.objectContaining({ name: "stable", revision: 2, runId: "candidate" })]);
  });

  it("compares saved directories in both directions without treating a regression as a CI failure", async () => {
    const baseline = await savedRun("baseline", { passes: [false, true] });
    const candidate = await savedRun("candidate");
    const forward = await cli("compare", candidate, "--against", baseline);
    expect(forward.code, forward.stderr).toBe(0);
    expect(JSON.parse(forward.stdout)).toMatchObject({ comparable: true, complete: true, successRateDelta: 0.5,
      cases: [{ caseId: "case", successRateDelta: 0.5, change: "improved" }] });
    const reverse = await cli("compare", baseline, "--against", candidate);
    expect(reverse.code, reverse.stderr).toBe(0);
    expect(JSON.parse(reverse.stdout)).toMatchObject({ successRateDelta: -0.5, cases: [{ change: "regressed" }] });
  });

  it("requires exactly one baseline selector and rejects invalid or missing baseline names", async () => {
    const candidate = await savedRun("candidate");
    for (const args of [["compare", candidate], ["compare", candidate, "--baseline", "stable", "--against", candidate]]) {
      const result = await cli(...args);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Specify exactly one of --baseline or --against");
    }
    const invalid = await cli("baseline", "set", "../outside", candidate);
    expect(invalid.code).not.toBe(0);
    expect(invalid.stderr).toContain("Invalid benchmark baseline name");
    const missing = await cli("compare", candidate, "--baseline", "missing");
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("Benchmark baseline was not found");
    for (const command of ["run", "watch"]) {
      const empty = await cli(command, join(root, "suite"), "--baseline", "");
      expect(empty.code).not.toBe(0);
      expect(empty.stderr).toContain("Invalid benchmark baseline name");
    }
  });

  it("withholds deltas and exits 2 for incomplete or incompatible observations", async () => {
    const baseline = await savedRun("baseline");
    for (const [name, options, comparable, complete] of [
      ["partial", { incomplete: true }, true, false],
      ["changed-suite", { suiteDigest: "f".repeat(64) }, false, true],
      ["legacy", { missingRuntime: true }, false, true],
    ] as const) {
      const candidate = await savedRun(name, options);
      const result = await cli("compare", candidate, "--against", baseline);
      expect(result.code, result.stderr).toBe(2);
      const comparison = JSON.parse(result.stdout) as BenchmarkComparison;
      expect(comparison).toMatchObject({ comparable, complete, successRateDelta: null });
      expect(comparison.cases.every(item => item.successRateDelta === null)).toBe(true);
    }
    const rejected = await cli("baseline", "set", "partial", join(root, "partial"));
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("complete scored run");
  });

  it("exports escaped offline HTML and equivalent JSON without changing saved evidence", async () => {
    const caseId = "<img src=x onerror=alert(1)>";
    const baseline = await savedRun("baseline", { caseId, passes: [false, false] });
    const candidate = await savedRun("candidate", { caseId });
    const html = await cli("compare", candidate, "--against", baseline, "--format", "html");
    expect(html.code, html.stderr).toBe(0);
    expect(html.stdout).toContain("<!doctype html>");
    expect(html.stdout).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html.stdout).not.toContain(caseId);
    const output = join(candidate, "comparison.json");
    const exported = await cli("compare", candidate, "--against", baseline, "--output", output);
    expect(exported.code, exported.stderr).toBe(0);
    expect(exported.stdout).toContain("Comparison:");
    expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({ successRateDelta: 1, candidate: { runId: "candidate" } });
    expect(readBenchmarkRun(baseline).trials.map(trial => trial.grade.verdict)).toEqual(["fail", "fail"]);
    expect(readBenchmarkRun(candidate).trials.map(trial => trial.grade.verdict)).toEqual(["pass", "pass"]);
  });

  it("protects both run directories and the baseline catalog from comparison exports", async () => {
    const baseline = await savedRun("baseline");
    const candidate = await savedRun("candidate");
    const set = await cli("baseline", "set", "stable", baseline);
    expect(set.code, set.stderr).toBe(0);
    const catalog = join(env.ROLEBOX_DATA_DIR!, "benchmarks", "baselines");
    const protectedPaths = [join(baseline, "run.json"), join(baseline, "snapshot", "role.yaml"),
      join(candidate, "benchmark.sqlite"), join(candidate, "plan.json"), join(catalog, "baselines.sqlite")];
    for (const output of protectedPaths) {
      const before = await readFile(output);
      const result = await cli("compare", candidate, "--against", baseline, "--output", output);
      expect(result.code).not.toBe(0);
      expect(await readFile(output)).toEqual(before);
    }
    const insideCatalog = await cli("compare", candidate, "--baseline", "stable", "--output", join(catalog, "new-report.json"));
    expect(insideCatalog.code).not.toBe(0);
    const show = await cli("baseline", "show", "stable");
    expect(show.code, show.stderr).toBe(0);
    expect(JSON.parse(show.stdout)).toMatchObject({ revision: 1, runId: "baseline" });
  });
});


describe("benchmark baseline and comparison CLI with candidate matrices", () => {
  async function savedMatrixRun(name: string, options: {
    candidates?: Array<{ id: string; primaryRoleId?: string; provider?: string; model?: string; teammates?: string[] }>;
    suiteDigest?: string;
    failCandidates?: string[];
    unscoredCandidates?: string[];
    status?: BenchmarkRunRecord["status"];
  } = {}): Promise<string> {
    const candidates = options.candidates ?? [
      { id: "alpha", primaryRoleId: `role-${name}-alpha` },
      { id: "beta", primaryRoleId: `role-${name}-beta` },
    ];
    const record = matrixRunRecord({
      id: name,
      suiteId: "offline-suite",
      suiteDigest: options.suiteDigest ?? "a".repeat(64),
      candidates,
      caseIds: ["case"], repetitions: 1,
      status: options.status ?? "completed",
      trial: (trial, context) => {
        if (options.failCandidates?.includes(context.candidate.id)) {
          trial.grade = { verdict: "fail", assertions: [{ kind: "equals", passed: false }] };
        }
        if (options.unscoredCandidates?.includes(context.candidate.id)) {
          trial.result = { ...trial.result, status: "infra_error", turns: [], output: "", stopReason: "not_started" };
          trial.grade = { verdict: "unscored", assertions: [] };
        }
      },
    });
    const directory = join(root, name);
    const store = new BenchmarkStore(directory);
    try {
      store.create({ ...record, status: "running", trials: [] });
      for (const trial of record.trials) store.recordTrial(record.id, trial);
      store.finish(record);
    } finally { store.close(); }
    await writeFile(join(directory, "plan.json"), "{\"fixture\":true}\n");
    return directory;
  }

  it("selects matrix candidates explicitly, labels cross-candidate runs and requires --allow-cross-role", async () => {
    const baseline = await savedMatrixRun("baseline", {
      candidates: [
        { id: "alpha", primaryRoleId: "baseline-alpha" },
        { id: "beta", primaryRoleId: "baseline-beta" },
      ],
    });
    const candidate = await savedMatrixRun("candidate", {
      candidates: [
        { id: "alpha", primaryRoleId: "candidate-alpha" },
        { id: "beta", primaryRoleId: "candidate-beta" },
      ],
      failCandidates: ["beta"],
    });
    // Multi-candidate sides require explicit selection flags.
    const missing = await cli("compare", candidate, "--against", baseline);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("select one with --baseline-candidate");
    const unknown = await cli("compare", candidate, "--against", baseline, "--baseline-candidate", "ghost", "--candidate", "alpha");
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain('Baseline run has no candidate "ghost"; available candidates: alpha, beta');
    // Default comparison still rejects differing primary roles with exit 2.
    const denied = await cli("compare", candidate, "--against", baseline, "--baseline-candidate", "alpha", "--candidate", "alpha");
    expect(denied.code, denied.stderr).toBe(2);
    const deniedComparison = JSON.parse(denied.stdout) as BenchmarkComparison;
    expect(deniedComparison).toMatchObject({
      mode: "historical", comparable: false, complete: true,
      crossRole: true,
      compatibility: { status: "incompatible", reasons: ["Primary roles differ."] },
      condition: {
        samePrimaryRole: false, crossRole: true, allowCrossRole: false,
        baselinePrimaryRoleId: "baseline-alpha", candidatePrimaryRoleId: "candidate-alpha",
        baselineCandidateId: "alpha", candidateCandidateId: "alpha",
        candidateAlignment: "same-candidate",
      },
      successRateDelta: null, judgeScoreDelta: null,
    });
    // Opt-in makes the same pair comparable and carries condition metadata in JSON and HTML.
    const allowed = await cli("compare", candidate, "--against", baseline,
      "--baseline-candidate", "alpha", "--candidate", "alpha", "--allow-cross-role");
    expect(allowed.code, allowed.stderr).toBe(0);
    const allowedComparison = JSON.parse(allowed.stdout) as BenchmarkComparison;
    expect(allowedComparison).toMatchObject({
      mode: "historical", comparable: true, complete: true, crossRole: true,
      compatibility: { status: "comparable", reasons: [] },
      condition: {
        samePrimaryRole: false, crossRole: true, allowCrossRole: true,
        baselineCandidateId: "alpha", candidateCandidateId: "alpha",
        candidateAlignment: "same-candidate",
      },
      successRateDelta: 0,
    });
    expect(allowedComparison.cases[0]).toMatchObject({
      caseId: "case", successRateDelta: 0, change: "unchanged",
    });
    expect(allowedComparison.warnings.join(" ")).toContain("Cross-role comparison: the baseline and candidate primary roles differ");
    expect(allowedComparison.baseline.candidateId).toBe("alpha");
    expect(allowedComparison.baseline.summary.plannedTrials).toBe(1);
    const html = await cli("compare", candidate, "--against", baseline,
      "--baseline-candidate", "alpha", "--candidate", "alpha", "--allow-cross-role", "--format", "html");
    expect(html.code, html.stderr).toBe(0);
    expect(html.stdout).toContain("Condition: cross-role;");
    expect(html.stdout).toContain("cross-role allowed: yes.");
    expect(html.stdout).toContain("Cross-role comparison: the baseline and candidate primary roles differ (baseline-alpha vs candidate-alpha).");
    // Selecting different candidate ids is a labeled cross-candidate comparison.
    const crossCandidate = await cli("compare", candidate, "--against", baseline,
      "--baseline-candidate", "alpha", "--candidate", "beta");
    expect(crossCandidate.code).toBe(2);
    const crossCandidateJson = JSON.parse(crossCandidate.stdout) as BenchmarkComparison;
    expect(crossCandidateJson.condition.candidateAlignment).toBe("cross-candidate");
    expect(crossCandidateJson.compatibility.reasons).toContain("Primary roles differ.");
    expect(crossCandidateJson.warnings.join(" ")).toContain("The selected candidates differ (baseline candidate alpha vs candidate beta)");
    const crossCandidateAllowed = await cli("compare", candidate, "--against", baseline,
      "--baseline-candidate", "alpha", "--candidate", "beta", "--allow-cross-role");
    expect(crossCandidateAllowed.code, crossCandidateAllowed.stderr).toBe(0);
    const crossAllowedJson = JSON.parse(crossCandidateAllowed.stdout) as BenchmarkComparison;
    expect(crossAllowedJson).toMatchObject({
      comparable: true, complete: true,
      successRateDelta: -1,
      condition: { candidateAlignment: "cross-candidate", baselineCandidateId: "alpha", candidateCandidateId: "beta" },
    });
    // A candidate flag on a single-target side is rejected.
    const single = await savedRun("single");
    const mixed = await cli("compare", single, "--against", candidate,
      "--baseline-candidate", "alpha", "--candidate", "alpha");
    expect(mixed.code).not.toBe(0);
    expect(mixed.stderr).toContain("Candidate run has no candidates");
    const baselineFlagSingle = await cli("compare", candidate, "--against", single, "--baseline-candidate", "alpha");
    expect(baselineFlagSingle.code).not.toBe(0);
    expect(baselineFlagSingle.stderr).toContain("Baseline run has no candidates");
  });

  it("auto-selects one-candidate matrices and stores matrix baselines with candidateIds", async () => {
    const baseline = await savedMatrixRun("baseline", { candidates: [{ id: "only" }] });
    const candidate = await savedMatrixRun("candidate", { candidates: [{ id: "only" }], failCandidates: ["only"] });
    // Both sides auto-select the sole candidate without flags.
    const compared = await cli("compare", candidate, "--against", baseline);
    expect(compared.code, compared.stderr).toBe(0);
    const comparison = JSON.parse(compared.stdout) as BenchmarkComparison;
    expect(comparison).toMatchObject({
      comparable: true, complete: true, successRateDelta: -1,
      condition: { candidateAlignment: "same-candidate", baselineCandidateId: "only", candidateCandidateId: "only" },
    });
    // A different candidate id on one side becomes a cross-candidate comparison.
    const other = await savedMatrixRun("other", { candidates: [{ id: "second", primaryRoleId: "role-second" }] });
    const cross = await cli("compare", other, "--against", baseline, "--baseline-candidate", "only");
    expect(cross.code).toBe(2);
    const crossJson = JSON.parse(cross.stdout) as BenchmarkComparison;
    expect(crossJson.condition.candidateAlignment).toBe("cross-candidate");
    expect(crossJson.compatibility.reasons).toContain("Primary roles differ.");

    // Saves, shows and lists matrix baselines with sorted candidate ids and summaries.
    const set = await cli("baseline", "set", "matrix-main", candidate);
    expect(set.code, set.stderr).toBe(0);
    const info = JSON.parse(set.stdout) as BenchmarkBaselineInfo & { summary: { candidates?: Array<{ candidateId: string }> } };
    expect(info.candidateIds).toEqual(["only"]);
    expect(info.summary.candidates?.map((entry) => entry.candidateId)).toEqual(["only"]);
    const show = await cli("baseline", "show", "matrix-main");
    expect(show.code, show.stderr).toBe(0);
    expect(JSON.parse(show.stdout)).toEqual(info);
    const list = await cli("baseline", "list");
    expect(list.code, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([expect.objectContaining({ name: "matrix-main", candidateIds: ["only"] })]);
    const againstName = await cli("compare", baseline, "--baseline", "matrix-main");
    expect(againstName.code, againstName.stderr).toBe(0);
    expect(JSON.parse(againstName.stdout)).toMatchObject({
      comparable: true, condition: { candidateAlignment: "same-candidate" },
    });
  });

  it("refuses incomplete matrix comparisons with exit 2 and keeps matrix fields out of single-target output", async () => {
    const baseline = await savedMatrixRun("baseline", { candidates: [{ id: "only" }] });
    const incomplete = await savedMatrixRun("incomplete", {
      candidates: [{ id: "only" }], status: "incomplete", unscoredCandidates: ["only"],
    });
    const result = await cli("compare", incomplete, "--against", baseline);
    expect(result.code).toBe(2);
    const comparison = JSON.parse(result.stdout) as BenchmarkComparison;
    expect(comparison).toMatchObject({ comparable: true, complete: false, successRateDelta: null, judgeScoreDelta: null });
    expect(comparison.cases[0]).toMatchObject({
      successRateDelta: null, change: "not_compared",
      judgeScoreDelta: null, judgeScoreReason: "at least one side is incomplete",
    });
    // The single-target CLI output stays free of matrix condition keys.
    const singleBaseline = await savedRun("single-baseline", { passes: [true, false] });
    const singleCandidate = await savedRun("single-candidate");
    const single = await cli("compare", singleCandidate, "--against", singleBaseline);
    expect(single.code, single.stderr).toBe(0);
    const singleJson = JSON.parse(single.stdout) as BenchmarkComparison;
    expect(singleJson.condition.candidateAlignment).toBe("single-target");
    expect(singleJson.baseline).not.toHaveProperty("candidateId");
    expect(singleJson.baseline.summary).not.toHaveProperty("candidates");
  });
});
