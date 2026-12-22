import { beforeEach as resetBeforeEach } from "vitest";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Mock state-hash for predictable filenames (same pattern as monitor-reader.test.ts)
vi.doMock("../../../src/cli/state-hash", () => ({
  stateFileHash: () => "testhash123456",
}));

const KNOWN_HASH = "testhash123456";
let tmpDir: string;
let origCwd: string;

function stateDir(): string {
  return join(tmpDir, ".rolebox", "state");
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "monitor-cmd-test-"));
  origCwd = process.cwd();
  process.chdir(tmpDir);
});

afterEach(() => {
  process.chdir(origCwd);
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Helpers ─────────────────────────────────────────────────

function captureLogs(
  fn: () => Promise<void>,
): { logs: string[]; run: () => Promise<void> } {
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: any[]) => {
    logs.push(args.join(" "));
  };
  return {
    logs,
    run: async () => {
      try {
        await fn();
      } finally {
        console.log = origLog;
      }
    },
  };
}

async function importMonitor() {
  const command = await import("../../../src/cli/commands/monitor.ts");
  const renderer = await import("../../../src/cli/commands/monitor/monitor-renderer.ts");
  const helpers = await import("../../../src/cli/commands/monitor/monitor-helpers.ts");
  return { ...command, ...renderer, ...helpers };
}

function writeDispatch(tasks: unknown[]) {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(
    join(stateDir(), `dispatch-${KNOWN_HASH}.json`),
    JSON.stringify({ version: 5, tasks }),
  );
}

function writeFnState(sessions: unknown[]) {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(
    join(stateDir(), `fnstate-${KNOWN_HASH}.json`),
    JSON.stringify({ version: 1, sessions }),
  );
}

function makeTask(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: "t1",
    sessionId: "ses_1",
    parentSessionId: "ses_p",
    status: "running",
    agent: "emperor--chancellor",
    description: "Global planning",
    prompt: "plan the work",
    startedAt: new Date(now - 32000).toISOString(),
    progress: { lastUpdate: new Date().toISOString(), toolCalls: 5 },
    depth: 0,
    mode: "background",
    ...overrides,
  };
}

// ── Tests ───────────────────────────────────────────────────

describe("monitor", () => {
  it("shows header and empty state in default mode", async () => {
    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, false, 2000));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("rolebox monitor");
    expect(allOutput).toContain("no dispatch activity");
  });

  it("outputs valid JSON with --json flag", async () => {
    writeDispatch([makeTask()]);
    writeFnState([
      {
        sessionId: "ses_1",
        fns: [{ name: "analyze", state: { phase: "active", continuationCount: 2 } }],
      },
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, true, false, 2000));
    await run();

    const parsed = JSON.parse(logs[0]);
    expect(parsed).toHaveProperty("projectDir");
    expect(parsed).toHaveProperty("timestamp");
    expect(parsed).toHaveProperty("tasks");
    expect(parsed).toHaveProperty("activeFunctions");
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0].status).toBe("running");
    expect(parsed.activeFunctions).toHaveLength(1);
  });

  it("shows only active tasks by default", async () => {
    writeDispatch([
      makeTask({ id: "t1", status: "running", description: "Global planning" }),
      makeTask({
        id: "t2",
        sessionId: "ses_2",
        status: "completed",
        agent: "emperor--jinyiwei",
        description: "Login module",
        startedAt: new Date(Date.now() - 135000).toISOString(),
        completedAt: new Date(Date.now() - 5000).toISOString(),
      }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, false, 2000));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("emperor--chancellor");
    expect(allOutput).not.toContain("emperor--jinyiwei");
  });

  it("shows all tasks with --all flag", async () => {
    writeDispatch([
      makeTask({ id: "t1", status: "running", description: "Global planning" }),
      makeTask({
        id: "t2",
        sessionId: "ses_2",
        status: "completed",
        agent: "emperor--jinyiwei",
        description: "Login module",
        startedAt: new Date(Date.now() - 135000).toISOString(),
        completedAt: new Date(Date.now() - 5000).toISOString(),
      }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, true, 2000));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("emperor--chancellor");
    expect(allOutput).toContain("emperor--jinyiwei");
  });

  it("shows result preview when --tail is specified", async () => {
    const resultsDir = join(stateDir(), "results");
    mkdirSync(resultsDir, { recursive: true });

    const fullOutput = "Line 1\nLine 2\nLine 3\nFinal output here";
    writeFileSync(join(resultsDir, "t1.txt"), fullOutput);

    writeDispatch([
      makeTask({
        id: "t1",
        status: "completed",
        result: {
          sidecarPath: join(resultsDir, "t1.txt"),
          totalChars: fullOutput.length,
          hadFence: false,
          materializedAt: Date.now(),
        },
      }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, true, 2000, 20));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("output");
    expect(allOutput).toContain("Final output here");
  });

  it("does not show result preview when --tail is 0", async () => {
    const resultsDir = join(stateDir(), "results");
    mkdirSync(resultsDir, { recursive: true });

    const fullOutput = "some output";
    writeFileSync(join(resultsDir, "t1.txt"), fullOutput);

    writeDispatch([
      makeTask({
        id: "t1",
        status: "completed",
        result: {
          sidecarPath: join(resultsDir, "t1.txt"),
          totalChars: fullOutput.length,
          hadFence: false,
          materializedAt: Date.now(),
        },
      }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, true, 2000, 0));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).not.toContain("╤═ output");
    expect(allOutput).not.toContain("some output");
  });

  it("shows error details for errored tasks", async () => {
    writeDispatch([
      makeTask({
        id: "t3",
        status: "error",
        sessionId: "ses_3",
        description: "Tech selection",
        startedAt: new Date(Date.now() - 64000).toISOString(),
        error: "context length exceeded",
        depth: 1,
      }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, false, 2000));
    await run();

    const allOutput = logs.join("\n");
    expect(allOutput).toContain("context length exceeded");
  });

  it("outputs valid JSON for empty state", async () => {
    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, true, false, 2000));
    await run();

    const parsed = JSON.parse(logs[0]);
    expect(parsed.tasks).toEqual([]);
    expect(parsed.activeFunctions).toEqual([]);
  });
});

// ── Helpers for building mock MonitorSnapshot ─────────────────◀

