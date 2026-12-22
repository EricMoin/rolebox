import { bold, dim, red, green, cyan, yellow, soft, border, stripAnsi, shortenPath } from "../../format.ts";
import { readTaskDetail } from "../monitor/monitor-reader.ts";
import type { MonitorSnapshot, TaskSnapshot, DispatchSummary, TaskDetail } from "../monitor/monitor-reader.ts";
import { formatDuration, statusGlyph, parseMetricKey, formatPromLabels, mergeLabels, contentWidth } from "../monitor/monitor-helpers.ts";
import { renderTasks, computeHealthState } from "./table-helpers.ts";
import { escapeForDisplay, escapeMultilineForDisplay, redactCredentialsInText } from "../../display-safety.ts";
import { reportFailureLine } from "../../support/errors.ts";
import {
  writeJson,
  writeNdjson,
  writeStdoutLine,
  writeStdoutRaw,
} from "../../support/output.ts";
import { renderSystemPulse, renderOrchestration, renderGraphs, renderActiveFunctions, renderRecovery, renderMetrics, renderNotifications } from "./status-format.ts";

// ── Local options type (avoids circular dep with monitor.ts) ───────

export interface HumanRenderOptions {
  noMetrics?: boolean;
  noStatus?: boolean;
  agent?: string;
  status?: string;
  sort?: string;
  showNotifications?: boolean;
}

// ── Render: Header ─────────────────────────────────────────────────

export function renderHeader(projectDir: string, refreshLabel?: string): void {
  const w = contentWidth();
  const shortPath = shortenPath(projectDir);
  const clippedPath = shortPath.length > 40 ? "\u2026" + shortPath.slice(-38) : shortPath;
  const pathDisplay = escapeForDisplay(clippedPath);

  // Line 1: title + path (left) + refresh info (right-aligned)
  const title = `  ${bold(cyan("rolebox monitor"))}  ${soft(pathDisplay)}`;
  let rightPart = "";
  if (refreshLabel) {
    rightPart = soft(`watch \u00b7 ${escapeForDisplay(refreshLabel)}`);
  }
  const titleWidth = stripAnsi(title).length;
  const rightWidth = stripAnsi(rightPart).length;
  const gap = Math.max(1, w - titleWidth - rightWidth);
  writeStdoutLine(title + " ".repeat(gap) + rightPart);

  // Line 2: full-width rule
  writeStdoutLine(`  ${border("\u2500".repeat(w))}`);
}

// ── Render: Human (composite) ─────────────────────────────────────

export function renderHuman(
  snapshot: MonitorSnapshot,
  all: boolean,
  tailChars: number,
  options?: HumanRenderOptions,
): void {
  const opts = options ?? {};

  // Section order: Title Bar → System Pulse → Orchestration → Graphs → Tasks
  // → Functions → Recovery → Metrics → (Notifications optional)

  renderHeader(snapshot.projectDir);

  if (!opts.noStatus) {
    renderSystemPulse(snapshot);
  }

  renderOrchestration(snapshot);
  renderGraphs(snapshot);
  renderTasks(snapshot, all, tailChars, opts.agent, opts.status, opts.sort);
  renderActiveFunctions(snapshot);

  if (!opts.noMetrics) {
    renderRecovery(snapshot);
    renderMetrics(snapshot);
  }

  if (opts.showNotifications) {
    renderNotifications(snapshot);
  }
}

// ── Render: JSON ───────────────────────────────────────────────────

export function renderJson(snapshot: MonitorSnapshot, ndjson: boolean): void {
  if (ndjson) {
    writeNdjson(snapshot);
  } else {
    writeJson(snapshot, 2);
  }
}

// ── Render: Task Detail ────────────────────────────────────────────

/**
 * Build the task-detail lines. `plain` removes ANSI styling for export and
 * file output while keeping the same fields and display-safe escaping.
 */
