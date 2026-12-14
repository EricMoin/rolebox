import { afterEach, describe, expect, it } from "vitest";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { readBenchmarkRun } from "../../src/benchmark/store.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkJudgeRequest, BenchmarkJudgeResponse } from "../../src/benchmark/judge.ts";
import type { BenchmarkCase } from "../../src/benchmark/types.ts";
import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "bench-run-test-")); roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "example"));
  await writeFile(join(directory, "cases.jsonl"), ["one", "two"].map(id => JSON.stringify({ id, prompt: "Answer yes", assertions: [{ kind: "equals", value: "yes" }] })).join("\n"));
  return { loaded: await loadBenchmarkSuite(directory), output: join(root, "runs") };
}
function completed(request: BenchmarkWorkerRequest): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "yes",
    turns: [{ index: 0, output: "yes", chars: 3, truncated: false }], stopReason: "turns_complete",
    usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
    durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
  };
}

describe("benchmark run lifecycle", () => {
  it("runs the full plan in isolated workspaces and persists queryable results", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const workspaces = new Set<string>();
    const result = await runBenchmark(loaded, { outputDirectory: output, execute: async request => {
      workspaces.add(request.workspace);
      await writeFile(join(request.workspace, "state"), "trial state");
      return completed(request);
    } });
    expect(workspaces.size).toBe(4);
    expect(result.record.status).toBe("completed");
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
    const summary = summarizeBenchmarkRun(result.record);
    expect(summary.successRate).toBe(1);
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.cases).toEqual(loaded.cases);
    expect(plan.target.provider).toBe(loaded.suite.target.provider);
    for (const workspace of workspaces) await expect(access(workspace)).rejects.toThrow();
  });
  it("persists cancellation for the entire planned denominator without starting workers", async () => {
    const { loaded, output } = await fixture();
    const controller = new AbortController(); controller.abort();
    let invoked = false;
    const result = await runBenchmark(loaded, { outputDirectory: output, signal: controller.signal, execute: async request => { invoked = true; return completed(request); } });
    expect(invoked).toBe(false);
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.trials.every(trial => trial.result.status === "cancelled")).toBe(true);
    expect(summarizeBenchmarkRun(result.record).successRate).toBeNull();
  });
  it("does not turn a worker error into a task failure or retry", async () => {
    const { loaded, output } = await fixture(); let calls = 0;
    const result = await runBenchmark(loaded, { outputDirectory: output, execute: async request => { calls++; roots.push(join(request.workspace, "..")); throw new Error("private diagnostic"); } });
    expect(calls).toBe(1);
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials.every(trial => trial.grade.verdict === "unscored")).toBe(true);
    expect(JSON.stringify(result.record)).not.toContain("private diagnostic");
    expect(result.record.trials[0].result.terminationConfirmed).toBe(false);
    expect(result.record.trials[1].result.status).toBe("cancelled");
  });
  it("counts a declared task timeout as a scored failure", async () => {
    const { loaded, output } = await fixture();
    const result = await runBenchmark(loaded, { outputDirectory: output, execute: async request => ({ ...completed(request), status: "task_timeout", output: "" }) });
    expect(result.record.status).toBe("completed");
    expect(summarizeBenchmarkRun(result.record).successRate).toBe(0);
  });
  it("retains the workspace and stops the plan if termination is unconfirmed", async () => {
    const { loaded, output } = await fixture();
    let workspace = "";
    const result = await runBenchmark(loaded, { outputDirectory: output, execute: async request => {
      workspace = request.workspace;
      roots.push(join(workspace, ".."));
      return { ...completed(request), terminationConfirmed: false };
    } });
    await access(workspace);
    expect(result.record.trials[0].result.status).toBe("infra_error");
    expect(result.record.trials[1].result.status).toBe("cancelled");
    expect(result.record.status).toBe("incomplete");
  });
  it("runs a judge assertion through the injected transport and stores judge evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    const judgeCase: BenchmarkCase = {
      id: "judge-only",
      prompt: "Explain the change.",
      assertions: [{ kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false }],
    };
    loaded.cases = [judgeCase];
    loaded.suite.run.repetitions = 1;
    let calls = 0;
    let captured: BenchmarkJudgeRequest | undefined;
    const response: BenchmarkJudgeResponse = {
      protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
      verdict: { verdict: "pass", score: 0.9, reason: "Clear.", evidence: ["quote"] },
      usage: { inputTokens: 12, outputTokens: 6, costUsd: null, source: "host" },
      outputDigest: "f".repeat(64),
    };
    const result = await runBenchmark(loaded, {
      outputDirectory: join(root, "runs"),
      execute: async request => ({ ...completed(request), output: "yes",
        turns: [{ index: 0, output: "yes", chars: 3, truncated: false }] }),
      judgeTransport: async (request) => {
        calls++;
        captured = request;
        return {
          ...response,
          activation: {
            roleId: request.roleId!, provider: request.provider, model: request.model,
            promptDigest: "d".repeat(64),
          },
        };
      },
    });
    expect(calls).toBe(1);
    // The judge role directory is materialized before grading and the request
    // carries the selected role plus that absolute directory.
    expect(captured).toMatchObject({ roleId: "judge", rolesDirectory: join(result.directory, "snapshot", "judge-roles") });
    await access(join(captured!.rolesDirectory!, "judge", "role.yaml"));
    expect(result.record.judge).toMatchObject({
      provider: "example-provider", model: "model-name", timeoutMs: 120_000, role: "judge",
    });
    expect(result.record.judge!.roles!.map((entry) => entry.id)).toEqual(["judge", "reviewer"]);
    const judgeDigest = result.record.judge!.roles!.find((entry) => entry.id === "judge")!.digest;
    expect(result.record.trials[0]!.grade.assertions[0]).toMatchObject({
      kind: "llm_judge", passed: true,
      judge: {
        verdict: "pass", score: 0.9, usage: { inputTokens: 12, outputTokens: 6 },
        activation: {
          roleId: "judge", provider: "example-provider", model: "model-name",
          promptDigest: "d".repeat(64), roleDigest: judgeDigest,
        },
      },
    });
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.judge.role).toBe("judge");
    expect(plan.judge.roles.map((entry: { id: string; source: string }) => [entry.id, entry.source]))
      .toEqual([["judge", "directory"], ["reviewer", "declared"]]);
    expect(plan.judge.roles.every((entry: Record<string, unknown>) => !Object.hasOwn(entry, "directory"))).toBe(true);
    expect(JSON.stringify(plan)).not.toContain(directory);
    for (const id of ["judge", "reviewer"]) {
      await access(join(result.directory, "snapshot", "judge-roles", id, "role.yaml"));
    }
    const summary = summarizeBenchmarkRun(result.record);
    expect(summary.judgeUsage.inputTokens).toEqual({ observed: 12, knownTrials: 1, unknownTrials: 0, complete: true });
    expect(summary.usage.inputTokens.observed).toBeNull();
  });

  it("skips the judge transport entirely when a deterministic assertion fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-skip-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    loaded.cases = [{
      id: "judge-skip",
      prompt: "Reply READY.",
      assertions: [
        { kind: "equals", value: "READY" },
        { kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false },
      ],
    }];
    loaded.suite.run.repetitions = 1;
    let calls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: join(root, "runs"),
      execute: async request => ({ ...completed(request), output: "other",
        turns: [{ index: 0, output: "other", chars: 5, truncated: false }] }),
      judgeTransport: async () => { calls++; throw new Error("must not run"); },
    });
    expect(calls).toBe(0);
    expect(result.record.trials[0]!.grade.verdict).toBe("fail");
    expect(result.record.trials[0]!.grade.assertions.map(assertion => [assertion.kind, assertion.passed, assertion.skipped])).toEqual([
      ["equals", false, undefined],
      ["llm_judge", false, true],
    ]);
    expect(summarizeBenchmarkRun(result.record).judgeUsage.inputTokens.observed).toBeNull();
  });

  it("rejects result directories that would mutate the role being measured", async () => {
    const { loaded } = await fixture();
    await expect(runBenchmark(loaded, { outputDirectory: join(loaded.roleDirectory, "results") })).rejects.toThrow("outside role directories");
  });

  it("records per-assertion judge role overrides and their distinct digests", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-override-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    loaded.cases = [{
      id: "judge-override",
      prompt: "Explain the change.",
      assertions: [
        { kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false },
        { kind: "llm_judge", rubric: "A strict review.", minScore: 0.5, includeWorkspace: false, role: "reviewer" },
      ],
    }];
    loaded.suite.run.repetitions = 1;
    const requests: BenchmarkJudgeRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: join(root, "runs"),
      execute: async request => ({ ...completed(request), output: "yes",
        turns: [{ index: 0, output: "yes", chars: 3, truncated: false }] }),
      judgeTransport: async (request) => {
        requests.push(request);
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: { verdict: "pass", score: 0.9, reason: "Clear.", evidence: [] },
          usage: { inputTokens: 10, outputTokens: 4, costUsd: null, source: "host" },
          outputDigest: "f".repeat(64),
          activation: {
            roleId: request.roleId!, provider: request.provider, model: request.model,
            promptDigest: "d".repeat(64),
          },
        };
      },
    });
    expect(requests.map((request) => request.roleId)).toEqual(["judge", "reviewer"]);
    const roles = result.record.judge!.roles!;
    const digestFor = (id: string): string => roles.find((entry) => entry.id === id)!.digest;
    expect(result.record.trials[0]!.grade.assertions.map((entry) => entry.judge?.activation)).toEqual([
      expect.objectContaining({ roleId: "judge", roleDigest: digestFor("judge") }),
      expect.objectContaining({ roleId: "reviewer", roleDigest: digestFor("reviewer") }),
    ]);
    expect(digestFor("judge")).not.toBe(digestFor("reviewer"));
    expect(result.record.trials[0]!.grade.verdict).toBe("pass");
  });

  it("rejects an output directory inside a judge role directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-boundary-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    const judgeRole = loaded.judge!.roles.find((entry) => entry.id === "judge")!;
    await expect(runBenchmark(loaded, { outputDirectory: join(judgeRole.directory, "results") }))
      .rejects.toThrow("outside role directories");
  });

  it("aborts before creating a run record when a judge role changed after load", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-drift-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    const judgeRole = loaded.judge!.roles.find((entry) => entry.id === "judge")!;
    await writeFile(join(judgeRole.directory, "role.yaml"),
      "name: Judge\ndescription: Changed judge.\nprompt: Changed after the suite was loaded.\nmodel: example-provider/model-name\n");
    const output = join(root, "runs");
    await expect(runBenchmark(loaded, { outputDirectory: output, execute: async request => completed(request) }))
      .rejects.toThrow('Judge role "judge" changed after the suite was loaded');
    await expect(access(output)).rejects.toThrow();
  });

  it("keeps a roleless judge record, plan and request free of role fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-roleless-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "response"));
    await writeFile(join(directory, "provider.mjs"), "export function apply() {}\n");
    await writeFile(join(directory, "suite.yaml"), `schemaVersion: 2
id: response
target:
  host: dsh
  role: ./role
  teammates: []
  provider: example-provider
  model: model-name
host:
  plugins:
    - module: ./provider.mjs
      config: {}
  env: []
judge:
  provider: judge-provider
  model: judge-model
dataset: cases.jsonl
run:
  repetitions: 1
  concurrency: 1
  timeoutMs: 120000
`);
    await writeFile(join(directory, "cases.jsonl"), `${JSON.stringify({
      id: "judged", prompt: "Explain the change.",
      assertions: [{ kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false }],
    })}\n`);
    const loaded = await loadBenchmarkSuite(directory);
    expect(loaded.judge?.roles).toEqual([]);
    let captured: BenchmarkJudgeRequest | undefined;
    const result = await runBenchmark(loaded, {
      outputDirectory: join(root, "runs"),
      execute: async request => ({ ...completed(request), output: "yes",
        turns: [{ index: 0, output: "yes", chars: 3, truncated: false }] }),
      judgeTransport: async (request) => {
        captured = request;
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: { verdict: "pass", score: 0.9, reason: "Clear.", evidence: [] },
          usage: { inputTokens: 10, outputTokens: 4, costUsd: null, source: "host" },
          outputDigest: "f".repeat(64),
        };
      },
    });
    expect(captured!.roleId).toBeUndefined();
    expect(captured!.rolesDirectory).toBeUndefined();
    expect(result.record.judge).toEqual({ provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 });
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.judge).not.toHaveProperty("role");
    expect(plan.judge).not.toHaveProperty("roles");
  });

  it("shares one materialized judge role directory across concurrent trials", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-judge-concurrent-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    loaded.cases = Array.from({ length: 4 }, (_, index) => ({
      id: `judged-${index}`,
      prompt: "Explain the change.",
      assertions: [{ kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false }],
    }));
    loaded.suite.run.repetitions = 1;
    loaded.suite.run.concurrency = 4;
    const requests: BenchmarkJudgeRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: join(root, "runs"),
      execute: async request => ({ ...completed(request), output: "yes",
        turns: [{ index: 0, output: "yes", chars: 3, truncated: false }] }),
      judgeTransport: async (request) => {
        requests.push(request);
        // Every concurrent trial reads the same run-scoped, materialized role
        // directory; rolebox's own state stays inside the judge child.
        await access(join(request.rolesDirectory!, "judge", "role.yaml"));
        await access(join(request.rolesDirectory!, "reviewer", "role.yaml"));
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: { verdict: "pass", score: 0.9, reason: "Clear.", evidence: [] },
          usage: { inputTokens: 10, outputTokens: 4, costUsd: null, source: "host" },
          outputDigest: "f".repeat(64),
          activation: {
            roleId: request.roleId!, provider: request.provider, model: request.model,
            promptDigest: "d".repeat(64),
          },
        };
      },
    });
    expect(requests).toHaveLength(4);
    expect(new Set(requests.map((request) => request.rolesDirectory)))
      .toEqual(new Set([join(result.directory, "snapshot", "judge-roles")]));
    expect(result.record.trials.every((trial) => trial.grade.verdict === "pass")).toBe(true);
    expect(result.record.status).toBe("completed");
  });
});