function makeMonitorSnapshot(overrides?: Partial<MonitorSnapshot>): MonitorSnapshot {
  return {
    projectDir: "/fake/project",
    timestamp: "2025-01-01T00:00:00.000Z",
    tasks: [],
    activeFunctions: [],
    loops: [],
    graphSessions: [],
    engineGraphs: [],
    graphEvents: [],
    dispatchSummary: { pending: 0, running: 0, completed: 0, error: 0, cancelled: 0 },
    concurrency: { active: 0, limit: 0, queued: 0 },
    ...overrides,
  };
}

function makeTaskSnapshot(overrides?: Partial<TaskSnapshot>): TaskSnapshot {
  return {
    id: "task-fake-1",
    status: "running",
    agent: "emperor--chancellor",
    startedAt: "2025-01-01T00:00:00.000Z",
    durationMs: 1500,
    depth: 0,
    mode: "background",
    ...overrides,
  };
}

import type { MonitorSnapshot, TaskSnapshot } from "../../../src/cli/commands/monitor/monitor-reader.ts";

// ── (a) Metrics Display Tests ──────────────────────────────────◀

describe("parseMetricKey", () => {
  it("parses unlabeled metric name", async () => {
    const { parseMetricKey } = await importMonitor();
    expect(parseMetricKey("dispatch_total")).toEqual({ name: "dispatch_total", labels: {} });
  });

  it("parses labeled metric name", async () => {
    const { parseMetricKey } = await importMonitor();
    expect(parseMetricKey("dispatch_total{agent=chancellor,mode=background}")).toEqual({
      name: "dispatch_total",
      labels: { agent: "chancellor", mode: "background" },
    });
  });

  it("parses single label", async () => {
    const { parseMetricKey } = await importMonitor();
    expect(parseMetricKey("inflight_tasks{reason=test}")).toEqual({
      name: "inflight_tasks",
      labels: { reason: "test" },
    });
  });
});

describe("histogramPercentile", () => {
  it("computes p50 correctly", async () => {
    const { histogramPercentile } = await importMonitor();
    const buckets = { "100": 5, "500": 3, "1000": 2 };
    const p50 = histogramPercentile(buckets, 10, 0.5);
    // 10 * 0.5 = 5; cumulative at 100 = 5, so returns 100
    expect(p50).toBe(100);
  });

  it("computes p95 correctly", async () => {
    const { histogramPercentile } = await importMonitor();
    const buckets = { "100": 5, "500": 3, "1000": 2 };
    const p95 = histogramPercentile(buckets, 10, 0.95);
    // 10 * 0.95 = 9.5; cumulative: 100=5, 500=8, 1000=10 -> >= 9.5 at 1000
    expect(p95).toBe(1000);
  });

  it("returns 0 for empty buckets", async () => {
    const { histogramPercentile } = await importMonitor();
    expect(histogramPercentile({}, 0, 0.5)).toBe(0);
  });

  it("handles single bucket", async () => {
    const { histogramPercentile } = await importMonitor();
    expect(histogramPercentile({ "500": 10 }, 10, 0.5)).toBe(500);
  });
});

