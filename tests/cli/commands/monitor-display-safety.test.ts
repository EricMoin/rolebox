/**
 * Display-safety contracts for monitor human and JSON rendering.
 *
 * Values persisted in task/fnstate/metrics files are untrusted text: human
 * output must escape control characters and redact URL userinfo while JSON
 * output stays parseable with data values intact.
 */

import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MonitorSnapshot, TaskSnapshot } from "../../../src/cli/commands/monitor/monitor-reader.ts";
import { renderHuman, renderJson, renderPrometheus } from "../../../src/cli/commands/monitor/monitor-renderer.ts";
import { formatPromLabels } from "../../../src/cli/commands/monitor/monitor-helpers.ts";
import { displayWidth, stripAnsi } from "../../../src/utils/text-format.ts";
import { isolatedCliEnv, runRoleboxCli } from "../../helpers/cli-process.ts";

const LABEL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const METRIC_NAME_RE = /^[A-Za-z_:][A-Za-z0-9_:]*$/;
const STRICT_SAMPLE_LINE_RE =
  /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{((?:[A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*"(?:,(?:[A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*"))*)?)\})? \d+(?:\.\d+)?$/;

function parseLabelPairs(body: string | undefined): Array<[string, string]> {
  if (body === undefined || body === "") return [];
  return [...body.matchAll(/([^=,{}]+)="((?:[^"\\]|\\.)*)"/g)].map((match) => [
    match[1]!,
    match[2]!,
  ]);
}

function assertValidPrometheusGrammar(output: string): void {
  const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
  expect(sampleLines.length).toBeGreaterThan(0);
  const series = new Set<string>();
  for (const line of sampleLines) {
    expect(line, line).toMatch(STRICT_SAMPLE_LINE_RE);
    const parsed = STRICT_SAMPLE_LINE_RE.exec(line);
    expect(parsed, line).not.toBeNull();
    const metricName = parsed![1]!;
    expect(metricName).toMatch(METRIC_NAME_RE);

    const labelBody = parsed![2];
    const pairs = parseLabelPairs(labelBody);
    const names = pairs.map(([name]) => name);
    for (const name of names) expect(name, line).toMatch(LABEL_NAME_RE);
    expect(new Set(names).size, `duplicate label in ${line}`).toBe(names.length);

    // No duplicate series: the same metric name and label set may not be
    // emitted twice as two samples.
    const seriesKey = `${metricName}{${pairs
      .map(([name, value]) => `${name}=${value}`)
      .sort()
      .join(",")}}`;
    expect(series.has(seriesKey), `duplicate series ${seriesKey}`).toBe(false);
    series.add(seriesKey);
  }
}

const HOSTILE_ESC = "\u001b[2J";
const ESCAPED_ESC = "\\x1B[2J";
const RAW_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u2028\u2029]/;

const SCHEME_LESS_USERINFO_CASES = [
  {
    input: "用户名:密码@host/unicode",
    expected: "***@host/unicode",
    sanitizedName: "____host_unicode",
    leaks: ["用户名", "密码"],
  },
  {
    input: "user~name:secret@host/tilde",
    expected: "***@host/tilde",
    sanitizedName: "____host_tilde",
    leaks: ["user~name", "secret"],
  },
  {
    input: "user!name:secret@host/bang",
    expected: "***@host/bang",
    sanitizedName: "____host_bang",
    leaks: ["user!name", "secret"],
  },
] as const;

function captureLogs(fn: () => void): string[] {
  const logs: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.log = original;
  }
  return logs;
}

const TERMINAL_ENV_KEYS = ["NO_COLOR", "CI", "TERM"] as const;
type TerminalEnvKey = (typeof TERMINAL_ENV_KEYS)[number];

interface TerminalContext {
  readonly name: string;
  readonly isTTY: boolean;
  readonly env: Partial<Record<TerminalEnvKey, string>>;
  readonly styled: boolean;
}

const PANEL_TERMINAL_CONTEXTS: readonly TerminalContext[] = [
  { name: "an eligible TTY", isTTY: true, env: {}, styled: true },
  { name: "a non-TTY", isTTY: false, env: {}, styled: false },
  { name: "NO_COLOR on a TTY", isTTY: true, env: { NO_COLOR: "1" }, styled: false },
  { name: "NO_COLOR=0 on a TTY", isTTY: true, env: { NO_COLOR: "0" }, styled: false },
  { name: "CI on a TTY", isTTY: true, env: { CI: "1" }, styled: false },
  { name: "TERM=dumb on a TTY", isTTY: true, env: { TERM: "dumb" }, styled: false },
];

function restoreProperty(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor !== undefined) Object.defineProperty(target, key, descriptor);
  else delete (target as Record<string, unknown>)[key];
}

