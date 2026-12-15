import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dump } from "js-yaml";
import { runBenchmark } from "../../src/benchmark/runner.ts";
import { scaffoldBenchmark } from "../../src/benchmark/scaffold.ts";
import { loadBenchmarkSuite } from "../../src/benchmark/spec.ts";
import { buildProgressSnapshot, observedProgressEvidence } from "../../src/benchmark/progress.ts";
import { readBenchmarkRun } from "../../src/benchmark/store.ts";
import { parseBenchmarkRunRecord } from "../../src/benchmark/report.ts";
import type { BenchmarkProgressEvent, BenchmarkWorkerRequest, BenchmarkWorkerResult } from "../../src/benchmark/types.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture(options: { timeoutMs?: number; stallTimeoutMs?: number; env?: string[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bench-progress-test-")); roots.push(root);
  const directory = await scaffoldBenchmark(join(root, "example"));
  await writeFile(join(directory, "cases.jsonl"),
    ["one", "two"].map((id) => JSON.stringify({ id, prompt: "Answer yes", assertions: [{ kind: "equals", value: "yes" }] })).join("\n"));
  const suite: Record<string, unknown> = {
    schemaVersion: 2, id: "example",
    target: { host: "dsh", role: "./role", teammates: [], provider: "example-provider", model: "model-name" },
    host: { plugins: [], env: options.env ?? [] }, dataset: "cases.jsonl",
    run: {
      repetitions: 1, concurrency: 1, timeoutMs: options.timeoutMs ?? 5_000,
      ...(options.stallTimeoutMs !== undefined ? { stallTimeoutMs: options.stallTimeoutMs } : {}),
    },
  };
  await writeFile(join(directory, "suite.yaml"), dump(suite));
  return { loaded: await loadBenchmarkSuite(directory), output: join(root, "runs") };
}

function completed(request: BenchmarkWorkerRequest, overrides: Partial<BenchmarkWorkerResult> = {}): BenchmarkWorkerResult {
  return {
    protocolVersion: 2, status: "completed", output: "yes",
    turns: [{ index: 0, output: "yes", chars: 3, truncated: false }], stopReason: "turns_complete",
    usage: { inputTokens: 1, outputTokens: 1, costUsd: null, source: "host" },
    durationMs: 1, terminationConfirmed: true,
    activation: { roleId: request.roleId, provider: request.provider, model: request.model, promptDigest: "a".repeat(64) },
    ...overrides,
  };
}