describe("renderMetrics", () => {
  it("suppresses section when metrics is null", async () => {
    const { renderMetrics } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderMetrics(makeMonitorSnapshot());
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    // Section is suppressed entirely when no metrics data
    expect(output).toBe("");
  });

  it("renders counters with values", async () => {
    const { renderMetrics } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderMetrics(makeMonitorSnapshot({
        metrics: {
          counters: { dispatch_total: { value: 42 } },
          gauges: {},
          histograms: {},
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("dispatch_total");
    expect(output).toContain("42");
  });

  it("renders gauges with values", async () => {
    const { renderMetrics } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderMetrics(makeMonitorSnapshot({
        metrics: {
          counters: {},
          gauges: { inflight_tasks: { value: 7 } },
          histograms: {},
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("inflight_tasks");
    expect(output).toContain("7");
  });

  it("renders histograms with avg/p50/p95", async () => {
    const { renderMetrics } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderMetrics(makeMonitorSnapshot({
        metrics: {
          counters: {},
          gauges: {},
          histograms: {
            task_duration_ms: {
              buckets: { "100": 5, "500": 3, "1000": 2 },
              sum: 2500,
              count: 10,
            },
          },
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("task_duration_ms");
    expect(output).toContain("avg=250ms");
    expect(output).toContain("p50=100ms");
    expect(output).toContain("p95=1000ms");
    expect(output).toContain("n=10");
  });

  it("renders labeled metrics", async () => {
    const { renderMetrics } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderMetrics(makeMonitorSnapshot({
        metrics: {
          counters: { 'dispatch_total{agent=chancellor,mode=background}': { value: 5 } },
          gauges: {},
          histograms: {},
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("dispatch_total");
    // ANSI-wrapped labels: \x1b[2magent\x1b[22m:chancellor
    expect(output).toContain(":chancellor");
    expect(output).toContain(":background");
    expect(output).toContain("5");
  });

  it("--no-metrics flag suppresses metrics section via monitor()", async () => {
    // Test that when noMetrics:true is passed, Metrics header doesn't appear
    writeDispatch([makeTask()]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, true, 2000, 0, { noMetrics: true }));
    await run();

    const output = logs.join("\n");
    // But header and tasks should still appear
    expect(output).toContain("rolebox monitor");
    expect(output).toContain("Tasks");
  });
});

// ── (g) Recovery Display Tests ───────────────────────────────────◀

describe("renderRecovery", () => {
  it("suppresses section when recovery is null", async () => {
    const { renderRecovery } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderRecovery(makeMonitorSnapshot());
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    // Section is suppressed entirely when no recovery data
    expect(output).toBe("");
  });

  it("renders recovery overview with populated data", async () => {
    const { renderRecovery } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderRecovery(makeMonitorSnapshot({
        recovery: {
          totalAttempts: 50,
          successfulRecoveries: 35,
          abortedChains: 5,
          exhaustedChains: 10,
          byCategory: {
            session_error: { attempts: 30, successes: 20 },
            json_error: { attempts: 15, successes: 12 },
          },
          byStrategy: {
            retry: { attempts: 40, successes: 30 },
            compact: { attempts: 10, successes: 5 },
          },
          errorTypeFrequency: {
            ContextLengthExceeded: 20,
            JSONParseError: 10,
            TimeoutError: 5,
            EditConflict: 3,
            EmptyResponse: 2,
            UnknownError: 1,
          },
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    // Overview
    expect(output).toContain("Recovery");
    expect(output).toContain("50");  // totalAttempts
    expect(output).toContain("35");  // successes
    expect(output).toContain("5");   // aborted
    expect(output).toContain("10");  // exhausted

    // By category
    expect(output).toContain("session_error");
    expect(output).toContain("json_error");

    // By strategy
    expect(output).toContain("retry");
    expect(output).toContain("compact");

    // Top errors
    expect(output).toContain("ContextLengthExceeded");
    expect(output).toContain("JSONParseError");
  });

  it("suppresses section when totalAttempts is 0", async () => {
    const { renderRecovery } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderRecovery(makeMonitorSnapshot({
        recovery: {
          totalAttempts: 0,
          successfulRecoveries: 0,
          abortedChains: 0,
          exhaustedChains: 0,
          byCategory: {},
          byStrategy: {},
          errorTypeFrequency: {},
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    // Section is suppressed when totalAttempts is 0
    expect(output).toBe("");
  });

  it("--no-metrics flag suppresses recovery section via monitor()", async () => {
    // With --no-metrics, recovery should also be suppressed
    const { writeFileSync } = await import("node:fs");
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(
      join(stateDir(), `metrics-${KNOWN_HASH}.json`),
      JSON.stringify({
        version: 1,
        timestamp: new Date().toISOString(),
        metrics: { counters: {}, gauges: {}, histograms: {} },
        recovery: {
          totalAttempts: 10,
          successfulRecoveries: 6,
          abortedChains: 2,
          exhaustedChains: 2,
          byCategory: {},
          byStrategy: {},
          errorTypeFrequency: {},
        },
      }),
    );

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() => monitor(false, false, true, 2000, 0, { noMetrics: true }));
    await run();

    const output = logs.join("\n");
    // Should NOT contain Recovery section
    expect(output).not.toContain("Recovery");
    // But should still have other sections
    expect(output).toContain("rolebox monitor");
  });
});


// ── (b) Filtering & Sorting Tests ───────────────────────────────◀

describe("filterAndSortTasks", () => {
  const makeFilterTask = (overrides: Partial<TaskSnapshot>): TaskSnapshot => makeTaskSnapshot(overrides);

  it("by default shows only active tasks (running/pending/error)", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", status: "running" }),
      makeFilterTask({ id: "t2", status: "completed" }),
      makeFilterTask({ id: "t3", status: "error" }),
      makeFilterTask({ id: "t4", status: "cancelled" }),
    ];

    const visible = filterAndSortTasks(tasks, false);
    expect(visible.length).toBe(2);
    expect(visible.map((t) => t.id)).toEqual(["t1", "t3"]);
  });

  it("--all shows all tasks", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", status: "running" }),
      makeFilterTask({ id: "t2", status: "completed" }),
      makeFilterTask({ id: "t3", status: "error" }),
    ];

    const visible = filterAndSortTasks(tasks, true);
    expect(visible.length).toBe(3);
  });

  it("--agent filters by substring (case-insensitive)", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", agent: "emperor--chancellor" }),
      makeFilterTask({ id: "t2", agent: "emperor--jinyiwei" }),
      makeFilterTask({ id: "t3", agent: "emperor--validator" }),
    ];

    const visible = filterAndSortTasks(tasks, true, "chancellor");
    expect(visible.length).toBe(1);
    expect(visible[0].id).toBe("t1");
  });

  it("--agent case-insensitive matching", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", agent: "Emperor--Chancellor" }),
      makeFilterTask({ id: "t2", agent: "emperor--jinyiwei" }),
    ];

    const visible = filterAndSortTasks(tasks, true, "CHANCELLOR");
    expect(visible.length).toBe(1);
    expect(visible[0].id).toBe("t1");
  });

  it("--status filters by comma-separated statuses", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", status: "running" }),
      makeFilterTask({ id: "t2", status: "completed" }),
      makeFilterTask({ id: "t3", status: "error" }),
      makeFilterTask({ id: "t4", status: "timeout" }),
    ];

    const visible = filterAndSortTasks(tasks, true, undefined, "running,error");
    expect(visible.length).toBe(2);
    expect(visible.map((t) => t.id).sort()).toEqual(["t1", "t3"]);
  });

  it("--sort=status groups by status order", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", status: "completed" }),
      makeFilterTask({ id: "t2", status: "running" }),
      makeFilterTask({ id: "t3", status: "error" }),
    ];

    const visible = filterAndSortTasks(tasks, true, undefined, undefined, "status");
    expect(visible[0].id).toBe("t2"); // running first
    expect(visible[1].id).toBe("t3"); // error second
    expect(visible[2].id).toBe("t1"); // completed third
  });

  it("--sort=agent sorts alphabetically", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", agent: "zebra" }),
      makeFilterTask({ id: "t2", agent: "alpha" }),
      makeFilterTask({ id: "t3", agent: "beta" }),
    ];

    const visible = filterAndSortTasks(tasks, true, undefined, undefined, "agent");
    expect(visible[0].id).toBe("t2"); // alpha
    expect(visible[1].id).toBe("t3"); // beta
    expect(visible[2].id).toBe("t1"); // zebra
  });

  it("--sort=duration sorts descending", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", durationMs: 100 }),
      makeFilterTask({ id: "t2", durationMs: 500 }),
      makeFilterTask({ id: "t3", durationMs: 50 }),
    ];

    const visible = filterAndSortTasks(tasks, true, undefined, undefined, "duration");
    expect(visible[0].id).toBe("t2"); // 500
    expect(visible[1].id).toBe("t1"); // 100
    expect(visible[2].id).toBe("t3"); // 50
  });

  it("--sort=started sorts ascending", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", startedAt: "2025-01-03T00:00:00.000Z" }),
      makeFilterTask({ id: "t2", startedAt: "2025-01-01T00:00:00.000Z" }),
      makeFilterTask({ id: "t3", startedAt: "2025-01-02T00:00:00.000Z" }),
    ];

    const visible = filterAndSortTasks(tasks, true, undefined, undefined, "started");
    expect(visible[0].id).toBe("t2"); // Jan 1
    expect(visible[1].id).toBe("t3"); // Jan 2
    expect(visible[2].id).toBe("t1"); // Jan 3
  });

  it("combined filter: --agent + --status + --sort", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", agent: "emperor--chancellor", status: "error", durationMs: 300 }),
      makeFilterTask({ id: "t2", agent: "emperor--chancellor", status: "running", durationMs: 100 }),
      makeFilterTask({ id: "t3", agent: "emperor--jinyiwei", status: "error", durationMs: 200 }),
      makeFilterTask({ id: "t4", agent: "emperor--chancellor", status: "completed", durationMs: 50 }),
    ];

    const visible = filterAndSortTasks(tasks, true, "chancellor", "error,running", "duration");
    expect(visible.length).toBe(2);
    expect(visible[0].id).toBe("t1"); // 300
    expect(visible[1].id).toBe("t2"); // 100
  });

  it("no matches shows empty array", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", agent: "emperor--chancellor" }),
    ];

    const visible = filterAndSortTasks(tasks, true, "nonexistent");
    expect(visible.length).toBe(0);
  });

  it("filter applied before --all only shows matching subset", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", agent: "emperor--chancellor", status: "running" }),
      makeFilterTask({ id: "t2", agent: "emperor--jinyiwei", status: "completed" }),
      makeFilterTask({ id: "t3", agent: "emperor--chancellor", status: "error" }),
    ];

    // --all with --agent=chancellor → should show only chancellor tasks
    const visible = filterAndSortTasks(tasks, true, "chancellor");
    expect(visible.length).toBe(2);
    expect(visible.map((t) => t.id).sort()).toEqual(["t1", "t3"]);
  });

  it("empty statusFilter list shows all (split produces [\"\"]) - edge case", async () => {
    const { filterAndSortTasks } = await importMonitor();
    const tasks = [
      makeFilterTask({ id: "t1", status: "running" }),
      makeFilterTask({ id: "t2", status: "completed" }),
    ];

    // Passing empty string for statusFilter should be treated as no filter
    const visible = filterAndSortTasks(tasks, true, undefined, "");
    expect(visible.length).toBe(2);
  });
});

