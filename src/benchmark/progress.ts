/**
 * Bounded worker → parent incremental progress channel.
 *
 * The worker atomically rewrites one strictly bounded progress.json in its
 * private control root. The parent polls it, accepts only strictly valid
 * snapshots with a higher sequence and keeps the last valid snapshot across
 * corrupt writes and worker termination. Snapshots carry phases, timestamps,
 * counters and bounded model-output previews only — never prompts, tool
 * arguments, paths, ids or environment values.
 */

import { constants } from "node:fs";
import { open, rename, writeFile } from "node:fs/promises";
import { z } from "zod";
import { environmentValueForms } from "./process-control.ts";
import type {
  BenchmarkProgressEvent,
  BenchmarkProgressEvidence,
  BenchmarkProgressPhase,
  BenchmarkProgressSnapshot,
  BenchmarkUsage,
} from "./types.ts";
import { benchmarkUsageSchema, parseBenchmarkUsage } from "./usage.ts";

export const PROGRESS_MAX_BYTES = 262_144;
export const PROGRESS_TURN_PREVIEW_CHARS = 16_384;
export const PROGRESS_TOTAL_PREVIEW_CHARS = 49_152;
export const PROGRESS_MAX_TURNS = 20;
export const PROGRESS_INTERVAL_MS = 250;
export const PROGRESS_INVENTORY_MS = 1_000;
export const PROGRESS_ACTIVITY_MAX = 1_000_000;
export const PROGRESS_EVIDENCE_MIN_STALL_TIMEOUT_MS = 1_000;
export const PROGRESS_EVIDENCE_MAX_STALL_TIMEOUT_MS = 3_600_000;
export const PROGRESS_PHASES: readonly BenchmarkProgressPhase[] = ["boot", "activate", "drive", "settle", "teardown"];

const phaseSet = new Set<string>(PROGRESS_PHASES);

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoundedCount(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value)
    && value >= 0 && value <= 8_640_000_000_000_000;
}

function clampCount(value: number, maximum = PROGRESS_ACTIVITY_MAX): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.min(maximum, Math.floor(value));
}

function clampPair(pair: { total: number; active: number }): { total: number; active: number } {
  const total = clampCount(pair.total);
  const active = Math.min(total, clampCount(pair.active));
  return { total, active };
}

function normalizeActivity(activity: BenchmarkProgressSnapshot["activity"]): BenchmarkProgressSnapshot["activity"] {
  if (!activity) return undefined;
  return {
    graphs: clampPair(activity.graphs),
    nodes: clampPair(activity.nodes),
    loops: clampPair(activity.loops),
    teams: clampPair(activity.teams),
    agents: clampPair(activity.agents),
  };
}

export interface ProgressSnapshotInput {
  sequence: number;
  phase: BenchmarkProgressPhase;
  elapsedMs: number;
  heartbeatAt: number;
  lastActivityAt: number;
  turnStarted: number;
  turnCompleted: number;
  /** Completed driven-turn outputs (full text; trimmed to the preview budget). */
  turnOutputs: readonly { index: number; output: string }[];
  currentTurn?: { index: number; output: string };
  usage: BenchmarkUsage;
  activity?: BenchmarkProgressSnapshot["activity"];
}

export type ProgressSnapshotDraft = Omit<ProgressSnapshotInput, "sequence" | "heartbeatAt">;

