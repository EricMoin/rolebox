import {
  existsSync,
  lstatSync,
  readlinkSync,
  readdirSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  padDisplayEnd,
  progressBar,
  stripAnsi as canonicalStripAnsi,
} from "../utils/text-format.ts";
import { currentPalette } from "./support/color.ts";
import { writeStdoutLine } from "./support/output.ts";

// ── ANSI Colors ──────────────────────────────────────────────────
//
// Every style helper applies the shared color policy at call time: ANSI is
// emitted only when stdout is a TTY and NO_COLOR/CI/TERM=dumb are absent.
// Callers that own an explicit sink/policy (e.g. DownloadProgress) select a
// palette through `support/color.ts` instead.

export const bold = (s: string) => currentPalette().bold(s);
export const dim = (s: string) => currentPalette().dim(s);
export const red = (s: string) => currentPalette().red(s);
export const green = (s: string) => currentPalette().green(s);
export const yellow = (s: string) => currentPalette().yellow(s);
export const cyan = (s: string) => currentPalette().cyan(s);
export const magenta = (s: string) => currentPalette().magenta(s);
export const white = (s: string) => currentPalette().white(s);

// ── TUI Color Primitives ───────────────────────────────────────────

export const gray = (s: string) => currentPalette().gray(s);
export const soft = (s: string) => currentPalette().soft(s);
export const border = (s: string) => currentPalette().border(s);
export const sub = (s: string) => currentPalette().sub(s);
export const bright = (s: string) => currentPalette().bright(s);

// ── Status Symbols ───────────────────────────────────────────────

// Plain glyphs; callers apply the semantic color through the palette helpers.
export const SYM_OK = "✓";
export const SYM_FAIL = "✗";
export const SYM_WARN = "⚠";
export const SYM_ARROW = "→";
export const SYM_BULLET = "•";

// ── Phase Status Icons ────────────────────────────────────────────

export const SYM_DISPATCH = "▶";
export const SYM_AWAIT = "◷";
export const SYM_SUMMARIZE = "◆";
export const SYM_COMPLETE = "✓";
export const SYM_ERROR = "✗";
export const SYM_CANCELLED = "⊘";

// ── Health Indicators ─────────────────────────────────────────────

export const HLTH_OK = "●";
export const HLTH_DEGRADED = "●";
export const HLTH_ERROR = "●";

// ── Layout Helpers ───────────────────────────────────────────────

/**
 * Remove ANSI escape sequences (CSI, OSC and two-character escapes).
 *
 * One-line delegation to the canonical `stripAnsi` in `src/utils/text-format.ts`.
 */
export function stripAnsi(s: string): string {
  return canonicalStripAnsi(s);
}

/**
 * Pad with spaces on the right until `width` display columns are reached.
 *
 * One-line delegation to the canonical `padDisplayEnd`; never truncates.
 */
export function padEnd(s: string, width: number): string {
  return padDisplayEnd(s, width);
}

/**
 * Draw a filled progress bar. Useful for showing rounds/task completion.
 *
 * One-line delegation to the canonical `progressBar` (same ■/□ glyphs). A
 * non-positive `total` now renders an empty bar instead of a full one.
 *
 * @param current — completed count
 * @param total — total count
 * @param width — total character width of the bar (default 10)
 * @returns a visual bar like ■■■□□□□□□□ for 3/10
 */
export function bar(current: number, total: number, width = 10): string {
  return progressBar(current, total, width);
}

export function printHeader(title: string): void {
  writeStdoutLine("");
  writeStdoutLine(bold(title));
  writeStdoutLine(dim("─".repeat(50)));
}

export function printField(label: string, value: string, indent = 2): void {
  const prefix = " ".repeat(indent);
  const paddedLabel = (label + ":").padEnd(14);
  writeStdoutLine(`${prefix}${dim(paddedLabel)} ${value}`);
}

// ── Symlink Utilities ────────────────────────────────────────────

export interface SymlinkStatus {
  name: string;
  path: string;
  exists: boolean;
  isSymlink: boolean;
  target: string | null;
  targetExists: boolean;
}

export function checkSymlink(linkPath: string, name: string): SymlinkStatus {
  const result: SymlinkStatus = {
    name,
    path: linkPath,
    exists: false,
    isSymlink: false,
    target: null,
    targetExists: false,
  };

  if (!existsSync(linkPath) && !lstatExists(linkPath)) {
    return result;
  }

  result.exists = true;

  try {
    const stat = lstatSync(linkPath);
    result.isSymlink = stat.isSymbolicLink();
  } catch {
    // Best-effort — UI formatting should never crash
    return result;
  }

  if (result.isSymlink) {
    try {
      result.target = readlinkSync(linkPath);
      try {
        statSync(linkPath);
        result.targetExists = true;
      } catch {
        // Best-effort — UI formatting should never crash
        result.targetExists = false;
      }
    } catch {
      // Best-effort — UI formatting should never crash
      result.target = null;
    }
  } else {
    result.targetExists = true;
  }

  return result;
}

export function listSymlinks(dir: string, prefix?: string): SymlinkStatus[] {
  if (!existsSync(dir)) return [];

  const results: SymlinkStatus[] = [];
  try {
    const entries = readdirSync(dir);
    for (const entry of entries) {
      if (prefix && !entry.startsWith(prefix)) continue;
      const fullPath = join(dir, entry);
      results.push(checkSymlink(fullPath, entry));
    }
  } catch {
    // Best-effort — UI formatting should never crash
  }
  return results;
}

// ── Path Utilities ───────────────────────────────────────────────

/**
 * Replace the home directory prefix with `~` for human-readable display.
 */
export function shortenPath(p: string): string {
  const home = homedir();
  if (p.startsWith(home)) {
    return "~" + p.slice(home.length);
  }
  return p;
}

// ── Private ──────────────────────────────────────────────────────

function lstatExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}
