import { readFileSync } from "node:fs";
import { createSubLogger } from "../../logger.ts";
import type {
  MetricsSnapshot,
  CounterSnapshot,
  GaugeSnapshot,
  HistogramSnapshot,
} from "../../dispatch/persistence/metrics.ts";
import { tryReadJson, listStateFiles, listNDJSONFiles, errorMessage } from "./reader-utils.ts";
import type { NDJSONEvent } from "./types.ts";
import { finiteNumber, isRecord, isValidDateString } from "./validation.ts";

const log = createSubLogger("monitor-reader");

type MetricEntry = CounterSnapshot | GaugeSnapshot;

function parseLabels(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const labels: Record<string, string> = {};
  for (const [key, label] of Object.entries(value)) {
    if (typeof label === "string") labels[key] = label;
  }
  return labels;
}

/**
 * Validate one counters/gauges map. Returns null when the container is not a
 * plain record; malformed individual entries are skipped (with a warning) so a
 * single bad gauge cannot poison aggregation with NaN.
 */
function parseMetricEntries<T extends MetricEntry>(
  value: unknown,
  field: string,
  source: string,
): Record<string, T> | null {
  if (!isRecord(value)) return null;
  const entries: Record<string, T> = {};
  for (const [key, row] of Object.entries(value)) {
    if (!isRecord(row)) {
      log.warn(`${source}: skipped ${field} entry ${key} (not an object)`);
      continue;
    }
    const metricValue = finiteNumber(row.value);
    if (metricValue === undefined) {
      log.warn(`${source}: skipped ${field} entry ${key} (missing finite value)`);
      continue;
    }
    const labels = parseLabels(row.labels);
    entries[key] = (labels === undefined
      ? { value: metricValue }
      : { value: metricValue, labels }) as T;
  }
  return entries;
}

function parseHistogramEntries(
  value: unknown,
  source: string,
): Record<string, HistogramSnapshot> | null {
  if (!isRecord(value)) return null;
  const entries: Record<string, HistogramSnapshot> = {};
  for (const [key, row] of Object.entries(value)) {
    if (!isRecord(row) || !isRecord(row.buckets)) {
      log.warn(`${source}: skipped histogram entry ${key} (malformed shape)`);
      continue;
    }
    const buckets: Record<string, number> = {};
    let valid = true;
    for (const [boundary, count] of Object.entries(row.buckets)) {
      const finite = finiteNumber(count);
      if (finite === undefined) {
        valid = false;
        break;
      }
      buckets[boundary] = finite;
    }
    const sum = finiteNumber(row.sum);
    const count = finiteNumber(row.count);
    if (!valid || sum === undefined || count === undefined) {
      log.warn(`${source}: skipped histogram entry ${key} (missing finite buckets/sum/count)`);
      continue;
    }
    const labels = parseLabels(row.labels);
    entries[key] = {
      buckets,
      sum,
      count,
      ...(labels === undefined ? {} : { labels }),
    };
  }
  return entries;
}

/**
 * Validate the persisted `metrics` payload. Returns null when the required
 * counters/gauges records are missing, null, arrays, or otherwise unusable.
 */
export function parseMetricsSnapshot(value: unknown): MetricsSnapshot | null {
  if (!isRecord(value)) return null;
  const counters = parseMetricEntries<CounterSnapshot>(value.counters, "counters", "metrics");
  if (counters === null) return null;
  const gauges = parseMetricEntries<GaugeSnapshot>(value.gauges, "gauges", "metrics");
  if (gauges === null) return null;
  const histograms = value.histograms === undefined
    ? {}
    : parseHistogramEntries(value.histograms, "metrics");
  if (histograms === null) return null;
  return { counters, gauges, histograms };
}

/**
 * Parse the metrics sidecar JSON file from the state directory. Returns the
 * validated `metrics` field from the sidecar file or null if no valid metrics
 * file exists.
 *
 * Handles missing files, malformed JSON, and partial data gracefully (returns
 * null, never throws). Invalid entries within otherwise valid maps are dropped
 * with a warning instead of surfacing non-finite values.
 */
export function readMetricsSnapshot(
  stateDir: string,
): MetricsSnapshot | null {
  const metricsFiles = listStateFiles(stateDir, "metrics-");
  if (metricsFiles.length === 0) return null;

  for (const filePath of metricsFiles) {
    const raw = tryReadJson(filePath);
    if (!isRecord(raw)) continue;
    const parsed = parseMetricsSnapshot(raw.metrics);
    if (parsed === null) {
      log.warn(`${filePath}: invalid or incomplete metrics snapshot; skipped`);
      continue;
    }
    return parsed;
  }

  return null;
}

/** Parse one NDJSON metrics event line, or null when unusable. */
function parseMetricsEventLine(line: string): NDJSONEvent | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isValidDateString(parsed.ts)) return null;

  const counters = parsed.counters === undefined
    ? {}
    : parseMetricEntries<MetricEntry>(parsed.counters, "counters", "metrics-events");
  if (counters === null) return null;
  const gauges = parsed.gauges === undefined
    ? {}
    : parseMetricEntries<MetricEntry>(parsed.gauges, "gauges", "metrics-events");
  if (gauges === null) return null;
  let histograms: Record<string, HistogramSnapshot> | undefined;
  if (parsed.histograms !== undefined) {
    const parsedHistograms = parseHistogramEntries(parsed.histograms, "metrics-events");
    if (parsedHistograms === null) return null;
    histograms = parsedHistograms;
  }

  return {
    ts: parsed.ts,
    counters,
    gauges,
    ...(histograms === undefined ? {} : { histograms }),
  };
}

/**
 * Read recent events from the NDJSON event log(s)
 * (`metrics-events-*.ndjson`), merged chronologically across files, and
 * return the last `maxLines` valid events. Returns an empty array when no log
 * file exists, cannot be read, or `maxLines <= 0`.
 */
export function readMetricsRecentEvents(
  stateDir: string,
  maxLines = 20,
): NDJSONEvent[] {
  const limit = Number.isFinite(maxLines) ? Math.trunc(maxLines) : 0;
  if (limit <= 0) return [];
  const eventFiles = listNDJSONFiles(stateDir, "metrics-events-");
  if (eventFiles.length === 0) return [];

  const events: NDJSONEvent[] = [];
  for (const filePath of eventFiles) {
    try {
      const content = readFileSync(filePath, "utf-8");
      for (const line of content.split("\n")) {
        const event = parseMetricsEventLine(line);
        if (event !== null) events.push(event);
      }
    } catch (err) {
      log.warn(`Failed to read ${filePath}: ${errorMessage(err)}`);
    }
  }

  if (events.length === 0) return [];
  // Stable sort keeps same-ts events in deterministic file/line order because
  // listNDJSONFiles sorts file names.
  events.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || 0);
  return events.length <= limit ? events : events.slice(events.length - limit);
}