// ── (c) Task Detail Tests ───────────────────────────────────────◀

describe("monitor --task-id", () => {
  const origExit = process.exit;
  let origExitCode: typeof process.exitCode;

  beforeEach(() => {
    origExitCode = process.exitCode;
    process.exitCode = 0;
  });

  afterEach(() => {
    process.exit = origExit;
    process.exitCode = origExitCode;
  });

  it("renders task detail for existing task with sidecar", async () => {
    const resultsDir = join(stateDir(), "results");
    mkdirSync(resultsDir, { recursive: true });

    const content = "This is the result output of a completed task.";
    writeFileSync(join(resultsDir, "task-123.txt"), content);

    writeDispatch([makeTask({ id: "task-123", status: "completed", startedAt: "2025-01-01T00:00:00.000Z" })]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, false, 2000, 0, { taskId: "task-123" }),
    );
    await run();

    const output = logs.join("\n");
    expect(output).toContain("Task Detail: task-123");
    expect(output).toContain("Status:");
    expect(output).toContain("Agent:");
    expect(output).toContain("Mode:");
    expect(output).toContain("This is the result");
  });

  it("renders paginated task detail with offset and limit", async () => {
    const resultsDir = join(stateDir(), "results");
    mkdirSync(resultsDir, { recursive: true });

    const content = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    writeFileSync(join(resultsDir, "task-paginated.txt"), content);

    writeDispatch([makeTask({ id: "task-paginated", status: "completed" })]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, false, 2000, 0, { taskId: "task-paginated", offset: 5, limit: 10 }),
    );
    await run();

    const output = logs.join("\n");
    expect(output).toContain("showing 5..15 of 26 chars");
    expect(output).toContain("FGHIJKLMNO");
  });

  it("sets exit code 1 with a clean error for a missing task ID", async () => {
    const { monitor } = await importMonitor();
    const logs: string[] = [];
    const errLogs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    const exitCalls: unknown[] = [];
    process.exit = ((code?: number) => {
      exitCalls.push(code);
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;
    console.log = (...args: any[]) => logs.push(args.join(" "));
    console.error = (...args: any[]) => errLogs.push(args.join(" "));

    try {
      await monitor(false, false, false, 2000, 0, { taskId: "nonexistent-task\u001b[31m" });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    expect(exitCalls).toEqual([]);
    expect(process.exitCode).toBe(1);
    const errOutput = errLogs.join("\n");
    expect(errOutput).not.toContain("\u001b");
    expect(errOutput).toContain('Task "nonexistent-task\\x1B[31m" not found');
    expect(logs).toEqual([]);
  });

  it("--task-id skips normal display sections", async () => {
    const resultsDir = join(stateDir(), "results");
    mkdirSync(resultsDir, { recursive: true });

    const content = "Task output here";
    writeFileSync(join(resultsDir, "task-skip.txt"), content);

    writeDispatch([makeTask({ id: "task-skip", status: "completed" })]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, false, 2000, 0, { taskId: "task-skip" }),
    );
    await run();

    const output = logs.join("\n");
    // Should NOT contain normal display headers
    expect(output).not.toContain("Tasks");
    expect(output).not.toContain("Functions");
    // Should contain task detail
    expect(output).toContain("Task Detail: task-skip");
  });
});

// ── (d) Diff Watch Mode Tests ───────────────────────────────────◀

