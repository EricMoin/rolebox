import { dim, red, green, cyan, yellow, magenta, gray } from "../../format.ts";
import { formatDuration, truncate, shortSessionId, statusGlyph } from "../../../utils/display-helpers.ts";
import { escapeForDisplay, redactCredentialsInText } from "../../display-safety.ts";
import { isFullscreenSupported } from "../../support/terminal.ts";

export { formatDuration, truncate, shortSessionId, statusGlyph };

// ── Layout helpers ──────────────────────────────────────────────

/**
 * Compute a consistent content width based on terminal columns.
 * Clamped to [60, 96] for readability on wide terminals.
 */
export function contentWidth(): number {
  const cols = process.stdout?.columns ?? 80;
  return Math.max(60, Math.min(cols - 2, 96));
}

/** Whether the terminal is in narrow mode (< 70 cols). */
export function isNarrow(): boolean {
  return (process.stdout?.columns ?? 80) < 70;
}

/**
 * Whether watch mode may use full-screen terminal controls (alternate screen
 * and clear-screen escapes). Non-TTY pipes, CI and `TERM=dumb` must never emit
 * them, so re-read at call time rather than caching the process environment.
 */
export function supportsFullscreenOutput(
  stdout: { isTTY?: boolean } = process.stdout,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isFullscreenSupported(stdout, env);
}

// ── Helpers ──────────────────────────────────────────────────────

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Sleep that wakes early when `signal` aborts; removes its timer/listener on
 * every exit path so watch mode leaves no handles behind.
 */
export function sleepInterruptible(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
}

export function statusColor(status: string): (s: string) => string {
  switch (status) {
    case "running": return cyan;
    case "completed": return green;
    case "error": return red;
    case "pending": return yellow;
    case "cancelled": return gray;
    case "timeout": return magenta;
    default: return dim;
  }
}

/**
 * Format a status line item: colored glyph + padded status word.
 * Total width: 11 chars.
 */
export function statusCell(status: string): string {
  const color = statusColor(status);
  const glyph = statusGlyph(status);
  return color(`${glyph} ${escapeForDisplay(status).padEnd(9)}`);
}

// ── Metric name parser ─────────────────────────────────────────────

/**
 * Parse a persisted metric key `<name>{k=v,...}`.
 *
 * The writer persists unquoted `k=v` labels, so legacy bare values stay
 * supported; quoted values follow the Prometheus label grammar with escaped
 * `\\`, `\"` and `\n`. Malformed input yields the name and the labels parsed
 * so far instead of throwing.
 */
export function parseMetricKey(key: string): { name: string; labels: Record<string, string> } {
  const braceIdx = key.indexOf("{");
  if (braceIdx === -1) return { name: key, labels: {} };

  const name = key.slice(0, braceIdx);
  const endBrace = key.lastIndexOf("}");
  const labelsPart = key.slice(braceIdx + 1, endBrace > braceIdx ? endBrace : key.length);
  const labels: Record<string, string> = {};

  let i = 0;
  while (i < labelsPart.length) {
    while (i < labelsPart.length && (/[\s,]/.test(labelsPart[i]!))) i++;
    if (i >= labelsPart.length) break;
    const keyStart = i;
    while (i < labelsPart.length && labelsPart[i] !== "=" && labelsPart[i] !== ",") i++;
    if (i >= labelsPart.length || labelsPart[i] === ",") {
      i++;
      continue;
    }
    const labelKey = labelsPart.slice(keyStart, i).trim();
    i++; // consume '='
    while (i < labelsPart.length && /\s/.test(labelsPart[i]!)) i++;
    let value = "";
    if (labelsPart[i] === '"' || labelsPart[i] === "'") {
      const quote = labelsPart[i]!;
      i++;
      let closed = false;
      while (i < labelsPart.length) {
        const ch = labelsPart[i]!;
        if (ch === "\\") {
          const next = labelsPart[i + 1];
          if (next === undefined) {
            i++;
            break;
          }
          if (next === "n") value += "\n";
          else if (next === "r") value += "\r";
          else if (next === "t") value += "\t";
          else value += next;
          i += 2;
          continue;
        }
        if (ch === quote) {
          closed = true;
          i++;
          break;
        }
        value += ch;
        i++;
      }
      if (!closed) {
        // Malformed unterminated quote: keep the parsed prefix.
      }
      while (i < labelsPart.length && labelsPart[i] !== ",") i++;
    } else {
      const valueStart = i;
      while (i < labelsPart.length && labelsPart[i] !== ",") i++;
      value = labelsPart.slice(valueStart, i).trim();
    }
    if (labelKey !== "") labels[labelKey] = value;
    if (i < labelsPart.length && labelsPart[i] === ",") i++;
  }

  return { name, labels };
}

/**
 * Escape a label value per the Prometheus text exposition format. URL
 * userinfo is redacted before escaping so the exported label matches the
 * human-output credential contract; escaping stays grammar-valid.
 */
export function escapePromLabelValue(value: string): string {
  let out = "";
  for (const ch of redactCredentialsInText(value)) {
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else {
      const code = ch.codePointAt(0)!;
      if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
        out += `\\x${code.toString(16).padStart(2, "0").toUpperCase()}`;
      } else {
        out += ch;
      }
    }
  }
  return out;
}

/** Merge label records without mutating either input, preserving key order. */
export function mergeLabels(
  labels: Record<string, string>,
  extra: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(labels)) merged[key] = value;
  for (const [key, value] of Object.entries(extra)) merged[key] = value;
  return merged;
}

/**
 * Keep a label name inside the Prometheus label-name grammar. Credential-shaped
 * raw names are redacted before sanitization so userinfo cannot survive as a
 * mangled identifier.
 */
function promLabelName(raw: string): string {
  const sanitized = redactCredentialsInText(raw).replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(sanitized) ? sanitized : `_${sanitized}`;
}

export function formatPromLabels(labels: Record<string, string>): string {
  const keys = Object.keys(labels);
  if (keys.length === 0) return "";
  const used = new Set<string>();
  const parts = keys.map((k) => {
    const base = promLabelName(k);
    let safeKey = base;
    for (let suffix = 2; used.has(safeKey); suffix++) {
      safeKey = `${base}_${suffix}`;
    }
    used.add(safeKey);
    return `${safeKey}="${escapePromLabelValue(labels[k] ?? "")}"`;
  });
  return `{${parts.join(",")}}`;
}

// ── Histogram percentile computation ───────────────────────────────

export function histogramPercentile(
  buckets: Record<string, number>,
  count: number,
  pct: number,
): number {
  const threshold = count * pct;
  const sorted = Object.entries(buckets)
    .map(([k, v]) => [Number(k), v] as const)
    .sort((a, b) => a[0] - b[0]);

  let cumulative = 0;
  for (const [boundary, bucketCount] of sorted) {
    cumulative += bucketCount;
    if (cumulative >= threshold) return boundary;
  }
  return sorted.length > 0 ? sorted[sorted.length - 1][0] : 0;
}