function trimPreviews(
  draft: ProgressSnapshotDraft,
  totalBudget: number,
  perTurnBudget: number,
): Pick<BenchmarkProgressSnapshot, "turns" | "currentTurn"> {
  let used = 0;
  let truncated = false;
  const outputs: BenchmarkProgressSnapshot["turns"]["outputs"] = [];
  for (const [position, turn] of draft.turnOutputs.entries()) {
    if (position >= PROGRESS_MAX_TURNS || position >= 20) {
      truncated = true;
      break;
    }
    if (turn.index !== position) {
      truncated = true;
      break;
    }
    const remaining = Math.min(perTurnBudget, totalBudget - used);
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const clipped = turn.output.length > remaining;
    const output = clipped ? turn.output.slice(0, remaining) : turn.output;
    if (clipped) truncated = true;
    used += output.length;
    outputs.push({ index: position, output, truncated: clipped });
    if (clipped) {
      truncated = true;
      break;
    }
  }
  let currentTurn: BenchmarkProgressSnapshot["currentTurn"];
  if (!truncated && draft.currentTurn !== undefined && draft.currentTurn.output.length > 0
    && draft.currentTurn.index === outputs.length && draft.currentTurn.index < 20) {
    const remaining = Math.min(perTurnBudget, totalBudget - used);
    if (remaining > 0) {
      const clipped = draft.currentTurn.output.length > remaining;
      const output = clipped ? draft.currentTurn.output.slice(0, remaining) : draft.currentTurn.output;
      currentTurn = { index: draft.currentTurn.index, output, truncated: clipped };
    }
  }
  const started = Math.min(PROGRESS_MAX_TURNS, clampCount(draft.turnStarted, PROGRESS_MAX_TURNS));
  const completed = Math.min(started, clampCount(draft.turnCompleted, PROGRESS_MAX_TURNS));
  return {
    turns: { started, completed, outputs, truncated },
    ...(currentTurn !== undefined ? { currentTurn } : {}),
  };
}

/** Build one bounded snapshot; trims previews until the serialized JSON fits. */
export function buildProgressSnapshot(input: ProgressSnapshotInput): BenchmarkProgressSnapshot {
  const draft: ProgressSnapshotDraft = {
    phase: input.phase,
    elapsedMs: Math.max(0, Number.isFinite(input.elapsedMs) ? Math.trunc(input.elapsedMs) : 0),
    lastActivityAt: Math.trunc(input.lastActivityAt),
    turnStarted: input.turnStarted,
    turnCompleted: input.turnCompleted,
    turnOutputs: input.turnOutputs,
    ...(input.currentTurn !== undefined ? { currentTurn: input.currentTurn } : {}),
    usage: input.usage,
    ...(input.activity !== undefined && normalizeActivity(input.activity) !== undefined
      ? { activity: normalizeActivity(input.activity) }
      : {}),
  };
  let totalBudget = PROGRESS_TOTAL_PREVIEW_CHARS;
  for (let attempt = 0; attempt < 24; attempt++) {
    const preview = trimPreviews(draft, totalBudget, PROGRESS_TURN_PREVIEW_CHARS);
    const snapshot: BenchmarkProgressSnapshot = {
      version: 1,
      sequence: input.sequence,
      phase: input.phase,
      elapsedMs: draft.elapsedMs,
      heartbeatAt: Math.trunc(input.heartbeatAt),
      lastActivityAt: draft.lastActivityAt,
      turns: preview.turns,
      ...(preview.currentTurn !== undefined ? { currentTurn: preview.currentTurn } : {}),
      usage: input.usage,
      ...(draft.activity !== undefined ? { activity: draft.activity } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") <= PROGRESS_MAX_BYTES) return snapshot;
    totalBudget = Math.floor(totalBudget / 2);
    if (totalBudget === 0) {
      const minimal = trimPreviews({ ...draft, turnOutputs: [], currentTurn: undefined }, 0, 0);
      return {
        version: 1,
        sequence: input.sequence,
        phase: input.phase,
        elapsedMs: draft.elapsedMs,
        heartbeatAt: Math.trunc(input.heartbeatAt),
        lastActivityAt: draft.lastActivityAt,
        turns: minimal.turns,
        usage: input.usage,
        ...(draft.activity !== undefined ? { activity: draft.activity } : {}),
      };
    }
  }
  const fallback = trimPreviews({ ...draft, turnOutputs: [], currentTurn: undefined }, 0, 0);
  return {
    version: 1,
    sequence: input.sequence,
    phase: input.phase,
    elapsedMs: draft.elapsedMs,
    heartbeatAt: Math.trunc(input.heartbeatAt),
    lastActivityAt: draft.lastActivityAt,
    turns: fallback.turns,
    usage: input.usage,
    ...(draft.activity !== undefined ? { activity: draft.activity } : {}),
  };
}

function parseActivity(value: unknown): BenchmarkProgressSnapshot["activity"] | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) return undefined;
  const keys = ["graphs", "nodes", "loops", "teams", "agents"];
  if (Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) return undefined;
  const readPair = (pair: unknown): { total: number; active: number } | undefined => {
    if (!isObject(pair)) return undefined;
    if (Object.keys(pair).length !== 2 || !Object.hasOwn(pair, "total") || !Object.hasOwn(pair, "active")) return undefined;
    if (!isBoundedCount(pair.total, PROGRESS_ACTIVITY_MAX) || !isBoundedCount(pair.active, PROGRESS_ACTIVITY_MAX)) return undefined;
    if (pair.active > pair.total) return undefined;
    return { total: pair.total, active: pair.active };
  };
  const graphs = readPair(value.graphs);
  const nodes = readPair(value.nodes);
  const loops = readPair(value.loops);
  const teams = readPair(value.teams);
  const agents = readPair(value.agents);
  if (!graphs || !nodes || !loops || !teams || !agents) return undefined;
  return { graphs, nodes, loops, teams, agents };
}

