/**
 * Bounded judge workspace evidence.
 *
 * Builds the workspace summary sent to the LLM judge. Selection and budget are
 * per-case (`judgeEvidence`); when absent the legacy path-sorted changed-file
 * summary is used byte-for-byte so old suites keep their behavior.
 */

import { environmentValueForms } from "./process-control.ts";
import type {
  BenchmarkFileSnapshot,
  BenchmarkJudgeEvidenceConfig,
  BenchmarkJudgeWorkspaceSummary,
  BenchmarkWorkspaceEvidence,
} from "./types.ts";

export const JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS = 16_384;
export const JUDGE_WORKSPACE_SUMMARY_MIN_CHARS = 1_024;
export const JUDGE_WORKSPACE_SUMMARY_MAX_CHARS = 65_536;

const MAX_SELECTED_PATHS = 64;
const TRUNCATION_MARKER = "\n[truncated]";

export interface JudgeWorkspaceSummaryInput {
  config: BenchmarkJudgeEvidenceConfig;
  /** Final captured workspace; selected unchanged files come from here. */
  workspace: BenchmarkFileSnapshot;
  /** Changed-file previews/kinds from `describeBenchmarkWorkspace`. */
  evidence?: BenchmarkWorkspaceEvidence;
  /** Allowed env values (defense in depth; the runner scans before grading). */
  redactValues?: readonly string[];
}

function decodeText(content: string): string | undefined {
  const bytes = Buffer.from(content, "base64");
  if (bytes.toString("base64") !== content) return undefined;
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text) ? undefined : text;
  } catch { return undefined; }
}

function normalizeBudget(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return JUDGE_WORKSPACE_SUMMARY_DEFAULT_CHARS;
  const integer = Math.trunc(requested);
  return Math.min(JUDGE_WORKSPACE_SUMMARY_MAX_CHARS, Math.max(JUDGE_WORKSPACE_SUMMARY_MIN_CHARS, integer));
}

function redactionForms(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  const unique = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    for (const form of environmentValueForms(value)) if (form.length > 0) unique.add(form);
  }
  return [...unique].sort((left, right) => right.length - left.length || (left < right ? -1 : left > right ? 1 : 0));
}

interface CandidateBlock {
  path: string;
  text: string;
  redacted: boolean;
}

function makeBlock(path: string, text: string, redact: (text: string) => { text: string; changed: boolean }): CandidateBlock {
  const redacted = redact(text);
  return { path, text: redacted.text, redacted: redacted.changed };
}

/** The original path-sorted changed-file summary, kept byte-for-byte. */
export function legacyWorkspaceSummary(evidence: BenchmarkWorkspaceEvidence): string | undefined {
  if (!evidence.changes.length) return undefined;
  return evidence.changes.map((change) => {
    const body = change.afterText ?? change.beforeText;
    return `${change.kind.toUpperCase()} ${change.path}${body ? `\n${body}` : ""}`;
  }).join("\n\n");
}

/**
 * Build the bounded, deterministic judge workspace summary. Selected paths are
 * emitted first in declaration order (including unchanged files), followed by
 * remaining changed files in path order; missing/binary selections become
 * explicit markers. All text is redacted before measuring the budget.
 */
export function buildJudgeWorkspaceSummary(input: JudgeWorkspaceSummaryInput): {
  summary?: string;
  evidence?: BenchmarkJudgeWorkspaceSummary;
} {
  const config = input.config;
  const budgetChars = normalizeBudget(config.summaryMaxChars);
  const includePaths = [...(config.includePaths ?? [])].slice(0, MAX_SELECTED_PATHS);
  const forms = redactionForms(input.redactValues);
  const redact = (text: string): { text: string; changed: boolean } => {
    let current = text;
    for (const form of forms) current = current.replaceAll(form, "[redacted]");
    return { text: current, changed: current !== text };
  };

  const files = new Map(input.workspace.files.map((file) => [file.path, file]));
  const missingPaths: string[] = [];
  const blocks: CandidateBlock[] = [];
  for (const path of includePaths) {
    const file = files.get(path);
    if (!file) {
      missingPaths.push(path);
      blocks.push(makeBlock(path, `MISSING ${path}`, redact));
      continue;
    }
    const text = decodeText(file.content);
    if (text === undefined) {
      blocks.push(makeBlock(path, `OMITTED ${path}`, redact));
      continue;
    }
    blocks.push(makeBlock(path, text.length > 0 ? `SELECTED ${path}\n${text}` : `SELECTED ${path}`, redact));
  }
  const selected = new Set(includePaths);
  for (const change of input.evidence?.changes ?? []) {
    if (selected.has(change.path)) continue;
    const body = change.afterText ?? change.beforeText;
    const marker = !body && change.contentOmitted ? "\n[content omitted]" : "";
    blocks.push(makeBlock(change.path, `${change.kind.toUpperCase()} ${change.path}${body ? `\n${body}` : marker}`, redact));
  }
  if (blocks.length === 0) return {};

  const includedPaths: string[] = [];
  let includedCount = 0;
  let omittedCount = 0;
  let truncated = false;
  let redacted = false;
  let summary = "";
  let stopped = false;
  for (const block of blocks) {
    if (stopped) { omittedCount += 1; continue; }
    const separator = summary.length > 0 ? "\n\n" : "";
    const availableTotal = budgetChars - summary.length - separator.length;
    if (block.text.length <= availableTotal) {
      summary += `${separator}${block.text}`;
      includedCount += 1;
      redacted ||= block.redacted;
      if (includedPaths.length < MAX_SELECTED_PATHS) includedPaths.push(block.path);
      continue;
    }
    truncated = true;
    if (availableTotal > 0) {
      let prefixBudget = availableTotal;
      let suffix = "";
      if (availableTotal > TRUNCATION_MARKER.length) {
        prefixBudget = availableTotal - TRUNCATION_MARKER.length;
        suffix = TRUNCATION_MARKER;
      }
      let prefix = block.text.slice(0, prefixBudget);
      if (prefix.length > 0) {
        const last = prefix.charCodeAt(prefix.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
      }
      if (prefix.length > 0 || suffix.length > 0) {
        summary += `${separator}${prefix}${suffix}`;
        includedCount += 1;
        redacted ||= block.redacted;
        if (includedPaths.length < MAX_SELECTED_PATHS) includedPaths.push(block.path);
      } else {
        omittedCount += 1;
      }
    } else {
      omittedCount += 1;
    }
    stopped = true;
  }
  if (summary.length === 0) return {};
  return {
    summary,
    evidence: {
      budgetChars,
      includePaths,
      includedPaths,
      missingPaths: missingPaths.slice(0, MAX_SELECTED_PATHS),
      includedCount,
      omittedCount,
      truncated,
      redacted,
    },
  };
}
