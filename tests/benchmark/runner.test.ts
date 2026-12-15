import { afterEach, describe, expect, it } from "vitest";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dump, load } from "js-yaml";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { readBenchmarkRun } from "../../src/benchmark/store.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkJudgeRequest, BenchmarkJudgeResponse } from "../../src/benchmark/judge.ts";
import { doctorDshRuntime } from "../../src/benchmark/hosts/dsh-runtime.ts";
import { loadPresetDialect } from "../../src/benchmark/preset.ts";
import type { BenchmarkCase, BenchmarkSuite } from "../../src/benchmark/types.ts";
import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";
import { presetDeclaration } from "./fixtures/presets.ts";

const presetRuntimeAvailable = doctorDshRuntime().available
  && await loadPresetDialect().then(() => true, () => false);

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

describe.skipIf(!presetRuntimeAvailable)("benchmark run agent presets", () => {
  async function presetFixture(options: {
    judge?: boolean;
    targetPreset?: string;
    judgePreset?: string;
    judgePresets?: string[];
    marker?: string;
    cases?: unknown[];
    declaration?: string;
  } = {}) {
    const root = await mkdtemp(join(tmpdir(), "bench-run-preset-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "example"));
    await mkdir(join(directory, "presets"), { recursive: true });
    await writeFile(join(directory, "presets", "focused.patch.yml"),
      options.declaration ?? presetDeclaration({ id: "focused" }));
    await writeFile(join(directory, "presets", "strict.patch.yml"),
      presetDeclaration({ id: "strict", rowId: "preset-strict" }));
    const suite = load(await readFile(join(directory, "suite.yaml"), "utf8")) as BenchmarkSuite;
    suite.presets = {
      local: [{ file: "./presets/focused.patch.yml" }, { file: "./presets/strict.patch.yml" }],
      ...(options.marker !== undefined ? { expectPromptContains: { focused: options.marker } } : {}),
    };
    if (options.targetPreset !== undefined) suite.target.preset = options.targetPreset;
    if (options.judge) {
      suite.host = { plugins: [{ module: "example-plugin", config: {} }], env: [] };
      suite.judge = {
        provider: "judge-provider", model: "judge-model", timeoutMs: 5_000,
        plugins: [], env: [],
        ...(options.judgePreset !== undefined ? { preset: options.judgePreset } : {}),
        ...(options.judgePresets !== undefined ? { presets: options.judgePresets } : {}),
      };
    }
    await writeFile(join(directory, "suite.yaml"), dump(suite));
    await writeFile(join(directory, "cases.jsonl"), `${(options.cases ?? [
      { id: "one", prompt: "Answer yes", assertions: [{ kind: "equals", value: "yes" }] },
      { id: "two", prompt: "Answer yes again", assertions: [{ kind: "equals", value: "yes" }] },
    ]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    return { loaded: await loadBenchmarkSuite(directory), output: join(root, "runs"), directory };
  }

  function withPreset(request: BenchmarkWorkerRequest, overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
    const base = completed(request);
    if (request.preset === undefined) return { ...base, ...overrides };
    return {
      ...base,
      presetActivation: {
        id: request.preset.id, source: request.preset.source, digest: request.preset.digest,
        modulesDigest: "a".repeat(64), moduleCount: 1,
        promptVerified: request.preset.promptContains !== undefined,
      },
      ...overrides,
    };
  }

  it("materializes, records and requests the selected target preset for every isolated trial", async () => {
    const { loaded, output } = await presetFixture({ targetPreset: "focused", marker: "Use the read tool" });
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const requests: BenchmarkWorkerRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        requests.push(request);
        expect(request.preset).toMatchObject({ id: "focused", source: "suite", promptContains: "Use the read tool" });
        expect(request.presetsDirectory).toBeDefined();
        // The child only ever reads a canonical materialized definition whose
        // digest matches the request.
        const materialized = JSON.parse(await readFile(join(request.presetsDirectory!, "focused.json"), "utf8"));
        expect(materialized).toEqual(loaded.presets!.find((preset) => preset.id === "focused")!.definition);
        return withPreset(request);
      },
    });
    expect(requests).toHaveLength(4);
    expect(new Set(requests.map((request) => request.presetsDirectory)).size).toBe(4);
    expect(result.record.status).toBe("completed");
    expect(result.record.targetPreset).toEqual({
      id: "focused", source: "suite",
      digest: loaded.presets!.find((preset) => preset.id === "focused")!.digest,
    });
    expect(result.record.judge).toBeUndefined();
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.target.preset).toEqual(result.record.targetPreset);
    expect(plan.presets.selected).toEqual([
      expect.objectContaining({ id: "focused", source: "suite", modules: ["@deepseek-ai/dsh-tool-fs"] }),
    ]);
    expect(plan.presets.expectPromptContains).toEqual({ focused: "Use the read tool" });
    const snapshot = await stat(join(result.directory, "snapshot", "presets", "focused.json"));
    expect(snapshot.mode & 0o777).toBe(0o400);
    expect(JSON.stringify(result.record)).not.toContain("focused.patch.yml");
    expect(JSON.stringify(plan)).not.toContain("focused.patch.yml");
  });

  it("shares one materialized judge preset directory across concurrent judged trials", async () => {
    const judged = (id: string) => ({
      id, prompt: "Explain the change.",
      assertions: [{
        kind: "llm_judge", rubric: "The answer is an explanation.", minScore: 0.5, includeWorkspace: false,
        preset: "strict",
      }],
    });
    const { loaded, output } = await presetFixture({
      targetPreset: "focused", judge: true, judgePreset: "focused", judgePresets: ["strict"],
      cases: [judged("first"), judged("second")],
    });
    loaded.suite.run.concurrency = 2;
    const judgeRequests: BenchmarkJudgeRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => withPreset(request),
      judgeTransport: async (request) => {
        judgeRequests.push(request);
        expect(request.preset).toMatchObject({ id: "strict", source: "suite" });
        const materialized = JSON.parse(await readFile(join(request.presetsDirectory!, "strict.json"), "utf8"));
        expect(materialized.id).toBe("strict");
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: { verdict: "pass", score: 0.9, reason: "Clear explanation.", evidence: ["answer"] },
          outputDigest: "e".repeat(64),
          usage: { inputTokens: 3, outputTokens: 2, costUsd: null, source: "host" },
          presetActivation: {
            id: "strict", source: "suite", digest: request.preset!.digest,
            modulesDigest: "c".repeat(64), moduleCount: 1, promptVerified: false,
          },
        };
      },
    });
    expect(judgeRequests).toHaveLength(2);
    expect(new Set(judgeRequests.map((request) => request.presetsDirectory)).size).toBe(1);
    expect(judgeRequests[0]!.presetsDirectory).toBe(join(result.directory, "snapshot", "presets"));
    expect(result.record.status, JSON.stringify(result.record.trials.map((trial) => [trial.grade.verdict, trial.grade.error]))).toBe("completed");
    expect(result.record.judge).toMatchObject({
      preset: "focused",
      presets: [
        expect.objectContaining({ id: "focused", source: "suite" }),
        expect.objectContaining({ id: "strict", source: "suite" }),
      ],
    });
    for (const trial of result.record.trials) {
      expect(trial.grade.assertions[0]!.judge).toMatchObject({ preset: { id: "strict", promptVerified: false } });
    }
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.judge.preset).toBe("focused");
    expect(plan.judge.presets.map((preset: { id: string }) => preset.id)).toEqual(["focused", "strict"]);
    expect(JSON.stringify(result.record)).not.toContain("strict.patch.yml");
  });

  it("aborts before creating a run record when a selected declaration changed after load", async () => {
    const { loaded, output, directory } = await presetFixture({ targetPreset: "focused" });
    await writeFile(join(directory, "presets", "focused.patch.yml"),
      presetDeclaration({ id: "focused", plugins: [{ name: "@deepseek-ai/dsh-tool-fs", config: { changed: true } }] }));
    let invoked = false;
    await expect(runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => { invoked = true; return withPreset(request); },
    })).rejects.toThrow('Agent preset "focused" changed after the suite was loaded.');
    expect(invoked).toBe(false);
    expect(await readdir(output).catch(() => [])).toEqual([]);
  });

  it("aborts before creating a run record when a row module cannot be resolved", async () => {
    const { loaded, output } = await presetFixture({
      targetPreset: "focused",
      declaration: presetDeclaration({ id: "focused", plugins: [{ name: "preset-module-not-installed", config: {} }] }),
    });
    let invoked = false;
    await expect(runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => { invoked = true; return withPreset(request); },
    })).rejects.toThrow('row module "preset-module-not-installed" cannot be resolved');
    expect(invoked).toBe(false);
  });

  it("keeps a preset-less plan, record and worker request free of preset fields", async () => {
    const { loaded, output } = await presetFixture();
    const plan = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        expect(request.preset).toBeUndefined();
        expect(request.presetsDirectory).toBeUndefined();
        return completed(request);
      },
    });
    expect("targetPreset" in plan.record).toBe(false);
    expect(plan.record.judge).toBeUndefined();
    const saved = JSON.parse(await readFile(join(plan.directory, "plan.json"), "utf8"));
    expect("preset" in saved.target).toBe(false);
    expect("presets" in saved).toBe(false);
    await expect(access(join(plan.directory, "snapshot", "presets"))).rejects.toThrow();
  });

  it("selects a judge preset without a target preset and keeps the target request preset-free", async () => {
    const { loaded, output } = await presetFixture({
      judge: true, judgePreset: "focused",
      cases: [{
        id: "judged", prompt: "Explain the change.",
        assertions: [{ kind: "llm_judge", rubric: "The answer is an explanation.", minScore: 0.5, includeWorkspace: false }],
      }],
    });
    const judgeRequests: BenchmarkJudgeRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        expect(request.preset).toBeUndefined();
        expect(request.presetsDirectory).toBeUndefined();
        return completed(request);
      },
      judgeTransport: async (request) => {
        judgeRequests.push(request);
        expect(request.preset).toMatchObject({ id: "focused", source: "suite" });
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: { verdict: "pass", score: 0.9, reason: "Clear explanation.", evidence: ["answer"] },
          outputDigest: "e".repeat(64),
          usage: { inputTokens: 3, outputTokens: 2, costUsd: null, source: "host" },
          presetActivation: {
            id: "focused", source: "suite", digest: request.preset!.digest,
            modulesDigest: "c".repeat(64), moduleCount: 1, promptVerified: false,
          },
        };
      },
    });
    expect(result.record.status, JSON.stringify(result.record.trials.map((trial) => trial.grade.error))).toBe("completed");
    expect(result.record.targetPreset).toBeUndefined();
    expect(result.record.judge).toMatchObject({
      preset: "focused",
      presets: [expect.objectContaining({ id: "focused", source: "suite" })],
    });
    expect(judgeRequests).toHaveLength(1);
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect("preset" in plan.target).toBe(false);
    expect(plan.presets.selected.map((preset: { id: string }) => preset.id)).toEqual(["focused"]);
    expect(plan.judge.preset).toBe("focused");
    await expect(access(join(result.directory, "snapshot", "presets", "focused.json"))).resolves.toBeUndefined();
  });

  it("leaves a completed trial unscored when the worker omits the selected preset evidence", async () => {
    const { loaded, output } = await presetFixture({ targetPreset: "focused" });
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      // A completed episode that never proved the composition must not be
      // attributed to the benchmark condition.
      execute: async (request) => completed(request),
    });
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials.every((trial) => trial.grade.verdict === "unscored")).toBe(true);
    expect(result.record.trials[0]!.grade.error).toBe("The trial did not report the selected agent preset.");
    expect(result.record.trials[0]!.result.status).toBe("completed");
  });
});