/** Strict bounded snapshot parser; unknown keys and out-of-bounds values reject. */
export function parseProgressSnapshot(value: unknown): BenchmarkProgressSnapshot | undefined {
  if (!isObject(value)) return undefined;
  if (value.version !== 1) return undefined;
  if (!isBoundedCount(value.sequence, Number.MAX_SAFE_INTEGER) || value.sequence < 1) return undefined;
  if (typeof value.phase !== "string" || !phaseSet.has(value.phase)) return undefined;
  if (!isBoundedCount(value.elapsedMs, Number.MAX_SAFE_INTEGER)) return undefined;
  if (!isTimestamp(value.heartbeatAt) || !isTimestamp(value.lastActivityAt)) return undefined;
  const allowedKeys = ["version", "sequence", "phase", "elapsedMs", "heartbeatAt", "lastActivityAt", "turns", "currentTurn", "usage", "activity"];
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) return undefined;
  if (!isObject(value.turns)) return undefined;
  const turns = value.turns;
  if (Object.keys(turns).length !== 4 || !["started", "completed", "outputs", "truncated"].every((key) => Object.hasOwn(turns, key))) return undefined;
  if (!isBoundedCount(turns.started, PROGRESS_MAX_TURNS) || !isBoundedCount(turns.completed, PROGRESS_MAX_TURNS)) return undefined;
  if (turns.completed > turns.started) return undefined;
  if (typeof turns.truncated !== "boolean") return undefined;
  if (!Array.isArray(turns.outputs) || turns.outputs.length > PROGRESS_MAX_TURNS) return undefined;
  const outputs: BenchmarkProgressSnapshot["turns"]["outputs"] = [];
  let totalChars = 0;
  for (const [position, item] of turns.outputs.entries()) {
    if (!isObject(item)) return undefined;
    if (Object.keys(item).length !== 3 || !["index", "output", "truncated"].every((key) => Object.hasOwn(item, key))) return undefined;
    if (item.index !== position || typeof item.output !== "string" || typeof item.truncated !== "boolean") return undefined;
    if (item.output.length > PROGRESS_TURN_PREVIEW_CHARS) return undefined;
    totalChars += item.output.length;
    if (totalChars > PROGRESS_TOTAL_PREVIEW_CHARS) return undefined;
    outputs.push({ index: position, output: item.output, truncated: item.truncated });
  }
  if (outputs.length > turns.started) return undefined;
  let currentTurn: BenchmarkProgressSnapshot["currentTurn"];
  if (value.currentTurn !== undefined) {
    if (turns.truncated) return undefined;
    if (!isObject(value.currentTurn)) return undefined;
    const item = value.currentTurn;
    if (Object.keys(item).length !== 3 || !["index", "output", "truncated"].every((key) => Object.hasOwn(item, key))) return undefined;
    if (item.index !== outputs.length || outputs.length >= PROGRESS_MAX_TURNS || typeof item.output !== "string"
      || typeof item.truncated !== "boolean") return undefined;
    if (item.output.length > PROGRESS_TURN_PREVIEW_CHARS) return undefined;
    totalChars += item.output.length;
    if (totalChars > PROGRESS_TOTAL_PREVIEW_CHARS) return undefined;
    currentTurn = { index: outputs.length, output: item.output, truncated: item.truncated };
  }
  if (!isObject(value.usage)
    || Object.keys(value.usage).some((key) => !["inputTokens", "outputTokens", "costUsd", "source", "coverage"].includes(key))) {
    return undefined;
  }
  const usage = parseBenchmarkUsage(value.usage);
  if (!usage) return undefined;
  const activity = parseActivity(value.activity);
  if (value.activity !== undefined && activity === undefined) return undefined;
  const snapshot: BenchmarkProgressSnapshot = {
    version: 1,
    sequence: value.sequence,
    phase: value.phase as BenchmarkProgressPhase,
    elapsedMs: value.elapsedMs,
    heartbeatAt: value.heartbeatAt,
    lastActivityAt: value.lastActivityAt,
    turns: { started: turns.started, completed: turns.completed, outputs, truncated: turns.truncated },
    ...(currentTurn !== undefined ? { currentTurn } : {}),
    usage,
    ...(activity !== undefined ? { activity } : {}),
  };
  return snapshot;
}

