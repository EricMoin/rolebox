import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBenchmarkWorker } from "../../src/benchmark/process.ts";
import type { BenchmarkProgressSnapshot, BenchmarkWorkerRequest } from "../../src/benchmark/types.ts";

const workerPath = fileURLToPath(new URL("./fixtures/process-worker.ts", import.meta.url));
let workspace: string;
let savedEnvironment: NodeJS.ProcessEnv;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "benchmark-process-progress-test-"));
  savedEnvironment = { ...process.env };
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in savedEnvironment)) delete process.env[key];
  Object.assign(process.env, savedEnvironment);
  rmSync(workspace, { recursive: true, force: true });
});

function request(mode: string): BenchmarkWorkerRequest {
  return {
    protocolVersion: 2, workspace, rolesDirectory: workspace,
    roleId: "fixture-role", provider: "fixture-provider", model: "fixture-model",
    host: { plugins: [], env: [] }, turns: [mode], timeoutMs: 1_000,
  };
}

function processExists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
}

async function waitForFile(name: string): Promise<Record<string, unknown>> {
  const path = join(workspace, name);
  const deadline = Date.now() + 5_000;
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error("Fixture did not start before the test deadline.");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe.skipIf(process.platform === "win32")("benchmark worker progress channel", () => {
  it("keeps result.json authoritative while attaching a bounded progress evidence summary", async () => {
    const updates: Array<{ snapshot?: BenchmarkProgressSnapshot; stalled: boolean }> = [];
    const result = await runBenchmarkWorker(request("progress-result"), {
      workerPath, progressPollMs: 5, stallTimeoutMs: 10_000,
      onProgress: (update) => { updates.push(update); },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    // The final worker result (legacy usage without coverage) wins over the snapshot.
    expect(result.output).toBe("fixture output");
    expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 3, costUsd: null, source: "host" });
    expect(result.progress).toMatchObject({
      snapshots: 1,
      stalled: false,
      stallTimeoutMs: 10_000,
      last: {
        phase: "drive",
        elapsedMs: 111,
        turns: { started: 1, completed: 0 },
        activity: {
          graphs: { total: 2, active: 1 }, nodes: { total: 3, active: 2 }, loops: { total: 1, active: 0 },
          teams: { total: 1, active: 1 }, agents: { total: 3, active: 2 },
        },
        usage: {
          inputTokens: 10, outputTokens: 5, costUsd: null, source: "host",
          coverage: { started: 2, accounted: 1, status: "partial" },
        },
      },
    });
    expect(result.progress!.last!.heartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.progress!.last!.lastActivityAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    // Only a summary is persisted; the model-output preview never enters evidence.
    expect(JSON.stringify(result.progress)).not.toContain("partial progress output");
    expect(updates.filter((update) => update.snapshot !== undefined)).toHaveLength(1);
    expect(updates.every((update) => update.stalled === false)).toBe(true);
    expect(updates[0]!.snapshot?.currentTurn?.output).toBe("partial progress output");
  });

  it("keeps accepted snapshots across corrupt, stale and oversized writes", async () => {
    const result = await runBenchmarkWorker(request("progress-ignore"), {
      workerPath, progressPollMs: 5, stallTimeoutMs: 10_000,
    });
    expect(result.status, result.diagnostic).toBe("completed");
    // seq 1 accepted, corrupt ignored, seq 2 accepted, stale seq 1 and oversize ignored.
    expect(result.progress).toMatchObject({
      snapshots: 2,
      stalled: false,
      last: { phase: "settle", elapsedMs: 222 },
    });
  });

  it("never trusts a progress snapshot callback to break the worker lifecycle", async () => {
    const result = await runBenchmarkWorker(request("progress-result"), {
      workerPath, progressPollMs: 5,
      onProgress: () => { throw new Error("private observer failure"); },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.progress).toMatchObject({ snapshots: 1 });
    expect(JSON.stringify(result)).not.toContain("private observer failure");
  });

  it("synthesizes an outer-deadline failure with the last partial turns, output and usage", async () => {
    const started = Date.now();
    const result = await runBenchmarkWorker({ ...request("progress-timeout"), timeoutMs: 100 }, {
      workerPath, progressPollMs: 10, stallTimeoutMs: 3_600_000,
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(10_000);
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toContain("outer deadline");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.turns).toEqual([
      { index: 0, output: "completed turn", chars: 14, truncated: false },
      { index: 1, output: "in-progress partial", chars: 19, truncated: false },
    ]);
    expect(result.output).toBe("in-progress partial");
    expect(result.stopReason).toBe("turn_failed");
    // The snapshot usage (partial lower bound) is retained, never turned into a fabricated zero.
    expect(result.usage).toEqual({
      inputTokens: 10, outputTokens: 5, costUsd: null, source: "host",
      coverage: { started: 2, accounted: 1, status: "partial" },
    });
    expect(result.progress).toMatchObject({
      snapshots: 1, stalled: false, stallTimeoutMs: 3_600_000,
      last: {
        phase: "drive", elapsedMs: 50, turns: { started: 2, completed: 1 },
        usage: { coverage: { started: 2, accounted: 1, status: "partial" } },
      },
    });
    expect(JSON.stringify(result.progress)).not.toContain("in-progress partial");
  }, 25_000);

  it("synthesizes a cancel result from the last snapshot after confirmed termination", async () => {
    const controller = new AbortController();
    const running = runBenchmarkWorker(request("progress-cancel"), {
      workerPath, signal: controller.signal, progressPollMs: 5, stallTimeoutMs: 10_000,
    });
    const started = await waitForFile("progress-started.json");
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.turns).toEqual([
      { index: 0, output: "completed turn", chars: 14, truncated: false },
      { index: 1, output: "in-progress partial", chars: 19, truncated: false },
    ]);
    expect(result.output).toBe("in-progress partial");
    expect(result.stopReason).toBe("turn_failed");
    expect(result.usage).toEqual({
      inputTokens: 10, outputTokens: 5, costUsd: null, source: "host",
      coverage: { started: 2, accounted: 1, status: "partial" },
    });
    expect(result.progress).toMatchObject({ snapshots: 1, stalled: false });
    expect(processExists(started.pid as number)).toBe(false);
    expect(existsSync(started.root as string)).toBe(false);
  });

  it("synthesizes a crash failure from the last snapshot and ignores a non-zero worker result", async () => {
    const result = await runBenchmarkWorker(request("progress-nonzero"), {
      workerPath, progressPollMs: 5, stallTimeoutMs: 10_000,
    });
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toContain("exited unsuccessfully");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.output).toBe("partial progress output");
    expect(result.turns).toEqual([{ index: 0, output: "partial progress output", chars: 23, truncated: false }]);
    expect(result.stopReason).toBe("turn_failed");
    expect(result.usage.coverage).toEqual({ started: 2, accounted: 1, status: "partial" });
    expect(result.progress).toMatchObject({ snapshots: 1 });
  });

  it.each(["progress-invalid", "progress-missing"])("synthesizes an unreadable-result failure from the last snapshot for %s", async mode => {
    const result = await runBenchmarkWorker(request(mode), {
      workerPath, progressPollMs: 5, stallTimeoutMs: 10_000,
    });
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toContain("missing or unreadable");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.output).toBe("partial progress output");
    expect(result.usage.coverage).toEqual({ started: 2, accounted: 1, status: "partial" });
    expect(result.progress).toMatchObject({ snapshots: 1 });
  });

  it("honors an unconfirmed result written before a non-zero exit and never merges snapshots", async () => {
    const result = await runBenchmarkWorker(request("progress-unconfirmed-nonzero"), {
      workerPath, progressPollMs: 5, stallTimeoutMs: 10_000,
    });
    expect(result.status).toBe("infra_error");
    expect(result.diagnostic).toContain("did not confirm host teardown");
    expect(result.terminationConfirmed).toBe(false);
    expect(result.progress).toBeUndefined();
    expect(result.usage).toEqual({ inputTokens: 2, outputTokens: 3, costUsd: null, source: "host" });
  });

  it.each([
    ["plain", "synthetic-test-value"],
    ["escaped", 'synthetic-"quoted"\\value'],
  ])("redacts an allowed %s environment value from snapshot callbacks and synthesized results", async (_label, secret) => {
    process.env.BENCHMARK_TEST_ALLOWED = secret;
    const input = request("progress-leak-exit");
    input.host.env = ["BENCHMARK_TEST_ALLOWED"];
    const snapshots: BenchmarkProgressSnapshot[] = [];
    const result = await runBenchmarkWorker(input, {
      workerPath, progressPollMs: 5, stallTimeoutMs: 10_000,
      onProgress: (update) => { if (update.snapshot !== undefined) snapshots.push(update.snapshot); },
    });
    expect(result.status).toBe("infra_error");
    expect(result.output).toContain("[redacted]");
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(JSON.stringify(secret).slice(1, -1));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.currentTurn?.output).toContain("[redacted]");
    expect(JSON.stringify(snapshots[0])).not.toContain(secret);
    expect(result.progress).toBeDefined();
    expect(JSON.stringify(result.progress)).not.toContain(secret);
  });

  it("records a stall once, keeps running, and never cancels or retries the worker", async () => {
    const stallTimeoutMs = 100;
    const updates: Array<{ snapshot?: BenchmarkProgressSnapshot; stalled: boolean }> = [];
    const result = await runBenchmarkWorker(request("progress-stall"), {
      workerPath, progressPollMs: 5, stallTimeoutMs,
      onProgress: (update) => { updates.push(update); },
    });
    expect(result.status, result.diagnostic).toBe("completed");
    expect(result.output).toBe("fixture output");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.stopReason).toBe("turns_complete");
    expect(result.turns).toEqual([{ index: 0, output: "fixture output", chars: 14, truncated: false }]);
    expect(result.progress).toMatchObject({
      snapshots: 1, stalled: true, stallTimeoutMs,
      last: {
        phase: "drive", elapsedMs: 111,
        turns: { started: 1, completed: 0 },
        usage: {
          inputTokens: 10, outputTokens: 5, costUsd: null, source: "host",
          coverage: { started: 2, accounted: 1, status: "partial" },
        },
      },
    });
    expect(result.progress!.last?.phase).toBe("drive");
    // The poller contract emits a stall transition even before the first snapshot
    // arrives, and tags a snapshot accepted while stalled. Which ordering occurs
    // depends on worker startup latency, so assert the observable contract rather
    // than an exact emission count.
    const stalledEvents = updates.filter((update) => update.stalled);
    expect(stalledEvents.length).toBeGreaterThanOrEqual(1);
    // Whether the stall transition fires before or after snapshot acceptance, the
    // accepted stale snapshot is reported as stalled exactly in the new shape
    // (transition carries the last snapshot, or acceptance carries the stalled flag).
    expect(stalledEvents.some((update) => update.snapshot !== undefined)).toBe(true);
    const snapshotEvents = updates.filter((update) => update.snapshot !== undefined);
    expect(snapshotEvents.length).toBeGreaterThanOrEqual(result.progress!.snapshots);
    const last = result.progress!.last!;
    for (const update of snapshotEvents) {
      const snapshot = update.snapshot!;
      expect(snapshot).toMatchObject({
        version: 1, sequence: 1, phase: "drive", elapsedMs: 111,
        turns: { started: 1, completed: 0, truncated: false },
        activity: {
          graphs: { total: 2, active: 1 }, nodes: { total: 3, active: 2 }, loops: { total: 1, active: 0 },
          teams: { total: 1, active: 1 }, agents: { total: 3, active: 2 },
        },
        usage: {
          inputTokens: 10, outputTokens: 5, costUsd: null, source: "host",
          coverage: { started: 2, accounted: 1, status: "partial" },
        },
      });
      // The persisted summary is an exact, output-free projection of the accepted snapshot.
      expect(snapshot.phase).toBe(last.phase);
      expect(snapshot.elapsedMs).toBe(last.elapsedMs);
      expect(snapshot.heartbeatAt).toBe(Date.parse(last.heartbeatAt));
      expect(snapshot.lastActivityAt).toBe(Date.parse(last.lastActivityAt));
      expect(snapshot.turns.started).toBe(last.turns.started);
      expect(snapshot.turns.completed).toBe(last.turns.completed);
      expect(snapshot.activity).toEqual(last.activity);
      expect(snapshot.usage).toEqual(last.usage);
      // A stalled update carrying a snapshot must be justified by that snapshot's
      // own inactivity, never by an invented marker.
      if (update.stalled) {
        expect(snapshot.heartbeatAt - snapshot.lastActivityAt).toBeGreaterThanOrEqual(stallTimeoutMs);
      }
    }
    expect(JSON.stringify(result.progress)).not.toContain("partial progress output");
    // A stalled observation is not a cancellation and does not start another worker.
    expect(result.progress!.stalled).toBe(true);
  });

  it("observes a stall before any snapshot without inventing a last summary", async () => {
    const controller = new AbortController();
    let stalledSeen = false;
    const running = runBenchmarkWorker(request("hang"), {
      workerPath, signal: controller.signal, progressPollMs: 5, stallTimeoutMs: 60,
      onProgress: (update) => { if (update.stalled) stalledSeen = true; },
    });
    const started = await waitForFile("started.json");
    const deadline = Date.now() + 2_000;
    while (!stalledSeen && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    expect(stalledSeen).toBe(true);
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.progress).toEqual({ snapshots: 0, stalled: true, stallTimeoutMs: 60 });
    expect(processExists(started.pid as number)).toBe(false);
  });

  it("keeps unknown usage (no coverage) when a started worker is cancelled before any snapshot", async () => {
    const controller = new AbortController();
    const running = runBenchmarkWorker(request("cancel"), { workerPath, signal: controller.signal, progressPollMs: 5 });
    const started = await waitForFile("started.json");
    controller.abort();
    const result = await running;
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    // Known-zero is only for trials that never launched; a started worker with
    // no snapshot is unknown, not zero.
    expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" });
    expect(result.usage.coverage).toBeUndefined();
    expect(result.progress).toBeUndefined();
    expect(processExists(started.pid as number)).toBe(false);
  });

  it("preflight cancellation uses confirmed zero usage and no progress evidence", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runBenchmarkWorker(request("progress-result"), {
      workerPath, signal: controller.signal,
    });
    expect(result.status).toBe("cancelled");
    expect(result.terminationConfirmed).toBe(true);
    expect(result.usage).toEqual({
      inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable",
      coverage: { started: 0, accounted: 0, status: "none" },
    });
    expect(result.progress).toBeUndefined();
  });

  it("retains no snapshot merge and no progress evidence when termination is unconfirmed", async () => {
    const controller = new AbortController();
    const running = runBenchmarkWorker(request("progress-cancel"), {
      workerPath, signal: controller.signal, progressPollMs: 5, stallTimeoutMs: 10_000,
    });
    const started = await waitForFile("progress-started.json");
    const pid = started.pid as number;
    const root = started.root as string;
    const kill = process.kill;
    process.kill = ((target: number, signal?: NodeJS.Signals | number) => {
      if (target === -pid && signal !== 0) throw Object.assign(new Error("Fixture permission denial"), { code: "EPERM" });
      return kill(target, signal);
    }) as typeof process.kill;
    try {
      controller.abort();
      const result = await running;
      expect(result.status).toBe("cancelled");
      expect(result.terminationConfirmed).toBe(false);
      expect(result.turns).toEqual([]);
      expect(result.output).toBe("");
      expect(result.usage).toEqual({ inputTokens: null, outputTokens: null, costUsd: null, source: "unavailable" });
      expect(result.progress).toBeUndefined();
      expect(existsSync(root)).toBe(true);
    } finally {
      process.kill = kill;
      kill(-pid, "SIGKILL");
      const deadline = Date.now() + 2_000;
      while (processExists(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