export function renderTaskDetailLines(detail: TaskDetail, plain = false): string[] {
  const style = plain
    ? {
        bold: (value: string) => value,
        dim: (value: string) => value,
        red: (value: string) => value,
      }
    : { bold, dim, red };
  const lines: string[] = [];
  const t = detail.task;

  lines.push(style.bold(`Task Detail: ${escapeForDisplay(t.id)}`));
  lines.push(style.dim("\u2500".repeat(50)));
  lines.push(`  ${style.dim("Status:".padEnd(14))} ${statusGlyph(t.status)} ${escapeForDisplay(t.status)}`);
  lines.push(`  ${style.dim("Agent:".padEnd(14))} ${escapeForDisplay(t.agent)}`);
  if (t.description) lines.push(`  ${style.dim("Description:".padEnd(14))} ${escapeForDisplay(t.description)}`);
  lines.push(`  ${style.dim("Started:".padEnd(14))} ${escapeForDisplay(t.startedAt)}`);
  if (t.completedAt) lines.push(`  ${style.dim("Completed:".padEnd(14))} ${escapeForDisplay(t.completedAt)}`);
  lines.push(`  ${style.dim("Duration:".padEnd(14))} ${formatDuration(t.durationMs)}`);
  lines.push(`  ${style.dim("Depth:".padEnd(14))} ${t.depth}`);
  lines.push(`  ${style.dim("Mode:".padEnd(14))} ${escapeForDisplay(t.mode)}`);
  if (t.error) lines.push(`  ${style.dim("Error:".padEnd(14))} ${style.red(escapeForDisplay(t.error))}`);

  if (detail.totalChars > 0) {
    lines.push("");
    const rangeStr = detail.truncated
      ? `showing ${detail.offset}..${detail.offset + detail.fullText.length} of ${detail.totalChars} chars`
      : `showing 0..${detail.totalChars} of ${detail.totalChars} chars`;
    lines.push(style.bold(`Result  ${style.dim(rangeStr)}`));
    lines.push(style.dim("\u2500".repeat(50)));
    lines.push(...escapeMultilineForDisplay(detail.fullText).split("\n"));
    if (detail.truncated) {
      lines.push(style.dim(`... ${detail.totalChars - detail.offset - detail.fullText.length} more chars (use --offset and --limit)`));
    }
  } else {
    lines.push(`  ${style.dim("No result output.")}`);
  }

  return lines;
}

export function renderTaskDetail(projectDir: string, taskId: string, offset: number, limit: number | undefined): void {
  const detail = readTaskDetail(projectDir, taskId, offset, limit);
  if (!detail) {
    reportFailureLine(`Task "${escapeForDisplay(taskId)}" not found.`);
    return;
  }
  for (const line of renderTaskDetailLines(detail)) writeStdoutLine(line);
}

// ── Render: Summary Export ─────────────────────────────────────────

/**
 * Plain-text summary export: ANSI-free, display-safe, and built from the
 * (already filtered) snapshot so `--export summary` agrees with the task
 * selection flags of the human and JSON modes.
 */