/** Redact allowed environment value forms from snapshot previews (parent-side). */
export function redactProgressSnapshot(
  snapshot: BenchmarkProgressSnapshot,
  values: readonly string[],
): BenchmarkProgressSnapshot {
  if (values.length === 0) return snapshot;
  const redact = (text: string): string => {
    let output = text;
    for (const value of values) {
      for (const form of environmentValueForms(value)) output = output.replaceAll(form, "[redacted]");
    }
    return output;
  };
  const outputs = snapshot.turns.outputs.map((turn) => ({ ...turn, output: redact(turn.output) }));
  const currentTurn = snapshot.currentTurn === undefined
    ? undefined
    : { ...snapshot.currentTurn, output: redact(snapshot.currentTurn.output) };
  return {
    ...snapshot,
    turns: { ...snapshot.turns, outputs },
    ...(currentTurn !== undefined ? { currentTurn } : {}),
  };
}

/** Bounded read of one progress snapshot; any failure returns undefined. */
export async function readProgressSnapshot(path: string): Promise<BenchmarkProgressSnapshot | undefined> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > PROGRESS_MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(PROGRESS_MAX_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const read = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    if (offset > PROGRESS_MAX_BYTES || offset !== info.size) return undefined;
    return parseProgressSnapshot(JSON.parse(buffer.subarray(0, offset).toString("utf8")));
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface ProgressSnapshotProvider {
  (): ProgressSnapshotDraft | undefined;
}

/**
 * Per-worker atomic snapshot writer. One serialized write at a time; a write
 * requested while one is running coalesces into the next newest snapshot.
 */
export class ProgressWriter {
  private provider: ProgressSnapshotProvider | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private writing = false;
  private dirty = false;
  private pending: Promise<void> | undefined;
  private sequence = 0;
  private stopped = false;
  private readonly intervalMs: number;

  constructor(
    readonly path: string,
    options: { intervalMs?: number; now?: () => number } = {},
  ) {
    this.intervalMs = options.intervalMs ?? PROGRESS_INTERVAL_MS;
    this.now = options.now ?? Date.now;
  }

  private readonly now: () => number;

  setProvider(provider: ProgressSnapshotProvider): void {
    this.provider = provider;
  }

  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => this.requestWrite(), this.intervalMs);
    this.timer.unref?.();
  }

  /** Request an immediate write; coalesced with an in-flight write. */
  requestWrite(): void {
    if (this.stopped) return;
    this.dirty = true;
    this.kick();
  }

  private kick(): void {
    if (this.pending !== undefined) return;
    this.pending = this.drain().finally(() => {
      this.pending = undefined;
      if (this.dirty && !this.stopped) this.kick();
    });
  }

  private async drain(): Promise<void> {
    if (this.writing) return;
    this.writing = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        const provider = this.provider;
        if (!provider) break;
        const draft = provider();
        if (!draft) continue;
        const sequence = ++this.sequence;
        const snapshot = buildProgressSnapshot({ ...draft, sequence, heartbeatAt: this.now() });
        const serialized = `${JSON.stringify(snapshot)}\n`;
        if (Buffer.byteLength(serialized, "utf8") > PROGRESS_MAX_BYTES) continue;
        const temporary = `${this.path}.${process.pid}.tmp`;
        try {
          await writeFile(temporary, serialized, { mode: 0o600 });
          await rename(temporary, this.path);
        } catch {
          // Best effort: a missing/failed snapshot only loses observability.
        }
      }
    } finally {
      this.writing = false;
    }
  }

  /** Clear the timer and flush the newest snapshot before the worker exits. */
  async stop(): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.dirty = true;
    this.kick();
    while (this.pending !== undefined) await this.pending;
    this.stopped = true;
    this.provider = undefined;
  }
}