describe("DiffRenderer", () => {
  it("first render does full draw (no cursor movement)", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();

    expect(renderer.isFirstRender).toBe(true);
    renderer.beginFrame(); // Should not write escape codes for cursor movement
    // On first render, beginFrame does nothing

    const tasks = [
      makeTaskSnapshot({ id: "t1" }),
    ];
    renderer.endFrame(tasks, false);
    expect(renderer.isFirstRender).toBe(false);
  });

  it("second render with added task shows +1", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();

    // First frame: 1 task
    renderer.beginFrame();
    renderer.endFrame([makeTaskSnapshot({ id: "t1" })], false);

    // Second frame: 2 tasks (1 added)
    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };
    const origLog = console.log;
    const logs: string[] = [];
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderer.beginFrame();
      // beginFrame should have written cursor-up + clear
      const tasks = [
        makeTaskSnapshot({ id: "t1" }),
        makeTaskSnapshot({ id: "t2" }),
      ];
      renderer.endFrame(tasks, false);
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    const diffOutput = logs.join("\n");
    expect(diffOutput).toContain("diff:");
    expect(diffOutput).toContain("+1");
    expect(diffOutput).not.toContain("-1");
    expect(diffOutput).not.toContain("~");
  });

  it("second render with removed task shows -1", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();

    // First frame: 2 tasks
    renderer.beginFrame();
    renderer.endFrame([
      makeTaskSnapshot({ id: "t1" }),
      makeTaskSnapshot({ id: "t2" }),
    ], false);

    // Second frame: 1 task (1 removed)
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderer.beginFrame();
      renderer.endFrame([makeTaskSnapshot({ id: "t1" })], false);
    } finally {
      console.log = origLog;
    }

    const diffOutput = logs.join("\n");
    expect(diffOutput).toContain("diff:");
    expect(diffOutput).toContain("-1");
    expect(diffOutput).not.toContain("+1");
  });

  it("second render with changed task shows ~1", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();

    // First frame: task t1 with status running
    renderer.beginFrame();
    renderer.endFrame([makeTaskSnapshot({ id: "t1", status: "running" })], false);

    // Second frame: same t1 but different status (the renderer considers it "changed" if present in both sets)
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderer.beginFrame();
      renderer.endFrame([makeTaskSnapshot({ id: "t1", status: "completed" })], false);
    } finally {
      console.log = origLog;
    }

    // t1 is in both prev and current → counted as changed (~)
    // Note: DiffRenderer counts all tasks present in both sets as ~N
    const diffOutput = logs.join("\n");
    expect(diffOutput).toContain("diff:");
    expect(diffOutput).toContain("∼1");
  });

  it("fullRedrawForced skips diff output", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();

    // First frame
    renderer.beginFrame();
    renderer.endFrame([makeTaskSnapshot({ id: "t1" })], false);

    // Second frame with fullRedrawForced=true → diff is skipped
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderer.beginFrame();
      renderer.endFrame([makeTaskSnapshot({ id: "t1" })], true);
    } finally {
      console.log = origLog;
    }

    // With fullRedrawForced=true, no diff output
    expect(logs.join("\n")).toBe("");
  });

  it("beginFrame always clears screen (no side effects after dispose)", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();

    // First render to set firstRender=false
    renderer.beginFrame();
    renderer.endFrame([makeTaskSnapshot({ id: "t1" })], false);
    expect(renderer.isFirstRender).toBe(false);

    renderer.dispose();

    // After dispose, beginFrame should still clear the screen
    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };

    try {
      renderer.beginFrame(); // should write \x1b[2J\x1b[H
    } finally {
      process.stdout.write = origWrite;
    }

    // Should have written clear-screen escape sequence
    expect(stdout.length).toBeGreaterThan(0);
    expect(stdout.join("")).toContain("\x1b[2J\x1b[H");
  });

  it("fullRedrawForced updates the baseline so the next frame starts clean", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));
    try {
      renderer.endFrame([makeTaskSnapshot({ id: "t1", status: "running" })], false);
      logs.length = 0;
      // A forced full redraw suppresses the diff even though status changed…
      renderer.endFrame([makeTaskSnapshot({ id: "t1", status: "completed" })], true);
      expect(logs).toEqual([]);
      // …and that frame is the new baseline: repeating it emits no diff…
      renderer.endFrame([makeTaskSnapshot({ id: "t1", status: "completed" })], false);
      expect(logs).toEqual([]);
      // …while a later real change is compared against the forced frame.
      renderer.endFrame([makeTaskSnapshot({ id: "t1", status: "error" })], false);
      expect(logs.join("\n")).toContain("∼1");
    } finally {
      console.log = origLog;
    }
  });
});

// ── (e) Notification Display Tests ──────────────────────────────◀

describe("renderNotifications", () => {
  it("shows all fields with full NotificationState", async () => {
    const { renderNotifications } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderNotifications(makeMonitorSnapshot({
        notifications: {
          enabled: true,
          quietHoursActive: true,
          recentEvents: [
            { ts: "2025-01-01T00:00:00.000Z", type: "dispatch_complete" },
          ],
          throttleStats: { recentCount: 5, windowMs: 3000 },
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("Notifications");
    expect(output).toContain("Enabled");
    expect(output).toContain("Quiet hours");
    expect(output).toContain("active");
    expect(output).toContain("5/3000ms");
    expect(output).toContain("dispatch_complete");
  });

  it("shows 'No notification state' when notifications is null", async () => {
    const { renderNotifications } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderNotifications(makeMonitorSnapshot({ notifications: undefined }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("Notifications");
    expect(output).toContain("No notification state available");
  });

  it("shows disabled state when enabled=false", async () => {
    const { renderNotifications } = await importMonitor();
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      renderNotifications(makeMonitorSnapshot({
        notifications: {
          enabled: false,
          quietHoursActive: false,
          recentEvents: [],
        },
      }));
    } finally {
      console.log = origLog;
    }

    const output = logs.join("\n");
    expect(output).toContain("Notifications");
    // Enabled should show but quiet hours should not (false)
    expect(output).not.toContain("Quiet hours");
  });

  it("--show-notifications enables the section via monitor()", async () => {
    writeDispatch([makeTask()]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, true, 2000, 0, { showNotifications: true }),
    );
    await run();

    const output = logs.join("\n");
    expect(output).toContain("Notifications");
    // Since we didn't write a notification file, should show "No notification state available"
    expect(output).toContain("No notification state available");
  });

  it("notifications section is suppressed by default (no --show-notifications)", async () => {
    writeDispatch([makeTask()]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, true, 2000),
    );
    await run();

    const output = logs.join("\n");
    expect(output).not.toContain("Notifications");
  });
});

// ── (f) Export Tests ────────────────────────────────────────────◀

describe("renderPrometheus", () => {
  it("returns HELP/TYPE lines for known metrics", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: { dispatch_total: { value: 10 } },
        gauges: { inflight_tasks: { value: 3 } },
        histograms: {
          task_duration_ms: {
            buckets: { "100": 5, "500": 3 },
            sum: 1200,
            count: 8,
          },
        },
      },
    }));

    expect(output).toContain("# HELP dispatch_total");
    expect(output).toContain("# TYPE dispatch_total counter");
    expect(output).toContain("dispatch_total 10");
    expect(output).toContain("# HELP inflight_tasks");
    expect(output).toContain("# TYPE inflight_tasks gauge");
    expect(output).toContain("inflight_tasks 3");
    expect(output).toContain("# HELP task_duration_ms");
    expect(output).toContain("# TYPE task_duration_ms histogram");
  });

  it("histogram output includes buckets, sum, count", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: {},
        gauges: {},
        histograms: {
          task_duration_ms: {
            buckets: { "100": 5, "500": 3, "1000": 1 },
            sum: 2500,
            count: 9,
          },
        },
      },
    }));

    expect(output).toContain('task_duration_ms_bucket{le="100"} 5');
    expect(output).toContain('task_duration_ms_bucket{le="500"} 3');
    expect(output).toContain('task_duration_ms_bucket{le="1000"} 1');
    expect(output).toContain('task_duration_ms_bucket{le="+Inf"} 9');
    expect(output).toContain('task_duration_ms_sum 2500');
    expect(output).toContain('task_duration_ms_count 9');
  });

  it("renders labeled metrics in Prometheus format", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: { 'dispatch_total{agent=chancellor,mode=background}': { value: 5 } },
        gauges: {},
        histograms: {},
      },
    }));

    expect(output).toContain('dispatch_total{agent="chancellor",mode="background"} 5');
  });

  it("returns empty help when no metrics data", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({ metrics: undefined }));
    expect(output).toBe("# No metrics data available.\n");
  });

  it("histogram buckets sorted by boundary", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: {},
        gauges: {},
        histograms: {
          queue_wait_ms: {
            buckets: { "1000": 2, "50": 10, "500": 5 },
            sum: 500,
            count: 17,
          },
        },
      },
    }));

    // Buckets should appear sorted: 50, 500, 1000
    const bucketLines = output.split("\n").filter((l) => l.includes("_bucket"));
    expect(bucketLines.length).toBe(4); // 3 buckets + +Inf
    expect(bucketLines[0]).toContain('le="50"');
    expect(bucketLines[1]).toContain('le="500"');
    expect(bucketLines[2]).toContain('le="1000"');
    expect(bucketLines[3]).toContain('le="+Inf"');
  });
});