export function renderSummary(snapshot: MonitorSnapshot): string {
  const health = computeHealthState(snapshot).state;
  const ds = snapshot.dispatchSummary;
  const lines: string[] = [
    "rolebox monitor summary",
    `Project: ${escapeForDisplay(snapshot.projectDir)}`,
    `Timestamp: ${escapeForDisplay(snapshot.timestamp)}`,
    `Health: ${health}`,
    `Tasks: ${snapshot.tasks.length} total (running ${ds.running}, pending ${ds.pending}, completed ${ds.completed}, error ${ds.error}, cancelled ${ds.cancelled})`,
    `Concurrency: ${snapshot.concurrency.active}/${snapshot.concurrency.limit} active, ${snapshot.concurrency.queued} queued`,
    `Functions: ${snapshot.activeFunctions.length} active`,
    `Loops: ${snapshot.loops.length}`,
    `Graphs: ${snapshot.engineGraphs.length}`,
  ];

  if (snapshot.tasks.length === 0) {
    lines.push("No tasks shown.");
  } else {
    lines.push("");
    lines.push("Task list:");
    for (const task of snapshot.tasks) {
      const parts = [
        escapeForDisplay(task.id),
        escapeForDisplay(task.status),
        escapeForDisplay(task.agent),
      ];
      if (task.description) parts.push(escapeForDisplay(task.description));
      parts.push(formatDuration(task.durationMs));
      lines.push(`  ${parts.join("  ")}`);
      if (task.error) lines.push(`    error: ${escapeForDisplay(task.error)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

// ── Diff Renderer ──────────────────────────────────────────────────

/**
 * Stable display-relevant signature of a task. Fields that change every frame
 * (duration, last-activity age, result preview text) are deliberately excluded
 * so a live diff is not noise; output growth is captured by resultTotalChars.
 */
export function taskSignature(t: TaskSnapshot): string {
  return JSON.stringify([
    t.status,
    t.agent,
    t.description ?? null,
    t.mode,
    t.depth,
    t.completedAt ?? null,
    t.error ?? null,
    t.resultTotalChars ?? null,
    t.lastProgressUpdate ?? null,
    t.lastEventAt ?? null,
    t.hasProducedOutput ?? null,
    t.toolCalls ?? null,
    t.consecutiveFetchFailures ?? null,
  ]);
}

export class DiffRenderer {
  private prevById = new Map<string, string>();
  private firstRender = true;

  beginFrame(): void {
    writeStdoutRaw("\x1b[2J\x1b[H");
  }

  dispose(): void {
    // No cleanup needed.
  }

  endFrame(currentTasks: TaskSnapshot[], fullRedrawForced: boolean): void {
    const currentById = new Map(currentTasks.map((t) => [t.id, taskSignature(t)]));

    if (!this.firstRender && !fullRedrawForced) {
      const added = [...currentById.keys()].filter((id) => !this.prevById.has(id));
      const removed = [...this.prevById.keys()].filter((id) => !currentById.has(id));
      const changed = [...currentById.entries()].filter(
        ([id, signature]) => this.prevById.has(id) && this.prevById.get(id) !== signature,
      );

      if (added.length > 0 || removed.length > 0 || changed.length > 0) {
        const parts: string[] = [];
        if (added.length > 0) parts.push(green(`+${added.length}`));
        if (removed.length > 0) parts.push(red(`-${removed.length}`));
        if (changed.length > 0) parts.push(yellow(`\u223c${changed.length}`));
        writeStdoutLine(`  ${soft("diff:")} ${parts.join(" ")}`);
      }
    }

    this.prevById = currentById;
    this.firstRender = false;
  }

  get isFirstRender(): boolean {
    return this.firstRender;
  }
}

// ── Export Formats ─────────────────────────────────────────────────

const KNOWN_METRICS: Record<string, { help: string; type: "counter" | "gauge" | "histogram" }> = {
  dispatch_total: { help: "Total tasks dispatched", type: "counter" },
  dispatch_completed_total: { help: "Total tasks completed", type: "counter" },
  dispatch_error_total: { help: "Total tasks errored", type: "counter" },
  dispatch_cancelled_total: { help: "Total tasks cancelled", type: "counter" },
  dispatch_timeout_total: { help: "Total tasks timed out", type: "counter" },
  dispatch_rejected_total: { help: "Total tasks rejected", type: "counter" },
  dispatch_backpressure_retry_total: { help: "Total backpressure retries", type: "counter" },
  inflight_tasks: { help: "Currently in-flight tasks", type: "gauge" },
  concurrency_queued: { help: "Tasks queued for concurrency slot", type: "gauge" },
  concurrency_active: { help: "Active concurrency slots", type: "gauge" },
  concurrency_limit: { help: "Concurrency limit per slot", type: "gauge" },
  task_duration_ms: { help: "Task duration in milliseconds", type: "histogram" },
  queue_wait_ms: { help: "Queue wait time in milliseconds", type: "histogram" },
};

interface PromFamily {
  metricName: string;
  info?: { help: string; type: string };
  lines: string[];
}

/**
 * Keep a metric name inside the Prometheus exposition grammar. Credential-shaped
 * raw names are redacted before sanitization so URL userinfo cannot leak into
 * the exposed family name.
 */
function promMetricName(raw: string): string {
  const sanitized = redactCredentialsInText(raw).replace(/[^A-Za-z0-9_:]/g, "_");
  return /^[A-Za-z_:]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

/**
 * Render metrics in Prometheus text exposition format.
 *
 * Samples are aggregated per metric family: HELP/TYPE are emitted once (using
 * the base name for histograms) and labels are escaped so a hostile sidecar
 * value cannot break the exposition grammar. Raw metric names that sanitize to
 * the same identifier receive deterministic suffixes so families never merge.
 */
export function renderPrometheus(snapshot: MonitorSnapshot): string {
  const metrics = snapshot.metrics;
  if (!metrics) {
    return "# No metrics data available.\n";
  }

  const families = new Map<string, PromFamily>();
  const reservedNames = new Set<string>();
  const familyNames = (kind: "counter" | "gauge" | "histogram", metricName: string): string[] =>
    kind === "histogram"
      ? [metricName, `${metricName}_bucket`, `${metricName}_sum`, `${metricName}_count`]
      : [metricName];
  const familyFor = (
    rawName: string,
    kind: "counter" | "gauge" | "histogram",
  ): PromFamily => {
    const familyKey = `${kind}:${rawName}`;
    let family = families.get(familyKey);
    if (family === undefined) {
      const base = promMetricName(rawName);
      let metricName = base;
      for (
        let suffix = 2;
        familyNames(kind, metricName).some((name) => reservedNames.has(name));
        suffix++
      ) {
        metricName = `${base}_${suffix}`;
      }
      for (const name of familyNames(kind, metricName)) reservedNames.add(name);
      family = {
        metricName,
        info: KNOWN_METRICS[rawName],
        lines: [],
      };
      families.set(familyKey, family);
    }
    return family;
  };

  for (const [key, cs] of Object.entries(metrics.counters)) {
    const { name, labels } = parseMetricKey(key);
    const family = familyFor(name, "counter");
    family.lines.push(`${family.metricName}${formatPromLabels(labels)} ${cs.value}`);
  }

  for (const [key, gs] of Object.entries(metrics.gauges)) {
    const { name, labels } = parseMetricKey(key);
    const family = familyFor(name, "gauge");
    family.lines.push(`${family.metricName}${formatPromLabels(labels)} ${gs.value}`);
  }

  for (const [key, hs] of Object.entries(metrics.histograms)) {
    const { name, labels } = parseMetricKey(key);
    const family = familyFor(name, "histogram");
    const safeName = family.metricName;
    const sortedBuckets = Object.entries(hs.buckets)
      .map(([k, v]) => [Number(k), v] as const)
      .filter(([boundary]) => Number.isFinite(boundary))
      .sort((a, b) => a[0] - b[0]);

    for (const [boundary, count] of sortedBuckets) {
      const bucketLabels = mergeLabels(labels, { le: String(boundary) });
      family.lines.push(`${safeName}_bucket${formatPromLabels(bucketLabels)} ${count}`);
    }
    const infLabels = mergeLabels(labels, { le: "+Inf" });
    family.lines.push(`${safeName}_bucket${formatPromLabels(infLabels)} ${hs.count}`);
    family.lines.push(`${safeName}_sum${formatPromLabels(labels)} ${hs.sum}`);
    family.lines.push(`${safeName}_count${formatPromLabels(labels)} ${hs.count}`);
  }

  if (families.size === 0) {
    return "# No metrics data available.\n";
  }

  const lines: string[] = [];
  for (const family of families.values()) {
    if (family.info !== undefined) {
      lines.push(`# HELP ${family.metricName} ${family.info.help}`);
      lines.push(`# TYPE ${family.metricName} ${family.info.type}`);
    }
    lines.push(...family.lines);
  }
  return lines.join("\n") + "\n";
}