/** Effective stall-observation threshold for a suite or its run config. */
export function effectiveStallTimeoutMs(
  input: { timeoutMs: number; stallTimeoutMs?: number } | { run: { timeoutMs: number; stallTimeoutMs?: number } },
): number {
  const run = "run" in input ? input.run : input;
  return run.stallTimeoutMs ?? Math.min(run.timeoutMs, 60_000);
}

/** Observational stall predicate: heartbeat/snapshot silence or host-activity silence. */
export function isStalled(input: {
  now: number;
  startedAt: number;
  lastAcceptedAt: number;
  lastSnapshot?: BenchmarkProgressSnapshot;
  stallTimeoutMs: number;
}): boolean {
  const lastObserved = Math.max(input.startedAt, input.lastAcceptedAt);
  if (input.now - lastObserved > input.stallTimeoutMs) return true;
  if (input.lastSnapshot !== undefined && input.now - input.lastSnapshot.lastActivityAt > input.stallTimeoutMs) return true;
  return false;
}

export interface ProgressEvidenceInput {
  snapshots: number;
  lastSnapshot?: BenchmarkProgressSnapshot;
  stalled: boolean;
  stallTimeoutMs: number;
}

/**
 * Raw parent-observed evidence projection. The worker result keeps the actual
 * effective threshold used for stall observation, including sub-second values.
 */
export function observedProgressEvidence(input: ProgressEvidenceInput): BenchmarkProgressEvidence | undefined {
  if (input.snapshots === 0 && !input.stalled) return undefined;
  const last = input.snapshots > 0 && input.lastSnapshot !== undefined
    ? {
      phase: input.lastSnapshot.phase,
      elapsedMs: input.lastSnapshot.elapsedMs,
      heartbeatAt: new Date(input.lastSnapshot.heartbeatAt).toISOString(),
      lastActivityAt: new Date(input.lastSnapshot.lastActivityAt).toISOString(),
      turns: { started: input.lastSnapshot.turns.started, completed: input.lastSnapshot.turns.completed },
      ...(input.lastSnapshot.activity !== undefined ? { activity: input.lastSnapshot.activity } : {}),
      usage: input.lastSnapshot.usage,
    }
    : undefined;
  return {
    snapshots: input.snapshots,
    ...(last !== undefined ? { last } : {}),
    stalled: input.stalled,
    stallTimeoutMs: input.stallTimeoutMs,
  };
}

/** Clamp a persisted evidence threshold into the report schema's range. */
export function normalizeProgressEvidence(evidence: BenchmarkProgressEvidence): BenchmarkProgressEvidence {
  const threshold = Number.isFinite(evidence.stallTimeoutMs)
    ? Math.trunc(evidence.stallTimeoutMs)
    : PROGRESS_EVIDENCE_MIN_STALL_TIMEOUT_MS;
  const stallTimeoutMs = Math.min(
    PROGRESS_EVIDENCE_MAX_STALL_TIMEOUT_MS,
    Math.max(PROGRESS_EVIDENCE_MIN_STALL_TIMEOUT_MS, threshold),
  );
  return stallTimeoutMs === evidence.stallTimeoutMs ? evidence : { ...evidence, stallTimeoutMs };
}

/** Project the report-safe parent-observed summary. */
export function progressEvidence(input: ProgressEvidenceInput): BenchmarkProgressEvidence | undefined {
  const evidence = observedProgressEvidence(input);
  return evidence === undefined ? undefined : normalizeProgressEvidence(evidence);
}