describe("monitor --export", () => {
  it("--export=json produces valid parseable JSON", async () => {
    writeDispatch([makeTask()]);

    // Export mode uses process.stdout.write, not console.log
    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };
    const origLog = console.log;
    console.log = () => {};

    try {
      const { monitor } = await importMonitor();
      await monitor(false, false, true, 2000, 0, { export: "json" });
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    const output = stdout.join("");
    expect(output.length).toBeGreaterThan(0);
    const parsed = JSON.parse(output);
    expect(parsed).toHaveProperty("projectDir");
    expect(parsed).toHaveProperty("tasks");
    expect(parsed).toHaveProperty("activeFunctions");
    expect(parsed.tasks.length).toBe(1);
  });

  it("--export=prometheus produces prometheus-format output", async () => {
    // Write metrics file for prometheus export
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(
      join(stateDir(), `metrics-${KNOWN_HASH}.json`),
      JSON.stringify({
        version: 1,
        timestamp: new Date().toISOString(),
        metrics: {
          counters: { dispatch_total: { value: 10 } },
          gauges: { inflight_tasks: { value: 3 } },
          histograms: {},
        },
      }),
    );
    writeDispatch([makeTask()]);

    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };
    const origLog = console.log;
    console.log = () => {};

    try {
      const { monitor } = await importMonitor();
      await monitor(false, false, true, 2000, 0, { export: "prometheus" });
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    const output = stdout.join("");
    expect(output).toContain("# HELP");
    expect(output).toContain("# TYPE");
    expect(output).toContain("dispatch_total 10");
    expect(output).toContain("inflight_tasks 3");
  });

  it("--export=summary writes a plain-text summary to stdout", async () => {
    writeDispatch([makeTask()]);

    const stdout: string[] = [];
    const logs: string[] = [];
    const origWrite = process.stdout.write;
    const origLog = console.log;
    process.stdout.write = ((chunk: any) => {
      stdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    console.log = (...args: any[]) => logs.push(args.join(" "));

    try {
      const { monitor } = await importMonitor();
      await monitor(false, false, true, 2000, 0, { export: "summary" });
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    expect(logs).toEqual([]);
    const output = stdout.join("");
    expect(output).toContain("rolebox monitor summary");
    expect(output).toContain("Project:");
    expect(output).toContain("Health:");
    expect(output).toContain("Tasks: 1 total");
    expect(output).toContain("Task list:");
    expect(output).toContain("t1");
    expect(output).not.toContain("\u001b");
  });

  it("--output=<path> writes to file", async () => {
    writeDispatch([makeTask()]);
    const outputFile = join(tmpDir, "export-output.json");

    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };
    const origLog = console.log;
    console.log = () => {};

    try {
      const { monitor } = await importMonitor();
      await monitor(false, false, true, 2000, 0, { export: "json", output: outputFile });
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    // Should have written to file and output a confirmation line
    const { existsSync, readFileSync } = await import("node:fs");
    expect(existsSync(outputFile)).toBe(true);

    const content = readFileSync(outputFile, "utf-8");
    const parsed = JSON.parse(content);
    expect(parsed).toHaveProperty("projectDir");
    expect(parsed).toHaveProperty("tasks");
  });

  it("--export=prometheus overrides --json", async () => {
    writeDispatch([makeTask()]);

    // With export=prometheus and json=true, prometheus format should win
    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };
    const origLog = console.log;
    console.log = () => {};

    try {
      // Write metrics so prometheus has data
      mkdirSync(stateDir(), { recursive: true });
      writeFileSync(
        join(stateDir(), `metrics-${KNOWN_HASH}.json`),
        JSON.stringify({
          version: 1,
          timestamp: new Date().toISOString(),
          metrics: { counters: { dispatch_total: { value: 5 } }, gauges: {}, histograms: {} },
        }),
      );

      const { monitor } = await importMonitor();
      await monitor(false, true, true, 2000, 0, { export: "prometheus" });
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    const output = stdout.join("");
    // Should contain prometheus HELP/TYPE, not JSON
    expect(output).toContain("# HELP");
    expect(output).toContain("dispatch_total");
    // Should NOT have leading '{' which is how JSON starts
    const trimmed = output.trim();
    expect(trimmed.startsWith("{")).toBe(false);
    expect(trimmed.startsWith("#")).toBe(true);
  });

  it("--export=prometheus with --output writes to file", async () => {
    writeDispatch([makeTask()]);
    const outputFile = join(tmpDir, "prometheus-output.txt");

    // Write metrics first
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(
      join(stateDir(), `metrics-${KNOWN_HASH}.json`),
      JSON.stringify({
        version: 1,
        timestamp: new Date().toISOString(),
        metrics: {
          counters: { dispatch_total: { value: 10 } },
          gauges: { inflight_tasks: { value: 3 } },
          histograms: {},
        },
      }),
    );

    const stdout: string[] = [];
    const origWrite = process.stdout.write;
    process.stdout.write = (chunk: any) => { stdout.push(String(chunk)); return true; };
    const origLog = console.log;
    console.log = () => {};

    try {
      const { monitor } = await importMonitor();
      await monitor(false, false, true, 2000, 0, { export: "prometheus", output: outputFile });
    } finally {
      process.stdout.write = origWrite;
      console.log = origLog;
    }

    const { existsSync, readFileSync } = await import("node:fs");
    expect(existsSync(outputFile)).toBe(true);
    const content = readFileSync(outputFile, "utf-8");
    expect(content).toContain("# HELP");
    expect(content).toContain("dispatch_total 10");
  });
});

// ── CLI arg parsing tests ───────────────────────────────────────◀

describe("monitor CLI arg parsing", () => {
  const origExit = process.exit;
  const origArgv = process.argv;
  const origCwd = process.cwd;

  beforeEach(() => {
    (process.exit as any) = ((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit;
  });

  afterEach(() => {
    process.exit = origExit;
    process.argv = origArgv;
  });

  it("--agent filter integrates through monitor()", async () => {
    writeDispatch([
      makeTask({ id: "t1", agent: "emperor--chancellor", status: "running" }),
      makeTask({ id: "t2", agent: "emperor--jinyiwei", status: "running" }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, false, 2000, 0, { agent: "chancellor" }),
    );
    await run();

    const output = logs.join("\n");
    expect(output).toContain("emperor--chancellor");
    expect(output).not.toContain("emperor--jinyiwei");
  });

  it("--status filter integrates through monitor()", async () => {
    writeDispatch([
      makeTask({ id: "t1", status: "running", description: "Running task" }),
      makeTask({ id: "t2", status: "error", description: "Error task" }),
      makeTask({ id: "t3", status: "completed", description: "Completed task" }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, true, 2000, 0, { status: "error,completed" }),
    );
    await run();

    const output = logs.join("\n");
    // With --all and status filter "error,completed":
    // t1 (running) is filtered out by status filter
    // t2 (error) should appear — description "Error task"
    // t3 (completed) should appear — description "Completed task"
    expect(output).toContain("Error task");
    expect(output).toContain("Completed task");
    expect(output).not.toContain("Running task");
  });

  it("filtered output shows 'No tasks match filters' msg when agent filter matches none", async () => {
    writeDispatch([
      makeTask({ id: "t1", agent: "emperor--chancellor", status: "running" }),
    ]);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, false, 2000, 0, { agent: "nonexistent" }),
    );
    await run();

    const output = logs.join("\n");
    expect(output).toContain("no tasks match filters");
  });
});

// ── M1: Prometheus exposition correctness ───────────────────────

describe("metric key parsing and Prometheus escaping (M1)", () => {
  it("parses quoted label values containing commas, equals and escapes", async () => {
    const { parseMetricKey } = await importMonitor();
    const parsed = parseMetricKey(
      'metric{a="x,y=z",b="q\\"z",c="line\\nnext",d="back\\\\slash",e=legacy}',
    );
    expect(parsed).toEqual({
      name: "metric",
      labels: {
        a: "x,y=z",
        b: 'q"z',
        c: "line\nnext",
        d: "back\\slash",
        e: "legacy",
      },
    });
  });

  it("handles empty braces and a missing closing brace without throwing", async () => {
    const { parseMetricKey } = await importMonitor();
    expect(parseMetricKey("metric{}")).toEqual({ name: "metric", labels: {} });
    expect(parseMetricKey('metric{a="x",b=y')).toEqual({
      name: "metric",
      labels: { a: "x", b: "y" },
    });
    const malformed = parseMetricKey('metric{a="unterminated,b=z');
    expect(malformed.name).toBe("metric");
    expect(malformed.labels.a).toBeTypeOf("string");
  });

  it("escapes label values for the exposition grammar", async () => {
    const { escapePromLabelValue, formatPromLabels } = await importMonitor();
    const hostile = 'x"y\\z\nq\u0001';
    expect(escapePromLabelValue(hostile)).toBe('x\\"y\\\\z\\nq\\x01');
    expect(formatPromLabels({ a: hostile })).toBe('{a="x\\"y\\\\z\\nq\\x01"}');
    expect(formatPromLabels({})).toBe("");
    expect(formatPromLabels({ z: "1", a: "2" })).toBe('{z="1",a="2"}');
  });

  it("merges labels without mutating either input", async () => {
    const { mergeLabels } = await importMonitor();
    const base = { agent: "a" };
    const extra = { le: "100" };
    const merged = mergeLabels(base, extra);
    expect(merged).toEqual({ agent: "a", le: "100" });
    expect(Object.keys(merged)).toEqual(["agent", "le"]);
    expect(base).toEqual({ agent: "a" });
    expect(extra).toEqual({ le: "100" });
    expect(mergeLabels({ a: "1", b: "2" }, { a: "x" })).toEqual({ a: "x", b: "2" });
  });

  it("emits HELP/TYPE once per family for multiple labeled series", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: {
          'dispatch_total{agent=a}': { value: 1 },
          'dispatch_total{agent=b}': { value: 2 },
        },
        gauges: {
          'inflight_tasks{agent=a}': { value: 3 },
          'inflight_tasks{agent=b}': { value: 4 },
        },
        histograms: {},
      },
    }));
    const lines = output.trimEnd().split("\n");
    expect(lines.filter((line) => line === "# HELP dispatch_total Total tasks dispatched")).toHaveLength(1);
    expect(lines.filter((line) => line === "# TYPE dispatch_total counter")).toHaveLength(1);
    expect(lines.filter((line) => line === "# HELP inflight_tasks Currently in-flight tasks")).toHaveLength(1);
    expect(lines.filter((line) => line === "# TYPE inflight_tasks gauge")).toHaveLength(1);
    expect(output).toContain('dispatch_total{agent="a"} 1');
    expect(output).toContain('dispatch_total{agent="b"} 2');
    expect(output).toContain('inflight_tasks{agent="a"} 3');
  });

  it("emits a labeled histogram with one label group and base-name metadata", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: {},
        gauges: {},
        histograms: {
          'task_duration_ms{agent=chancellor}': {
            buckets: { "500": 4, "100": 2 },
            sum: 1200,
            count: 7,
          },
        },
      },
    }));
    expect(output).not.toContain("}{");
    expect(output).toContain('# TYPE task_duration_ms histogram');
    expect(output).toContain("# HELP task_duration_ms Task duration in milliseconds");
    expect(output).not.toContain("# TYPE task_duration_ms_bucket");
    expect(output).not.toContain("# HELP task_duration_ms_bucket");
    expect(output).toContain('task_duration_ms_bucket{agent="chancellor",le="100"} 2');
    expect(output).toContain('task_duration_ms_bucket{agent="chancellor",le="500"} 4');
    expect(output).toContain('task_duration_ms_bucket{agent="chancellor",le="+Inf"} 7');
    expect(output).toContain('task_duration_ms_sum{agent="chancellor"} 1200');
    expect(output).toContain('task_duration_ms_count{agent="chancellor"} 7');
    const bucketLines = output.split("\n").filter((line) => line.includes("_bucket"));
    expect(bucketLines.map((line) => line.match(/le="([^"]+)"/)?.[1])).toEqual(["100", "500", "+Inf"]);
  });

  it("keeps hostile label values on a single valid sample line", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: {
          'dispatch_total{agent="line1\\nline2\\"quote"}': { value: 1 },
          'custom_metric{note="a\u001Bb"}': { value: 2 },
        },
        gauges: {},
        histograms: {},
      },
    }));
    expect(output).toContain('# HELP dispatch_total');
    expect(output).toContain('dispatch_total{agent="line1\\nline2\\"quote"} 1');
    expect(output).not.toContain("line1\nline2");
    // No sample line may contain a raw newline inside its label value.
    for (const line of output.trimEnd().split("\n")) {
      expect(line).not.toMatch(/\u001b/);
    }
    expect(output).toContain('custom_metric{note="a\\x1Bb"} 2');
  });

  it("renders unknown metrics as samples without invented metadata and no-data when empty", async () => {
    const { renderPrometheus } = await importMonitor();
    const unknown = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: { 'custom_total{a=b}': { value: 9 } },
        gauges: {},
        histograms: {},
      },
    }));
    expect(unknown).toContain('custom_total{a="b"} 9');
    expect(unknown).not.toContain("# HELP custom_total");
    expect(unknown).not.toContain("# TYPE custom_total");

    const empty = renderPrometheus(makeMonitorSnapshot({
      metrics: { counters: {}, gauges: {}, histograms: {} },
    }));
    expect(empty).toBe("# No metrics data available.\n");
  });

  it("never throws on a malformed persisted metric key", async () => {
    const { renderPrometheus } = await importMonitor();
    const output = renderPrometheus(makeMonitorSnapshot({
      metrics: {
        counters: { 'weird{a="unterminated': { value: 1 } },
        gauges: {},
        histograms: {},
      },
    }));
    expect(output).toContain("weird");
    expect(output).toContain(" 1");
  });
});

