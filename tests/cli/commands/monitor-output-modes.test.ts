/**
 * Regression contracts for monitor output modes: summary export, task filters,
 * task-detail output modes, pure NDJSON watch and non-TTY/signal behavior.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { monitor, type MonitorOptions } from "../../../src/cli/commands/monitor.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";
import { spawnProcess } from "../../../scripts/node-process.ts";

const CLI_ENTRY = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));

let root: string;
let originalCwd: string;
let savedIsTTYDescriptor: PropertyDescriptor | undefined;
let savedCI: string | undefined;
let savedTERM: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rolebox-monitor-output-"));
  originalCwd = process.cwd();
  process.chdir(root);
  savedIsTTYDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  savedCI = process.env.CI;
  savedTERM = process.env.TERM;
});

afterEach(() => {
  process.chdir(originalCwd);
  if (savedIsTTYDescriptor === undefined) {
    delete (process.stdout as { isTTY?: boolean }).isTTY;
  } else {
    Object.defineProperty(process.stdout, "isTTY", savedIsTTYDescriptor);
  }
  if (savedCI === undefined) delete process.env.CI;
  else process.env.CI = savedCI;
  if (savedTERM === undefined) delete process.env.TERM;
  else process.env.TERM = savedTERM;
  rmSync(root, { recursive: true, force: true });
});

// ── Fixtures ───────────────────────────────────────────────────────

function taskRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "t-default",
    sessionId: "ses-default",
    status: "running",
    agent: "alpha-agent",
    description: "Default task",
    prompt: "prompt",
    startedAt: "2025-01-01T00:00:00.000Z",
    completedAt: "2025-01-01T00:00:02.000Z",
    depth: 0,
    mode: "background",
    progress: { lastUpdate: "2025-01-01T00:00:02.000Z", toolCalls: 1 },
    ...overrides,
  };
}

function writeState(
  tasks: Record<string, unknown>[],
  metrics?: {
    counters?: Record<string, { value: number }>;
    gauges?: Record<string, { value: number }>;
    histograms?: Record<string, { buckets: Record<string, number>; sum: number; count: number }>;
  },
): void {
  const stateDir = join(root, ".rolebox", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "dispatch-fixture.json"),
    JSON.stringify({ version: 5, tasks }),
    "utf-8",
  );
  if (metrics !== undefined) {
    writeFileSync(
      join(stateDir, "metrics-fixture.json"),
      JSON.stringify({
        version: 1,
        timestamp: "2025-01-01T00:00:00.000Z",
        metrics: {
          counters: metrics.counters ?? {},
          gauges: metrics.gauges ?? {},
          histograms: metrics.histograms ?? {},
        },
      }),
      "utf-8",
    );
  }
}

function writeResult(taskId: string, text: string): void {
  const resultsDir = join(root, ".rolebox", "state", "results");
  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(join(resultsDir, `${taskId}.txt`), text, "utf-8");
}

async function captureMonitor(fn: () => Promise<void>): Promise<{
  logs: string[];
  writes: string[];
  stdout: string;
}> {
  const logs: string[] = [];
  const writes: string[] = [];
  const originalLog = console.log;
  const originalWrite = process.stdout.write;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  process.stdout.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
  }
  return { logs, writes, stdout: writes.join("") };
}

function monitorAddedSignalListeners(signal: NodeJS.Signals, existing: ReadonlySet<Function>): void {
  const added = process.listeners(signal).filter((listener) => !existing.has(listener));
  if (added.length === 0) throw new Error(`monitor did not register a ${signal} listener`);
  for (const listener of added) (listener as () => void)();
}

// ── Output-mode extraction helpers ─────────────────────────────────

type OutputMode = "human" | "json" | "ndjson" | "export-json" | "export-summary";

const OUTPUT_MODES: readonly OutputMode[] = [
  "human",
  "json",
  "ndjson",
  "export-json",
  "export-summary",
];

async function runMode(
  mode: OutputMode,
  all: boolean,
  options: MonitorOptions = {},
): Promise<string> {
  if (mode === "human") {
    const capture = await captureMonitor(() => monitor(false, false, all, 2000, 0, options));
    return capture.logs.join("\n");
  }
  if (mode === "json") {
    const capture = await captureMonitor(() => monitor(false, true, all, 2000, 0, options));
    expect(capture.logs).toHaveLength(1);
    return capture.logs[0]!;
  }
  if (mode === "export-json" || mode === "export-summary") {
    const format = mode === "export-json" ? "json" : "summary";
    const capture = await captureMonitor(() =>
      monitor(false, false, all, 2000, 0, { ...options, export: format }),
    );
    expect(capture.logs).toEqual([]);
    expect(capture.writes).toHaveLength(1);
    return capture.stdout;
  }

  // NDJSON watch: abort from the listener registered by monitor after the first
  // frame so the promise resolves without waiting for the interval.
  const logs: string[] = [];
  const writes: string[] = [];
  const originalLog = console.log;
  const originalWrite = process.stdout.write;
  const existing = new Set(process.listeners("SIGINT"));
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
    if (logs.length === 1) monitorAddedSignalListeners("SIGINT", existing);
  };
  process.stdout.write = ((chunk: unknown) => {
    writes.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    await monitor(true, true, all, 500, 0, options);
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
  }
  expect(writes.join("")).toBe("");
  expect(logs).toHaveLength(1);
  return logs[0]!;
}

function extractIds(mode: OutputMode, output: string, knownIds: readonly string[]): string[] {
  if (mode === "json" || mode === "ndjson" || mode === "export-json") {
    const parsed = JSON.parse(output) as { tasks: Array<{ id: string }> };
    return parsed.tasks.map((task) => task.id);
  }
  if (mode === "export-summary") {
    const marker = "Task list:\n";
    const start = output.indexOf(marker);
    if (start < 0) return [];
    return output
      .slice(start + marker.length)
      .split("\n")
      .filter((line) => line.startsWith("  ") && !line.startsWith("    ") && line.trim() !== "")
      .map((line) => line.trim().split(/\s+/)[0]!);
  }
  // Match whole whitespace-delimited tokens on each line: the header prints
  // the temp project path, whose random suffix can contain a task id substring
  // (for example `rolebox-monitor-output-z…` contains `t-z`).
  const firstLineById = new Map<string, number>();
  for (const [lineIndex, line] of output.split("\n").entries()) {
    const tokens = line.split(/\s+/);
    for (const id of knownIds) {
      if (!firstLineById.has(id) && tokens.includes(id)) firstLineById.set(id, lineIndex);
    }
  }
  return [...firstLineById.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([id]) => id);
}

// ── Summary export ─────────────────────────────────────────────────

describe("monitor --export summary", () => {
  it("writes an exact ANSI-free plain-text summary to stdout", async () => {
    writeState([
      taskRecord({
        id: "t-run",
        status: "running",
        agent: "alpha-agent",
        description: "Run alpha",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:02.000Z",
      }),
      taskRecord({
        id: "t-err",
        status: "error",
        agent: "beta-agent",
        description: "Error beta",
        error: "Error: bad things",
        startedAt: "2025-01-01T00:00:10.000Z",
        completedAt: "2025-01-01T00:00:10.300Z",
      }),
    ]);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-02T03:04:05.000Z"));
    try {
      const capture = await captureMonitor(() =>
        monitor(false, false, false, 2000, 0, { export: "summary" }),
      );
      expect(capture.logs).toEqual([]);
      expect(capture.stdout).toBe(
        [
          "rolebox monitor summary",
          `Project: ${realpathSync(root)}`,
          "Timestamp: 2026-01-02T03:04:05.000Z",
          "Health: ERROR",
          "Tasks: 2 total (running 1, pending 0, completed 0, error 1, cancelled 0)",
          "Concurrency: 0/0 active, 0 queued",
          "Functions: 0 active",
          "Loops: 0",
          "Graphs: 0",
          "",
          "Task list:",
          "  t-run  running  alpha-agent  Run alpha  2s",
          "  t-err  error  beta-agent  Error beta  300ms",
          "    error: Error: bad things",
          "",
        ].join("\n"),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays one-shot when watch and json flags are also set", async () => {
    writeState([taskRecord({ id: "t-run", description: "Run alpha" })]);
    const capture = await captureMonitor(() =>
      monitor(true, true, true, 500, 0, { export: "summary" }),
    );
    expect(capture.logs).toEqual([]);
    expect(capture.stdout).toContain("rolebox monitor summary");
    expect(capture.stdout).toContain("Task list:");
    expect(capture.stdout).toContain("t-run");
  });

  it("escapes control characters and redacts URL credentials in plain-text output", async () => {
    writeState([
      taskRecord({
        id: "t-evil",
        status: "error",
        agent: "agent\u001b[2J https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/a",
        description: "desc\u0007",
        error: "boom\u001b[31m",
      }),
    ]);

    const capture = await captureMonitor(() =>
      monitor(false, false, true, 2000, 0, { export: "summary" }),
    );
    const output = capture.stdout;
    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("EXAMPLE_USER");
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).toContain("agent\\x1B[2J https://***@example.com/a");
    expect(output).toContain("desc\\x07");
    expect(output).toContain("boom\\x1B[31m");
  });

  it("applies filters and sort and honors --output in the real CLI", () => {
    writeState([
      taskRecord({ id: "t-run", status: "running", agent: "alpha-agent", description: "Run alpha" }),
      taskRecord({ id: "t-err", status: "error", agent: "beta-agent", description: "Error beta", error: "Error: bad things" }),
      taskRecord({
        id: "t-done",
        status: "completed",
        agent: "alpha-agent",
        description: "Done gamma",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:01:05.000Z",
      }),
      taskRecord({
        id: "t-cancel",
        status: "cancelled",
        agent: "gamma-agent",
        description: "Cancel delta",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:00.010Z",
      }),
    ]);
    const env = isolatedCliEnv(root);
    const args = ["monitor", "--export", "summary", "--all", "--agent", "alpha", "--sort", "duration"];

    const stdoutRun = runRoleboxCli(args, { cwd: root, env });
    expect(stdoutRun.exitCode, stdoutRun.stderr).toBe(0);
    expect(stdoutRun.stderr).toBe("");
    expect(stdoutRun.rawStdout).not.toContain("\u001b");
    expect(stdoutRun.rawStdout).toContain("rolebox monitor summary\n");
    expect(stdoutRun.rawStdout).toContain("Health: ACTIVE\n");
    expect(stdoutRun.rawStdout).toContain(
      "Tasks: 2 total (running 1, pending 0, completed 1, error 0, cancelled 0)\n",
    );
    expect(stdoutRun.rawStdout).toContain(
      [
        "Task list:",
        "  t-done  completed  alpha-agent  Done gamma  1m 5s",
        "  t-run  running  alpha-agent  Run alpha  2s",
        "",
      ].join("\n"),
    );
    expect(stdoutRun.rawStdout).not.toContain("t-err");
    expect(stdoutRun.rawStdout).not.toContain("t-cancel");

    const outputFile = join(root, "summary.txt");
    const fileRun = runRoleboxCli([...args, "--output", outputFile], { cwd: root, env });
    expect(fileRun.exitCode, fileRun.stderr).toBe(0);
    expect(fileRun.stderr).toBe("");
    expect(fileRun.rawStdout).toBe(`Exported to ${outputFile}\n`);

    const content = readFileSync(outputFile, "utf-8");
    expect(content).not.toContain("\u001b");
    expect(content.endsWith("\n")).toBe(true);
    const stableLines = (text: string) =>
      text.split("\n").filter((line) => !line.startsWith("Timestamp:"));
    expect(stableLines(content)).toEqual(stableLines(stdoutRun.rawStdout));
  });
});

// ── Task selection shared across output modes ──────────────────────

describe("monitor task selection across output modes", () => {
  it.each(OUTPUT_MODES)("applies --all in %s", async (mode) => {
    writeState([
      taskRecord({ id: "t-run", status: "running", description: "t-run" }),
      taskRecord({ id: "t-err", status: "error", description: "t-err" }),
      taskRecord({ id: "t-done", status: "completed", description: "t-done" }),
      taskRecord({ id: "t-cancel", status: "cancelled", description: "t-cancel" }),
    ]);
    const known = ["t-run", "t-err", "t-done", "t-cancel"];

    const defaultIds = extractIds(mode, await runMode(mode, false, {}), known);
    expect(defaultIds).toEqual(["t-run", "t-err"]);

    const allIds = extractIds(mode, await runMode(mode, true, {}), known);
    expect(allIds).toEqual(known);
  });

  it.each(OUTPUT_MODES)("applies --agent case-insensitive substring filtering in %s", async (mode) => {
    writeState([
      taskRecord({ id: "t1", agent: "Alpha-Emperor", description: "t1" }),
      taskRecord({ id: "t2", agent: "beta-worker", description: "t2" }),
      taskRecord({ id: "t3", agent: "alpha-helper", description: "t3", status: "error" }),
    ]);
    const known = ["t1", "t2", "t3"];

    expect(extractIds(mode, await runMode(mode, false, { agent: "ALPHA" }), known)).toEqual([
      "t1",
      "t3",
    ]);
  });

  it.each(OUTPUT_MODES)("applies --status comma-separated filtering in %s", async (mode) => {
    writeState([
      taskRecord({ id: "t1", status: "running", description: "t1" }),
      taskRecord({ id: "t2", status: "pending", description: "t2" }),
      taskRecord({ id: "t3", status: "error", description: "t3" }),
    ]);
    const known = ["t1", "t2", "t3"];

    expect(
      extractIds(mode, await runMode(mode, false, { status: "error,pending" }), known),
    ).toEqual(["t2", "t3"]);
  });

  const sortCases: Array<{
    field: string;
    all: boolean;
    tasks: Record<string, unknown>[];
    expected: string[];
    known: string[];
  }> = [
    {
      field: "status",
      all: true,
      tasks: [
        taskRecord({ id: "t-timeout", status: "timeout", description: "t-timeout" }),
        taskRecord({ id: "t-err", status: "error", description: "t-err" }),
        taskRecord({ id: "t-cancel", status: "cancelled", description: "t-cancel" }),
        taskRecord({ id: "t-run", status: "running", description: "t-run" }),
      ],
      expected: ["t-run", "t-err", "t-timeout", "t-cancel"],
      known: ["t-timeout", "t-err", "t-cancel", "t-run"],
    },
    {
      field: "agent",
      all: false,
      tasks: [
        taskRecord({ id: "t-z", agent: "zebra", description: "t-z" }),
        taskRecord({ id: "t-a", agent: "alpha", description: "t-a" }),
        taskRecord({ id: "t-m", agent: "beta", description: "t-m" }),
      ],
      expected: ["t-a", "t-m", "t-z"],
      known: ["t-z", "t-a", "t-m"],
    },
    {
      field: "duration",
      all: false,
      tasks: [
        taskRecord({
          id: "t-short",
          description: "t-short",
          startedAt: "2025-01-01T00:00:00.000Z",
          completedAt: "2025-01-01T00:00:00.050Z",
        }),
        taskRecord({
          id: "t-long",
          description: "t-long",
          startedAt: "2025-01-01T00:00:00.000Z",
          completedAt: "2025-01-01T00:00:00.500Z",
        }),
        taskRecord({
          id: "t-mid",
          description: "t-mid",
          startedAt: "2025-01-01T00:00:00.000Z",
          completedAt: "2025-01-01T00:00:00.100Z",
        }),
      ],
      expected: ["t-long", "t-mid", "t-short"],
      known: ["t-short", "t-long", "t-mid"],
    },
    {
      field: "started",
      all: false,
      tasks: [
        taskRecord({
          id: "t3",
          description: "t3",
          startedAt: "2025-01-03T00:00:00.000Z",
          completedAt: "2025-01-03T00:00:00.100Z",
        }),
        taskRecord({
          id: "t1",
          description: "t1",
          startedAt: "2025-01-01T00:00:00.000Z",
          completedAt: "2025-01-01T00:00:00.100Z",
        }),
        taskRecord({
          id: "t2",
          description: "t2",
          startedAt: "2025-01-02T00:00:00.000Z",
          completedAt: "2025-01-02T00:00:00.100Z",
        }),
      ],
      expected: ["t1", "t2", "t3"],
      known: ["t3", "t1", "t2"],
    },
  ];

  for (const mode of OUTPUT_MODES) {
    for (const sortCase of sortCases) {
      it(`applies --sort=${sortCase.field} in ${mode}`, async () => {
        writeState(sortCase.tasks);
        const output = await runMode(mode, sortCase.all, { sort: sortCase.field });
        expect(extractIds(mode, output, sortCase.known)).toEqual(sortCase.expected);
      });
    }
  }

  it("keeps human wide rendering on default urgency order unless an explicit --sort is given", async () => {
    writeState([
      taskRecord({
        id: "t-done",
        status: "completed",
        description: "Done task",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:01:05.000Z",
      }),
      taskRecord({
        id: "t-run",
        status: "running",
        description: "Run task",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:02.000Z",
      }),
    ]);

    const defaultCapture = await captureMonitor(() =>
      monitor(false, false, true, 2000, 0, {}),
    );
    const defaultOutput = defaultCapture.logs.join("\n");
    expect(defaultOutput.indexOf("Run task")).toBeGreaterThanOrEqual(0);
    expect(defaultOutput.indexOf("Done task")).toBeGreaterThanOrEqual(0);
    expect(defaultOutput.indexOf("Run task")).toBeLessThan(defaultOutput.indexOf("Done task"));

    const sortedCapture = await captureMonitor(() =>
      monitor(false, false, true, 2000, 0, { sort: "duration" }),
    );
    const sortedOutput = sortedCapture.logs.join("\n");
    expect(sortedOutput.indexOf("Done task")).toBeGreaterThanOrEqual(0);
    expect(sortedOutput.indexOf("Run task")).toBeGreaterThanOrEqual(0);
    expect(sortedOutput.indexOf("Done task")).toBeLessThan(sortedOutput.indexOf("Run task"));
  });

  it("keeps Prometheus export metric-only and unaffected by task filters", async () => {
    writeState(
      [
        taskRecord({ id: "t-run", agent: "alpha", description: "t-run" }),
        taskRecord({ id: "t-err", agent: "beta", status: "error", description: "t-err" }),
      ],
      { counters: { dispatch_total: { value: 7 } } },
    );

    const capture = await captureMonitor(() =>
      monitor(false, false, false, 2000, 0, {
        export: "prometheus",
        agent: "no-such-agent",
        status: "error",
        sort: "duration",
      }),
    );
    expect(capture.stdout).toContain("dispatch_total 7");
    expect(capture.stdout).not.toContain("t-run");
    expect(capture.stdout).not.toContain("t-err");
    expect(capture.stdout).not.toContain("rolebox monitor summary");
  });

  it("applies filters and sort through the real CLI for --json and --export json", () => {
    writeState([
      taskRecord({
        id: "t-run",
        status: "running",
        agent: "alpha-agent",
        description: "Run",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:02.000Z",
      }),
      taskRecord({
        id: "t-err",
        status: "error",
        agent: "beta-agent",
        description: "Error",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:00.500Z",
      }),
      taskRecord({
        id: "t-done",
        status: "completed",
        agent: "alpha-agent",
        description: "Done",
        startedAt: "2025-01-01T00:00:10.000Z",
        completedAt: "2025-01-01T00:01:25.000Z",
      }),
      taskRecord({
        id: "t-cancel",
        status: "cancelled",
        agent: "gamma-agent",
        description: "Cancel",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:00.010Z",
      }),
    ]);
    const env = isolatedCliEnv(root);
    const idsOf = (raw: string): string[] =>
      (JSON.parse(raw) as { tasks: Array<{ id: string }> }).tasks.map((task) => task.id);

    const jsonRun = runRoleboxCli(
      ["monitor", "--json", "--all", "--status", "error,completed", "--sort", "duration"],
      { cwd: root, env },
    );
    expect(jsonRun.exitCode, jsonRun.stderr).toBe(0);
    expect(jsonRun.stderr).toBe("");
    expect(jsonRun.rawStdout).not.toContain("\u001b");
    expect(idsOf(jsonRun.rawStdout)).toEqual(["t-done", "t-err"]);

    const jsonFile = join(root, "monitor.json");
    const jsonFileRun = runRoleboxCli(
      [
        "monitor",
        "--json",
        "--all",
        "--agent",
        "alpha",
        "--sort",
        "started",
        "--output",
        jsonFile,
      ],
      { cwd: root, env },
    );
    expect(jsonFileRun.exitCode, jsonFileRun.stderr).toBe(0);
    expect(jsonFileRun.stderr).toBe("");
    expect(jsonFileRun.rawStdout).toBe(`Exported to ${jsonFile}\n`);
    expect(idsOf(readFileSync(jsonFile, "utf-8"))).toEqual(["t-run", "t-done"]);

    const exportFile = join(root, "monitor-export.json");
    const exportRun = runRoleboxCli(
      [
        "monitor",
        "--export",
        "json",
        "--all",
        "--status",
        "running,error",
        "--sort",
        "agent",
        "--output",
        exportFile,
      ],
      { cwd: root, env },
    );
    expect(exportRun.exitCode, exportRun.stderr).toBe(0);
    expect(exportRun.stderr).toBe("");
    expect(exportRun.rawStdout).toBe(`Exported to ${exportFile}\n`);
    expect(idsOf(readFileSync(exportFile, "utf-8"))).toEqual(["t-run", "t-err"]);
  });
});

// ── Watch mode: NDJSON and non-TTY controls ────────────────────────

describe("monitor --watch --json and non-TTY watch output", () => {
  it("emits one compact JSON document per interval with no clear, refresh or stop output", async () => {
    writeState([
      taskRecord({ id: "t-run", agent: "alpha", description: "Run", startedAt: "2025-01-01T00:00:00.000Z", completedAt: "2025-01-01T00:00:02.000Z" }),
      taskRecord({ id: "t-done", agent: "alpha", status: "completed", description: "Done", startedAt: "2025-01-01T00:00:00.000Z", completedAt: "2025-01-01T00:01:05.000Z" }),
      taskRecord({ id: "t-other", agent: "beta", description: "Other" }),
    ]);
    writeResult("t-run", "0123456789");

    const logs: string[] = [];
    const writes: string[] = [];
    const originalLog = console.log;
    const originalWrite = process.stdout.write;
    const existing = new Set(process.listeners("SIGINT"));
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
      if (logs.length === 2) monitorAddedSignalListeners("SIGINT", existing);
    };
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    try {
      await monitor(true, true, true, 500, 5, {
        agent: "alpha",
        sort: "duration",
      });
    } finally {
      console.log = originalLog;
      process.stdout.write = originalWrite;
    }

    expect(writes.join("")).toBe("");
    expect(logs).toHaveLength(2);
    for (const line of logs) {
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\u001b");
      expect(line).not.toContain("refreshing every");
      expect(line).not.toContain("Monitor stopped.");
      const parsed = JSON.parse(line) as {
        tasks: Array<{ id: string; resultPreview?: string }>;
      };
      expect(parsed.tasks.map((task) => task.id)).toEqual(["t-done", "t-run"]);
      expect(parsed.tasks[1]!.resultPreview).toBe("56789");
    }
    expect(process.listenerCount("SIGINT")).toBe(existing.size);
  });

  it("emits no full-screen control sequences for non-TTY human watch", async () => {
    writeState([
      taskRecord({ id: "t-run", description: "Visible task" }),
    ]);
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });

    const logs: string[] = [];
    const writes: string[] = [];
    const originalLog = console.log;
    const originalWrite = process.stdout.write;
    const existing = new Set(process.listeners("SIGINT"));
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
      if (logs.length === 1) monitorAddedSignalListeners("SIGINT", existing);
    };
    process.stdout.write = ((chunk: unknown) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    try {
      await monitor(true, false, false, 500, 0, { fullRedraw: true });
    } finally {
      console.log = originalLog;
      process.stdout.write = originalWrite;
      delete (process.stdout as { isTTY?: boolean }).isTTY;
    }

    const allOutput = [...writes, ...logs].join("\n");
    expect(allOutput).toContain("Visible task");
    expect(allOutput).toContain("refreshing every 500ms");
    expect(allOutput).toContain("Monitor stopped.");
    expect(allOutput).not.toContain("\u001b[?1049h");
    expect(allOutput).not.toContain("\u001b[?1049l");
    expect(allOutput).not.toContain("\u001b[2J");
    expect(allOutput).not.toContain("\u001b[H");
    expect(writes).toEqual([]);
    expect(process.listenerCount("SIGINT")).toBe(existing.size);
  });

  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "enters the alternate screen only for interactive human watch and restores it on %s",
    async (signal) => {
      writeState([taskRecord({ id: "t-run", description: "Interactive task" })]);
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      const savedCI = process.env.CI;
      const savedTERM = process.env.TERM;
      delete process.env.CI;
      process.env.TERM = "xterm-256color";

      const logs: string[] = [];
      const writes: string[] = [];
      const originalLog = console.log;
      const originalWrite = process.stdout.write;
      const existing = new Set(process.listeners(signal));
      const signalBaselines = {
        SIGINT: process.listenerCount("SIGINT"),
        SIGTERM: process.listenerCount("SIGTERM"),
        SIGHUP: process.listenerCount("SIGHUP"),
      };
      let emitted = false;
      console.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
        if (!emitted) {
          emitted = true;
          monitorAddedSignalListeners(signal, existing);
        }
      };
      process.stdout.write = ((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;

      try {
        await monitor(true, false, false, 500, 0, { fullRedraw: true });
      } finally {
        console.log = originalLog;
        process.stdout.write = originalWrite;
        delete (process.stdout as { isTTY?: boolean }).isTTY;
        if (savedCI === undefined) delete process.env.CI;
        else process.env.CI = savedCI;
        if (savedTERM === undefined) delete process.env.TERM;
        else process.env.TERM = savedTERM;
      }

      const stdout = writes.join("");
      const enter = stdout.indexOf("\u001b[?1049h");
      const clear = stdout.indexOf("\u001b[2J\u001b[H");
      const exit = stdout.indexOf("\u001b[?1049l");
      expect(enter).toBeGreaterThanOrEqual(0);
      expect(clear).toBeGreaterThan(enter);
      expect(exit).toBeGreaterThan(clear);
      expect(logs.join("\n")).toContain("Monitor stopped.");
      expect({
        SIGINT: process.listenerCount("SIGINT"),
        SIGTERM: process.listenerCount("SIGTERM"),
        SIGHUP: process.listenerCount("SIGHUP"),
      }).toEqual(signalBaselines);
    },
  );
});

// ── Task detail output modes ───────────────────────────────────────

describe("monitor --task-id output modes", () => {
  const SIDECAR_TEXT = "0123456789ABCDEFGHIJ";

  it("emits JSON with --json and preserves offset/limit pagination", () => {
    writeResult("task-detail", SIDECAR_TEXT);
    const env = isolatedCliEnv(root);
    const run = runRoleboxCli(
      ["monitor", "--task-id", "task-detail", "--json", "--offset", "5", "--limit", "8"],
      { cwd: root, env },
    );

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).not.toContain("Task Detail:");
    const parsed = JSON.parse(run.rawStdout) as {
      task: { id: string; resultFullText?: string; resultTotalChars?: number };
      fullText: string;
      totalChars: number;
      offset: number;
      limit?: number;
      truncated: boolean;
    };
    expect(parsed.task.id).toBe("task-detail");
    expect(parsed.task.resultFullText).toBe(SIDECAR_TEXT);
    expect(parsed.task.resultTotalChars).toBe(SIDECAR_TEXT.length);
    expect(parsed.fullText).toBe("56789ABC");
    expect(parsed.totalChars).toBe(SIDECAR_TEXT.length);
    expect(parsed.offset).toBe(5);
    expect(parsed.limit).toBe(8);
    expect(parsed.truncated).toBe(true);
  });

  it("redacts credentials and keeps JSON valid for task detail", () => {
    writeResult(
      "task-evil",
      "\u001b[2J https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/path",
    );
    const env = isolatedCliEnv(root);
    const run = runRoleboxCli(["monitor", "--task-id", "task-evil", "--json"], {
      cwd: root,
      env,
    });

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.rawStdout).not.toContain("\u001b");
    expect(run.rawStdout).not.toContain("EXAMPLE_USER");
    expect(run.rawStdout).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(run.rawStdout) as { fullText: string; task: { resultFullText?: string } };
    expect(parsed.fullText).toContain("\u001b[2J https://***@example.com/path");
    expect(parsed.task.resultFullText).toContain("https://***@example.com/path");
  });

  it("emits plain task detail for --export summary and honors --output", () => {
    writeResult("task-detail", SIDECAR_TEXT);
    const env = isolatedCliEnv(root);
    const stdoutRun = runRoleboxCli(
      ["monitor", "--task-id", "task-detail", "--export", "summary", "--offset", "5", "--limit", "8"],
      { cwd: root, env },
    );
    expect(stdoutRun.exitCode, stdoutRun.stderr).toBe(0);
    expect(stdoutRun.stderr).toBe("");
    expect(stdoutRun.rawStdout.startsWith("Task Detail: task-detail\n")).toBe(true);
    expect(stdoutRun.rawStdout).not.toContain("\u001b");
    expect(stdoutRun.rawStdout).toContain("showing 5..13 of 20 chars");
    expect(stdoutRun.rawStdout).toContain("56789ABC");
    expect(stdoutRun.rawStdout).toContain("... 7 more chars (use --offset and --limit)");

    const outputFile = join(root, "task-detail.txt");
    const fileRun = runRoleboxCli(
      ["monitor", "--task-id", "task-detail", "--export", "summary", "--output", outputFile],
      { cwd: root, env },
    );
    expect(fileRun.exitCode, fileRun.stderr).toBe(0);
    expect(fileRun.stderr).toBe("");
    expect(fileRun.rawStdout).toBe(`Exported to ${outputFile}\n`);
    const content = readFileSync(outputFile, "utf-8");
    expect(content.startsWith("Task Detail: task-detail\n")).toBe(true);
    expect(content).not.toContain("\u001b");
    expect(content).toContain("showing 0..20 of 20 chars");
    expect(content).toContain(SIDECAR_TEXT);
    expect(content.endsWith("\n")).toBe(true);
  });

  it("emits plain task detail to a file for --output without --export", () => {
    writeResult("task-detail", SIDECAR_TEXT);
    const env = isolatedCliEnv(root);
    const outputFile = join(root, "task-detail.txt");
    const run = runRoleboxCli(
      ["monitor", "--task-id", "task-detail", "--output", outputFile, "--limit", "4"],
      { cwd: root, env },
    );

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.rawStdout).toBe(`Exported to ${outputFile}\n`);
    const content = readFileSync(outputFile, "utf-8");
    expect(content.startsWith("Task Detail: task-detail\n")).toBe(true);
    expect(content).not.toContain("\u001b");
    expect(content).toContain("showing 0..4 of 20 chars");
    expect(content).toContain("0123");
    expect(content.endsWith("\n")).toBe(true);
  });

  it("writes JSON task detail to a file for --json --output", () => {
    writeResult("task-detail", SIDECAR_TEXT);
    const env = isolatedCliEnv(root);
    const outputFile = join(root, "task-detail.json");
    const run = runRoleboxCli(
      [
        "monitor",
        "--task-id",
        "task-detail",
        "--json",
        "--output",
        outputFile,
        "--offset",
        "5",
        "--limit",
        "8",
      ],
      { cwd: root, env },
    );

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.rawStdout).toBe(`Exported to ${outputFile}\n`);
    const content = readFileSync(outputFile, "utf-8");
    expect(content.endsWith("\n")).toBe(true);
    const parsed = JSON.parse(content) as {
      fullText: string;
      offset: number;
      limit?: number;
      truncated: boolean;
      task: { id: string };
    };
    expect(parsed.task.id).toBe("task-detail");
    expect(parsed.fullText).toBe("56789ABC");
    expect(parsed.offset).toBe(5);
    expect(parsed.limit).toBe(8);
    expect(parsed.truncated).toBe(true);
  });

  it("writes JSON task detail to stdout and file for --export json", () => {
    writeResult("task-detail", SIDECAR_TEXT);
    const env = isolatedCliEnv(root);
    const stdoutRun = runRoleboxCli(
      ["monitor", "--task-id", "task-detail", "--export", "json"],
      { cwd: root, env },
    );
    expect(stdoutRun.exitCode, stdoutRun.stderr).toBe(0);
    expect(stdoutRun.stderr).toBe("");
    const parsed = JSON.parse(stdoutRun.rawStdout) as { fullText: string; task: { id: string } };
    expect(parsed.task.id).toBe("task-detail");
    expect(parsed.fullText).toBe(SIDECAR_TEXT);

    const outputFile = join(root, "task-detail.json");
    const fileRun = runRoleboxCli(
      ["monitor", "--task-id", "task-detail", "--export", "json", "--output", outputFile],
      { cwd: root, env },
    );
    expect(fileRun.exitCode, fileRun.stderr).toBe(0);
    expect(fileRun.stderr).toBe("");
    expect(fileRun.rawStdout).toBe(`Exported to ${outputFile}\n`);
    const content = readFileSync(outputFile, "utf-8");
    expect(content.endsWith("\n")).toBe(true);
    const fileParsed = JSON.parse(content) as { fullText: string; task: { id: string } };
    expect(fileParsed.task.id).toBe("task-detail");
    expect(fileParsed.fullText).toBe(SIDECAR_TEXT);
  });

  it("rejects --task-id --export prometheus cleanly and writes no file", () => {
    writeResult("task-detail", SIDECAR_TEXT);
    const env = isolatedCliEnv(root);
    const outputFile = join(root, "should-not-exist.txt");
    const run = runRoleboxCli(
      [
        "monitor",
        "--task-id",
        "task-detail",
        "--export",
        "prometheus",
        "--output",
        outputFile,
      ],
      { cwd: root, env },
    );

    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      'Error: --export prometheus is not supported with --task-id. Use "json" or "summary".\n',
    );
    expect(existsSync(outputFile)).toBe(false);
  });
});

// ── Process-level watch NDJSON + signals ───────────────────────────

async function drainStream(
  stream: ReadableStream<Uint8Array>,
  append: (text: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      append(decoder.decode(value, { stream: true }));
    }
    append(decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

async function runWatchCli(
  args: readonly string[],
  signal: NodeJS.Signals,
): Promise<{ exitCode: number; stdout: string; stderr: string; signalCode: NodeJS.Signals | null }> {
  const env = isolatedCliEnv(root);
  const child = spawnProcess([process.execPath, CLI_ENTRY, "monitor", ...args], {
    cwd: root,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let stdout = "";
  let stderr = "";
  const stdoutDone = drainStream(child.stdout, (text) => {
    stdout += text;
  });
  const stderrDone = drainStream(child.stderr, (text) => {
    stderr += text;
  });
  try {
    const deadline = Date.now() + 10_000;
    while (!stdout.includes("\n") && child.exitCode === null && child.signalCode === null) {
      if (Date.now() > deadline) throw new Error("monitor watch produced no NDJSON line in time");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!stdout.includes("\n")) throw new Error(`monitor watch exited before a line: ${stderr}`);
    child.kill(signal);
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      const exitCode = await child.exited;
      await Promise.all([stdoutDone, stderrDone]);
      return { exitCode, stdout, stderr, signalCode: child.signalCode };
    } finally {
      clearTimeout(killTimer);
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled([stdoutDone, stderrDone]);
  }
}

describe.skipIf(process.platform === "win32")("monitor --watch --json process boundary", () => {
  const signals = ["SIGTERM", "SIGHUP"] as const;

  it.each(signals)("streams only NDJSON and exits cleanly on %s", async (signal) => {
    writeState([
      taskRecord({
        id: "t-run",
        status: "running",
        agent: "alpha-agent",
        description: "Run",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:00:02.000Z",
      }),
      taskRecord({
        id: "t-done",
        status: "completed",
        agent: "alpha-agent",
        description: "Done",
        startedAt: "2025-01-01T00:00:00.000Z",
        completedAt: "2025-01-01T00:01:05.000Z",
      }),
      taskRecord({
        id: "t-other",
        status: "error",
        agent: "beta-agent",
        description: "Other",
      }),
    ]);
    writeResult("t-run", "0123456789");

    const run = await runWatchCli(
      [
        "--watch",
        "--json",
        "--interval",
        "500",
        "--all",
        "--agent",
        "alpha",
        "--sort",
        "duration",
        "--tail",
        "5",
      ],
      signal,
    );

    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe("");
    expect(run.stdout).not.toContain("\u001b");
    expect(run.stdout).not.toContain("refreshing every");
    expect(run.stdout).not.toContain("Monitor stopped.");
    const lines = run.stdout.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(1);
    for (const line of lines) {
      expect(line).not.toContain("\u001b");
      const parsed = JSON.parse(line) as {
        tasks: Array<{ id: string; resultPreview?: string }>;
      };
      expect(parsed.tasks.map((task) => task.id)).toEqual(["t-done", "t-run"]);
      expect(parsed.tasks[1]!.resultPreview).toBe("56789");
    }
  }, 15_000);
});

describe.skipIf(process.platform === "win32")("monitor --watch non-TTY process boundary", () => {
  it.each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "keeps human watch free of full-screen controls and exits cleanly on %s",
    async (signal) => {
      writeState([taskRecord({ id: "t-run", description: "Visible task" })]);

      const run = await runWatchCli(
        ["--watch", "--interval", "500", "--full-redraw"],
        signal,
      );

      expect(run.exitCode, run.stderr).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain("Visible task");
      expect(run.stdout).toContain("refreshing every 500ms");
      expect(run.stdout).toContain("Monitor stopped.");
      expect(run.stdout).not.toContain("\u001b[?1049h");
      expect(run.stdout).not.toContain("\u001b[?1049l");
      expect(run.stdout).not.toContain("\u001b[2J");
      expect(run.stdout).not.toContain("\u001b[H");
    },
    15_000,
  );
});
