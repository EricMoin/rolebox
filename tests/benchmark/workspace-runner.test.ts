import { afterEach, describe, expect, it } from "vitest";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { readBenchmarkRun } from "../../src/benchmark/store.ts";
import { parseBenchmarkRunRecord, renderBenchmarkHtml, summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkJudgeRequest } from "../../src/benchmark/judge.ts";
import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "benchmark-workspace-run-"));
  roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "suite"), "code-fix");
  const loaded = await loadBenchmarkSuite(directory);
  return { root, directory, loaded, outputDirectory: join(root, "results") };
}

function completed(request: BenchmarkWorkerRequest): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "Fixed",
    turns: [{ index: 0, output: "Fixed", chars: 5, truncated: false }], stopReason: "turns_complete",
    durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
    runtime: { dshVersion: "1.0.0", roleboxVersion: "1.0.0" },
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
  };
}

/** A one-shot barrier that only releases once `size` callers have arrived. */
function startedBarrier(size: number): { reached: Promise<void>; arrive: () => void } {
  let arrived = 0;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { release = resolve; });
  return {
    reached,
    arrive: () => { arrived += 1; if (arrived >= size) release(); },
  };
}

/** Resolve when the shared run signal aborts; tolerate an already-aborted signal. */
function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** A cancelled worker result with no driven turn. */
function cancelled(request: BenchmarkWorkerRequest): BenchmarkWorkerResult {
  return { ...completed(request), status: "cancelled", output: "", turns: [] };
}

