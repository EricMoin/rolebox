import { defineCommand } from "citty";
import { writeFileSync } from "node:fs";
import { dim, soft } from "../format.ts";
import { readMonitorSnapshot, readTaskDetail, resolveProjectRoot } from "./monitor/monitor-reader.ts";
import { sleepInterruptible, supportsFullscreenOutput } from "./monitor/monitor-helpers.ts";
import { DiffRenderer, renderHuman, renderJson, renderPrometheus } from "./monitor/monitor-renderer.ts";
import { renderSummary, renderTaskDetailLines } from "./renderer/layout.ts";
import { applyMonitorFilters } from "./monitor/monitor-filters.ts";
import {
  parseIntegerOption,
  reportCommandFailure,
  reportFailureLine,
} from "../support/errors.ts";
import { escapeForDisplay, stringifyJsonForDisplay } from "../display-safety.ts";
import { writeJson, writeStdoutLine, writeStdoutRaw } from "../support/output.ts";

// ── Monitor options interface ──────────────────────────────────────

export interface MonitorOptions {
  noMetrics?: boolean;
  noStatus?: boolean;
  agent?: string;
  status?: string;
  sort?: string;
  taskId?: string;
  offset?: number;
  limit?: number;
  fullRedraw?: boolean;
  showNotifications?: boolean;
  export?: string;
  output?: string;
}

const EXPORT_FORMATS = new Set(["json", "prometheus", "summary"]);
type MonitorExportFormat = "json" | "prometheus" | "summary";

function isMonitorExportFormat(value: string): value is MonitorExportFormat {
  return EXPORT_FORMATS.has(value);
}

function writeExportOutput(output: string, outputPath: string | undefined): void {
  if (outputPath) {
    writeFileSync(outputPath, output, "utf-8");
    writeStdoutLine(`Exported to ${escapeForDisplay(outputPath)}`);
  } else {
    writeStdoutRaw(output);
  }
}

// ── Main ─────────────────────────────────────────────────────────

export async function monitor(
  watch: boolean,
  json: boolean,
  all: boolean,
  interval: number,
  tailChars = 0,
  options?: MonitorOptions,
): Promise<void> {
  const opts = options ?? {};
  const projectDir = resolveProjectRoot(process.cwd());
  const exportFormat = opts.export;

  if (exportFormat !== undefined && !isMonitorExportFormat(exportFormat)) {
    reportFailureLine(
      `Unknown export format "${escapeForDisplay(exportFormat)}". Use "json", "prometheus", or "summary".`,
    );
    return;
  }

  // ── Task detail mode (one-shot, not watch compatible) ──
  if (opts.taskId) {
    const detail = readTaskDetail(projectDir, opts.taskId, opts.offset ?? 0, opts.limit);
    if (!detail) {
      reportFailureLine(`Task "${escapeForDisplay(opts.taskId)}" not found.`);
      return;
    }
    if (exportFormat === "prometheus") {
      reportFailureLine('--export prometheus is not supported with --task-id. Use "json" or "summary".');
      return;
    }
    const format = exportFormat ?? (json ? "json" : undefined);
    if (format === "json") {
      if (exportFormat === "json" || opts.output) {
        writeExportOutput(`${stringifyJsonForDisplay(detail, 2)}\n`, opts.output);
      } else {
        writeJson(detail, 2);
      }
      return;
    }
    if (format === "summary") {
      writeExportOutput(`${renderTaskDetailLines(detail, true).join("\n")}\n`, opts.output);
      return;
    }
    if (opts.output) {
      writeExportOutput(`${renderTaskDetailLines(detail, true).join("\n")}\n`, opts.output);
      return;
    }
    for (const line of renderTaskDetailLines(detail)) writeStdoutLine(line);
    return;
  }

  // ── Export mode (one-shot; overrides --json and --watch) ──
  if (exportFormat !== undefined) {
    const snapshot = readMonitorSnapshot(projectDir, tailChars);
    let output: string;

    switch (exportFormat) {
      case "json":
        output = `${stringifyJsonForDisplay(
          applyMonitorFilters(snapshot, { all, agent: opts.agent, status: opts.status, sort: opts.sort }),
          2,
        )}\n`;
        break;
      case "prometheus":
        output = renderPrometheus(snapshot);
        break;
      case "summary":
        output = renderSummary(
          applyMonitorFilters(snapshot, { all, agent: opts.agent, status: opts.status, sort: opts.sort }),
        );
        break;
    }

    writeExportOutput(output, opts.output);
    return;
  }

  // ── One-shot mode ──
  if (!watch) {
    const snapshot = readMonitorSnapshot(projectDir, tailChars);
    if (json) {
      const filtered = applyMonitorFilters(snapshot, {
        all,
        agent: opts.agent,
        status: opts.status,
        sort: opts.sort,
      });
      if (opts.output) {
        writeExportOutput(`${stringifyJsonForDisplay(filtered, 2)}\n`, opts.output);
      } else {
        renderJson(filtered, false);
      }
    } else {
      renderHuman(snapshot, all, tailChars, opts);
    }
    return;
  }

  // ── Watch mode ──
  const jsonMode = json;
  const fullscreen = !jsonMode && supportsFullscreenOutput();
  const diffRenderer = new DiffRenderer();
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.on(signal, onSignal);
  let alternateScreenActive = false;

  try {
    // Only a human watch on an interactive terminal enters the alternate
    // screen; JSON NDJSON and non-TTY/CI/TERM=dumb output stay plain streams.
    if (fullscreen) {
      writeStdoutRaw("\x1b[?1049h");
      alternateScreenActive = true;
    }
    const refreshLabel = interval >= 1000 ? `${interval / 1000}s` : `${interval}ms`;

    while (!abort.signal.aborted) {
      const snapshot = readMonitorSnapshot(projectDir, tailChars);

      if (jsonMode) {
        const filtered = applyMonitorFilters(snapshot, {
          all,
          agent: opts.agent,
          status: opts.status,
          sort: opts.sort,
        });
        renderJson(filtered, true);
      } else {
        if (fullscreen) diffRenderer.beginFrame();
        renderHuman(snapshot, all, tailChars, opts);
        diffRenderer.endFrame(snapshot.tasks, opts.fullRedraw === true);
      }

      if (!jsonMode) {
        writeStdoutLine(soft(`refreshing every ${refreshLabel} \u00b7 Ctrl+C to exit`));
      }

      await sleepInterruptible(interval, abort.signal);
    }
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
    if (alternateScreenActive) {
      try {
        writeStdoutRaw("\x1b[?1049l");
      } catch {
        // Restoring the alternate screen is best-effort; never mask the real cause.
      }
    }
    diffRenderer.dispose();
  }

  if (abort.signal.aborted && !jsonMode) {
    writeStdoutLine(dim("Monitor stopped."));
  }
}