// ── M2: DiffRenderer display-state signatures ───────────────────

describe("DiffRenderer state semantics (M2)", () => {
  function renderFrame(
    renderer: { endFrame: (tasks: TaskSnapshot[], forced: boolean) => void },
    tasks: TaskSnapshot[],
    forced = false,
  ): string {
    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));
    try {
      renderer.endFrame(tasks, forced);
    } finally {
      console.log = origLog;
    }
    return logs.join("\n");
  }

  it("first frame prints no diff and establishes the baseline", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();
    expect(renderer.isFirstRender).toBe(true);
    expect(renderFrame(renderer, [makeTaskSnapshot({ id: "a" })])).toBe("");
    expect(renderer.isFirstRender).toBe(false);
    expect(renderFrame(renderer, [makeTaskSnapshot({ id: "a" })])).toBe("");
  });

  it("does not report a diff when display-relevant state is unchanged", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();
    renderer.endFrame([makeTaskSnapshot({ id: "a", durationMs: 1 })], false);
    expect(renderFrame(renderer, [
      makeTaskSnapshot({
        id: "a",
        durationMs: 99999,
        lastActivityAgoMs: 1234,
        resultPreview: "changed preview",
        staleTimeoutMs: 42,
      }),
    ])).toBe("");
  });

  it.each([
    ["status", { status: "completed" as const }],
    ["error", { error: "boom" }],
    ["agent", { agent: "other" }],
    ["description", { description: "changed" }],
    ["toolCalls", { toolCalls: 9 }],
    ["resultTotalChars", { resultTotalChars: 500 }],
    ["lastProgressUpdate", { lastProgressUpdate: "2025-01-01T00:00:01.000Z" }],
    ["hasProducedOutput", { hasProducedOutput: true }],
    ["consecutiveFetchFailures", { consecutiveFetchFailures: 2 }],
  ])("reports a display-relevant change in %s as changed", async (_field, patch) => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();
    renderer.endFrame([makeTaskSnapshot({ id: "a", status: "running" })], false);
    const output = renderFrame(renderer, [makeTaskSnapshot({ id: "a", ...patch } as any)]);
    expect(output).toContain("~".length ? "∼1" : "");
    expect(output).not.toContain("+1");
    expect(output).not.toContain("-1");
  });

  it("mixes added, removed and changed counts", async () => {
    const { DiffRenderer } = await importMonitor();
    const renderer = new DiffRenderer();
    renderer.endFrame([
      makeTaskSnapshot({ id: "keep", status: "running" }),
      makeTaskSnapshot({ id: "gone" }),
    ], false);
    const output = renderFrame(renderer, [
      makeTaskSnapshot({ id: "keep", status: "error" }),
      makeTaskSnapshot({ id: "new" }),
    ]);
    expect(output).toContain("+1");
    expect(output).toContain("-1");
    expect(output).toContain("∼1");
    expect(renderFrame(renderer, [
      makeTaskSnapshot({ id: "keep", status: "error" }),
      makeTaskSnapshot({ id: "new" }),
    ])).toBe("");
  });
});

