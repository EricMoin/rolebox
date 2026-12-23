import { afterEach, describe, expect, it } from "vitest";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dump, load } from "js-yaml";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { compositeRoleDigest } from "../../src/benchmark/digest.ts";
import { foldInteractionScript } from "../../src/benchmark/interaction.ts";
import { BenchmarkStore, readBenchmarkRun } from "../../src/benchmark/store.ts";
import { createDatabaseSync } from "../../src/memory/db-driver.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import type { BenchmarkJudgeRequest, BenchmarkJudgeResponse } from "../../src/benchmark/judge.ts";
import { doctorDshRuntime } from "../../src/benchmark/hosts/dsh-runtime.ts";
import { loadPresetDialect } from "../../src/benchmark/preset.ts";
import type { BenchmarkCase, BenchmarkRunRecord, BenchmarkSuite } from "../../src/benchmark/types.ts";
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
    expect(plan.semanticsVersion).toBe(2);
    expect(plan.cases).toEqual(loaded.cases);
    expect(plan.target.provider).toBe(loaded.suite.target!.provider);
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
  it("grades completed trials with the post-episode final reply by default", async () => {
    const { loaded, output } = await fixture();
    loaded.cases = loaded.cases.map((item) => ({ ...item, assertions: [{ kind: "equals" as const, value: "FINAL_MARKER" }] }));
    loaded.suite.run.repetitions = 1;
    loaded.suite.run.concurrency = 1;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => ({
        ...completed(request),
        output: "WAITING_DECLARED",
        turns: [{ index: 0, output: "WAITING_DECLARED", chars: "WAITING_DECLARED".length, truncated: false }],
        finalReply: { output: "FINAL_MARKER", chars: 12, truncated: false, source: "rolebox", turn: 2 },
      }),
    });
    expect(result.record.status).toBe("completed");
    expect(result.record.trials).toHaveLength(2);
    for (const trial of result.record.trials) {
      expect(trial.result.output).toBe("WAITING_DECLARED");
      expect(trial.result.finalReply).toMatchObject({ output: "FINAL_MARKER", source: "rolebox", turn: 2 });
      expect(trial.grade.verdict).toBe("pass");
    }
    expect(summarizeBenchmarkRun(result.record).successRate).toBe(1);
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
    // The judge receives the frozen primary role identity without prompt text
    // or paths, and the same identity is persisted in the judge evidence.
    const primaryDigest = result.record.roles.find((entry) => entry.id === "coordinator")!.digest;
    expect(captured!.target).toEqual({
      roleId: "coordinator", displayName: "Coordinator", roleDigest: primaryDigest,
    });
    expect(JSON.stringify(captured!.target)).not.toContain("You are the benchmark coordinator");
    expect(JSON.stringify(captured!.target)).not.toContain(directory);
    expect(captured!.target).not.toHaveProperty("preset");
    expect(result.record.trials[0]!.grade.assertions[0]!.judge?.target).toEqual(captured!.target);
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

  it("rejects without publishing a fabricated completed snapshot when the store cannot finish", async () => {
    const { loaded, output } = await fixture();
    let directory = "";
    class UnwritableStore extends BenchmarkStore {
      override finish(_record: BenchmarkRunRecord): void {
        throw new Error("private store finish failure");
      }
    }
    const running = runBenchmark(loaded, {
      outputDirectory: output,
      createStore: (path) => { directory = path; return new UnwritableStore(path); },
      execute: async (request) => completed(request),
    });
    await expect(running).rejects.toThrow("private store finish failure");
    expect(directory).not.toBe("");
    // `finish` is the only writer of the final snapshot: a store that throws must
    // not leak the in-memory record, which was scored `completed`, to disk.
    await expect(access(join(directory, "run.json"))).rejects.toThrow();
    // The committed run row is still the pre-run record; the in-memory
    // `completed` snapshot was never written by the throwing `finish`.
    const db = createDatabaseSync(join(directory, "benchmark.sqlite"), { readonly: true });
    try {
      const rows = db.query("SELECT body FROM runs").all() as Array<{ body: string }>;
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.body).status).toBe("running");
    } finally { db.close(); }
    const committed = readBenchmarkRun(directory);
    expect(committed.status).toBe("incomplete");
    expect(JSON.stringify(committed)).not.toContain("private store finish failure");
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