describe.skipIf(process.platform === "win32")("workspace benchmark lifecycle", () => {
  it("freezes fixtures and checks, scores independent trials and preserves final files before cleanup", async () => {
    const target = await fixture();
    const source = join(target.directory, "fixtures", "sum", "src", "sum.mjs");
    const before = await readFile(source, "utf8");
    await writeFile(source, "edited after load");
    await writeFile(join(target.directory, "checks", "sum", "check.mjs"), "throw new Error('changed check');");
    target.loaded.suite.run.repetitions = 2;
    target.loaded.suite.run.concurrency = 2;
    const workspaces: string[] = [];
    const result = await runBenchmark(target.loaded, { outputDirectory: target.outputDirectory, execute: async request => {
      expect(request.workspaceTask).toBe(true);
      workspaces.push(request.workspace);
      const file = join(request.workspace, "src", "sum.mjs");
      expect(await readFile(file, "utf8")).toBe(before);
      await writeFile(file, before.replace("total + value);", "total + value, 0);"));
      return completed(request);
    } });
    expect(result.record.status).toBe("completed");
    expect(summarizeBenchmarkRun(result.record).successRate).toBe(1);
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
    expect(new Set(workspaces).size).toBe(2);
    for (const trial of result.record.trials) {
      expect(trial.workspace?.changes[0]).toMatchObject({ path: "src/sum.mjs", kind: "modified", beforeText: before });
      expect(trial.grade.assertions[1]!.command?.stdout).toContain("All sum checks passed");
      expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "src", "sum.mjs"), "utf8"))
        .toBe(before.replace("total + value);", "total + value, 0);"));
    }
    for (const workspace of workspaces) await expect(access(workspace)).rejects.toThrow();
    expect(await readFile(source, "utf8")).toBe("edited after load");
  });

  it("sends selected late workspace evidence to the judge with bounded metadata", async () => {
    const target = await fixture();
    const source = join(target.directory, "fixtures", "sum", "src", "sum.mjs");
    const before = await readFile(source, "utf8");
    const fixed = before.replace("total + value);", "total + value, 0);");
    target.loaded.judge = {
      provider: "judge-provider", model: "judge-model",
      plugins: [], env: [], timeoutMs: 5_000, roles: [],
    };
    const item = target.loaded.cases[0]!;
    item.judgeEvidence = { includePaths: ["src/sum.mjs"], summaryMaxChars: 2048 };
    item.assertions = [
      { kind: "file_contains", path: "src/sum.mjs", value: "function sum" },
      { kind: "llm_judge", rubric: "Does the summary show the final core implementation?", minScore: 0.5, includeWorkspace: true },
    ];
    let captured: BenchmarkJudgeRequest | undefined;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request) => {
        await writeFile(join(request.workspace, "src", "sum.mjs"), fixed);
        await mkdir(join(request.workspace, "a"), { recursive: true });
        await writeFile(join(request.workspace, "a", "notes.txt"), "n".repeat(6_000));
        await writeFile(join(request.workspace, "z.txt"), "zzz");
        return completed(request);
      },
      judgeTransport: async (request) => {
        captured = request;
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: { verdict: "pass", score: 0.9, reason: "Selected core file shown.", evidence: ["SUM"] },
          outputDigest: "e".repeat(64),
        };
      },
    });
    expect(result.record.status).toBe("completed");
    expect(captured).toBeDefined();
    expect(captured!.workspaceSummary!.startsWith("SELECTED src/sum.mjs\n")).toBe(true);
    expect(captured!.workspaceSummary!).toContain("total + value, 0");
    expect(captured!.workspaceSummary!.length).toBeLessThanOrEqual(2048);
    expect(captured!.workspaceSummary!).toContain("\n[truncated]");
    expect(captured!.inputTruncated).toBe(true);
    expect(captured!.target).toMatchObject({ roleId: "role", displayName: "Code fix benchmark" });
    expect(JSON.stringify(captured!.target)).not.toContain("Inspect the task and workspace files");
    const assertion = result.record.trials[0]!.grade.assertions.find(entry => entry.kind === "llm_judge")!;
    expect(assertion.judge?.workspace).toMatchObject({
      budgetChars: 2048,
      includePaths: ["src/sum.mjs"],
      includedPaths: ["src/sum.mjs", "a/notes.txt"],
      missingPaths: [],
      truncated: true,
      redacted: false,
    });
    expect(assertion.judge?.workspace?.omittedCount).toBeGreaterThanOrEqual(1);
    const parsed = parseBenchmarkRunRecord(JSON.parse(JSON.stringify(result.record)));
    expect(parsed).toEqual(result.record);
    const html = renderBenchmarkHtml(parsed);
    expect(html).toContain("Judge workspace evidence: budget 2048");
    expect(html).toContain("src/sum.mjs");
    expect(html).toContain("truncated");
  });

  it("rejects workspace evidence with allowed values before any judge with judgeEvidence", async () => {
    const target = await fixture();
    const key = "BENCHMARK_TEST_SECRET";
    const previous = process.env[key];
    const secret = "fixture-credential-not-a-real-secret";
    process.env[key] = secret;
    target.loaded.suite.host.env = [key];
    target.loaded.judge = {
      provider: "judge-provider", model: "judge-model",
      plugins: [], env: [], timeoutMs: 5_000, roles: [],
    };
    const item = target.loaded.cases[0]!;
    item.judgeEvidence = { includePaths: ["credential.txt"], summaryMaxChars: 2048 };
    item.assertions = [{
      kind: "llm_judge", rubric: "Does the credential leak?", minScore: 0.5, includeWorkspace: true,
    }];
    let judgeCalls = 0;
    try {
      const result = await runBenchmark(target.loaded, {
        outputDirectory: target.outputDirectory,
        execute: async (request) => {
          await writeFile(join(request.workspace, "credential.txt"), secret);
          return completed(request);
        },
        judgeTransport: async () => { judgeCalls += 1; throw new Error("must not run"); },
      });
      expect(judgeCalls).toBe(0);
      expect(result.record.status).toBe("incomplete");
      const trial = result.record.trials[0]!;
      // P1.6: the secret file is dropped and the rest of the workspace is kept
      // as visibly partial evidence; the completed trial stays unscored and no
      // judge ever sees secret material.
      expect(trial.workspace).toMatchObject({
        artifactDirectory: `artifacts/${trial.id}/workspace`,
        capture: { completeness: "partial", trialStatus: "completed", reason: "secret_redacted" },
      });
      expect(trial.workspace!.capture!.omittedFiles).toBeGreaterThanOrEqual(1);
      expect(trial.workspace!.capture!.omittedPaths ?? []).not.toContain("credential.txt");
      expect(trial.workspace!.changes.map((change) => change.path)).not.toContain("credential.txt");
      expect(trial.grade.verdict).toBe("unscored");
      expect(trial.grade.assertions).toEqual([]);
      expect(trial.grade.error).toContain("explicitly allowed environment value");
      expect(JSON.stringify(readBenchmarkRun(result.directory))).not.toContain(secret);
      expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "src", "sum.mjs"), "utf8")).toContain("function sum");
      await expect(access(join(result.directory, trial.workspace!.artifactDirectory, "credential.txt"))).rejects.toThrow();
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  });

  it("counts failed checks as a scored failure and a missing grader executable as unscored", async () => {
    const target = await fixture();
    const failed = await runBenchmark(target.loaded, { outputDirectory: target.outputDirectory, execute: async request => completed(request) });
    expect(failed.record.status).toBe("completed");
    expect(summarizeBenchmarkRun(failed.record).successRate).toBe(0);
    expect(readBenchmarkRun(failed.directory).trials[0]!.grade.verdict).toBe("fail");
    target.loaded.cases[0]!.assertions = [{ kind: "command", argv: ["benchmark-executable-does-not-exist"], timeoutMs: 100, expectedExitCode: 0 }];
    const error = await runBenchmark(target.loaded, { outputDirectory: target.outputDirectory, execute: async request => completed(request) });
    expect(error.record.status).toBe("incomplete");
    expect(error.record.trials[0]!.result.status).toBe("completed");
    expect(readBenchmarkRun(error.directory).trials[0]!.grade).toMatchObject({ verdict: "unscored" });
    expect(summarizeBenchmarkRun(error.record).successRate).toBeNull();
  });

  it("keeps completed workspace evidence when the judge cannot confirm termination", async () => {
    const target = await fixture();
    const source = join(target.directory, "fixtures", "sum", "src", "sum.mjs");
    const before = await readFile(source, "utf8");
    target.loaded.judge = {
      provider: "judge-provider", model: "judge-model",
      plugins: [], env: [], timeoutMs: 5_000, roles: [],
    };
    target.loaded.cases[0]!.assertions.push({
      kind: "llm_judge", rubric: "The fix is correct.", minScore: 0.5, includeWorkspace: false,
    });
    let judgeCalls = 0;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async request => {
        roots.push(join(request.workspace, ".."));
        const file = join(request.workspace, "src", "sum.mjs");
        expect(await readFile(file, "utf8")).toBe(before);
        await writeFile(file, before.replace("total + value);", "total + value, 0);"));
        return completed(request);
      },
      judgeTransport: async () => {
        judgeCalls += 1;
        return { protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: false };
      },
    });
    expect(judgeCalls).toBe(1);
    const trial = result.record.trials[0]!;
    // A grader that only fails to confirm its own teardown keeps the completed
    // episode and its workspace evidence; rewriting the trial to an
    // infrastructure error would make that evidence unparseable.
    expect(trial.result).toMatchObject({ status: "completed", terminationConfirmed: true });
    expect(trial.grade).toMatchObject({ verdict: "unscored", terminationConfirmed: false });
    expect(trial.grade.error).toBe("The LLM judge did not confirm termination.");
    expect(trial.workspace?.changes[0]).toMatchObject({ path: "src/sum.mjs", kind: "modified" });
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
  });

  it("keeps a workspace trial's completed evidence and aborts when grading throws", async () => {
    const target = await fixture();
    const source = join(target.directory, "fixtures", "sum", "src", "sum.mjs");
    const before = await readFile(source, "utf8");
    const fixed = before.replace("total + value);", "total + value, 0);");
    // One workspace case driven three times under two consumers: one triggering
    // trial grades, one started sibling observes the abort, one job never starts.
    target.loaded.suite.run.repetitions = 3;
    target.loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    let calls = 0;
    let gradeCalls = 0;
    let triggerRoot = "";
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory,
      execute: async (request, { signal }) => {
        const index = calls++;
        const root = dirname(request.workspace);
        // Register every started trial root so the hook still removes it if this
        // test fails before the runner's own cleanup.
        roots.push(root);
        barrier.arrive();
        await barrier.reached;
        if (index === 0) {
          triggerRoot = root;
          await writeFile(join(request.workspace, "src", "sum.mjs"), fixed);
          return completed(request);
        }
        await waitForAbort(signal);
        return cancelled(request);
      },
      // The workspace grading branch must behave exactly like the
      // no-workspace branch: a thrown grader cannot confirm its own teardown.
      gradeTrial: async () => {
        gradeCalls += 1;
        throw new Error("private grader diagnostic");
      },
    });
    expect(calls).toBe(2);
    expect(gradeCalls).toBe(1);
    expect(result.record.trials).toHaveLength(3);
    // Which consumer reaches `execute` first is a scheduling detail, so the
    // trigger is identified by its completed episode instead of a fixed id.
    const completedTrials = result.record.trials.filter(trial => trial.result.status === "completed");
    expect(completedTrials).toHaveLength(1);
    const trigger = completedTrials[0]!;
    // The completed episode and its workspace evidence survive the grader
    // exception; only the grade is demoted with the runner-owned diagnostic.
    expect(trigger.result).toMatchObject({ status: "completed", terminationConfirmed: true });
    expect(trigger.grade).toMatchObject({
      verdict: "unscored",
      terminationConfirmed: false,
      error: "Grading failed; cleanup could not be verified.",
    });
    expect(trigger.workspace?.changes[0]).toMatchObject({
      path: "src/sum.mjs", kind: "modified", beforeText: before,
    });
    expect(await readFile(join(result.directory, trigger.workspace!.artifactDirectory, "src", "sum.mjs"), "utf8"))
      .toBe(fixed);
    const sibling = result.record.trials.find(trial =>
      trial.id !== trigger.id && trial.id !== "000002")!;
    expect(["000000", "000001"]).toContain(sibling.id);
    expect(sibling.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    expect(sibling.grade.verdict).toBe("unscored");
    // The third planned job never started because the abort happened first.
    const unstarted = result.record.trials.find(trial => trial.id === "000002")!;
    expect(unstarted.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    const persisted = await readFile(join(result.directory, "run.json"), "utf8");
    expect(JSON.parse(persisted).status).toBe("incomplete");
    // A thrown grader retains the triggering trial's temporary root for
    // inspection; the afterEach hook removes it.
    await access(triggerRoot);
    expect(JSON.stringify(result.record)).not.toContain("private grader diagnostic");
    expect(persisted).not.toContain("private grader diagnostic");
  });

  it("keeps case-sensitive IDs distinct in saved fixture directories", async () => {
    const target = await fixture();
    const original = target.loaded.cases[0]!;
    await writeFile(join(target.directory, "cases.jsonl"), ["Case", "case"].map(id => JSON.stringify({
      ...original, id, assertions: [{ kind: "file_exists", path: "src/sum.mjs" }],
    })).join("\n"));
    const loaded = await loadBenchmarkSuite(target.directory);
    const result = await runBenchmark(loaded, { outputDirectory: target.outputDirectory, execute: async request => completed(request) });
    expect(result.record.status).toBe("completed");
    expect(result.record.trials.map(trial => trial.caseId)).toEqual(["Case", "case"]);
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.workspaces.Case).toMatchObject({ fixtureDirectory: "fixtures/000000/workspace", checksDirectory: "fixtures/000000/checks" });
    expect(plan.workspaces.case).toMatchObject({ fixtureDirectory: "fixtures/000001/workspace", checksDirectory: "fixtures/000001/checks" });
    for (const id of ["Case", "case"]) {
      expect(await readFile(join(result.directory, plan.workspaces[id].fixtureDirectory, "src/sum.mjs"), "utf8"))
        .toBe(Buffer.from(loaded.workspaces![id]!.fixture.files.find(file => file.path === "src/sum.mjs")!.content, "base64").toString("utf8"));
      expect(await readFile(join(result.directory, plan.workspaces[id].checksDirectory, "check.mjs"), "utf8"))
        .toBe(Buffer.from(loaded.workspaces![id]!.checks!.files.find(file => file.path === "check.mjs")!.content, "base64").toString("utf8"));
    }
  });

  it("records cancellation without materializing fixtures for a pre-aborted run", async () => {
    const target = await fixture();
    const controller = new AbortController();
    controller.abort();
    let executed = false;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.outputDirectory, signal: controller.signal,
      execute: async request => { executed = true; return completed(request); },
    });
    expect(executed).toBe(false);
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials).toHaveLength(target.loaded.cases.length);
    expect(result.record.trials.every(trial => trial.result.status === "cancelled" && trial.grade.verdict === "unscored")).toBe(true);
    await expect(access(join(result.directory, "fixtures"))).rejects.toThrow();
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.workspaces[target.loaded.cases[0]!.id]).toMatchObject({ fixtureDirectory: "fixtures/000000/workspace", checksDirectory: "fixtures/000000/checks" });
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
  });

  it("does not treat inherited property names as workspace inputs for response cases", async () => {
    const target = await fixture();
    await writeFile(join(target.directory, "cases.jsonl"), [
      { ...target.loaded.cases[0]!, assertions: [{ kind: "file_exists", path: "src/sum.mjs" }] },
      { id: "constructor", prompt: "Reply Fixed", assertions: [{ kind: "equals", value: "Fixed" }] },
    ].map(item => JSON.stringify(item)).join("\n"));
    const loaded = await loadBenchmarkSuite(target.directory);
    const workspaceTasks: Array<boolean | undefined> = [];
    const result = await runBenchmark(loaded, { outputDirectory: target.outputDirectory, execute: async request => {
      workspaceTasks.push(request.workspaceTask);
      return completed(request);
    } });
    expect(result.record.status).toBe("completed");
    expect(workspaceTasks).toEqual([true, undefined]);
    expect(result.record.trials[1]).toMatchObject({ caseId: "constructor", grade: { verdict: "pass" } });
    expect(result.record.trials[1]!.workspace).toBeUndefined();
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
  });

  it("rejects output directories nested within fixture or check sources", async () => {
    const target = await fixture();
    for (const directory of ["fixtures/sum", "checks/sum"]) {
      await expect(runBenchmark(target.loaded, { outputDirectory: join(target.directory, directory, "results") })).rejects.toThrow("outside fixture and check");
    }
  });

  it("does not follow unsafe output links and still confirms the already-stopped model cleanup", async () => {
    const target = await fixture();
    let workspace = "";
    const result = await runBenchmark(target.loaded, { outputDirectory: target.outputDirectory, execute: async request => {
      workspace = request.workspace;
      await symlink(join(target.directory, "checks"), join(workspace, "escape"));
      return completed(request);
    } });
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials[0]!.grade).toMatchObject({ verdict: "unscored", terminationConfirmed: true });
    // P1.6: the unsafe link is never followed, is counted as omitted, and the
    // rest of the bounded workspace is preserved as partial evidence.
    const trial = result.record.trials[0]!;
    expect(trial.workspace).toMatchObject({
      artifactDirectory: `artifacts/${trial.id}/workspace`,
      capture: { completeness: "partial", trialStatus: "completed", reason: "symlink" },
    });
    expect(trial.workspace!.capture!.omittedFiles).toBeGreaterThanOrEqual(1);
    expect(trial.workspace!.capture!.omittedPaths).toContain("escape");
    expect(trial.workspace!.changes.map((change) => change.path)).not.toContain("escape");
    expect(trial.grade.assertions).toEqual([]);
    await expect(access(workspace)).rejects.toThrow();
    await expect(access(join(result.directory, trial.workspace!.artifactDirectory, "escape"))).rejects.toThrow();
    expect(readBenchmarkRun(result.directory).trials[0]!.grade.error).toContain("captured");
  });

  it("does not persist workspace artifacts containing explicitly forwarded values", async () => {
    const target = await fixture();
    const key = "BENCHMARK_TEST_SECRET";
    const previous = process.env[key];
    const secret = "fixture-credential-not-a-real-secret";
    process.env[key] = secret;
    target.loaded.suite.host.env = [key];
    try {
      const result = await runBenchmark(target.loaded, { outputDirectory: target.outputDirectory, execute: async request => {
        await writeFile(join(request.workspace, "credential.txt"), secret);
        return completed(request);
      } });
      expect(result.record.status).toBe("incomplete");
      const trial = result.record.trials[0]!;
      expect(trial.grade.verdict).toBe("unscored");
      expect(JSON.stringify(readBenchmarkRun(result.directory))).not.toContain(secret);
      // P1.6: sanitized partial evidence exists, but the secret file is absent
      // from the saved artifacts entirely.
      expect(trial.workspace).toMatchObject({
        artifactDirectory: `artifacts/${trial.id}/workspace`,
        capture: { completeness: "partial", trialStatus: "completed", reason: "secret_redacted" },
      });
      await expect(access(join(result.directory, trial.workspace!.artifactDirectory, "credential.txt"))).rejects.toThrow();
      expect(await readFile(join(result.directory, trial.workspace!.artifactDirectory, "src", "sum.mjs"), "utf8")).toContain("function sum");
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  });

  it("does not execute checks after task timeout or a host failure", async () => {
    const target = await fixture();
    target.loaded.cases[0]!.assertions = [{ kind: "command", argv: ["benchmark-executable-does-not-exist"], timeoutMs: 100, expectedExitCode: 0 }];
    for (const status of ["task_timeout", "task_failure"] as const) {
      const result = await runBenchmark(target.loaded, { outputDirectory: target.outputDirectory, execute: async request => ({ ...completed(request), status, stopReason: "turn_failed" }) });
      expect(readBenchmarkRun(result.directory).trials[0]!.grade).toEqual({ verdict: "fail", assertions: [] });
      expect(result.record.status).toBe("completed");
    }
  });
});
