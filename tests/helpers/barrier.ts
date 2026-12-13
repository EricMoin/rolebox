/**
 * Cross-process barrier helpers: wait until marker files exist, with one
 * timeout policy, early child-exit detection and readable failures.
 *
 * Existing cross-process graph tests each carried their own polling loop; some
 * only reported missing markers after the full deadline even when the child had
 * already crashed. These helpers take an optional list of participating
 * processes/children and fail immediately when one finishes before the barrier,
 * naming the exit/signal or rejected completion promise alongside the still
 * missing markers.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

/** Default barrier deadline shared by cross-process tests. */
export const DEFAULT_BARRIER_TIMEOUT_MS = 15_000;
/** Default poll interval shared by cross-process tests. */
export const DEFAULT_BARRIER_POLL_INTERVAL_MS = 5;

export interface BarrierTarget {
  readonly path: string;
  /** Human-readable description used in errors. */
  readonly label?: string;
  /** Alias for `label`, matching existing graph helper call shapes. */
  readonly what?: string;
}

export type BarrierTargetInput = string | BarrierTarget;

export interface BarrierMarkerInput {
  readonly name: string;
  readonly label?: string;
  readonly what?: string;
}

/**
 * A participating child process. Either pass a Node `ChildProcess`-like object
 * (`exitCode`/`signalCode` properties, optional `done`), or a wrapper with
 * `label`/`id` plus a `done` promise that settles when the child exits (this is
 * the shape existing graph tests' `Child` helpers use). A settled `done`
 * promise before the barrier is reached is treated as an early exit.
 */
export interface BarrierChildProcess {
  readonly id?: string;
  readonly label?: string;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly signalCode?: NodeJS.Signals | null;
  readonly done?: Promise<unknown>;
  readonly exited?: boolean;
  /** Optional custom hook returning a description once the child has ended. */
  exitDescription?(): string | undefined;
}

export interface WaitForBarrierOptions {
  /** Deadline in milliseconds. Defaults to {@link DEFAULT_BARRIER_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Poll interval in milliseconds. Defaults to {@link DEFAULT_BARRIER_POLL_INTERVAL_MS}. */
  readonly pollIntervalMs?: number;
  /** Context prefix included in failure messages (e.g. "approval sweep barrier"). */
  readonly description?: string;
  /** Children expected to participate; an early exit fails the wait immediately. */
  readonly children?: readonly BarrierChildProcess[];
}

/** The barrier deadline passed without every marker appearing. */
export class BarrierTimeoutError extends Error {
  readonly timeoutMs: number;
  readonly missingPaths: readonly string[];
  readonly missingLabels: readonly string[];

  constructor(
    message: string,
    timeoutMs: number,
    missing: readonly NormalizedTarget[],
  ) {
    super(message);
    this.name = "BarrierTimeoutError";
    this.timeoutMs = timeoutMs;
    this.missingPaths = missing.map((target) => target.path);
    this.missingLabels = missing.map((target) => target.label);
  }
}

/** A participating child exited/finished before the barrier was reached. */
export class BarrierChildExitedError extends Error {
  readonly childLabel: string;
  readonly missingPaths: readonly string[];
  readonly missingLabels: readonly string[];

  constructor(
    message: string,
    childLabel: string,
    missing: readonly NormalizedTarget[],
  ) {
    super(message);
    this.name = "BarrierChildExitedError";
    this.childLabel = childLabel;
    this.missingPaths = missing.map((target) => target.path);
    this.missingLabels = missing.map((target) => target.label);
  }
}

interface NormalizedTarget {
  readonly path: string;
  readonly label: string;
}

interface ChildOutcome {
  state: "pending" | "fulfilled" | "rejected";
  value?: unknown;
  reason?: unknown;
}

interface NormalizedChild {
  readonly source: BarrierChildProcess;
  readonly label: string;
  readonly outcome: ChildOutcome;
}

function normalizeTarget(input: BarrierTargetInput): NormalizedTarget {
  if (typeof input === "string") return { path: input, label: input };
  const path = input.path;
  const label = input.label ?? input.what ?? path;
  return { path, label };
}

function normalizeMarker(dir: string, marker: BarrierMarkerInput | string): NormalizedTarget {
  if (typeof marker === "string") {
    const path = join(dir, marker);
    return { path, label: path };
  }
  const path = join(dir, marker.name);
  const label = marker.label ?? marker.what ?? marker.name;
  return { path, label };
}

function formatMissing(missing: readonly NormalizedTarget[]): string {
  return missing
    .map((target) => (target.label === target.path ? target.path : `${target.label} [${target.path}]`))
    .join(", ");
}

function formatValue(value: unknown, maxLength = 200): string {
  if (typeof value === "string") {
    return value.length > maxLength ? `${value.slice(0, maxLength)}…` : value;
  }
  if (value instanceof Error) {
    const message = `${value.name}: ${value.message}`;
    return message.length > maxLength ? `${message.slice(0, maxLength)}…` : message;
  }
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return String(value);
    return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized;
  } catch {
    return String(value);
  }
}