describe("benchmark run concurrency and failure isolation", () => {
  it("keeps exactly run.concurrency trials in flight and never starts a third", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    let active = 0;
    let peak = 0;
    let announceBoth!: () => void;
    const bothInFlight = new Promise<void>((resolve) => { announceBoth = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const running = runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        active += 1;
        peak = Math.max(peak, active);
        if (active === 2) announceBoth();
        try {
          await held;
          return completed(request);
        } finally {
          active -= 1;
        }
      },
    });
    await bothInFlight;
    // Two trials are held mid-flight. Give a hypothetical third consumer a full
    // macrotask of scheduling opportunities; the upper bound must still hold.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(active).toBe(2);
    expect(peak).toBe(2);
    release();
    const result = await running;
    expect(peak).toBe(2);
    expect(result.record.trials).toHaveLength(4);
    expect(result.record.status).toBe("completed");
  });

  it("runs trials strictly one at a time when run.concurrency is 1", async () => {
    const { loaded, output } = await fixture();
    loaded.cases = ["first", "second"].map((id): BenchmarkCase => ({
      id, prompt: `Answer ${id}`, assertions: [{ kind: "equals", value: "yes" }],
    }));
    loaded.suite.run.repetitions = 1;
    loaded.suite.run.concurrency = 1;
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        active += 1;
        peak = Math.max(peak, active);
        // A second concurrent trial would already be visible here.
        expect(active).toBe(1);
        order.push(request.turns[0]!);
        try {
          // Yield a macrotask so a concurrency bug has a chance to overlap.
          await new Promise((resolve) => setImmediate(resolve));
          return completed(request);
        } finally {
          active -= 1;
        }
      },
    });
    expect(peak).toBe(1);
    expect(order).toEqual(["Answer first", "Answer second"]);
    expect(result.record.trials.map(trial => trial.caseId)).toEqual(["first", "second"]);
    expect(result.record.trials.every(trial => trial.grade.verdict === "pass")).toBe(true);
    expect(result.record.status).toBe("completed");
  });

  it("never over-starts when run.concurrency exceeds the planned trials", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 1;
    loaded.suite.run.concurrency = 8;
    const barrier = startedBarrier(2);
    let active = 0;
    let peak = 0;
    let calls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        calls += 1;
        active += 1;
        peak = Math.max(peak, active);
        barrier.arrive();
        try {
          // Both planned trials must still be able to overlap even though eight
          // consumers were started.
          await barrier.reached;
          return completed(request);
        } finally {
          active -= 1;
        }
      },
    });
    expect(calls).toBe(2);
    expect(peak).toBe(2);
    expect(result.record.plannedTrials).toBe(2);
    expect(result.record.trials.map(trial => trial.id)).toEqual(["000000", "000001"]);
    expect(new Set(result.record.trials.map(trial => `${trial.caseId}#${trial.repetition}`)).size).toBe(2);
    expect(result.record.trials.every(trial => trial.grade.verdict === "pass")).toBe(true);
    expect(result.record.status).toBe("completed");
  });

  it("claims every planned job exactly once under concurrency", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const observed: string[] = [];
    let calls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => { calls += 1; return completed(request); },
      onTrial: (trial) => { observed.push(`${trial.caseId}#${trial.repetition}`); },
    });
    const planned = loaded.cases.flatMap(item =>
      Array.from({ length: loaded.suite.run.repetitions }, (_, repetition) => `${item.id}#${repetition}`));
    expect(calls).toBe(planned.length);
    // Observation order is completion order, so compare the multiset of claims
    // rather than a positional list: a duplicated or skipped job shows up here.
    expect([...observed].sort()).toEqual([...planned].sort());
    expect(result.record.trials.map(trial => trial.id)).toEqual(["000000", "000001", "000002", "000003"]);
    expect(result.record.trials.map(trial => `${trial.caseId}#${trial.repetition}`).sort())
      .toEqual([...planned].sort());
  });

  it("aborts on unconfirmed termination and cancels a started sibling", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    let calls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request, { signal }) => {
        const index = calls++;
        // A triggering trial keeps its temporary directory for inspection.
        roots.push(dirname(request.workspace));
        barrier.arrive();
        await barrier.reached;
        if (index === 0) return { ...completed(request), terminationConfirmed: false };
        await waitForAbort(signal);
        return cancelled(request);
      },
    });
    expect(calls).toBe(2);
    const byId = new Map(result.record.trials.map(trial => [trial.id, trial]));
    expect([...byId.keys()]).toEqual(["000000", "000001", "000002", "000003"]);
    const started = ["000000", "000001"].map(id => byId.get(id)!);
    expect(started.filter(trial => trial.result.status === "infra_error")).toHaveLength(1);
    const trigger = started.find(trial => trial.result.status === "infra_error")!;
    const observer = started.find(trial => trial.result.status !== "infra_error")!;
    expect(trigger.result.terminationConfirmed).toBe(false);
    expect(observer.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    for (const id of ["000002", "000003"]) {
      expect(byId.get(id)!.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    }
    expect(result.record.trials.every(trial => trial.grade.verdict === "unscored")).toBe(true);
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });

  it("downgrades a started sibling's completed episode to cancelled and keeps its evidence", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    let calls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request, { signal }) => {
        const index = calls++;
        roots.push(dirname(request.workspace));
        barrier.arrive();
        await barrier.reached;
        if (index === 0) return { ...completed(request), terminationConfirmed: false };
        await waitForAbort(signal);
        // The sibling finished its episode before processing the abort; the
        // record must keep its turns/output/usage as cancelled evidence instead
        // of claiming a completed observation.
        return completed(request);
      },
    });
    expect(calls).toBe(2);
    const observer = result.record.trials.find(trial => trial.result.status === "cancelled")!;
    expect(observer.result).toMatchObject({
      status: "cancelled",
      terminationConfirmed: true,
      output: "yes",
      stopReason: "turn_failed",
      usage: { source: "unavailable" },
    });
    expect(observer.result.turns).toEqual([{ index: 0, output: "yes", chars: 3, truncated: false }]);
    expect(observer.grade.verdict).toBe("unscored");
    expect(result.record.trials.filter(trial => trial.result.status === "infra_error")).toHaveLength(1);
    expect(result.record.trials.filter(trial => trial.result.status === "cancelled")).toHaveLength(3);
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });

  it("classifies a sibling rejection as cancellation, not another infrastructure error", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    let calls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request, { signal }) => {
        const index = calls++;
        roots.push(dirname(request.workspace));
        barrier.arrive();
        await barrier.reached;
        if (index === 0) throw new Error("private worker diagnostic");
        await waitForAbort(signal);
        throw new Error("sibling observed the abort");
      },
    });
    expect(calls).toBe(2);
    const byId = new Map(result.record.trials.map(trial => [trial.id, trial]));
    const started = ["000000", "000001"].map(id => byId.get(id)!);
    const trigger = started.find(trial => trial.result.status === "infra_error")!;
    const observer = started.find(trial => trial.result.status === "cancelled")!;
    expect(trigger.result.terminationConfirmed).toBe(false);
    // The observer saw the run abort while its worker was still running, so the
    // unknown teardown state is preserved without being blamed as the trigger.
    expect(observer.result.terminationConfirmed).toBe(false);
    expect(started.filter(trial => trial.result.status === "infra_error")).toHaveLength(1);
    for (const id of ["000002", "000003"]) {
      expect(byId.get(id)!.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    }
    expect(result.record.trials.every(trial => trial.grade.verdict === "unscored")).toBe(true);
    expect(result.record.status).toBe("incomplete");
    expect(JSON.stringify(result.record)).not.toContain("private worker diagnostic");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });

  it("aborts when the grader cannot confirm termination and keeps the completed episode", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-run-concurrent-grader-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "full-chain"), "full-chain");
    const loaded = await loadBenchmarkSuite(directory);
    loaded.cases = ["first", "second"].map((id) => ({
      id,
      prompt: "Explain the change.",
      assertions: [{ kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false }],
    }));
    loaded.suite.run.repetitions = 1;
    loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    let calls = 0;
    let judgeCalls = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: join(root, "runs"),
      execute: async (request, { signal }) => {
        const index = calls++;
        roots.push(dirname(request.workspace));
        barrier.arrive();
        await barrier.reached;
        if (index === 0) return completed(request);
        await waitForAbort(signal);
        return cancelled(request);
      },
      judgeTransport: async () => {
        judgeCalls += 1;
        return { protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: false };
      },
    });
    expect(judgeCalls).toBe(1);
    expect(result.record.trials).toHaveLength(2);
    const graded = result.record.trials.find(trial => trial.result.status === "completed")!;
    // A grader that only fails to confirm its own teardown keeps the completed
    // episode but is unscored; it is never rewritten into an infrastructure
    // error, because that would invalidate the episode's own evidence.
    expect(graded.grade).toMatchObject({ verdict: "unscored", terminationConfirmed: false });
    expect(graded.grade.error).toBe("The LLM judge did not confirm termination.");
    const observer = result.record.trials.find(trial => trial.result.status === "cancelled")!;
    expect(observer.result.terminationConfirmed).toBe(true);
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });

  it("aborts the run when grading throws, cancelling started and unstarted siblings", async () => {
    const { loaded, output } = await fixture();
    // Four planned trials, but only two consumers: the triggering trial grades
    // while one sibling is still in flight and two jobs never start.
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    let calls = 0;
    let gradeCalls = 0;
    let triggerRoot = "";
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request, { signal }) => {
        const index = calls++;
        if (index === 0) {
          // A throwing grader cannot confirm its own teardown, so the triggering
          // trial's temporary directory is retained for inspection.
          triggerRoot = dirname(request.workspace);
          roots.push(triggerRoot);
        }
        barrier.arrive();
        await barrier.reached;
        if (index === 0) return completed(request);
        // The sibling only settles once the shared abort is observable.
        await waitForAbort(signal);
        return cancelled(request);
      },
      // The contract's grading seam is the deterministic equivalent of mocking
      // `gradeBenchmarkTrial`: the first grade call throws, which must abort the
      // whole run instead of converging as a trial-local failure.
      gradeTrial: async () => {
        gradeCalls += 1;
        throw new Error("private grader diagnostic");
      },
    });
    // Only the triggering trial reached grading; neither the observed sibling nor
    // the two unstarted jobs may call `execute`.
    expect(gradeCalls).toBe(1);
    expect(calls).toBe(2);
    const byId = new Map(result.record.trials.map(trial => [trial.id, trial]));
    expect([...byId.keys()]).toEqual(["000000", "000001", "000002", "000003"]);
    const started = ["000000", "000001"].map(id => byId.get(id)!);
    const trigger = started.find(trial => trial.result.status === "completed")!;
    expect(trigger.result.terminationConfirmed).toBe(true);
    // The completed episode survives, but its grade cannot claim a clean teardown
    // and must carry the runner-owned fixed diagnostic.
    expect(trigger.grade).toMatchObject({
      verdict: "unscored",
      terminationConfirmed: false,
      error: "Grading failed; cleanup could not be verified.",
    });
    const observer = started.find(trial => trial !== trigger)!;
    expect(observer.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    for (const id of ["000002", "000003"]) {
      expect(byId.get(id)!.result).toMatchObject({ status: "cancelled", terminationConfirmed: true });
    }
    // Every planned trial is recorded and unscored, and the run never rejects.
    expect(result.record.trials).toHaveLength(4);
    expect(result.record.trials.every(trial => trial.grade.verdict === "unscored")).toBe(true);
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    // The retained trigger root is a real directory; the afterEach hook removes it.
    await access(triggerRoot);
    // The runner-owned diagnostic replaces the private exception everywhere,
    // including the persisted snapshot.
    expect(JSON.stringify(result.record)).not.toContain("private grader diagnostic");
    expect(await readFile(join(result.directory, "run.json"), "utf8"))
      .not.toContain("private grader diagnostic");
  });

  it("propagates an external abort to started and unstarted trials", async () => {
    const { loaded, output } = await fixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const barrier = startedBarrier(2);
    const controller = new AbortController();
    let calls = 0;
    const running = runBenchmark(loaded, {
      outputDirectory: output,
      signal: controller.signal,
      execute: async (request, { signal }) => {
        calls += 1;
        barrier.arrive();
        await barrier.reached;
        await waitForAbort(signal);
        return cancelled(request);
      },
    });
    await barrier.reached;
    controller.abort();
    const result = await running;
    expect(calls).toBe(2);
    expect(result.record.trials).toHaveLength(4);
    expect(result.record.trials.every(trial =>
      trial.result.status === "cancelled" && trial.result.terminationConfirmed)).toBe(true);
    expect(result.record.trials.every(trial => trial.grade.verdict === "unscored")).toBe(true);
    expect(result.record.status).toBe("incomplete");
    await access(join(result.directory, "run.json"));
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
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
    if (options.targetPreset !== undefined) suite.target!.preset = options.targetPreset;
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
    if (process.platform === "win32") expect(snapshot.mode & 0o222).toBe(0);
    else expect(snapshot.mode & 0o777).toBe(0o400);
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
    expect(judgeRequests[0]!.target?.preset).toEqual(result.record.targetPreset);
    expect(JSON.stringify(judgeRequests[0]!.target)).not.toContain("Use the read tool");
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

describe("benchmark run interaction plumbing", () => {
  const confirmQuestion = {
    id: "confirm", header: "Confirm", question: "Overwrite?", options: [{ label: "yes" }, { label: "no" }],
  };
  const counts = { answered: 1, aborted: 0, timedOut: 0, cancelled: 0, unmatched: 0, invalid: 0, infraError: 0 };
  function evidenceFor(request: BenchmarkWorkerRequest) {
    const interaction = request.interaction!;
    const responder = interaction.responder;
    return {
      responder,
      asks: [{
        sequence: 1, questionIds: ["confirm"], questions: [{
          id: "confirm", header: "Confirm", question: "Overwrite?", multiSelect: false,
          options: ["yes", "no"], truncated: false,
        }],
        ruleIds: responder === "script" ? ["confirm"] : [],
        responder,
        outcome: "answered",
        answers: [{ id: "confirm", selected: ["yes"] }],
        durationMs: 1,
        ...(responder === "simulator" ? {
          simulator: {
            roleId: interaction.simulator?.roleId ?? null,
            presetId: interaction.simulator?.preset?.id ?? null,
            roleVerified: interaction.simulator?.roleId !== undefined,
            presetVerified: interaction.simulator?.preset !== undefined,
            inputTruncated: false,
            terminationConfirmed: true,
            usage: { inputTokens: 9, outputTokens: 4, costUsd: null, source: "host" as const },
            ...(interaction.simulator?.roleId !== undefined ? {
              activation: {
                roleId: interaction.simulator.roleId,
                provider: interaction.simulator.provider,
                model: interaction.simulator.model,
                promptDigest: "a".repeat(64),
              },
            } : {}),
          },
        } : {}),
      }],
      droppedAsks: 0,
      counts,
    };
  }

  async function interactionFixture(options: { simulator?: boolean; cases?: unknown[] } = {}) {
    const root = await mkdtemp(join(tmpdir(), "bench-run-interaction-"));
    roots.push(root);
    const directory = await scaffoldBenchmark(join(root, "example"));
    const suite = load(await readFile(join(directory, "suite.yaml"), "utf8")) as BenchmarkSuite;
    if (options.simulator) {
      await mkdir(join(directory, "roles", "sim-user"), { recursive: true });
      await writeFile(join(directory, "roles", "sim-user", "role.yaml"), [
        "name: sim-user", "description: Independent simulated user",
        "prompt: You are an independent simulated end user.", "model: example-provider/model-name", "",
      ].join("\n"));
      suite.interaction = {
        responder: "simulator",
        simulator: {
          provider: "example-provider", model: "model-name", plugins: [{ module: "example-plugin", config: {} }],
          env: [], timeoutMs: 20_000, role: "./roles/sim-user",
        },
      };
    } else {
      suite.interaction = {
        responder: "script",
        script: {
          onUnmatched: "error",
          rules: [{ id: "confirm", match: { questionId: "confirm" }, answer: { selected: ["yes"] } }],
        },
      };
    }
    await writeFile(join(directory, "suite.yaml"), dump(suite));
    await writeFile(join(directory, "cases.jsonl"), `${(options.cases ?? [
      { id: "one", prompt: "Ask and reply.", assertions: [{ kind: "equals", value: "yes" }] },
      {
        id: "two", prompt: "Ask again and reply.", assertions: [{ kind: "equals", value: "yes" }],
        interaction: {
          script: {
            onUnmatched: "timeout",
            rules: [{ id: "confirm", match: { questionId: "confirm" }, answer: { selected: ["yes"] } }],
          },
        },
      },
    ]).map((entry) => JSON.stringify(entry)).join("\n")}\n`);
    return { loaded: await loadBenchmarkSuite(directory), output: join(root, "runs"), directory };
  }

  it("sends the effective per-case script to isolated concurrent trials and records the condition", async () => {
    const { loaded, output, directory } = await interactionFixture();
    loaded.suite.run.repetitions = 2;
    loaded.suite.run.concurrency = 2;
    const requests: BenchmarkWorkerRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        requests.push(structuredClone(request));
        return { ...completed(request), interactions: evidenceFor(request) as never };
      },
    });
    expect(requests).toHaveLength(4);
    expect(new Set(requests.map((request) => request.workspace)).size).toBe(4);
    expect(new Set(requests.map((request) => request.interaction!.workspace)).size).toBe(4);
    for (const request of requests) {
      expect(request.interaction?.workspace).toBe(request.workspace);
    }
    expect(new Set(requests.map((request) => request.interaction!.context.caseId))).toEqual(new Set(["one", "two"]));
    const byCase = new Map(requests.map((request) => [request.interaction!.context.caseId, request.interaction!]));
    expect(byCase.get("one")?.script).toEqual(foldedDefault);
    expect(byCase.get("two")?.script).toEqual(foldedOverride);
    expect(byCase.get("one")?.script).not.toEqual(byCase.get("two")?.script);
    expect(result.record.interaction).toEqual({
      responder: "script",
      scriptDigest: loaded.interaction!.scriptDigest,
      simulator: null,
    });
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8"));
    expect(plan.interaction).toEqual(result.record.interaction);
    expect(JSON.stringify(result.record)).not.toContain(directory);
    expect(JSON.stringify(plan)).not.toContain(directory);
    await expect(access(join(result.directory, "snapshot", "simulator-roles"))).rejects.toThrow();
    // The saved record round-trips through the strict report reader.
    expect(readBenchmarkRun(result.directory).interaction).toEqual(result.record.interaction);
  });

  it("materializes an independent simulator role and records its revision digest", async () => {
    const { loaded, output, directory } = await interactionFixture({
      simulator: true,
      cases: [
        { id: "one", prompt: "Ask and reply.", assertions: [{ kind: "equals", value: "yes" }] },
        { id: "two", prompt: "Ask again and reply.", assertions: [{ kind: "equals", value: "yes" }] },
      ],
    });
    const requests: BenchmarkWorkerRequest[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        requests.push(request);
        expect(request.interaction?.simulatorRolesDirectory).toMatch(/snapshot[/\\]simulator-roles$/);
        expect(await readFile(join(request.interaction!.simulatorRolesDirectory!, "sim-user", "role.yaml"), "utf8"))
          .toContain("independent simulated end user");
        return { ...completed(request), interactions: evidenceFor(request) as never };
      },
    });
    expect(requests).toHaveLength(2);
    expect(requests[0]!.interaction?.simulator).toMatchObject({
      provider: "example-provider", model: "model-name", timeoutMs: 20_000, roleId: "sim-user",
    });
    expect(requests[0]!.interaction?.simulator?.preset).toBeUndefined();
    expect(result.record.interaction).toMatchObject({
      responder: "simulator",
      scriptDigest: null,
      simulator: {
        provider: "example-provider", model: "model-name", timeoutMs: 20_000,
        role: { id: "sim-user", digest: loaded.interaction?.simulator?.role?.digest },
        preset: null,
      },
    });
    expect(readBenchmarkRun(result.directory).interaction).toEqual(result.record.interaction);
    await access(join(result.directory, "snapshot", "simulator-roles", "sim-user", "role.yaml"));
    expect(JSON.stringify(result.record)).not.toContain(directory);
  });

  it("aborts before a record when the simulator role changed after load", async () => {
    const { loaded, output, directory } = await interactionFixture({
      simulator: true,
      cases: [{ id: "one", prompt: "Ask and reply.", assertions: [{ kind: "equals", value: "yes" }] }],
    });
    await writeFile(join(directory, "roles", "sim-user", "role.yaml"),
      "name: sim-user\ndescription: changed\nprompt: A different simulated user.\nmodel: example-provider/model-name\n");
    await expect(runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => ({ ...completed(request), interactions: evidenceFor(request) as never }),
    })).rejects.toThrow('Simulator role "sim-user" changed after the suite was loaded');
  });

  const foldedDefault = foldInteractionScript({
    onUnmatched: "error",
    rules: [{ id: "confirm", match: { questionId: "confirm" }, answer: { selected: ["yes"] } }],
  });
  const foldedOverride = foldInteractionScript({
    onUnmatched: "timeout",
    rules: [{ id: "confirm", match: { questionId: "confirm" }, answer: { selected: ["yes"] } }],
  });
});