function withPanelTerminal<T>(context: TerminalContext, fn: () => T): T {
  const savedEnv = Object.fromEntries(
    TERMINAL_ENV_KEYS.map((key) => [key, process.env[key]]),
  ) as Record<TerminalEnvKey, string | undefined>;
  const savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const savedColumns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  Object.defineProperty(process.stdout, "isTTY", {
    value: context.isTTY,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(process.stdout, "columns", {
    value: 80,
    configurable: true,
    writable: true,
  });
  delete process.env.NO_COLOR;
  delete process.env.CI;
  process.env.TERM = "xterm-256color";
  for (const [key, value] of Object.entries(context.env)) {
    if (value === undefined) delete process.env[key as TerminalEnvKey];
    else process.env[key as TerminalEnvKey] = value;
  }
  try {
    return fn();
  } finally {
    for (const key of TERMINAL_ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    restoreProperty(process.stdout, "isTTY", savedIsTTY);
    restoreProperty(process.stdout, "columns", savedColumns);
  }
}

function minimalSnapshot(overrides: Partial<MonitorSnapshot> = {}): MonitorSnapshot {
  return {
    projectDir: "/tmp/panel-truncation-project",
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

/** Every SGR sequence left in a human line must be closed before line end. */
function assertBalancedSgr(line: string): void {
  const open: Array<"intensity" | "foreground"> = [];
  for (const match of line.matchAll(/\u001b\[([0-9;]*)m/g)) {
    const codes = match[1] === "" ? ["0"] : match[1]!.split(";");
    for (let i = 0; i < codes.length; i += 1) {
      const code = Number(codes[i]);
      if (code === 0) {
        open.length = 0;
      } else if (code === 1 || code === 2) {
        open.push("intensity");
      } else if (code === 22) {
        if (open[open.length - 1] === "intensity") open.pop();
      } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
        open.push("foreground");
      } else if (code === 38) {
        open.push("foreground");
        if (codes[i + 1] === "5") i += 2;
        else if (codes[i + 1] === "2") i += 4;
      } else if (code === 39) {
        if (open[open.length - 1] === "foreground") open.pop();
      }
    }
  }
  expect(open, `unclosed SGR style in ${JSON.stringify(line)}`).toEqual([]);
}

function writeMetricsState(root: string, metrics: NonNullable<MonitorSnapshot["metrics"]>): void {
  const stateDir = join(root, ".rolebox", "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "metrics-fixture.json"),
    JSON.stringify({
      version: 1,
      timestamp: "2025-01-01T00:00:00.000Z",
      metrics,
    }),
    "utf8",
  );
}

function hostileTask(): TaskSnapshot {
  return {
    id: "task-hostile",
    status: "error",
    agent: `agent${HOSTILE_ESC}`,
    description: `desc\u0007${HOSTILE_ESC}`,
    startedAt: "2025-01-01T00:00:00.000Z",
    durationMs: 1000,
    error: `Error: boom${HOSTILE_ESC}`,
    depth: 0,
    mode: "background",
    resultPreview: `preview${HOSTILE_ESC}`,
  };
}

function hostileSnapshot(): MonitorSnapshot {
  const task = hostileTask();
  return {
    projectDir: "/tmp/project-\u001b[2J",
    timestamp: "2025-01-01T00:00:00.000Z",
    tasks: [task],
    activeFunctions: [
      {
        sessionId: `sess\u0007${HOSTILE_ESC}`,
        agentId: `fnAgent${HOSTILE_ESC}`,
        name: `fn${HOSTILE_ESC}name`,
        phase: "active",
        continuationCount: 1,
      },
    ],
    loops: [
      {
        originSessionId: "origin",
        agent: `loop${HOSTILE_ESC}`,
        phase: "error",
        current: 1,
        total: 2,
        mode: "inherit",
        elapsedMs: 1000,
        errorReason: `Error: loopErr${HOSTILE_ESC}`,
      },
    ],
    graphSessions: [
      {
        sessionId: `graphSession${HOSTILE_ESC}`,
        agentId: `graphAgent${HOSTILE_ESC}`,
        status: "exhausted",
        frontier: [`node${HOSTILE_ESC}.branch`],
        completed: [],
        iterationCount: 2,
        terminationReason: `term\u0007${HOSTILE_ESC}`,
      },
    ],
    engineGraphs: [
      {
        graphId: `eng${HOSTILE_ESC}`,
        phase: "idle",
        agentId: `engAgent${HOSTILE_ESC}`,
        nodeCount: 1,
        nodeStatusCounts: { running: 0 },
        nodes: [],
        budget: { sessionsSpawned: 1, totalInputTokens: 10, totalOutputTokens: 5, totalCost: 0.01 },
        frontier: [`engNode${HOSTILE_ESC}.x`],
        loopGroups: [],
        startedAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        updatedAtMs: 1,
        hasCheckpoints: false,
      },
    ],
    graphEvents: [
      {
        ts: Date.now(),
        graphId: `eng${HOSTILE_ESC}`,
        nodeId: `evtNode${HOSTILE_ESC}.x`,
        event: "phase_change",
        signalType: `sig${HOSTILE_ESC}`,
        agent: `evtAgent${HOSTILE_ESC}`,
      },
    ],
    dispatchSummary: { pending: 0, running: 0, completed: 0, error: 1, cancelled: 0 },
    concurrency: { active: 0, limit: 1, queued: 0 },
    metrics: {
      counters: {
        [`custom_total{agent="a${HOSTILE_ESC}",bad-key="v\u0007"}`]: { value: 1 },
      },
      gauges: {
        [`gauge_metric{label="g${HOSTILE_ESC}"}`]: { value: 2 },
      },
      histograms: {
        [`hist_metric{agent="h${HOSTILE_ESC}"}`]: {
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        },
      },
    },
    recovery: {
      totalAttempts: 2,
      successfulRecoveries: 1,
      abortedChains: 0,
      exhaustedChains: 1,
      byCategory: { [`cat${HOSTILE_ESC}`]: { attempts: 1, successes: 1 } },
      byStrategy: { [`strat\u0007`]: { attempts: 1, successes: 0 } },
      errorTypeFrequency: { [`err${HOSTILE_ESC}`]: 1 },
    },
    notifications: {
      enabled: true,
      quietHoursActive: false,
      recentEvents: [{ ts: `2025-01-01T00:00:00\u0007${HOSTILE_ESC}`, type: `notif\u0007${HOSTILE_ESC}` }],
    },
  };
}

describe("monitor human display safety", () => {
  it("escapes control characters across tasks, loops, graphs, functions, recovery, metrics and notifications", () => {
    const snapshot = hostileSnapshot();
    const output = captureLogs(() =>
      renderHuman(snapshot, true, 50, { showNotifications: true }),
    ).join("\n");

    // No untrusted control sequences or line separators survive into the raw output.
    expect(output).not.toContain(HOSTILE_ESC);
    expect(output).not.toContain("\u0007");
    expect(output).not.toContain("\u2028");
    // The CLI's own styling is the only ANSI left after stripping it.
    const unstyled = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(RAW_CONTROL_RE.test(unstyled)).toBe(false);
    expect(unstyled).toContain(`agent${ESCAPED_ESC}`);
    expect(unstyled).toContain(`desc\\x07${ESCAPED_ESC}`);
    expect(unstyled).toContain(`boom${ESCAPED_ESC}`);
    expect(unstyled).toContain(`preview${ESCAPED_ESC}`);
    expect(unstyled).toContain(`loop${ESCAPED_ESC}`);
    expect(unstyled).toContain(`graphAgent${ESCAPED_ESC}`);
    expect(unstyled).toContain(`fnAgent${ESCAPED_ESC}`);
    expect(unstyled).toContain(`fn${ESCAPED_ESC}name`);
    expect(unstyled).toContain(`cat${ESCAPED_ESC}`);
    expect(unstyled).toContain(`strat\\x07`);
    expect(unstyled).toContain(`custom_total`);
    expect(unstyled).toContain(`agent:a${ESCAPED_ESC}`);
    expect(unstyled).toContain(`bad-key:v\\x07`);
    expect(unstyled).toContain(`notif\\x07${ESCAPED_ESC}`);
    expect(unstyled).toMatch(/project-\S*/);
  });

  it("redacts URL userinfo in metric names, label names and label values", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        'dispatch_total{endpoint="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': { value: 3 },
        "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/requests": { value: 5 },
      },
      gauges: {
        'https://ONLY_USER@example.com/metric_name{https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/label="g"}': {
          value: 7,
        },
      },
      histograms: {
        'task_duration_ms{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        },
      },
    };

    const output = captureLogs(() => renderHuman(snapshot, true, 50)).join("\n");
    const unstyled = stripAnsi(output);
    for (const secret of ["EXAMPLE_USER", "EXAMPLE_SECRET", "ONLY_USER"]) {
      expect(output).not.toContain(secret);
      expect(unstyled).not.toContain(secret);
    }
    expect(unstyled).toContain("dispatch_total");
    expect(unstyled).toContain("https://***@example.com/counter");
    expect(unstyled).toContain("https://***@example.com/requests");
    expect(unstyled).toContain("https://***@example.com/metric_name");
    expect(unstyled).toContain("https://***@example.com/label:g");
    expect(unstyled).toContain("task_duration_ms");
    expect(unstyled).toContain("source:***@example.com/hist");
  });

  it("redacts URL userinfo in metric label values on the human render", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        'dispatch_total{endpoint="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': {
          value: 1,
        },
        'dispatch_total{endpoint="用户名:密码@host/unicode"}': {
          value: 3,
        },
      },
      gauges: {
        'inflight_tasks{endpoint="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/gauge"}': {
          value: 2,
        },
      },
      histograms: {
        'task_duration_ms{endpoint="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        },
      },
    };

    const output = stripAnsi(
      captureLogs(() => renderHuman(snapshot, true, 50, { noStatus: true })).join("\n"),
    );
    for (const secret of ["EXAMPLE_USER", "EXAMPLE_SECRET", "用户名", "密码"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain("endpoint:https://***@example.com/counter");
    expect(output).toContain("endpoint:https://***@example.com/gauge");
    expect(output).toContain("endpoint:https://***@example.com/hist");
    expect(output).toContain("endpoint:***@host/unicode");
  });

  it("redacts scheme-less Unicode and URL-punctuation userinfo in metric names, label names and label values", () => {
    for (const { input, expected, leaks } of SCHEME_LESS_USERINFO_CASES) {
      const snapshot = hostileSnapshot();
      snapshot.metrics = {
        counters: {
          [input]: { value: 1 },
          [`dispatch_total{${input}="label-name"}`]: { value: 2 },
          [`dispatch_total{endpoint="${input}"}`]: { value: 3 },
        },
        gauges: {
          [`inflight_tasks{endpoint="${input}"}`]: { value: 4 },
        },
        histograms: {
          [`task_duration_ms{endpoint="${input}"}`]: {
            buckets: { "100": 1 },
            sum: 100,
            count: 1,
          },
        },
      };

      const output = stripAnsi(
        captureLogs(() => renderHuman(snapshot, true, 50, { noStatus: true })).join("\n"),
      );
      for (const leak of leaks) expect(output, input).not.toContain(leak);
      expect(output, input).toContain(`${expected} 1`);
      expect(output, input).toContain(`${expected}:label-name 2`);
      expect(output, input).toContain(`endpoint:${expected} 3`);
      expect(output, input).toContain(`endpoint:${expected} 4`);
      expect(output, input).toContain(`endpoint:${expected} avg=100ms`);
    }
  });
});

describe("monitor panel truncation of styled lines", () => {
  const LONG_ERROR_TEXT = "E".repeat(120);
  const LONG_PREVIEW_TEXT = "P".repeat(120);
  const LONG_AGENT_NAME = `agent-${"A".repeat(120)}`;
  const LONG_GRAPH_ID = `graph-${"G".repeat(120)}`;

  interface PanelTruncationCase {
    readonly name: string;
    readonly fullText: string;
    readonly tailChars: number;
    readonly snapshot: () => MonitorSnapshot;
  }

  const cases: readonly PanelTruncationCase[] = [
    {
      name: "a long task error line",
      fullText: LONG_ERROR_TEXT,
      tailChars: 0,
      snapshot: () =>
        minimalSnapshot({
          dispatchSummary: { pending: 0, running: 0, completed: 0, error: 1, cancelled: 0 },
          tasks: [
            {
              id: "task-long-error",
              status: "error",
              agent: "agent",
              description: "desc",
              startedAt: "2025-01-01T00:00:00.000Z",
              durationMs: 1000,
              depth: 0,
              mode: "background",
              error: `Error: ${LONG_ERROR_TEXT}`,
            },
          ],
        }),
    },
    {
      name: "a long task result preview line",
      fullText: LONG_PREVIEW_TEXT,
      tailChars: LONG_PREVIEW_TEXT.length,
      snapshot: () =>
        minimalSnapshot({
          dispatchSummary: { pending: 0, running: 0, completed: 1, error: 0, cancelled: 0 },
          tasks: [
            {
              id: "task-long-preview",
              status: "completed",
              agent: "agent",
              description: "desc",
              startedAt: "2025-01-01T00:00:00.000Z",
              durationMs: 1000,
              depth: 0,
              mode: "background",
              resultPreview: LONG_PREVIEW_TEXT,
              resultTotalChars: LONG_PREVIEW_TEXT.length,
            },
          ],
        }),
    },
    {
      name: "a long bold active-function header",
      fullText: LONG_AGENT_NAME,
      tailChars: 0,
      snapshot: () =>
        minimalSnapshot({
          activeFunctions: [
            {
              sessionId: "session-1",
              agentId: LONG_AGENT_NAME,
              name: "fn",
              phase: "active",
              continuationCount: 0,
            },
          ],
        }),
    },
    {
      name: "a long bold graph header",
      fullText: LONG_GRAPH_ID,
      tailChars: 0,
      snapshot: () =>
        minimalSnapshot({
          engineGraphs: [
            {
              graphId: LONG_GRAPH_ID,
              phase: "idle",
              agentId: "agent",
              nodeCount: 1,
              nodeStatusCounts: { pending: 1 },
              nodes: [],
              budget: {
                sessionsSpawned: 0,
                totalInputTokens: 0,
                totalOutputTokens: 0,
                totalCost: 0,
              },
              frontier: [],
              loopGroups: [],
              startedAt: "2025-01-01T00:00:00.000Z",
              updatedAt: "2025-01-01T00:00:00.000Z",
              updatedAtMs: 1,
              hasCheckpoints: false,
            },
          ],
        }),
    },
  ];

  for (const context of PANEL_TERMINAL_CONTEXTS) {
    it.each(cases)(
      `keeps $name display-safe, truncated and width-bounded for ${context.name}`,
      ({ snapshot, fullText, tailChars }) => {
        const marker = fullText.slice(0, 10);
        const rawLines = withPanelTerminal(context, () =>
          captureLogs(() => renderHuman(snapshot(), true, tailChars, { noStatus: true, noMetrics: true })),
        );

        const matched = rawLines.filter((line) => line.includes(marker));
        expect(matched, `no rendered line contained ${marker}`).not.toHaveLength(0);
        const output = rawLines.join("\n");

        // The long line is actually truncated, not widened to keep the data intact.
        expect(matched.some((line) => line.includes("\u2026"))).toBe(true);
        expect(output).not.toContain(fullText);

        // Every panel border/content line fits the terminal width and includes
        // the same visible width after the truncation fix.
        const panelLines = rawLines.filter((line) => /^ {2}[┌│└]/u.test(stripAnsi(line)));
        expect(panelLines.length).toBeGreaterThan(0);
        for (const line of panelLines) {
          expect(line).not.toMatch(/\\x1[bB]/);
          expect(displayWidth(line), JSON.stringify(line)).toBe(80);
          if (context.styled) {
            // Only complete, CLI-owned SGR sequences may survive on an
            // eligible TTY; raw data escapes stay escaped.
            expect(line.replace(/\u001b\[[0-9;]*m/g, "")).not.toContain("\u001b");
            assertBalancedSgr(line);
          } else {
            expect(line, JSON.stringify(line)).not.toContain("\u001b");
          }
        }

        if (context.styled) {
          expect(output).toContain("\u001b[");
        }
      },
    );
  }
});

describe("monitor JSON output", () => {
  it("stays parseable, keeps controls JSON-encoded and redacts URL credentials", () => {
    const snapshot = hostileSnapshot();
    snapshot.tasks[0]!.description = `desc${HOSTILE_ESC} https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x`;
    const raw = captureLogs(() => renderJson(snapshot, false)).join("\n");

    expect(raw).not.toContain("\u001b");
    expect(raw).not.toContain("\u0007");
    expect(raw).not.toContain("EXAMPLE_USER");
    expect(raw).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(raw) as MonitorSnapshot;
    expect(parsed.tasks[0]!.agent).toBe(`agent${HOSTILE_ESC}`);
    expect(parsed.tasks[0]!.description).toContain(`desc${HOSTILE_ESC}`);
    expect(parsed.tasks[0]!.description).toContain("https://***@example.com/x");
    expect(parsed.tasks[0]!.error).toBe(`Error: boom${HOSTILE_ESC}`);

    const ndjsonRaw = captureLogs(() => renderJson(snapshot, true)).join("\n");
    expect(ndjsonRaw.includes("\n")).toBe(false);
    expect(() => JSON.parse(ndjsonRaw)).not.toThrow();
  });

  it("redacts URL userinfo embedded in metrics counter, gauge and histogram keys", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        'dispatch_total{source="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': { value: 11 },
      },
      gauges: {
        "inflight_tasks{endpoint=https://ONLY_USER@example.com/gauge}": { value: 7 },
      },
      histograms: {
        'task_duration_ms{source="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        },
      },
    };

    for (const ndjson of [false, true]) {
      const raw = captureLogs(() => renderJson(snapshot, ndjson)).join("\n");
      expect(raw).not.toContain("EXAMPLE_USER");
      expect(raw).not.toContain("EXAMPLE_SECRET");
      expect(raw).not.toContain("ONLY_USER");
      if (ndjson) expect(raw.includes("\n")).toBe(false);

      const parsed = JSON.parse(raw) as MonitorSnapshot;
      const metrics = parsed.metrics!;
      expect(metrics.counters['dispatch_total{source="https://***@example.com/counter"}']).toEqual({ value: 11 });
      expect(metrics.gauges["inflight_tasks{endpoint=https://***@example.com/gauge}"]).toEqual({ value: 7 });
      expect(metrics.histograms['task_duration_ms{source="https://***@example.com/hist"}']).toEqual({
        buckets: { "100": 1 },
        sum: 100,
        count: 1,
      });
      for (const key of [
        ...Object.keys(metrics.counters),
        ...Object.keys(metrics.gauges),
        ...Object.keys(metrics.histograms),
      ]) {
        expect(key).not.toContain("EXAMPLE_USER");
        expect(key).not.toContain("EXAMPLE_SECRET");
        expect(key).not.toContain("ONLY_USER");
      }
    }
  });

  it("preserves metric keys when redacting scheme-less credentials in renderJson", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        'dispatch_total{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': { value: 11 },
      },
      gauges: {
        "inflight_tasks{endpoint=EXAMPLE_USER:EXAMPLE_SECRET@example.com/gauge}": { value: 7 },
      },
      histograms: {
        'task_duration_ms{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        },
      },
    };

    for (const ndjson of [false, true]) {
      const raw = captureLogs(() => renderJson(snapshot, ndjson)).join("\n");
      for (const secret of ["EXAMPLE_USER", "EXAMPLE_SECRET"]) {
        expect(raw).not.toContain(secret);
      }
      if (ndjson) expect(raw.includes("\n")).toBe(false);

      const parsed = JSON.parse(raw) as MonitorSnapshot;
      const metrics = parsed.metrics!;
      expect(Object.keys(metrics.counters)).toEqual([
        'dispatch_total{source="***@example.com/counter"}',
      ]);
      expect(Object.keys(metrics.gauges)).toEqual([
        "inflight_tasks{endpoint=***@example.com/gauge}",
      ]);
      expect(Object.keys(metrics.histograms)).toEqual([
        'task_duration_ms{source="***@example.com/hist"}',
      ]);
      expect(metrics.counters['dispatch_total{source="***@example.com/counter"}']).toEqual({
        value: 11,
      });
      expect(metrics.gauges["inflight_tasks{endpoint=***@example.com/gauge}"]).toEqual({ value: 7 });
      expect(metrics.histograms['task_duration_ms{source="***@example.com/hist"}']).toEqual({
        buckets: { "100": 1 },
        sum: 100,
        count: 1,
      });
      for (const key of [
        ...Object.keys(metrics.counters),
        ...Object.keys(metrics.gauges),
        ...Object.keys(metrics.histograms),
      ]) {
        expect(key).not.toContain("EXAMPLE_USER");
        expect(key).not.toContain("EXAMPLE_SECRET");
      }
    }
  });

  it("redacts scheme-less Unicode and URL-punctuation credentials in JSON keys and values", () => {
    for (const { input, expected, leaks } of SCHEME_LESS_USERINFO_CASES) {
      const snapshot = hostileSnapshot();
      snapshot.tasks[0]!.description = `desc (${input})`;
      snapshot.metrics = {
        counters: {
          [`dispatch_total{source="${input}"}`]: { value: 11 },
        },
        gauges: {
          [input]: { value: 7 },
        },
        histograms: {
          [`task_duration_ms{${input}="hist"}`]: {
            buckets: { "100": 1 },
            sum: 100,
            count: 1,
          },
        },
      };

      for (const ndjson of [false, true]) {
        const raw = captureLogs(() => renderJson(snapshot, ndjson)).join("\n");
        for (const leak of leaks) expect(raw, input).not.toContain(leak);
        if (ndjson) expect(raw.includes("\n")).toBe(false);

        const parsed = JSON.parse(raw) as MonitorSnapshot;
        expect(parsed.tasks[0]!.description, input).toBe(`desc (${expected})`);
        const metrics = parsed.metrics!;
        expect(Object.keys(metrics.counters), input).toEqual([
          `dispatch_total{source="${expected}"}`,
        ]);
        expect(Object.keys(metrics.gauges), input).toEqual([expected]);
        expect(Object.keys(metrics.histograms), input).toEqual([
          `task_duration_ms{${expected}="hist"}`,
        ]);
        expect(metrics.counters[`dispatch_total{source="${expected}"}`]).toEqual({ value: 11 });
        expect(metrics.gauges[expected]).toEqual({ value: 7 });
        expect(metrics.histograms[`task_duration_ms{${expected}="hist"}`]).toEqual({
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        });
      }
    }
  });

  it("redacts metric-key URL userinfo through the real CLI --json output", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-monitor-json-"));
    try {
      writeMetricsState(root, {
        counters: {
          'dispatch_total{source="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': { value: 11 },
        },
        gauges: {
          'inflight_tasks{endpoint="https://ONLY_USER@example.com/gauge"}': { value: 7 },
        },
        histograms: {
          'task_duration_ms{source="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
            buckets: { "100": 1 },
            sum: 100,
            count: 1,
          },
        },
      });

      const run = runRoleboxCli(["monitor", "--json"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });
      expect(run.exitCode, run.stderr).toBe(0);
      for (const stream of [run.rawStdout, run.stderr]) {
        expect(stream).not.toContain("EXAMPLE_USER");
        expect(stream).not.toContain("EXAMPLE_SECRET");
        expect(stream).not.toContain("ONLY_USER");
      }

      const parsed = JSON.parse(run.rawStdout) as MonitorSnapshot;
      const metrics = parsed.metrics!;
      expect(metrics.counters['dispatch_total{source="https://***@example.com/counter"}']).toEqual({ value: 11 });
      expect(metrics.gauges['inflight_tasks{endpoint="https://***@example.com/gauge"}']).toEqual({ value: 7 });
      expect(metrics.histograms['task_duration_ms{source="https://***@example.com/hist"}']).toEqual({
        buckets: { "100": 1 },
        sum: 100,
        count: 1,
      });
      for (const key of [
        ...Object.keys(metrics.counters),
        ...Object.keys(metrics.gauges),
        ...Object.keys(metrics.histograms),
      ]) {
        expect(key).not.toContain("EXAMPLE_USER");
        expect(key).not.toContain("EXAMPLE_SECRET");
        expect(key).not.toContain("ONLY_USER");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves metric keys when redacting scheme-less credentials through the real CLI --json output", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-monitor-json-"));
    try {
      writeMetricsState(root, {
        counters: {
          'dispatch_total{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': { value: 11 },
        },
        gauges: {
          "inflight_tasks{endpoint=EXAMPLE_USER:EXAMPLE_SECRET@example.com/gauge}": { value: 7 },
        },
        histograms: {
          'task_duration_ms{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
            buckets: { "100": 1 },
            sum: 100,
            count: 1,
          },
        },
      });

      const run = runRoleboxCli(["monitor", "--json"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });
      expect(run.exitCode, run.stderr).toBe(0);
      for (const stream of [run.rawStdout, run.stderr]) {
        expect(stream).not.toContain("EXAMPLE_USER");
        expect(stream).not.toContain("EXAMPLE_SECRET");
      }

      const parsed = JSON.parse(run.rawStdout) as MonitorSnapshot;
      const metrics = parsed.metrics!;
      expect(Object.keys(metrics.counters)).toEqual([
        'dispatch_total{source="***@example.com/counter"}',
      ]);
      expect(Object.keys(metrics.gauges)).toEqual([
        "inflight_tasks{endpoint=***@example.com/gauge}",
      ]);
      expect(Object.keys(metrics.histograms)).toEqual([
        'task_duration_ms{source="***@example.com/hist"}',
      ]);
      expect(metrics.counters['dispatch_total{source="***@example.com/counter"}']).toEqual({
        value: 11,
      });
      expect(metrics.gauges["inflight_tasks{endpoint=***@example.com/gauge}"]).toEqual({ value: 7 });
      expect(metrics.histograms['task_duration_ms{source="***@example.com/hist"}']).toEqual({
        buckets: { "100": 1 },
        sum: 100,
        count: 1,
      });
      for (const key of [
        ...Object.keys(metrics.counters),
        ...Object.keys(metrics.gauges),
        ...Object.keys(metrics.histograms),
      ]) {
        expect(key).not.toContain("EXAMPLE_USER");
        expect(key).not.toContain("EXAMPLE_SECRET");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("redacts scheme-less Unicode and URL-punctuation credentials through the real CLI --json output", () => {
    const root = mkdtempSync(join(tmpdir(), "rolebox-monitor-json-"));
    try {
      const [unicodeCase, tildeCase, bangCase] = SCHEME_LESS_USERINFO_CASES;
      writeMetricsState(root, {
        counters: {
          [`dispatch_total{source="${unicodeCase.input}"}`]: { value: 11 },
        },
        gauges: {
          [tildeCase.input]: { value: 7 },
        },
        histograms: {
          [`task_duration_ms{${bangCase.input}="hist"}`]: {
            buckets: { "100": 1 },
            sum: 100,
            count: 1,
          },
        },
      });

      const run = runRoleboxCli(["monitor", "--json"], {
        cwd: root,
        env: isolatedCliEnv(root),
      });
      expect(run.exitCode, run.stderr).toBe(0);
      for (const stream of [run.rawStdout, run.stderr]) {
        for (const { leaks } of SCHEME_LESS_USERINFO_CASES) {
          for (const leak of leaks) expect(stream, leak).not.toContain(leak);
        }
      }

      const parsed = JSON.parse(run.rawStdout) as MonitorSnapshot;
      const metrics = parsed.metrics!;
      expect(Object.keys(metrics.counters)).toEqual([
        'dispatch_total{source="***@host/unicode"}',
      ]);
      expect(Object.keys(metrics.gauges)).toEqual(["***@host/tilde"]);
      expect(Object.keys(metrics.histograms)).toEqual([
        'task_duration_ms{***@host/bang="hist"}',
      ]);
      expect(metrics.counters['dispatch_total{source="***@host/unicode"}']).toEqual({ value: 11 });
      expect(metrics.gauges["***@host/tilde"]).toEqual({ value: 7 });
      expect(metrics.histograms['task_duration_ms{***@host/bang="hist"}']).toEqual({
        buckets: { "100": 1 },
        sum: 100,
        count: 1,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("monitor Prometheus output", () => {
  it("sanitizes metric and label names and escapes hostile label values", () => {
    const output = renderPrometheus(hostileSnapshot());

    expect(output).not.toContain("\u001b");
    expect(output).not.toContain("\u0007");
    expect(output).toContain("bad_key=");
    expect(output).toContain(`agent="a\\x1B[2J"`);
    expect(output).toContain(`bad_key="v\\x07"`);
    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    expect(sampleLines.length).toBeGreaterThan(0);
    for (const line of sampleLines) {
      expect(line).toMatch(STRICT_SAMPLE_LINE_RE);
      expect(RAW_CONTROL_RE.test(line)).toBe(false);
    }
    assertValidPrometheusGrammar(output);
  });

  it("formats digit-leading and colliding label keys into unique grammar-valid names", () => {
    const raw = { "1bad": "digit", "bad-key": "a", "bad_key": "b" };
    const formatted = formatPromLabels(raw);
    expect(formatted).toMatch(
      /^\{(?:[A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*"(?:,(?:[A-Za-z_][A-Za-z0-9_]*="(?:[^"\\]|\\.)*"))*)?\}$/,
    );
    const body = formatted.slice(1, -1);
    const pairs = parseLabelPairs(body);

    expect(pairs).toHaveLength(3);
    const names = pairs.map(([name]) => name);
    for (const name of names) expect(name).toMatch(LABEL_NAME_RE);
    expect(new Set(names).size).toBe(3);
    expect(pairs.map(([, value]) => value).sort()).toEqual(["a", "b", "digit"]);
    expect(formatPromLabels(raw)).toBe(formatted);
  });

  it("keeps colliding metric family names unique and deterministic", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        'collide-a{slot="one"}': { value: 2 },
        'collide_a{slot="one"}': { value: 3 },
      },
      gauges: {},
      histograms: {},
    };

    const output = renderPrometheus(snapshot);
    expect(renderPrometheus(snapshot)).toBe(output);
    // Fails both the duplicate-series check and, once families are renamed,
    // verifies the emitted names remain inside the exposition grammar.
    assertValidPrometheusGrammar(output);

    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    const metricNameOf = (line: string): string => STRICT_SAMPLE_LINE_RE.exec(line)![1]!;
    const lineForValue = (value: string): string => {
      const line = sampleLines.find((candidate) => candidate.endsWith(` ${value}`));
      expect(line, `missing sample with value ${value}`).toBeDefined();
      return line!;
    };
    // Two raw metric names that sanitize to the same identifier must remain
    // distinct (unique deterministic family names), not become one series.
    expect(metricNameOf(lineForValue("2"))).not.toBe(metricNameOf(lineForValue("3")));
  });

  it("sanitizes digit-leading and colliding label names into unique grammar-valid labels", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        '1metric{1bad="digit",bad-key="a",bad_key="b"}': { value: 1 },
      },
      gauges: {},
      histograms: {},
    };

    const output = renderPrometheus(snapshot);
    assertValidPrometheusGrammar(output);

    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    expect(sampleLines).toHaveLength(1);
    const labels = parseLabelPairs(STRICT_SAMPLE_LINE_RE.exec(sampleLines[0]!)![2]);
    expect(labels.map(([, value]) => value).sort()).toEqual(["a", "b", "digit"]);
    expect(new Set(labels.map(([name]) => name)).size).toBe(3);
  });

  it("reserves histogram suffix names so a colliding family never reuses _bucket/_sum/_count", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        hist_bucket: { value: 2 },
      },
      gauges: {},
      histograms: {
        hist: {
          buckets: { "100": 1 },
          sum: 10,
          count: 1,
        },
      },
    };

    const output = renderPrometheus(snapshot);
    assertValidPrometheusGrammar(output);

    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    const metricNameOf = (line: string): string => STRICT_SAMPLE_LINE_RE.exec(line)![1]!;
    const counterLine = sampleLines.find((line) => line === "hist_bucket 2");
    expect(counterLine).toBeDefined();
    // The counter owns `hist_bucket`; the histogram family must be renamed
    // instead of emitting colliding `hist_bucket`/`hist_sum`/`hist_count` series.
    const histogramNames = new Set(
      sampleLines.filter((line) => line !== counterLine).map(metricNameOf),
    );
    expect(histogramNames.size).toBe(3);
    for (const name of histogramNames) {
      expect(["hist_bucket", "hist_sum", "hist_count"]).not.toContain(name);
    }
  });

  it("redacts URL userinfo in metric label values across all families", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {
        'dispatch_total{endpoint="https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/counter"}': { value: 3 },
        'dispatch_total{endpoint="用户名:密码@host/unicode"}': { value: 5 },
      },
      gauges: {
        'inflight_tasks{endpoint="https://ONLY_USER@example.com/gauge"}': { value: 4 },
      },
      histograms: {
        'task_duration_ms{source="EXAMPLE_USER:EXAMPLE_SECRET@example.com/hist"}': {
          buckets: { "100": 1 },
          sum: 100,
          count: 1,
        },
      },
    };

    const output = renderPrometheus(snapshot);
    for (const secret of ["EXAMPLE_USER", "EXAMPLE_SECRET", "ONLY_USER", "用户名", "密码"]) {
      expect(output).not.toContain(secret);
    }
    expect(output).toContain('dispatch_total{endpoint="https://***@example.com/counter"} 3');
    expect(output).toContain('dispatch_total{endpoint="***@host/unicode"} 5');
    expect(output).toContain('inflight_tasks{endpoint="https://***@example.com/gauge"} 4');
    expect(output).toContain('task_duration_ms_bucket{source="***@example.com/hist",le="100"} 1');
    expect(output).toContain('task_duration_ms_bucket{source="***@example.com/hist",le="+Inf"} 1');
    expect(output).toContain('task_duration_ms_sum{source="***@example.com/hist"} 100');
    expect(output).toContain('task_duration_ms_count{source="***@example.com/hist"} 1');
    assertValidPrometheusGrammar(output);
  });

  it("redacts scheme-less Unicode and URL-punctuation userinfo in metric names, label names and label values", () => {
    for (const { input, expected, sanitizedName, leaks } of SCHEME_LESS_USERINFO_CASES) {
      const snapshot = hostileSnapshot();
      snapshot.metrics = {
        counters: {
          [input]: { value: 1 },
          [`dispatch_total{${input}="label-name"}`]: { value: 2 },
          [`dispatch_total{endpoint="${input}"}`]: { value: 3 },
        },
        gauges: {
          [`inflight_tasks{endpoint="${input}"}`]: { value: 4 },
        },
        histograms: {
          [`task_duration_ms{endpoint="${input}"}`]: {
            buckets: { "100": 1 },
            sum: 100,
            count: 1,
          },
        },
      };

      const output = renderPrometheus(snapshot);
      for (const leak of leaks) expect(output, input).not.toContain(leak);
      expect(output, input).toContain(`${sanitizedName} 1`);
      expect(output, input).toContain(`dispatch_total{${sanitizedName}="label-name"} 2`);
      expect(output, input).toContain(`dispatch_total{endpoint="${expected}"} 3`);
      expect(output, input).toContain(`inflight_tasks{endpoint="${expected}"} 4`);
      expect(output, input).toContain(
        `task_duration_ms_bucket{endpoint="${expected}",le="100"} 1`,
      );
      expect(output, input).toContain(`task_duration_ms_count{endpoint="${expected}"} 1`);
      assertValidPrometheusGrammar(output);
    }
  });

  it("redacts credential-shaped raw metric and label names before sanitization and keeps collisions unique", () => {
    const snapshot = hostileSnapshot();
    const rawMetricA = "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/requests";
    const rawMetricB = "https://THIRD_USER:THIRD_SECRET@example.com/requests";
    snapshot.metrics = {
      counters: {
        [`${rawMetricA}{https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/label="a",https://OTHER_USER:OTHER_SECRET@example.com/label="b"}`]: {
          value: 1,
        },
        [`${rawMetricB}{endpoint="x"}`]: { value: 2 },
      },
      gauges: {},
      histograms: {},
    };

    const output = renderPrometheus(snapshot);
    expect(renderPrometheus(snapshot)).toBe(output);
    for (const secret of [
      "EXAMPLE_USER",
      "EXAMPLE_SECRET",
      "OTHER_USER",
      "OTHER_SECRET",
      "THIRD_USER",
      "THIRD_SECRET",
    ]) {
      expect(output).not.toContain(secret);
    }
    assertValidPrometheusGrammar(output);

    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    expect(sampleLines).toHaveLength(2);
    const metricNames = sampleLines.map((line) => STRICT_SAMPLE_LINE_RE.exec(line)![1]!);
    expect(new Set(metricNames).size).toBe(2);

    const lineForValue = (value: string): string => {
      const line = sampleLines.find((candidate) => candidate.endsWith(` ${value}`));
      expect(line, `missing sample with value ${value}`).toBeDefined();
      return line!;
    };
    const labelPairs = parseLabelPairs(STRICT_SAMPLE_LINE_RE.exec(lineForValue("1"))![2]);
    expect(labelPairs.map(([, value]) => value).sort()).toEqual(["a", "b"]);
    const labelNames = labelPairs.map(([name]) => name);
    for (const name of labelNames) expect(name).toMatch(LABEL_NAME_RE);
    expect(new Set(labelNames).size).toBe(2);
  });

  it("redacts credential-shaped raw gauge metric names and histogram label names", () => {
    const snapshot = hostileSnapshot();
    snapshot.metrics = {
      counters: {},
      gauges: {
        'https://GAUGE_USER:GAUGE_SECRET@example.com/inflight_tasks{https://LABEL_USER:LABEL_SECRET@example.com/zone="gauge-zone"}': {
          value: 5,
        },
      },
      histograms: {
        'task_duration_ms{https://HIST_LABEL_USER:HIST_LABEL_SECRET@example.com/zone="hist-zone"}': {
          buckets: { "100": 2 },
          sum: 200,
          count: 3,
        },
      },
    };

    const output = renderPrometheus(snapshot);
    for (const secret of [
      "GAUGE_USER",
      "GAUGE_SECRET",
      "LABEL_USER",
      "LABEL_SECRET",
      "HIST_LABEL_USER",
      "HIST_LABEL_SECRET",
    ]) {
      expect(output).not.toContain(secret);
    }
    assertValidPrometheusGrammar(output);

    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    // Gauge: one sample. Histogram: one finite bucket + +Inf + sum + count.
    expect(sampleLines).toHaveLength(5);
    const gaugeLine = sampleLines.find((line) => line.endsWith(" 5"));
    expect(gaugeLine).toBeDefined();
    const gaugeLabels = parseLabelPairs(STRICT_SAMPLE_LINE_RE.exec(gaugeLine!)![2]);
    expect(gaugeLabels.map(([, value]) => value)).toEqual(["gauge-zone"]);

    const histogramLines = sampleLines.filter((line) => line !== gaugeLine);
    for (const line of histogramLines) {
      const pairs = parseLabelPairs(STRICT_SAMPLE_LINE_RE.exec(line)![2]);
      expect(pairs.map(([, value]) => value)).toContain("hist-zone");
    }
    const metricNames = sampleLines.map((line) => STRICT_SAMPLE_LINE_RE.exec(line)![1]!);
    // Gauge family plus histogram bucket/sum/count families.
    expect(new Set(metricNames).size).toBe(4);
  });

  it("redacts credential-shaped histogram metric names and keeps colliding families unique", () => {
    const snapshot = hostileSnapshot();
    const rawA = "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/latency";
    const rawB = "https://ONLY_USER@example.com/latency";
    snapshot.metrics = {
      counters: {},
      gauges: {},
      histograms: {
        [rawA]: { buckets: { "100": 1, "500": 2 }, sum: 600, count: 2 },
        [rawB]: { buckets: { "100": 3 }, sum: 300, count: 3 },
      },
    };

    const output = renderPrometheus(snapshot);
    expect(renderPrometheus(snapshot)).toBe(output);
    for (const secret of ["EXAMPLE_USER", "EXAMPLE_SECRET", "ONLY_USER"]) {
      expect(output).not.toContain(secret);
    }
    assertValidPrometheusGrammar(output);

    const sampleLines = output.trimEnd().split("\n").filter((line) => !line.startsWith("#"));
    // Family A: two finite buckets + +Inf + sum + count = 5.
    // Family B: one finite bucket + +Inf + sum + count = 4.
    expect(sampleLines).toHaveLength(9);
    const metricNames = sampleLines.map((line) => STRICT_SAMPLE_LINE_RE.exec(line)![1]!);
    for (const name of metricNames) expect(name).toMatch(METRIC_NAME_RE);

    // Both raw names redact and sanitize to the same base identifier; the
    // second histogram family must receive a deterministic suffix so neither
    // family's bucket/sum/count series collide or leak credentials.
    const base = "https:______example_com_latency";
    expect(sampleLines).toContain(`${base}_bucket{le="100"} 1`);
    expect(sampleLines).toContain(`${base}_bucket{le="500"} 2`);
    expect(sampleLines).toContain(`${base}_bucket{le="+Inf"} 2`);
    expect(sampleLines).toContain(`${base}_sum 600`);
    expect(sampleLines).toContain(`${base}_count 2`);
    expect(sampleLines).toContain(`${base}_2_bucket{le="100"} 3`);
    expect(sampleLines).toContain(`${base}_2_bucket{le="+Inf"} 3`);
    expect(sampleLines).toContain(`${base}_2_sum 300`);
    expect(sampleLines).toContain(`${base}_2_count 3`);
  });

  it("returns the no-data marker without reading missing metrics", () => {
    const snapshot = hostileSnapshot();
    delete snapshot.metrics;
    expect(renderPrometheus(snapshot)).toBe("# No metrics data available.\n");
  });
});