// ── citty command ────────────────────────────────────────────────

export default defineCommand({
  meta: {
    name: "monitor",
    description:
      "Show runtime dispatch activity and activated roles for the current project",
  },
  args: {
    watch: {
      type: "boolean",
      alias: ["w"],
      description: "Live-refresh dashboard (2s interval)",
    },
    json: {
      type: "boolean",
      description: "Output as JSON",
    },
    all: {
      type: "boolean",
      alias: ["a"],
      description: "Include completed/cancelled tasks (default: only active)",
    },
    interval: {
      type: "string",
      alias: ["i"],
      description: "Refresh interval in ms (default: 1000)",
    },
    tail: {
      type: "string",
      alias: ["t"],
      description: "Show last N characters of each task's output (default: 0, disabled)",
    },
    "no-metrics": {
      type: "boolean",
      description: "Suppress the metrics section from output",
    },
    "no-status": {
      type: "boolean",
      description: "Hide the status overview panel",
    },
    agent: {
      type: "string",
      description: "Filter tasks by agent name (substring match, case-insensitive)",
    },
    status: {
      type: "string",
      description: "Comma-separated list of statuses to include (e.g., running,error)",
    },
    sort: {
      type: "string",
      description: "Sort tasks by: status, agent, duration, started (default: insertion order)",
    },
    "task-id": {
      type: "string",
      description: "Show full detail for a specific task ID (one-shot, disables watch)",
    },
    offset: {
      type: "string",
      description: "Character offset for task detail result text (default: 0)",
    },
    limit: {
      type: "string",
      description: "Character limit for task detail result text (default: full text)",
    },
    "full-redraw": {
      type: "boolean",
      description: "Force full screen clear on each refresh cycle (default: incremental)",
    },
    "show-notifications": {
      type: "boolean",
      description: "Show notification state section",
    },
    export: {
      type: "string",
      description: "Export format: json, prometheus, summary (overrides --json)",
    },
    output: {
      type: "string",
      description: "Write export output to file instead of stdout",
    },
  },
  async run({ args }) {
    let interval: number;
    let tailChars: number;
    let offset: number;
    let limit: number | undefined;
    try {
      interval = args.interval
        ? parseIntegerOption(args.interval, {
          name: "interval",
          min: 500,
          message: "--interval must be a number >= 500",
        })
        : 1000;
      tailChars = args.tail
        ? parseIntegerOption(args.tail, {
          name: "tail",
          min: 0,
          message: "--tail must be a non-negative number",
        })
        : 0;
      offset = args.offset
        ? parseIntegerOption(args.offset, {
          name: "offset",
          min: 0,
          message: "--offset must be a non-negative number",
        })
        : 0;
      limit = args.limit
        ? parseIntegerOption(args.limit, {
          name: "limit",
          min: 0,
          message: "--limit must be a non-negative number",
        })
        : undefined;
    } catch (error) {
      process.exitCode = reportCommandFailure(error);
      return;
    }

    const options: MonitorOptions = {
      noMetrics: args["no-metrics"] ?? false,
      noStatus: args["no-status"] ?? false,
      agent: args.agent,
      status: args.status,
      sort: args.sort,
      taskId: args["task-id"],
      offset,
      limit,
      fullRedraw: args["full-redraw"] ?? false,
      showNotifications: args["show-notifications"] ?? false,
      export: args.export,
      output: args.output,
    };

    await monitor(
      args.watch ?? false,
      args.json ?? false,
      args.all ?? false,
      interval,
      tailChars,
      options,
    );
  },
});