function normalizeChild(child: BarrierChildProcess, index: number): NormalizedChild {
  const label = child.label ?? child.id ?? (child.pid !== undefined ? `pid ${child.pid}` : `child #${index + 1}`);
  const outcome: ChildOutcome = { state: "pending" };
  if (child.done !== undefined) {
    child.done.then(
      (value) => {
        outcome.state = "fulfilled";
        outcome.value = value;
      },
      (reason) => {
        outcome.state = "rejected";
        outcome.reason = reason;
      },
    );
  }
  return { source: child, label, outcome };
}

/**
 * Describe why `child` has already ended, or `undefined` while it is still
 * running. Checks live ChildProcess fields first, then custom hooks, then the
 * completion promise.
 */
function childEndDescription(child: NormalizedChild): string | undefined {
  const source = child.source;
  const reasons: string[] = [];
  if (typeof source.exitCode === "number") {
    reasons.push(`exited with code ${source.exitCode}`);
  }
  if (source.signalCode !== undefined && source.signalCode !== null) {
    reasons.push(`was terminated by ${source.signalCode}`);
  }
  if (source.exited === true) {
    reasons.push("exited");
  }
  if (source.exitDescription !== undefined) {
    try {
      const custom = source.exitDescription();
      if (typeof custom === "string" && custom.trim().length > 0) reasons.push(custom);
    } catch (error) {
      reasons.push(`exitDescription() threw: ${formatValue(error)}`);
    }
  }
  if (child.outcome.state === "rejected") {
    reasons.push(`completion failed: ${formatValue(child.outcome.reason)}`);
  } else if (child.outcome.state === "fulfilled") {
    const value = child.outcome.value;
    const detail = value === undefined ? "" : ` (${formatValue(value)})`;
    reasons.push(`finished before the barrier${detail}`);
  }
  if (reasons.length === 0) return undefined;
  return `child ${child.label} ${reasons.join(" and ")}`;
}

function childStatusLine(child: NormalizedChild): string {
  const ended = childEndDescription(child);
  return ended ?? `child ${child.label} running`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateTiming(options: WaitForBarrierOptions): { timeoutMs: number; pollIntervalMs: number } {
  const timeoutMs = options.timeoutMs ?? DEFAULT_BARRIER_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`barrier timeoutMs must be a non-negative finite number, got ${String(timeoutMs)}`);
  }
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_BARRIER_POLL_INTERVAL_MS;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError(`barrier pollIntervalMs must be a positive finite number, got ${String(pollIntervalMs)}`);
  }
  return { timeoutMs, pollIntervalMs };
}

async function waitForTargets(
  targets: readonly NormalizedTarget[],
  options: WaitForBarrierOptions,
): Promise<void> {
  const { timeoutMs, pollIntervalMs } = validateTiming(options);
  const description = options.description ?? "cross-process barrier";
  const children = (options.children ?? []).map(normalizeChild);
  // Let already-settled `done` promises record their state before the first check.
  if (children.some((child) => child.source.done !== undefined)) await Promise.resolve();

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const missing = targets.filter((target) => !existsSync(target.path));
    if (missing.length === 0) return;

    for (const child of children) {
      const ended = childEndDescription(child);
      if (ended !== undefined) {
        throw new BarrierChildExitedError(
          `${description}: ${ended} while still missing: ${formatMissing(missing)}`,
          child.label,
          missing,
        );
      }
    }

    if (Date.now() >= deadline) {
      const childDetail = children.length === 0
        ? ""
        : `; children: ${children.map((child) => childStatusLine(child)).join("; ")}`;
      throw new BarrierTimeoutError(
        `${description} timed out after ${timeoutMs}ms; still missing: ${formatMissing(missing)}${childDetail}`,
        timeoutMs,
        missing,
      );
    }

    const remaining = deadline - Date.now();
    await sleep(Math.max(1, Math.min(pollIntervalMs, remaining)));
  }
}

/**
 * Wait until every path exists. Optional `children` are watched so a child that
 * exits/crashes before reaching the barrier fails the wait immediately with the
 * exit code/signal or rejection reason and the still-missing paths.
 */
export async function waitForFiles(
  paths: readonly BarrierTargetInput[],
  options: WaitForBarrierOptions = {},
): Promise<void> {
  await waitForTargets(paths.map(normalizeTarget), options);
}

/**
 * Wait until every marker exists under `dir`. Markers may be names relative to
 * `dir` or objects carrying a human-readable `label`/`what`.
 */
export async function waitForMarkers(
  dir: string,
  markers: readonly (string | BarrierMarkerInput)[],
  options: WaitForBarrierOptions = {},
): Promise<void> {
  await waitForTargets(markers.map((marker) => normalizeMarker(dir, marker)), options);
}