describe("benchmark matrix runs", () => {
  async function roleFile(directory: string, relative: string, name: string, extra: string[] = []): Promise<void> {
    const target = join(directory, relative);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "role.yaml"), [
      `name: ${name}`,
      `description: Fixture ${name} role.`,
      `prompt: You are the ${name} role.`,
      ...extra,
      "",
    ].join("\n"));
  }

  async function matrixFixture(options: {
    cases?: BenchmarkCase[];
    repetitions?: number;
    concurrency?: number;
    schedule?: { mode: "interleaved" | "sequential" | "random"; seed?: number };
    judge?: boolean;
    workspace?: boolean;
  } = {}) {
    const root = await mkdtemp(join(tmpdir(), "bench-matrix-run-"));
    roots.push(root);
    const directory = join(root, "suite");
    await mkdir(directory, { recursive: true });
    await roleFile(directory, "roles/alpha-role", "Alpha Role");
    await roleFile(directory, "roles/beta-role", "Beta Role");
    await roleFile(directory, "roles/reviewer", "Reviewer", ["model: example-provider/model-name"]);
    if (options.workspace) {
      await mkdir(join(directory, "fixtures", "sample", "src"), { recursive: true });
      await writeFile(join(directory, "fixtures", "sample", "src", "answer.txt"), "initial\n");
    }
    const cases = options.cases ?? [
      { id: "one", prompt: "Answer yes", assertions: [{ kind: "equals" as const, value: "yes" }] },
      { id: "two", prompt: "Answer yes again", assertions: [{ kind: "equals" as const, value: "yes" }] },
    ];
    await writeFile(join(directory, "cases.jsonl"), `${cases.map((item) => JSON.stringify(item)).join("\n")}\n`);
    const suite = {
      schemaVersion: 2,
      id: "matrix-fixture",
      candidates: [
        { id: "beta", role: "./roles/beta-role", teammates: [], provider: "example-provider", model: "model-name" },
        { id: "alpha", role: "./roles/alpha-role", teammates: ["./roles/reviewer"], provider: "example-provider", model: "model-name" },
      ],
      ...(options.schedule !== undefined ? { schedule: options.schedule } : {}),
      host: {
        plugins: options.judge ? [{ module: "example-plugin", config: {} }] : [],
        env: [],
      },
      ...(options.judge ? { judge: { provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 } } : {}),
      dataset: "cases.jsonl",
      run: { repetitions: options.repetitions ?? 1, concurrency: options.concurrency ?? 1, timeoutMs: 120_000 },
    };
    await writeFile(join(directory, "suite.yaml"), dump(suite));
    return {
      root, directory, output: join(root, "runs"),
      loaded: await loadBenchmarkSuite(directory),
    };
  }

  it("runs the interleaved matrix plan with per-candidate roles, plan/record identity and privacy", async () => {
    const { loaded, output, directory } = await matrixFixture({ repetitions: 2 });
    const requests: Array<{ roleId: string; provider: string; model: string; roles: string[] }> = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        requests.push({
          roleId: request.roleId, provider: request.provider, model: request.model,
          roles: (await readdir(request.rolesDirectory)).sort(),
        });
        return completed(request);
      },
    });
    // Loaded candidates are sorted by id even though the suite authored beta first.
    expect(loaded.candidates?.map((entry) => entry.id)).toEqual(["alpha", "beta"]);
    // Interleaved job order: every slot covers both candidates with rotating first position.
    expect(requests.map((request) => request.roleId)).toEqual([
      "alpha-role", "beta-role", "beta-role", "alpha-role",
      "alpha-role", "beta-role", "beta-role", "alpha-role",
    ]);
    for (const request of requests) {
      expect(request.provider).toBe("example-provider");
      expect(request.model).toBe("model-name");
      // Each trial materializes only its candidate's own role snapshot.
      expect(request.roles).toEqual(request.roleId === "alpha-role" ? ["alpha-role", "reviewer"] : ["beta-role"]);
    }
    const { record } = result;
    expect(record.status).toBe("completed");
    expect(record.plannedTrials).toBe(8);
    expect(record.caseIds).toEqual(["one", "two"]);
    expect(record.repetitions).toBe(2);
    expect(record).not.toHaveProperty("primaryRoleId");
    expect(record).not.toHaveProperty("targetPreset");
    expect(record).not.toHaveProperty("caseJudgeAssertions");
    expect(record.candidates?.map((entry) => entry.id)).toEqual(["alpha", "beta"]);
    const alpha = record.candidates![0]!;
    const beta = record.candidates![1]!;
    expect(alpha).toMatchObject({
      id: "alpha", primaryRoleId: "alpha-role", provider: "example-provider", model: "model-name",
      roles: [
        { id: "alpha-role", digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
        { id: "reviewer", digest: expect.stringMatching(/^[a-f0-9]{64}$/) },
      ],
    });
    expect(alpha.roleDigest).toBe(compositeRoleDigest(alpha.roles));
    expect(beta).toMatchObject({
      id: "beta", primaryRoleId: "beta-role",
      roles: [{ id: "beta-role", digest: expect.stringMatching(/^[a-f0-9]{64}$/) }],
    });
    expect(beta.roleDigest).toBe(compositeRoleDigest(beta.roles));
    expect(record.roles.map((entry) => entry.id)).toEqual(["alpha-role", "beta-role", "reviewer"]);
    expect(record.roleDigest).toBe(compositeRoleDigest(record.roles));
    expect(record.schedule).toEqual({ mode: "interleaved", trialCount: 8 });
    expect(record.trials.map((item) => item.id)).toEqual(Array.from({ length: 8 }, (_, index) => String(index).padStart(6, "0")));
    expect(record.trials.map((item) => [item.candidateId, item.caseId, item.repetition])).toEqual([
      ["alpha", "one", 0], ["beta", "one", 0], ["beta", "one", 1], ["alpha", "one", 1],
      ["alpha", "two", 0], ["beta", "two", 0], ["beta", "two", 1], ["alpha", "two", 1],
    ]);
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8")) as Record<string, any>;
    expect(plan.schemaVersion).toBe(2);
    expect(plan.semanticsVersion).toBe(2);
    expect(plan).not.toHaveProperty("primaryRoleId");
    expect(plan).not.toHaveProperty("target");
    expect(plan.candidates.map((entry: any) => [entry.id, entry.primaryRoleId, entry.target.provider, entry.target.model])).toEqual([
      ["alpha", "alpha-role", "example-provider", "model-name"],
      ["beta", "beta-role", "example-provider", "model-name"],
    ]);
    expect(plan.candidates[0].roles).toEqual(alpha.roles);
    expect(plan.candidates[0].roleDigest).toBe(alpha.roleDigest);
    expect(plan.roles).toEqual(record.roles);
    expect(plan.schedule.mode).toBe("interleaved");
    expect(plan.schedule.trialCount).toBe(8);
    expect(plan.schedule.order).toEqual(record.trials.map((item) => ({
      trialId: item.id, candidateId: item.candidateId, caseId: item.caseId, repetition: item.repetition,
    })));
    expect(readBenchmarkRun(result.directory)).toEqual(record);
    const summary = summarizeBenchmarkRun(record);
    expect(summary).toMatchObject({ plannedTrials: 8, recordedTrials: 8, passedTrials: 8, successRate: 1 });
    expect(summary.cases.map((item) => [item.caseId, item.plannedTrials, item.trials])).toEqual([
      ["one", 4, 4], ["two", 4, 4],
    ]);
    expect(summary.candidates?.map((item) => item.candidateId)).toEqual(["alpha", "beta"]);
    for (const candidate of summary.candidates!) {
      expect(candidate).toMatchObject({
        plannedTrials: 4, recordedTrials: 4, passedTrials: 4, successRate: 1, complete: true,
      });
      expect(candidate.cases.map((item) => [item.caseId, item.plannedTrials, item.trials])).toEqual([
        ["one", 2, 2], ["two", 2, 2],
      ]);
    }
    // Plan and record carry only ids/digests/routes; never suite paths, role references or prompts.
    for (const value of [JSON.stringify(plan), JSON.stringify(record)]) {
      expect(value).not.toContain(directory);
      expect(value).not.toContain("You are the Alpha Role role.");
      expect(value).not.toContain("You are the Beta Role role.");
      expect(value).not.toContain("./roles/alpha-role");
      expect(value).not.toContain("roleDirectory");
    }
  });

  it("keeps the single-target plan and record shape without candidate fields", async () => {
    const { loaded, output } = await fixture();
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => completed(request),
    });
    const { record } = result;
    expect(record.primaryRoleId).toBe(loaded.primaryRoleId);
    expect(record).not.toHaveProperty("candidates");
    expect(record).not.toHaveProperty("schedule");
    expect(record).not.toHaveProperty("caseJudgeAssertions");
    expect(record.trials.map((item) => [item.id, item.caseId, item.repetition])).toEqual([
      ["000000", "one", 0], ["000001", "two", 0],
    ]);
    expect(record.trials.every((item) => !Object.hasOwn(item, "candidateId"))).toBe(true);
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8")) as Record<string, any>;
    expect(plan).not.toHaveProperty("candidates");
    expect(plan).not.toHaveProperty("schedule");
    expect(plan.primaryRoleId).toBe(loaded.primaryRoleId);
    expect(plan.target).toMatchObject({
      provider: loaded.suite.target!.provider, model: loaded.suite.target!.model,
    });
  });

  it("grades matrix judge assertions against each candidate's target identity and stores complete scores", async () => {
    const { loaded, output, directory } = await matrixFixture({
      judge: true,
      cases: [{
        id: "judge-case",
        prompt: "Explain the change.",
        assertions: [{ kind: "llm_judge", rubric: "A clear explanation.", minScore: 0.5, includeWorkspace: false }],
      }],
    });
    const seen: Array<{ roleId?: string; provider: string; model: string; target: unknown }> = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        const response: BenchmarkWorkerResult = {
          ...completed(request),
          output: "The answer is clear.",
          turns: [{ index: 0, output: "The answer is clear.", chars: "The answer is clear.".length, truncated: false }],
        };
        return response;
      },
      judgeTransport: async (request) => {
        seen.push({ roleId: request.roleId, provider: request.provider, model: request.model, target: request.target });
        const alpha = request.target?.roleId === "alpha-role";
        return {
          protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
          verdict: {
            verdict: alpha ? "pass" : "fail",
            score: alpha ? 0.9 : 0.4,
            reason: "Fixture judge.",
            evidence: ["The answer is clear."],
          },
          usage: { inputTokens: 5, outputTokens: 2, costUsd: null, source: "host" },
          outputDigest: "f".repeat(64),
        } satisfies BenchmarkJudgeResponse;
      },
    });
    expect(seen).toHaveLength(2);
    // The judge request target identity follows the trial's candidate and never carries prompts or paths.
    expect(seen.map((item) => (item.target as { roleId?: string }).roleId)).toEqual(["alpha-role", "beta-role"]);
    expect(seen.map((item) => (item.target as { displayName?: string }).displayName)).toEqual(["Alpha Role", "Beta Role"]);
    for (const request of seen) {
      const candidate = result.record.candidates!.find((entry) => entry.primaryRoleId === (request.target as { roleId: string }).roleId)!;
      expect(request.target).toMatchObject({
        roleId: candidate.primaryRoleId,
        roleDigest: candidate.roles.find((entry) => entry.id === candidate.primaryRoleId)!.digest,
      });
      expect(JSON.stringify(request.target)).not.toContain(directory);
      expect(JSON.stringify(request.target)).not.toContain("You are the");
      expect(request.target).not.toHaveProperty("preset");
      expect(request.roleId).toBeUndefined();
    }
    const { record } = result;
    expect(record.status).toBe("completed");
    expect(record.caseJudgeAssertions).toEqual({ "judge-case": 1 });
    expect(record.judge).toEqual({ provider: "judge-provider", model: "judge-model", timeoutMs: 120_000 });
    expect(record.trials.map((item) => [item.candidateId, item.grade.verdict])).toEqual([
      ["alpha", "pass"], ["beta", "fail"],
    ]);
    for (const trial of record.trials) {
      const candidate = record.candidates!.find((entry) => entry.id === trial.candidateId)!;
      const assertion = trial.grade.assertions[0]!;
      expect(assertion.judge?.score).toBe(trial.candidateId === "alpha" ? 0.9 : 0.4);
      expect(assertion.judge?.target).toMatchObject({
        roleId: candidate.primaryRoleId,
        roleDigest: candidate.roles.find((entry) => entry.id === candidate.primaryRoleId)!.digest,
      });
    }
    expect(readBenchmarkRun(result.directory)).toEqual(record);
    const summary = summarizeBenchmarkRun(record);
    expect(summary.successRate).toBe(0.5);
    expect(summary.judgeScore).toMatchObject({
      eligible: true, trials: 2, recordedTrials: 2, scoredTrials: 2, completeTrials: 2,
      declaredAssertions: 2, scoredAssertions: 2, assertionCoverage: 1,
      observedScore: expect.closeTo(0.65, 10), score: expect.closeTo(0.65, 10), complete: true,
    });
    const alpha = summary.candidates!.find((item) => item.candidateId === "alpha")!;
    const beta = summary.candidates!.find((item) => item.candidateId === "beta")!;
    expect(alpha).toMatchObject({ successRate: 1, complete: true });
    expect(alpha.judgeScore).toMatchObject({
      eligible: true, declaredAssertions: 1, scoredAssertions: 1, assertionCoverage: 1,
      observedScore: 0.9, score: 0.9, complete: true,
    });
    expect(beta).toMatchObject({ successRate: 0, complete: true });
    expect(beta.judgeScore).toMatchObject({
      eligible: true, declaredAssertions: 1, scoredAssertions: 1, assertionCoverage: 1,
      observedScore: 0.4, score: 0.4, complete: true,
    });
  });

  it("isolates matrix task failures and keeps candidate identity on abort and cancellation", async () => {
    const { loaded, output } = await matrixFixture({ repetitions: 1 });
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => request.roleId === "beta-role"
        ? { ...completed(request), status: "task_failure", output: "", turns: [] }
        : completed(request),
    });
    expect(result.record.status).toBe("completed");
    expect(result.record.trials.map((item) => [item.candidateId, item.result.status, item.grade.verdict])).toEqual([
      ["alpha", "completed", "pass"], ["beta", "task_failure", "fail"],
      ["beta", "task_failure", "fail"], ["alpha", "completed", "pass"],
    ]);
    const summary = summarizeBenchmarkRun(result.record);
    expect(summary.successRate).toBe(0.5);
    expect(summary.candidates!.find((item) => item.candidateId === "alpha")).toMatchObject({
      successRate: 1, failedTrials: 0, complete: true,
    });
    expect(summary.candidates!.find((item) => item.candidateId === "beta")).toMatchObject({
      successRate: 0, failedTrials: 2, complete: true,
      statuses: expect.objectContaining({ task_failure: 2 }),
    });

    // Unconfirmed termination aborts the whole matrix, cancels unstarted jobs and keeps each candidate id.
    const abortFixture = await matrixFixture({
      repetitions: 1,
      schedule: { mode: "sequential" },
      cases: [{ id: "one", prompt: "Answer yes", assertions: [{ kind: "equals", value: "yes" }] }],
    });
    let calls = 0;
    const aborted = await runBenchmark(abortFixture.loaded, {
      outputDirectory: abortFixture.output,
      execute: async (request) => {
        calls++;
        return { ...completed(request), terminationConfirmed: false };
      },
    });
    expect(calls).toBe(1);
    expect(aborted.record.status).toBe("incomplete");
    expect(aborted.record.trials.map((item) => [item.id, item.candidateId, item.result.status])).toEqual([
      ["000000", "alpha", "infra_error"], ["000001", "beta", "cancelled"],
    ]);
    expect(aborted.record.candidates?.map((entry) => entry.id)).toEqual(["alpha", "beta"]);
    expect(aborted.record.schedule).toEqual({ mode: "sequential", trialCount: 2 });

    // Pre-cancelled matrix runs persist every planned candidate job as cancelled.
    const cancelledFixture = await matrixFixture({
      cases: [{ id: "one", prompt: "Answer yes", assertions: [{ kind: "equals", value: "yes" }] }],
    });
    const controller = new AbortController();
    controller.abort();
    let invoked = false;
    const cancelled = await runBenchmark(cancelledFixture.loaded, {
      outputDirectory: cancelledFixture.output,
      signal: controller.signal,
      execute: async (request) => { invoked = true; return completed(request); },
    });
    expect(invoked).toBe(false);
    expect(cancelled.record.status).toBe("incomplete");
    expect(cancelled.record.trials.map((item) => [item.id, item.candidateId, item.result.status])).toEqual([
      ["000000", "alpha", "cancelled"], ["000001", "beta", "cancelled"],
    ]);
  });

  it("keeps run.concurrency as the single trial scheduler across candidates", async () => {
    const { loaded, output } = await matrixFixture({
      schedule: { mode: "sequential" },
      concurrency: 2,
    });
    // Candidate-major sequential jobs put both of alpha's trials first; a
    // per-candidate serialization would deadlock this two-way barrier.
    let active = 0;
    let maximum = 0;
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve, reject) => {
      release = resolve;
      const timer = setTimeout(() => reject(new Error("matrix trials did not run concurrently")), 2_000);
      timer.unref?.();
    });
    const requests: string[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        requests.push(`${request.roleId}`);
        active++;
        maximum = Math.max(maximum, active);
        arrived++;
        if (arrived >= 2) release();
        await gate;
        active--;
        return completed(request);
      },
    });
    expect(maximum).toBe(2);
    expect(requests).toHaveLength(4);
    expect(result.record.status).toBe("completed");
    expect(result.record.trials).toHaveLength(4);
  });

  it("shares fixtures across candidates, uses global trial artifact paths and rejects candidate output directories", async () => {
    const { loaded, output, directory } = await matrixFixture({
      schedule: { mode: "sequential" },
      workspace: true,
      cases: [{
        id: "ws-case",
        prompt: "Fix the file.",
        workspace: { fixture: "./fixtures/sample" },
        assertions: [{ kind: "file_contains", path: "src/answer.txt", value: "changed" }],
      }],
    });
    const initialContents: string[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        initialContents.push(await readFile(join(request.workspace, "src", "answer.txt"), "utf8"));
        await writeFile(join(request.workspace, "src", "answer.txt"), "changed\n");
        return completed(request);
      },
    });
    expect(initialContents).toEqual(["initial\n", "initial\n"]);
    expect(result.record.status).toBe("completed");
    expect(result.record.trials.every((trial) => trial.grade.verdict === "pass")).toBe(true);
    // The shared fixture is materialized once per case, not once per candidate.
    expect(await readdir(join(result.directory, "fixtures"))).toEqual(["000000"]);
    expect(await readdir(join(result.directory, "artifacts"))).toEqual(["000000", "000001"]);
    expect(result.record.trials.map((trial) => trial.workspace?.artifactDirectory)).toEqual([
      "artifacts/000000/workspace", "artifacts/000001/workspace",
    ]);
    expect(await readFile(join(result.directory, "artifacts", "000001", "workspace", "src", "answer.txt"), "utf8"))
      .toBe("changed\n");
    // Output containment covers every candidate role directory, not only the first.
    await expect(runBenchmark(loaded, {
      outputDirectory: join(loaded.candidates![1]!.roleDirectory, "results"),
      execute: async (request) => completed(request),
    })).rejects.toThrow("outside role directories");
    expect(directory).toContain("suite");
  });
});
