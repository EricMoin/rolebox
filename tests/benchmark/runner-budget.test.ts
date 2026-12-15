import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dump } from "js-yaml";
import { BenchmarkBaselineStore } from "../../src/benchmark/baseline.ts";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { BenchmarkStore, readBenchmarkRun } from "../../src/benchmark/store.ts";
import { parseBenchmarkRunRecord, renderBenchmarkHtml, summarizeBenchmarkRun } from "../../src/benchmark/report.ts";
import { buildProgressSnapshot } from "../../src/benchmark/progress.ts";
import { zeroUsage } from "../../src/benchmark/usage.ts";
import type { BenchmarkBudgetLimits, BenchmarkRunRecord } from "../../src/benchmark/types.ts";
import type { BenchmarkJudgeRequest, BenchmarkJudgeResponse } from "../../src/benchmark/judge.ts";
import type { BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(options: {
  cases?: string[]; repetitions?: number; concurrency?: number; timeoutMs?: number;
  budget?: BenchmarkBudgetLimits; stallTimeoutMs?: number;
} = {}): Promise<{ root: string; directory: string; loaded: Awaited<ReturnType<typeof loadBenchmarkSuite>>; output: string }> {
  const root = await mkdtemp(join(tmpdir(), "bench-budget-test-")); roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "example"));
  const cases = options.cases ?? ["one", "two"];
  await writeFile(join(directory, "cases.jsonl"), cases.map((id) =>
    JSON.stringify({ id, prompt: "Answer yes", assertions: [{ kind: "equals", value: "yes" }] })).join("\n"));
  const suite: Record<string, unknown> = {
    schemaVersion: 2, id: "example",
    target: { host: "dsh", role: "./role", teammates: [], provider: "example-provider", model: "model-name" },
    host: { plugins: [], env: [] }, dataset: "cases.jsonl",
    run: {
      repetitions: options.repetitions ?? 1, concurrency: options.concurrency ?? 1, timeoutMs: options.timeoutMs ?? 5_000,
      ...(options.budget !== undefined ? { budget: options.budget } : {}),
      ...(options.stallTimeoutMs !== undefined ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
    },
  };
  await writeFile(join(directory, "suite.yaml"), dump(suite));
  return { root, directory, loaded: await loadBenchmarkSuite(directory), output: join(root, "runs") };
}

const completeUsage = (inputTokens: number, outputTokens = 0): BenchmarkWorkerResult["usage"] => ({
  inputTokens, outputTokens, costUsd: null, source: "host",
  coverage: { started: 1, accounted: 1, status: "complete" },
});

function completed(request: BenchmarkWorkerRequest, overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "yes",
    turns: [{ index: 0, output: "yes", chars: 3, truncated: false }], stopReason: "turns_complete",
    usage: completeUsage(0, 0), durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
    ...overrides,
  };
}

function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