function formatUsage(usage: BenchmarkUsage): string {
  const coverage = usage.coverage;
  if (coverage?.status === "none") return "no model calls";
  if (coverage?.status === "unknown" || (coverage === undefined && usage.source !== "host")) return "usage unknown";
  const input = usage.inputTokens ?? "?";
  const output = usage.outputTokens ?? "?";
  return coverage?.status === "partial"
    ? `usage in=${input} out=${output} (partial)`
    : `usage in=${input} out=${output}`;
}

/** One bounded, prompt-free CLI progress line. */
export function formatProgressLine(event: BenchmarkProgressEvent, stallTimeoutMs = 60_000): string {
  const prefix = `${event.trialId}${event.candidateId !== undefined ? ` ${event.candidateId}` : ""} ${event.caseId} #${event.repetition + 1}: `;
  const stalled = event.stalled ? `; STALLED > ${stallTimeoutMs}ms` : "";
  const snapshot = event.snapshot;
  let body: string;
  if (snapshot === undefined) {
    body = `no heartbeat ${(event.elapsedMs / 1_000).toFixed(1)}s${stalled}`;
  } else {
    const parts = [
      `${snapshot.phase} ${(snapshot.elapsedMs / 1_000).toFixed(1)}s`,
      `turns ${snapshot.turns.started}/${snapshot.turns.completed}`,
    ];
    if (snapshot.activity !== undefined) {
      const { graphs, loops, teams, agents } = snapshot.activity;
      parts.push(`graphs ${graphs.active}/${graphs.total} active`);
      parts.push(`loops ${loops.active}/${loops.total}`);
      parts.push(`teams ${teams.active}/${teams.total}`);
      parts.push(`agents ${agents.active}/${agents.total} active`);
    }
    parts.push(formatUsage(snapshot.usage));
    body = `${parts.join("; ")}${stalled}`;
  }
  return `${prefix}${body}`.slice(0, 512);
}

/** Alias matching the architecture name for the evidence projection helper. */
export const summarizeProgressEvidence = progressEvidence;

/** Zod schemas for report validation (evidence subset only). */
const activityPairSchema = z.object({
  total: z.number().int().nonnegative().max(PROGRESS_ACTIVITY_MAX),
  active: z.number().int().nonnegative().max(PROGRESS_ACTIVITY_MAX),
}).strict().refine((pair) => pair.active <= pair.total, "activity active cannot exceed total");

const activitySchema = z.object({
  graphs: activityPairSchema,
  nodes: activityPairSchema,
  loops: activityPairSchema,
  teams: activityPairSchema,
  agents: activityPairSchema,
}).strict();

const progressLastSchema = z.object({
  phase: z.enum(["boot", "activate", "drive", "settle", "teardown"]),
  elapsedMs: z.number().int().nonnegative(),
  heartbeatAt: z.string().datetime(),
  lastActivityAt: z.string().datetime(),
  turns: z.object({
    started: z.number().int().min(0).max(PROGRESS_MAX_TURNS),
    completed: z.number().int().min(0).max(PROGRESS_MAX_TURNS),
  }).strict().refine((turns) => turns.completed <= turns.started, "turn completion exceeds starts"),
  activity: activitySchema.optional(),
  usage: benchmarkUsageSchema,
}).strict();

export const benchmarkProgressEvidenceSchema = z.object({
  snapshots: z.number().int().min(0).max(1_000_000),
  last: progressLastSchema.optional(),
  stalled: z.boolean(),
  stallTimeoutMs: z.number().int()
    .min(PROGRESS_EVIDENCE_MIN_STALL_TIMEOUT_MS)
    .max(PROGRESS_EVIDENCE_MAX_STALL_TIMEOUT_MS),
}).strict().superRefine((evidence, context) => {
  if (evidence.snapshots > 0 && evidence.last === undefined) {
    context.addIssue({ code: "custom", message: "Progress evidence with snapshots requires a last summary" });
  }
  if (evidence.snapshots === 0 && evidence.last !== undefined) {
    context.addIssue({ code: "custom", message: "Progress evidence without snapshots must not carry a last summary" });
  }
});