describe("benchmark runner live progress", () => {
  it("passes the effective stall threshold to the worker seam and emits every accepted snapshot", async () => {
    const defaults = await fixture({ timeoutMs: 5_000 });
    const observedThresholds: Array<number | undefined> = [];
    const events: BenchmarkProgressEvent[] = [];
    const first = await runBenchmark(defaults.loaded, {
      outputDirectory: defaults.output,
      onProgress: (event) => { events.push(event); },
      execute: async (request, options) => {
        observedThresholds.push(options.stallTimeoutMs);
        for (let sequence = 1; sequence <= 2; sequence++) {
          options.onProgress?.({
            snapshot: buildProgressSnapshot({
              sequence, phase: sequence === 1 ? "drive" : "settle", elapsedMs: sequence * 100,
              heartbeatAt: Date.now(), lastActivityAt: Date.now(), turnStarted: 1, turnCompleted: 0,
              turnOutputs: [], usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
            }),
            stalled: sequence === 2,
          });
        }
        return completed(request);
      },
    });
    expect(observedThresholds).toEqual([5_000, 5_000]);
    expect(events).toHaveLength(4);
    expect(events[0]).toMatchObject({
      trialId: "000000", caseId: "one", repetition: 0, stalled: false,
      snapshot: { sequence: 1, phase: "drive", elapsedMs: 100 },
    });
    expect(events[1]).toMatchObject({ trialId: "000000", stalled: true, snapshot: { sequence: 2, phase: "settle" } });
    expect(events[2]).toMatchObject({ trialId: "000001", caseId: "two", repetition: 0 });
    expect(events.every((event) => event.elapsedMs >= 0)).toBe(true);
    // A stalled observation does not cancel, retry or degrade the trial.
    expect(first.record.status).toBe("completed");
    expect(first.record.trials.every((trial) => trial.grade.verdict === "pass")).toBe(true);

    const explicit = await fixture({ timeoutMs: 120_000, stallTimeoutMs: 2_500 });
    const explicitThresholds: Array<number | undefined> = [];
    await runBenchmark(explicit.loaded, {
      outputDirectory: explicit.output,
      execute: async (request, options) => { explicitThresholds.push(options.stallTimeoutMs); return completed(request); },
    });
    expect(explicitThresholds).toEqual([2_500, 2_500]);
  });

  it("redacts allowed environment values from live progress snapshots before emitting them", async () => {
    const key = "BENCHMARK_PROGRESS_SECRET";
    const previous = process.env[key];
    const secret = "fixture-progress-secret-value";
    process.env[key] = secret;
    try {
      const target = await fixture({ env: [key] });
      const events: BenchmarkProgressEvent[] = [];
      const result = await runBenchmark(target.loaded, {
        outputDirectory: target.output,
        onProgress: (event) => { events.push(event); },
        execute: async (request, options) => {
          options.onProgress?.({
            snapshot: buildProgressSnapshot({
              sequence: 1, phase: "drive", elapsedMs: 10, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
              turnStarted: 1, turnCompleted: 0, turnOutputs: [],
              currentTurn: { index: 0, output: `preview ${secret}` },
              usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
            }),
            stalled: true,
          });
          return completed(request);
        },
      });
      expect(events).toHaveLength(2);
      expect(events[0]!.snapshot?.currentTurn?.output).toBe("preview [redacted]");
      expect(events[1]!.snapshot?.currentTurn?.output).toBe("preview [redacted]");
      expect(events.every((event) => event.stalled)).toBe(true);
      expect(JSON.stringify(events)).not.toContain(secret);
      expect(JSON.stringify(result.record)).not.toContain(secret);
      expect(result.record.status).toBe("completed");
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  });

  it("persists report-valid progress evidence when a valid suite timeout is below one second", async () => {
    const target = await fixture({ timeoutMs: 500 });
    let observedThreshold: number | undefined;
    let rawThreshold: number | undefined;
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      execute: async (request, options) => {
        observedThreshold = options.stallTimeoutMs;
        const snapshot = buildProgressSnapshot({
          sequence: 1, phase: "drive", elapsedMs: 10, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
          turnStarted: 1, turnCompleted: 0, turnOutputs: [], usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
        });
        // Mirrors the raw evidence attached by process.ts (before runner normalization).
        const raw = observedProgressEvidence({
          snapshots: 1, lastSnapshot: snapshot, stalled: false,
          stallTimeoutMs: options.stallTimeoutMs ?? 60_000,
        });
        rawThreshold = raw?.stallTimeoutMs;
        return completed(request, { progress: raw });
      },
    });
    // Live observation keeps the effective sub-second threshold...
    expect(observedThreshold).toBe(500);
    expect(rawThreshold).toBe(500);
    // ...while the persisted/report projection is clamped into the report schema range.
    const parsed = parseBenchmarkRunRecord(result.record);
    expect(parsed.trials.every((trial) => trial.result.progress?.stallTimeoutMs === 1_000)).toBe(true);
    const reread = readBenchmarkRun(result.directory);
    expect(reread.trials.every((trial) => trial.result.progress?.stallTimeoutMs === 1_000)).toBe(true);
    // An explicit in-range threshold is preserved, not rewritten.
    const explicit = await fixture({ timeoutMs: 500, stallTimeoutMs: 1_500 });
    const explicitResult = await runBenchmark(explicit.loaded, {
      outputDirectory: explicit.output,
      execute: async (request, options) => {
        const snapshot = buildProgressSnapshot({
          sequence: 1, phase: "drive", elapsedMs: 10, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
          turnStarted: 1, turnCompleted: 0, turnOutputs: [], usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
        });
        return completed(request, {
          progress: observedProgressEvidence({
            snapshots: 1, lastSnapshot: snapshot, stalled: false,
            stallTimeoutMs: options.stallTimeoutMs ?? 60_000,
          }),
        });
      },
    });
    expect(parseBenchmarkRunRecord(explicitResult.record).trials
      .every((trial) => trial.result.progress?.stallTimeoutMs === 1_500)).toBe(true);
  });

  it("isolates observer exceptions and emits nothing for trials that never started", async () => {
    const target = await fixture();
    const result = await runBenchmark(target.loaded, {
      outputDirectory: target.output,
      onProgress: () => { throw new Error("private progress observer failure"); },
      execute: async (request, options) => {
        options.onProgress?.({
          snapshot: buildProgressSnapshot({
            sequence: 1, phase: "boot", elapsedMs: 1, heartbeatAt: Date.now(), lastActivityAt: Date.now(),
            turnStarted: 0, turnCompleted: 0, turnOutputs: [],
            usage: { inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" },
          }),
          stalled: false,
        });
        return completed(request);
      },
    });
    expect(result.record.status).toBe("completed");
    expect(JSON.stringify(result.record)).not.toContain("private progress observer failure");

    const aborted = await fixture();
    const controller = new AbortController();
    controller.abort();
    const events: BenchmarkProgressEvent[] = [];
    const cancelled = await runBenchmark(aborted.loaded, {
      outputDirectory: aborted.output, signal: controller.signal,
      onProgress: (event) => { events.push(event); },
      execute: async (request) => completed(request),
    });
    expect(events).toEqual([]);
    expect(cancelled.record.trials.every((trial) => trial.result.status === "cancelled")).toBe(true);
  });
});