describe("benchmark run budget enforcement", () => {
  it("triggers at a settled token limit, cancels nothing that already settled and records unstarted trials", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two", "three"], budget: { inputTokens: 5 } });
    const calls: string[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        calls.push(request.turns[0]!);
        return completed(request, { usage: completeUsage(10, 2), durationMs: 11 });
      },
    });
    expect(calls).toEqual(["Answer yes"]);
    expect(result.record.status).toBe("incomplete");
    const [first, second, third] = result.record.trials;
    expect(first!.result.status).toBe("completed");
    expect(first!.grade.verdict).toBe("pass");
    expect(first!.result.usage).toEqual(completeUsage(10, 2));
    for (const unstarted of [second!, third!]) {
      expect(unstarted.result.status).toBe("cancelled");
      expect(unstarted.result.interruptionReason).toBe("budget_exceeded");
      expect(unstarted.result.diagnostic).toBe("Run budget exceeded (inputTokens); trial was not started.");
      expect(unstarted.result.turns).toEqual([]);
      expect(unstarted.result.stopReason).toBe("not_started");
      expect(unstarted.result.usage).toEqual(zeroUsage());
      expect(unstarted.grade).toEqual({ verdict: "unscored", assertions: [] });
    }
    expect(result.record.budget).toEqual({
      limits: { inputTokens: 5 },
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached", trialId: "000000" },
      elapsedMs: expect.any(Number),
      observed: {
        target: { inputTokens: 10, outputTokens: 2, costUsd: 0 },
        judge: { inputTokens: null, outputTokens: null, costUsd: null },
        simulator: { inputTokens: null, outputTokens: null, costUsd: null },
        total: { inputTokens: 10, outputTokens: 2, costUsd: 0 },
      },
      coverage: {
        inputTokens: { status: "complete", knownEntries: 3, completeEntries: 3, partialEntries: 0, unknownEntries: 0 },
        outputTokens: { status: "complete", knownEntries: 3, completeEntries: 3, partialEntries: 0, unknownEntries: 0 },
        costUsd: { status: "unknown", knownEntries: 2, completeEntries: 2, partialEntries: 0, unknownEntries: 1 },
      },
      trials: { planned: 3, recorded: 3, started: 1, unstarted: 2, cancelled: 2 },
    });
    const parsed = parseBenchmarkRunRecord(result.record);
    expect(parsed.budget?.status).toBe("exceeded");
    const stored = readBenchmarkRun(result.directory);
    expect(stored).toEqual(result.record);
    const summary = summarizeBenchmarkRun(result.record);
    expect(summary.budget).toEqual(result.record.budget);
    const html = renderBenchmarkHtml(result.record);
    expect(html).toContain("<dt>Budget</dt>");
    expect(html).toContain("Status: exceeded");
    expect(html).toContain("inputTokens (limit_reached, trial 000000)");
    expect(html).toContain("unstarted 2");
    // The persisted plan and run record both carry the authored budget.
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8")) as { run: { budget?: unknown } };
    expect(plan.run.budget).toEqual({ inputTokens: 5 });
  });

  it("stops an in-flight trial from an incremental snapshot and confirms its cancellation", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], budget: { inputTokens: 5 } });
    const snapshotUsage = completeUsage(6, 1);
    const events: Array<{ trialId: string; caseId: string; repetition: number; elapsedMs: number; stalled: boolean; usage?: unknown }> = [];
    let invoked = 0;
    let signalAborted = false;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      onProgress: (event) => { events.push({ trialId: event.trialId, caseId: event.caseId, repetition: event.repetition, elapsedMs: event.elapsedMs, stalled: event.stalled, ...(event.snapshot ? { usage: event.snapshot.usage } : {}) }); },
      execute: async (request, options) => {
        invoked += 1;
        options.onProgress?.({
          snapshot: buildProgressSnapshot({
            sequence: 1, phase: "drive", elapsedMs: 25, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
            turnStarted: 1, turnCompleted: 0, turnOutputs: [], currentTurn: { index: 0, output: "still running" },
            usage: snapshotUsage,
            activity: { graphs: { total: 1, active: 1 }, nodes: { total: 1, active: 1 }, loops: { total: 0, active: 0 }, teams: { total: 0, active: 0 }, agents: { total: 1, active: 1 } },
          }),
          stalled: false,
        });
        await waitForAbort(options.signal);
        signalAborted = options.signal?.aborted === true;
        return completed(request, {
          status: "cancelled", output: "", turns: [], stopReason: "not_started", usage: snapshotUsage,
        });
      },
    });
    expect(invoked).toBe(1);
    expect(signalAborted).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ trialId: "000000", caseId: "one", repetition: 0, stalled: false });
    expect(events[0]!.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(events[0]!.usage).toEqual(snapshotUsage);
    const cancelled = result.record.trials[0]!;
    expect(cancelled.result.status).toBe("cancelled");
    expect(cancelled.result.interruptionReason).toBe("budget_exceeded");
    expect(cancelled.result.usage).toEqual(snapshotUsage);
    expect(cancelled.grade.verdict).toBe("unscored");
    const unstarted = result.record.trials[1]!;
    expect(unstarted.result.status).toBe("cancelled");
    expect(unstarted.result.interruptionReason).toBe("budget_exceeded");
    expect(unstarted.result.diagnostic).toContain("Run budget exceeded (inputTokens)");
    expect(result.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached", trialId: "000000" },
      trials: { planned: 2, recorded: 2, started: 1, unstarted: 1, cancelled: 2 },
    });
    expect(result.record.budget!.observed.total.inputTokens).toBe(6);
    expect(parseBenchmarkRunRecord(result.record).budget?.trigger).toEqual({ dimension: "inputTokens", reason: "limit_reached", trialId: "000000" });
  });

  it("triggers a wall budget through the timer, cancels the in-flight trial and records elapsed time", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], budget: { wallMs: 100 }, timeoutMs: 5_000 });
    let invoked = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request, options) => {
        invoked += 1;
        await waitForAbort(options.signal);
        return completed(request, { status: "cancelled", output: "", turns: [], stopReason: "not_started" });
      },
    });
    expect(invoked).toBe(1);
    expect(result.record.status).toBe("incomplete");
    expect(result.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "wallMs", reason: "limit_reached" },
      trials: { planned: 2, recorded: 2, started: 1, unstarted: 1, cancelled: 2 },
    });
    expect(result.record.budget!.elapsedMs).toBeGreaterThanOrEqual(100);
    const unstarted = result.record.trials[1]!;
    expect(unstarted.result.status).toBe("cancelled");
    expect(unstarted.result.interruptionReason).toBe("budget_exceeded");
    expect(unstarted.result.diagnostic).toBe("Run budget exceeded (wallMs); trial was not started.");
    expect(parseBenchmarkRunRecord(result.record).budget?.trigger?.dimension).toBe("wallMs");
  }, 10_000);

  it.each([
    ["cost unknown on dsh", { costUsd: 5 }, "costUsd", { usage: completeUsage(10, 2) }, /could not be verified \(costUsd usage unknown\)/],
    ["partial coverage", { inputTokens: 100 }, "inputTokens", {
      usage: { inputTokens: 10, outputTokens: 0, costUsd: null, source: "host", coverage: { started: 2, accounted: 1, status: "partial" } },
    }, /could not be verified \(inputTokens usage unknown\)/],
    ["unknown coverage", { inputTokens: 100 }, "inputTokens", {
      usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable", coverage: { started: 2, accounted: 0, status: "unknown" } },
    }, /could not be verified \(inputTokens usage unknown\)/],
  ] as const)("fails closed on %s and stops scheduling", async (_label, budget, dimension, overrides, diagnostic) => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], budget });
    let invoked = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        invoked += 1;
        return completed(request, overrides);
      },
    });
    expect(invoked).toBe(1);
    expect(result.record.status).toBe("incomplete");
    expect(result.record.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension, reason: "usage_unknown", trialId: "000000" },
    });
    const unstarted = result.record.trials[1]!;
    expect(unstarted.result.status).toBe("cancelled");
    expect(unstarted.result.interruptionReason).toBe("budget_unknown");
    expect(unstarted.result.diagnostic).toMatch(diagnostic);
    expect(unstarted.result.usage).toEqual(zeroUsage());
    expect(parseBenchmarkRunRecord(result.record).budget?.status).toBe("unknown");
  });

  it("does not block on confirmed zero-call usage, and keeps a within-budget run completed", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], budget: { inputTokens: 5, outputTokens: 5, costUsd: 0.01 } });
    let invoked = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        invoked += 1;
        return completed(request, { usage: zeroUsage() });
      },
    });
    expect(invoked).toBe(2);
    expect(result.record.status).toBe("completed");
    expect(result.record.trials.every((item) => item.grade.verdict === "pass")).toBe(true);
    expect(result.record.budget).toMatchObject({
      status: "within",
      observed: {
        target: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        total: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      },
      coverage: {
        inputTokens: { status: "complete", knownEntries: 2, completeEntries: 2, partialEntries: 0, unknownEntries: 0 },
        costUsd: { status: "complete", knownEntries: 2, completeEntries: 2, partialEntries: 0, unknownEntries: 0 },
      },
      trials: { planned: 2, recorded: 2, started: 2, unstarted: 0, cancelled: 0 },
    });
    expect(result.record.budget!.trigger).toBeUndefined();
    expect(parseBenchmarkRunRecord(result.record).budget?.status).toBe("within");
  });

  it("treats unknown judge usage as fail-closed for a token budget when the trial settles", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], budget: { inputTokens: 1_000 } });
    loaded.cases = loaded.cases.map((item) => ({
      ...item,
      assertions: [{ kind: "llm_judge" as const, rubric: "Answer yes.", minScore: 0.5, includeWorkspace: false }],
    }));
    loaded.judge = { provider: "judge-provider", model: "judge-model", plugins: [], env: [], timeoutMs: 5_000, roles: [] };
    const responses: BenchmarkJudgeRequest[] = [];
    const partialJudgeUsage = {
      inputTokens: 5, outputTokens: 1, costUsd: null, source: "host" as const,
      coverage: { started: 2, accounted: 1, status: "partial" as const },
    };
    const response: BenchmarkJudgeResponse = {
      protocolVersion: 1, status: "completed", durationMs: 1, terminationConfirmed: true,
      verdict: { verdict: "pass", score: 0.9, reason: "Clear.", evidence: ["yes"] },
      usage: partialJudgeUsage,
      outputDigest: "f".repeat(64),
    };
    let invoked = 0;
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        invoked += 1;
        return completed(request, { usage: completeUsage(10, 0) });
      },
      judgeTransport: async (request) => { responses.push(request); return response; },
    });
    expect(invoked).toBe(1);
    expect(responses).toHaveLength(1);
    expect(result.record.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension: "inputTokens", reason: "usage_unknown", trialId: "000000" },
      observed: {
        target: { inputTokens: 10, outputTokens: 0, costUsd: 0 },
        judge: { inputTokens: 5, outputTokens: 1, costUsd: null },
        total: { inputTokens: 15, outputTokens: 1, costUsd: 0 },
      },
      coverage: {
        inputTokens: { status: "partial", knownEntries: 3, completeEntries: 2, partialEntries: 1, unknownEntries: 0 },
      },
    });
    expect(result.record.trials[0]!.grade.assertions[0]!.judge?.usage).toEqual(partialJudgeUsage);
    expect(result.record.trials[1]!.result.interruptionReason).toBe("budget_unknown");
    expect(parseBenchmarkRunRecord(result.record).budget?.trigger).toEqual({ dimension: "inputTokens", reason: "usage_unknown", trialId: "000000" });
  });

  it("keeps concurrency scheduling unchanged when the budget is within", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], concurrency: 2, budget: { inputTokens: 100 } });
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { release = resolve; });
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => {
        active += 1;
        peak = Math.max(peak, active);
        if (active === 2) release();
        await reached;
        active -= 1;
        return completed(request, { usage: completeUsage(1, 0) });
      },
    });
    expect(peak).toBe(2);
    expect(result.record.status).toBe("completed");
    expect(result.record.budget).toMatchObject({
      status: "within",
      observed: { total: { inputTokens: 2, outputTokens: 0, costUsd: null } },
      trials: { planned: 2, recorded: 2, started: 2, unstarted: 0, cancelled: 0 },
    });
  });

  it("keeps the first stop cause when an external abort races a budget trigger", async () => {
    // External abort first: user_cancelled wins and no budget trigger is invented.
    const first = await fixture({ cases: ["one", "two"], budget: { inputTokens: 100 } });
    const controller = new AbortController();
    controller.abort();
    let externalCalls = 0;
    const external = await runBenchmark(first.loaded, {
      outputDirectory: first.output, signal: controller.signal,
      execute: async (request) => { externalCalls += 1; return completed(request); },
    });
    expect(externalCalls).toBe(0);
    expect(external.record.trials.map((item) => item.result.interruptionReason)).toEqual(["user_cancelled", "user_cancelled"]);
    expect(external.record.trials.every((item) => item.result.diagnostic === "Benchmark run cancelled before trial start")).toBe(true);
    expect(external.record.trials.every((item) => JSON.stringify(item.result.usage) === JSON.stringify(zeroUsage()))).toBe(true);
    expect(external.record.budget).toMatchObject({ status: "within", trials: { planned: 2, recorded: 2, started: 0, unstarted: 2, cancelled: 2 } });
    expect(parseBenchmarkRunRecord(external.record).budget?.status).toBe("within");

    // Budget trigger first: a later external abort cannot steal the cause.
    const second = await fixture({ cases: ["one", "two"], budget: { inputTokens: 5 } });
    const controller2 = new AbortController();
    const snapshotUsage = completeUsage(6, 0);
    const budgetFirst = await runBenchmark(second.loaded, {
      outputDirectory: second.output, signal: controller2.signal,
      execute: async (request, options) => {
        options.onProgress?.({
          snapshot: buildProgressSnapshot({
            sequence: 1, phase: "drive", elapsedMs: 5, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
            turnStarted: 1, turnCompleted: 0, turnOutputs: [], usage: snapshotUsage,
          }),
          stalled: false,
        });
        // The budget trigger already aborted the run; a racing external abort is ignored.
        controller2.abort();
        return completed(request, { status: "cancelled", output: "", turns: [], stopReason: "not_started", usage: snapshotUsage });
      },
    });
    expect(budgetFirst.record.trials[0]!.result.interruptionReason).toBe("budget_exceeded");
    expect(budgetFirst.record.trials[1]!.result.interruptionReason).toBe("budget_exceeded");
    expect(budgetFirst.record.trials[1]!.result.diagnostic).toBe("Run budget exceeded (inputTokens); trial was not started.");
    expect(budgetFirst.record.budget?.status).toBe("exceeded");
  });

  it("persists budget metadata through updateRun at settlement and finish, and marks a failing update incomplete", async () => {
    const { loaded, output } = await fixture({ cases: ["one", "two"], budget: { inputTokens: 100 } });
    class SpyStore extends BenchmarkStore {
      readonly updates: Array<BenchmarkRunRecord["budget"]> = [];
      override updateRun(record: BenchmarkRunRecord): void {
        this.updates.push(record.budget);
        super.updateRun(record);
      }
    }
    const stores: SpyStore[] = [];
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      createStore: (directory) => { const store = new SpyStore(directory); stores.push(store); return store; },
      execute: async (request) => completed(request, { usage: completeUsage(10, 0) }),
    });
    expect(result.record.status).toBe("completed");
    expect(stores).toHaveLength(1);
    const observed = stores[0]!.updates.map((budget) => budget?.observed.target.inputTokens);
    expect(observed).toEqual([10, 20]);
    expect(stores[0]!.updates.every((budget) => budget?.status === "within")).toBe(true);
    expect(readBenchmarkRun(result.directory).budget?.observed.target.inputTokens).toBe(20);

    // A store that cannot persist metadata degrades the run instead of rejecting it.
    const degraded = await fixture({ cases: ["one"], budget: { inputTokens: 100 } });
    class FailingStore extends BenchmarkStore {
      override updateRun(): void { throw new Error("fixture store failure"); }
    }
    const failed = await runBenchmark(degraded.loaded, {
      outputDirectory: degraded.output,
      createStore: (directory) => new FailingStore(directory),
      execute: async (request) => completed(request, { usage: completeUsage(10, 0) }),
    });
    expect(failed.record.status).toBe("incomplete");
    expect(failed.record.budget?.observed.target.inputTokens).toBe(10);
    expect(JSON.stringify(failed.record)).not.toContain("fixture store failure");
    expect(readBenchmarkRun(failed.directory).budget?.observed.target.inputTokens).toBe(10);
    expect(parseBenchmarkRunRecord(failed.record).budget?.status).toBe("within");
  });

  it("does not add a budget block or budget evaluation when the suite neither authors a budget nor stalls", async () => {
    const { loaded, output } = await fixture({ cases: ["one"] });
    const result = await runBenchmark(loaded, {
      outputDirectory: output,
      execute: async (request) => completed(request, { usage: completeUsage(10, 0) }),
    });
    expect(result.record.budget).toBeUndefined();
    expect(result.record.status).toBe("completed");
    expect(summarizeBenchmarkRun(result.record)).not.toHaveProperty("budget");
    const plan = JSON.parse(await readFile(join(result.directory, "plan.json"), "utf8")) as { run: Record<string, unknown> };
    expect(plan.run).toEqual({ repetitions: 1, concurrency: 1, timeoutMs: 5_000 });
  });

  it("finalizes a run whose only trial reaches the token budget as incomplete and refuses baseline pinning", async () => {
    const target = await fixture({ cases: ["one"], budget: { inputTokens: 5 } });
    let calls = 0;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => { calls += 1; return completed(request, { usage: completeUsage(10, 0) }); },
    });
    expect(calls).toBe(1);
    // No unstarted or cancelled sibling exists: the final settlement alone must
    // demote the run from completed to incomplete.
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials).toHaveLength(1);
    expect(result.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached", trialId: "000000" },
      observed: { target: { inputTokens: 10, outputTokens: 0, costUsd: null }, total: { inputTokens: 10, outputTokens: 0, costUsd: null } },
      trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 0 },
    });
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe("completed");
    expect(trial.grade.verdict).toBe("pass");
    expect(parseBenchmarkRunRecord(result.record).status).toBe("incomplete");
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
    expect(renderBenchmarkHtml(result.record)).toContain("Status: exceeded");
    // A budget-stopped run can never be pinned as a completed baseline.
    const baselines = new BenchmarkBaselineStore(join(target.root, "baselines"));
    try {
      expect(() => baselines.set("budgeted", result.record)).toThrow("A benchmark baseline requires a complete scored run");
    } finally { baselines.close(); }

    // Resuming with the same budget must not treat the run as a completed no-op.
    let resumedCalls = 0;
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: result.directory,
      execute: async () => { resumedCalls += 1; throw new Error("no worker may start"); },
    });
    expect(resumedCalls).toBe(0);
    expect(resumed.resume).toMatchObject({
      reusedTrials: 1, rerunTrials: 0, unstartedTrials: 0,
      budgetBlocked: { dimension: "inputTokens", reason: "limit_reached" },
    });
    expect(resumed.record.status).toBe("incomplete");
    expect(resumed.record.budget?.status).toBe("exceeded");
    expect(parseBenchmarkRunRecord(resumed.record).status).toBe("incomplete");
  });

  it("finalizes a concurrency=2 run as incomplete when only the combined settled usage exceeds the budget", async () => {
    const target = await fixture({ cases: ["one", "two"], concurrency: 2, budget: { inputTokens: 15 } });
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request, { usage: completeUsage(10, 0) }),
    });
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.trials.every((trial) => trial.grade.verdict === "pass")).toBe(true);
    expect(result.record.status).toBe("incomplete");
    expect(result.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "inputTokens", reason: "limit_reached" },
      observed: { total: { inputTokens: 20, outputTokens: 0, costUsd: null } },
      trials: { planned: 2, recorded: 2, started: 2, unstarted: 0, cancelled: 0 },
    });
    expect(parseBenchmarkRunRecord(result.record).budget?.status).toBe("exceeded");
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });

  it("fails closed on unknown cost usage at the final settlement and keeps the run report-readable", async () => {
    const target = await fixture({ cases: ["one"], budget: { costUsd: 5 } });
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request) => completed(request, { usage: completeUsage(10, 2) }),
    });
    expect(result.record.status).toBe("incomplete");
    expect(result.record.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension: "costUsd", reason: "usage_unknown", trialId: "000000" },
      observed: { total: { inputTokens: 10, outputTokens: 2, costUsd: null } },
      coverage: { costUsd: { status: "unknown", knownEntries: 0, unknownEntries: 1 } },
      trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 0 },
    });
    expect(result.record.trials[0]!.grade.verdict).toBe("pass");
    expect(parseBenchmarkRunRecord(result.record).budget?.status).toBe("unknown");
    expect(readBenchmarkRun(result.directory).budget?.status).toBe("unknown");
    const baselines = new BenchmarkBaselineStore(join(target.root, "baselines"));
    try {
      expect(() => baselines.set("budgeted", result.record)).toThrow("A benchmark baseline requires a complete scored run");
    } finally { baselines.close(); }

    let resumedCalls = 0;
    const resumed = await runBenchmark(target.loaded, {
      outputDirectory: target.output, resumeDirectory: result.directory,
      execute: async () => { resumedCalls += 1; throw new Error("no worker may start"); },
    });
    expect(resumedCalls).toBe(0);
    expect(resumed.resume).toMatchObject({ budgetBlocked: { dimension: "costUsd", reason: "usage_unknown" } });
    expect(resumed.record.status).toBe("incomplete");
    expect(parseBenchmarkRunRecord(resumed.record).budget?.status).toBe("unknown");
  });

  it("finalizes incomplete when wall time crosses the budget during finalization", async () => {
    let clock = 0;
    const target = await fixture({ cases: ["one"], budget: { wallMs: 1_000 } });
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output, now: () => clock,
      execute: async (request) => completed(request, { usage: completeUsage(1, 0) }),
      // The trial settles while still within budget; finalization re-evaluates
      // elapsed wall time and must see the crossed limit.
      onTrial: () => { clock = 1_500; },
    });
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials[0]!.grade.verdict).toBe("pass");
    expect(result.record.budget).toMatchObject({
      status: "exceeded",
      trigger: { dimension: "wallMs", reason: "limit_reached" },
      elapsedMs: 1_500,
      observed: { total: { inputTokens: 1, outputTokens: 0, costUsd: null } },
      trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 0 },
    });
    expect(parseBenchmarkRunRecord(result.record).status).toBe("incomplete");
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
    const baselines = new BenchmarkBaselineStore(join(target.root, "baselines"));
    try {
      expect(() => baselines.set("wall", result.record)).toThrow("A benchmark baseline requires a complete scored run");
    } finally { baselines.close(); }
  });

  it("keeps a report-readable unknown budget when a snapshot-triggered stop meets unconfirmed termination", async () => {
    const target = await fixture({ cases: ["one"], budget: { inputTokens: 5 } });
    const snapshotUsage = completeUsage(10, 2);
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request, options) => {
        options.onProgress?.({
          snapshot: buildProgressSnapshot({
            sequence: 1, phase: "drive", elapsedMs: 5, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
            turnStarted: 1, turnCompleted: 0, turnOutputs: [], currentTurn: { index: 0, output: "still running" },
            usage: snapshotUsage,
            activity: { graphs: { total: 1, active: 1 }, nodes: { total: 1, active: 1 }, loops: { total: 0, active: 0 }, teams: { total: 0, active: 0 }, agents: { total: 1, active: 1 } },
          }),
          stalled: false,
        });
        // Termination is not confirmed, so the snapshot lower bound cannot be
        // persisted as proof of an exceeded budget.
        return completed(request, {
          output: "", turns: [],
          usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
          terminationConfirmed: false,
        });
      },
    });
    expect(result.record.status).toBe("incomplete");
    const trial = result.record.trials[0]!;
    expect(trial.result.status).toBe("infra_error");
    expect(trial.result.terminationConfirmed).toBe(false);
    expect(trial.grade.verdict).toBe("unscored");
    expect(trial.workspace).toBeUndefined();
    // The saved budget must be report-valid: recorded evidence proves unknown
    // usage, never an impossible exceeded state with null totals.
    expect(result.record.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension: "inputTokens", reason: "usage_unknown", trialId: "000000" },
      observed: {
        target: { inputTokens: null, outputTokens: null, costUsd: null },
        total: { inputTokens: null, outputTokens: null, costUsd: null },
      },
      coverage: {
        inputTokens: { status: "unknown", knownEntries: 0, completeEntries: 0, partialEntries: 0, unknownEntries: 1 },
      },
      trials: { planned: 1, recorded: 1, started: 1, unstarted: 0, cancelled: 0 },
    });
    expect(result.record.budget!.status).not.toBe("exceeded");
    expect(parseBenchmarkRunRecord(result.record).budget?.status).toBe("unknown");
    expect(readBenchmarkRun(result.directory)).toEqual(result.record);
    expect(renderBenchmarkHtml(result.record)).toContain("Status: unknown");
  });

  it("keeps the budget report-readable when an in-flight snapshot triggers a stop but the cancelled worker reports unknown usage", async () => {
    const target = await fixture({ cases: ["one", "two"], budget: { inputTokens: 5 } });
    const snapshotUsage = completeUsage(10, 1);
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request, options) => {
        options.onProgress?.({
          snapshot: buildProgressSnapshot({
            sequence: 1, phase: "drive", elapsedMs: 5, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
            turnStarted: 1, turnCompleted: 0, turnOutputs: [], usage: snapshotUsage,
            activity: { graphs: { total: 1, active: 1 }, nodes: { total: 1, active: 1 }, loops: { total: 0, active: 0 }, teams: { total: 0, active: 0 }, agents: { total: 1, active: 1 } },
          }),
          stalled: false,
        });
        await waitForAbort(options.signal);
        return completed(request, {
          status: "cancelled", output: "", turns: [], stopReason: "not_started",
          usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
        });
      },
    });
    expect(result.record.status).toBe("incomplete");
    expect(result.record.trials).toHaveLength(2);
    expect(result.record.trials[0]!.result.status).toBe("cancelled");
    expect(result.record.trials[1]!.result.status).toBe("cancelled");
    expect(result.record.budget).toMatchObject({
      status: "unknown",
      trigger: { dimension: "inputTokens", reason: "usage_unknown", trialId: "000000" },
      // The confirmed-zero cancelled sibling contributes a 0 lower bound; the
      // unknown entry still fails the budget closed instead of passing at 0.
      observed: { total: { inputTokens: 0, outputTokens: 0, costUsd: 0 } },
      coverage: {
        inputTokens: { status: "unknown", knownEntries: 1, completeEntries: 1, partialEntries: 0, unknownEntries: 1 },
      },
      trials: { planned: 2, recorded: 2, started: 1, unstarted: 1, cancelled: 2 },
    });
    expect(parseBenchmarkRunRecord(result.record).budget?.status).toBe("unknown");
    expect(readBenchmarkRun(result.directory).status).toBe("incomplete");
  });
});
