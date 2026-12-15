import { afterEach, describe, expect, it } from "vitest";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { readBenchmarkRun } from "../../src/benchmark/store.ts";
import { parseBenchmarkRunRecord, renderBenchmarkHtml, summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import { zeroUsage } from "../../src/benchmark/usage.ts";
import type { BenchmarkJudgeRequest, BenchmarkJudgeResponse } from "../../src/benchmark/judge.ts";
import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function workspaceFixture() {
  const root = await mkdtemp(join(tmpdir(), "benchmark-run-partial-")); roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "suite"), "code-fix");
  const loaded = await loadBenchmarkSuite(directory);
  loaded.suite.run.repetitions = 1;
  loaded.suite.run.concurrency = 1;
  // Deterministic single llm_judge assertion so any judge invocation is observable
  // and partial captures can prove the judge never sees incomplete evidence.
  loaded.cases[0]!.assertions = [{ kind: "llm_judge", rubric: "Does the workspace contain the fix?", minScore: 0.5, includeWorkspace: true }];
  loaded.judge = { provider: "judge-provider", model: "judge-model", plugins: [], env: [], timeoutMs: 5_000, roles: [] };
  return { root, directory, loaded, outputDirectory: join(root, "results") };
}

const judgeResponse: BenchmarkJudgeResponse = {
  protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
  verdict: { verdict: "pass", score: 0.9, reason: "Fixed.", evidence: ["function sum"] },
  usage: { inputTokens: 5, outputTokens: 2, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } },
  outputDigest: "f".repeat(64),
};

function completed(request: BenchmarkWorkerRequest, overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "Fixed",
    turns: [{ index: 0, output: "Fixed", chars: 5, truncated: false }], stopReason: "turns_complete",
    usage: { inputTokens: 10, outputTokens: 4, costUsd: null, source: "host", coverage: { started: 1, accounted: 1, status: "complete" } },
    durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
    runtime: { dshVersion: "1.0.0", roleboxVersion: "1.0.0" },
    ...overrides,
  };
}