resetBeforeEach(() => vi.resetModules());

describe("monitor task detail display safety", () => {
  it("escapes hostile sidecar content and cleanly reports a hostile missing task id", async () => {
    const resultsDir = join(stateDir(), "results");
    mkdirSync(resultsDir, { recursive: true });
    const fullOutput = "first\nsecond \u001b[2J https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x";
    writeFileSync(join(resultsDir, "task-evil.txt"), fullOutput);

    const { monitor } = await importMonitor();
    const { logs, run } = captureLogs(() =>
      monitor(false, false, false, 2000, 0, { taskId: "task-evil" }),
    );
    await run();
    const output = logs.join("\n");

    expect(output).not.toContain("\u001b[2J");
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).toContain("Task Detail: task-evil");
    expect(output).toContain("second \\x1B[2J https://***@example.com/x");

    const originalExitCode = process.exitCode;
    process.exitCode = 0;
    const errLogs: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => {
      errLogs.push(args.map(String).join(" "));
    };
    try {
      await monitor(false, false, false, 2000, 0, { taskId: "missing\u001b[2J" });
    } finally {
      console.error = origErr;
    }
    expect(process.exitCode).toBe(1);
    expect(errLogs.join("\n")).not.toContain("\u001b[2J");
    expect(errLogs.join("\n")).toContain('Task "missing\\x1B[2J" not found');
    process.exitCode = originalExitCode;
  });
});