describe.skipIf(process.platform === "win32")("benchmark partial workspace artifacts", () => {
  it("keeps timeout workspace artifacts after confirmed termination and never grades them", async () => {
    const target = await workspaceFixture();
    let workspace = "";
    const judgeRequests: BenchmarkJudgeRequest[] = [];
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => {
        workspace = request.workspace;
        await writeFile(join(request.workspace, "src", "added.txt"), "late work");
        return completed(request, {
          status: "task_timeout", output: "partial answer",
          turns: [{ index: 0, output: "partial answer", chars: 14, truncated: false }],
          stopReason: "turn_failed",
          usage: { inputTokens: 7, outputTokens: 3, costUsd: null, source: "host", coverage: { started: 2, accounted: 1, status: "partial" } },
        });
      },
      judgeTransport: async (request) => { judgeRequests.push(request); return judgeResponse; },
    });
    expect(judgeRequests).toHaveLength(0);
    expect(result.record.status).toBe("completed");
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe("task_timeout");
    expect(trial.result.output).toBe("partial answer");
    expect(trial.result.usage.coverage).toEqual({ started: 2, accounted: 1, status: "partial" });
    expect(trial.grade).toEqual({ verdict: "fail", assertions: [] });
    expect(trial.workspace).toMatchObject({
      artifactDirectory: "artifacts/000000/workspace",
      capture: {
        completeness: "partial", trialStatus: "task_timeout", reason: "trial_incomplete",
        omittedFiles: 0, omittedBytes: 0,
      },
    });
    expect(trial.workspace!.changes.map((change) => [change.path, change.kind])).toEqual([["src/added.txt", "added"]]);
    expect(trial.workspace!.fixtureDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(trial.workspace!.resultDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "src", "added.txt"), "utf8")).toBe("late work");
    expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "src", "sum.mjs"), "utf8")).toContain("function sum");
    await expect(access(workspace)).rejects.toThrow();
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
    expect(parseBenchmarkRunRecord(result.record).trials[0]!.workspace?.capture?.trialStatus).toBe("task_timeout");
    expect(summarizeBenchmarkRun(result.record).successRate).toBe(0);
    const html = renderBenchmarkHtml(result.record);
    expect(html).toContain("Partial workspace capture (trial status: task_timeout; reason: trial_incomplete)");
    expect(html).toContain("<code>artifacts/000000/workspace</code>");
    expect(html).toMatch(/2 files, \d+ bytes saved, 0 omitted/);
  });

  const failureCases: Array<[string, Partial<BenchmarkWorkerResult>, string, string]> = [
    ["task_failure", { status: "task_failure", output: "partial", turns: [{ index: 0, output: "partial", chars: 7, truncated: false }], stopReason: "turn_failed" }, "fail", "completed"],
    ["infra_error", { status: "infra_error", output: "", turns: [], stopReason: "not_started" }, "unscored", "incomplete"],
    ["cancelled", { status: "cancelled", output: "", turns: [], stopReason: "not_started" }, "unscored", "incomplete"],
  ];
  it.each(failureCases)("captures partial evidence for a confirmed %s trial without changing grading", async (status, overrides, verdict, runStatus) => {
    const target = await workspaceFixture();
    let judgeCalls = 0;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => {
        await writeFile(join(request.workspace, "notes.txt"), `${status} evidence`);
        return completed(request, overrides);
      },
      judgeTransport: async () => { judgeCalls += 1; return judgeResponse; },
    });
    expect(judgeCalls).toBe(0);
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe(status);
    expect(trial.grade.verdict).toBe(verdict);
    expect(trial.grade.assertions).toEqual([]);
    expect(trial.workspace).toMatchObject({
      artifactDirectory: "artifacts/000000/workspace",
      capture: { completeness: "partial", trialStatus: status, reason: "trial_incomplete", omittedFiles: 0, omittedBytes: 0 },
    });
    expect(trial.workspace!.changes.map((change) => [change.path, change.kind])).toEqual([["notes.txt", "added"]]);
    expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "notes.txt"), "utf8")).toBe(`${status} evidence`);
    expect(result.record.status).toBe(runStatus);
    expect(parseBenchmarkRunRecord(result.record).trials[0]!.workspace?.capture?.trialStatus).toBe(status);
  });

  it("records no workspace evidence for a trial cancelled before preparation", async () => {
    const target = await workspaceFixture();
    const controller = new AbortController();
    controller.abort();
    let invoked = 0;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory, signal: controller.signal,
      execute: async (request) => { invoked += 1; return completed(request); },
    });
    expect(invoked).toBe(0);
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe("cancelled");
    expect(trial.result.interruptionReason).toBe("user_cancelled");
    expect(trial.result.usage).toEqual(zeroUsage());
    expect(trial.workspace).toBeUndefined();
    await expect(access(join(result.directory, "artifacts"))).rejects.toThrow();
  });

  it("saves a bounded partial subset for an oversized completed workspace, marks it unscored and skips the judge", async () => {
    const target = await workspaceFixture();
    let judgeCalls = 0;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => {
        await writeFile(join(request.workspace, "huge.bin"), Buffer.alloc(1_048_577, 7));
        return completed(request);
      },
      judgeTransport: async () => { judgeCalls += 1; return judgeResponse; },
    });
    expect(judgeCalls).toBe(0);
    expect(result.record.status).toBe("incomplete");
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe("completed");
    expect(trial.grade.verdict).toBe("unscored");
    expect(trial.grade.assertions).toEqual([]);
    expect(trial.grade.error).toBe("Workspace evidence could not be captured within supported file limits.");
    expect(trial.workspace).toMatchObject({
      artifactDirectory: "artifacts/000000/workspace",
      capture: {
        completeness: "partial", trialStatus: "completed", reason: "bounds",
        omittedFiles: 1, omittedBytes: 1_048_577, omittedPaths: ["huge.bin"],
      },
    });
    expect(trial.workspace!.changes.map((change) => change.path)).not.toContain("huge.bin");
    expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "src", "sum.mjs"), "utf8")).toContain("function sum");
    await expect(access(join(result.directory, trial.workspace!.artifactDirectory, "huge.bin"))).rejects.toThrow();
    expect(parseBenchmarkRunRecord(result.record).trials[0]!.grade.verdict).toBe("unscored");
    const html = renderBenchmarkHtml(result.record);
    expect(html).toContain("Partial workspace capture (trial status: completed; reason: bounds)");
    expect(html).toContain("1 omitted");
  });

  it("drops a secret workspace file from a completed capture, keeps the rest partial, unscored and never calls the judge", async () => {
    const key = "BENCHMARK_PARTIAL_SECRET";
    const previous = process.env[key];
    const secret = "fixture-partial-secret-value";
    process.env[key] = secret;
    try {
      const target = await workspaceFixture();
      target.loaded.suite.host.env = [key];
      let judgeCalls = 0;
      const result = await runBenchmark(target.loaded, {
        outputDirectory: target.outputDirectory,
        execute: async (request) => {
          await writeFile(join(request.workspace, "credential.txt"), `token=${secret}`);
          await writeFile(join(request.workspace, "src", "sum.mjs"), "export function sum(values) { return values.reduce((a, b) => a + b, 0); }\n");
          return completed(request);
        },
        judgeTransport: async () => { judgeCalls += 1; return judgeResponse; },
      });
      expect(judgeCalls).toBe(0);
      expect(result.record.status).toBe("incomplete");
      const trial = result.record.trials[0]!;
      expect(trial.grade.verdict).toBe("unscored");
      expect(trial.grade.assertions).toEqual([]);
      expect(trial.grade.error).toContain("explicitly allowed environment value; secret files were omitted");
      expect(trial.workspace).toMatchObject({
        artifactDirectory: "artifacts/000000/workspace",
        capture: {
          completeness: "partial", trialStatus: "completed", reason: "secret_redacted",
          omittedFiles: 1, omittedBytes: `token=${secret}`.length,
        },
      });
      expect(trial.workspace!.capture!.omittedPaths ?? []).not.toContain("credential.txt");
      expect(trial.workspace!.changes.some((change) => change.path === "credential.txt")).toBe(false);
      expect(JSON.stringify(result.record)).not.toContain(secret);
      expect(JSON.stringify(readBenchmarkRun(result.directory))).not.toContain(secret);
      const artifactRoot = join(result.directory, trial.workspace!.artifactDirectory);
      await expect(access(join(artifactRoot, "credential.txt"))).rejects.toThrow();
      expect(await readFile(join(artifactRoot, "src", "sum.mjs"), "utf8")).toContain("reduce");
      const html = renderBenchmarkHtml(result.record);
      expect(html).not.toContain(secret);
      expect(html).toContain("reason: secret_redacted");
      expect(parseBenchmarkRunRecord(result.record).trials[0]!.grade.verdict).toBe("unscored");
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  });

  it("drops secret files from a timeout capture while keeping its fail grade", async () => {
    const key = "BENCHMARK_PARTIAL_TIMEOUT_SECRET";
    const previous = process.env[key];
    const secret = "fixture-timeout-secret-value";
    process.env[key] = secret;
    try {
      const target = await workspaceFixture();
      target.loaded.suite.host.env = [key];
      const result = await runBenchmark(target.loaded, {
        outputDirectory: target.outputDirectory,
        execute: async (request) => {
          await writeFile(join(request.workspace, "credential.txt"), secret);
          await writeFile(join(request.workspace, "notes.txt"), "kept");
          return completed(request, {
            status: "task_timeout", output: "partial",
            turns: [{ index: 0, output: "partial", chars: 7, truncated: false }],
            stopReason: "turn_failed",
          });
        },
      });
      const trial = result.record.trials[0]!;
      expect(trial.result.status).toBe("task_timeout");
      expect(trial.grade.verdict).toBe("fail");
      expect(trial.workspace).toMatchObject({
        capture: { completeness: "partial", trialStatus: "task_timeout", reason: "secret_redacted", omittedFiles: 1 },
      });
      expect(JSON.stringify(result.record)).not.toContain(secret);
      const artifactRoot = join(result.directory, trial.workspace!.artifactDirectory);
      await expect(access(join(artifactRoot, "credential.txt"))).rejects.toThrow();
      expect(await readFile(join(artifactRoot, "notes.txt"), "utf8")).toBe("kept");
      expect(result.record.status).toBe("completed");
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  });

  it("never captures workspace evidence when termination is unconfirmed", async () => {
    const target = await workspaceFixture();
    let workspace = "";
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => {
        workspace = request.workspace;
        roots.push(dirname(request.workspace));
        await writeFile(join(request.workspace, "evidence.txt"), "untrusted");
        return completed(request, { terminationConfirmed: false });
      },
    });
    const trigger = result.record.trials[0]!;
    expect(trigger.result.status).toBe("infra_error");
    expect(trigger.result.terminationConfirmed).toBe(false);
    expect(trigger.grade.verdict).toBe("unscored");
    expect(trigger.workspace).toBeUndefined();
    expect(result.record.trials).toHaveLength(1);
    expect(result.record.status).toBe("incomplete");
    // The unconfirmed trial's temporary root is retained for inspection, but no
    // artifact directory is ever written.
    await access(workspace);
    await expect(access(join(result.directory, "artifacts"))).rejects.toThrow();
    // An unconfirmed-continuation run cannot satisfy the report record either if
    // it claims completion; incomplete is still valid.
    expect(parseBenchmarkRunRecord(result.record).status).toBe("incomplete");
  });

  it("records an empty partial capture with unknown omission counts when the workspace disappeared", async () => {
    const target = await workspaceFixture();
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => {
        await rm(request.workspace, { recursive: true, force: true });
        return completed(request, {
          status: "task_timeout", output: "partial",
          turns: [{ index: 0, output: "partial", chars: 7, truncated: false }],
          stopReason: "turn_failed",
        });
      },
      judgeTransport: async () => judgeResponse,
    });
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe("task_timeout");
    expect(trial.grade.verdict).toBe("fail");
    // The capture never fabricates file counts: an unreadable root is an
    // empty partial capture with null omission counts, still marked partial and
    // never treated as complete evidence.
    expect(trial.workspace).toMatchObject({
      artifactDirectory: "artifacts/000000/workspace",
      capture: {
        completeness: "partial", trialStatus: "task_timeout", reason: "trial_incomplete",
        files: 0, bytes: 0, omittedFiles: null, omittedBytes: null,
      },
    });
    expect(trial.workspace!.changes).toEqual([]);
    expect(result.record.status).toBe("completed");
    expect(parseBenchmarkRunRecord(result.record).trials[0]!.workspace?.capture?.completeness).toBe("partial");
  });

  it("writes no staging directory names into the saved run directory", async () => {
    const target = await workspaceFixture();
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => completed(request, {
        status: "task_failure", output: "partial",
        turns: [{ index: 0, output: "partial", chars: 7, truncated: false }],
        stopReason: "turn_failed",
      }),
      judgeTransport: async () => judgeResponse,
    });
    expect(await readdir(join(result.directory, "artifacts"))).toEqual(["000000"]);
    expect(await readdir(join(result.directory, "artifacts", "000000"))).toEqual(["workspace"]);
    expect(JSON.stringify(result.record)).not.toContain(".staging-");
  });

  it("treats a JSON-escaped allowed environment value in a completed workspace as a secret leak", async () => {
    const key = "BENCHMARK_PARTIAL_ESCAPED_SECRET";
    const pathKey = "BENCHMARK_PARTIAL_PATH_SECRET";
    const previous = process.env[key];
    const previousPath = process.env[pathKey];
    const secret = 'fixture-"quoted"\\secret';
    const escaped = JSON.stringify(secret).slice(1, -1);
    const pathSecret = 'fixture-"quoted"-path';
    expect(escaped).not.toBe(secret);
    process.env[key] = secret;
    process.env[pathKey] = pathSecret;
    try {
      const target = await workspaceFixture();
      target.loaded.suite.host.env = [key, pathKey];
      let judgeCalls = 0;
      const result = await runBenchmark(target.loaded, {
        outputDirectory: target.outputDirectory,
        execute: async (request) => {
          await writeFile(join(request.workspace, "json-escaped.json"), `{"token":"${escaped}"}`);
          await writeFile(join(request.workspace, `name-${pathSecret}.txt`), "path leak");
          await writeFile(join(request.workspace, "notes.txt"), "public note");
          return completed(request);
        },
        judgeTransport: async () => { judgeCalls += 1; return judgeResponse; },
      });
      expect(judgeCalls).toBe(0);
      expect(result.record.status).toBe("incomplete");
      const trial = result.record.trials[0]!;
      expect(trial.result.status).toBe("completed");
      expect(trial.grade.verdict).toBe("unscored");
      expect(trial.grade.assertions).toEqual([]);
      expect(trial.grade.error).toContain("explicitly allowed environment value; secret files were omitted");
      expect(trial.workspace).toMatchObject({
        artifactDirectory: "artifacts/000000/workspace",
        capture: {
          completeness: "partial", trialStatus: "completed", reason: "secret_redacted",
          omittedFiles: 2,
        },
      });
      expect(trial.workspace!.capture!.omittedPaths ?? []).not.toContain("json-escaped.json");
      expect(trial.workspace!.capture!.omittedPaths ?? []).not.toContain(`name-${pathSecret}.txt`);
      const changedPaths = trial.workspace!.changes.map((change) => change.path);
      expect(changedPaths).not.toContain("json-escaped.json");
      expect(changedPaths).not.toContain(`name-${pathSecret}.txt`);
      expect(changedPaths).toContain("notes.txt");
      const recordJson = JSON.stringify(result.record);
      expect(recordJson).not.toContain(secret);
      expect(recordJson).not.toContain(escaped);
      expect(recordJson).not.toContain(pathSecret);
      const storedJson = JSON.stringify(readBenchmarkRun(result.directory));
      expect(storedJson).not.toContain(secret);
      expect(storedJson).not.toContain(escaped);
      expect(storedJson).not.toContain(pathSecret);
      const html = renderBenchmarkHtml(result.record);
      expect(html).not.toContain(secret);
      expect(html).not.toContain(escaped);
      expect(html).not.toContain(pathSecret);
      expect(html).toContain("reason: secret_redacted");
      const artifactRoot = join(result.directory, trial.workspace!.artifactDirectory);
      await expect(access(join(artifactRoot, "json-escaped.json"))).rejects.toThrow();
      await expect(access(join(artifactRoot, `name-${pathSecret}.txt`))).rejects.toThrow();
      expect(await readFile(join(artifactRoot, "notes.txt"), "utf8")).toBe("public note");
      expect(parseBenchmarkRunRecord(result.record).trials[0]!.grade.verdict).toBe("unscored");
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
      if (previousPath === undefined) delete process.env[pathKey]; else process.env[pathKey] = previousPath;
    }
  });
});
