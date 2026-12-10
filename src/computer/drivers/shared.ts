/**
 * Small pure helpers the per-OS computer-use drivers share.
 *
 * Every function here is a pure transformation of its arguments: no helper
 * reads this host, so a plan built for another system is exactly the plan that
 * system's own command would receive.
 */

import type {
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
  ComputerPlanRefusal,
  ComputerRegion,
} from "../../platform/system/types.ts";

/** Stderr/stdout marker emitted by background scripts when the target/OS cannot deliver without host mouse/focus. */
export const BACKGROUND_FAILURE_MARKER = "ROLEBOX_BACKGROUND_UNSUPPORTED";

/** Marker a native capture guard throws when the captured geometry changed. */
export const SCREENSHOT_STALE_MARKER = "ROLEBOX_SCREENSHOT_STALE";

/** Construct a structured refusal indicating background delivery is unavailable (eligible for explicit `delivery: "auto"` fallback). */
export function backgroundRefusal(refusal: string): ComputerPlanRefusal {
  return { refusal, kind: "background_unsupported" };
}

/** Narrow a {@link ComputerPlanOrRefusal} to its normalized refusal, or `null` if it is a runnable plan. */
export function planRefusalOf(result: ComputerPlanOrRefusal): ComputerPlanRefusal | null {
  if (typeof result === "string") return { refusal: result, kind: "invalid_argument" };
  if ("refusal" in result) return result;
  return null;
}

/** Narrow a {@link ComputerPlanOrRefusal} to a runnable {@link ComputerPlan}. */
export function isComputerPlan(result: ComputerPlanOrRefusal): result is ComputerPlan {
  return typeof result !== "string" && !("refusal" in result);
}

/** One screen rectangle in whole pixels, as a capture helper takes it. */
export interface WholeRegion {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** One sentence naming what a region request must contain. */
export const REGION_REFUSAL =
  "a capture region needs a finite x and y and a width and height of at least one pixel (values are rounded to whole pixels).";

/**
 * Round a requested region to the whole pixels every capture helper takes.
 *
 * Returns `null` when the request cannot name a real rectangle, so a builder
 * answers with {@link REGION_REFUSAL} instead of handing a helper a
 * zero-width crop it would silently accept.
 */
export function wholeRegion(region: ComputerRegion): WholeRegion | null {
  const x = Math.round(region.x);
  const y = Math.round(region.y);
  const w = Math.round(region.w);
  const h = Math.round(region.h);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (w < 1 || h < 1) return null;
  return { x, y, w, h };
}

/** Quote one string for a POSIX shell as a single-quoted literal. */
export function shellQuote(text: string): string {
  return `'${text.split("'").join("'\\''")}'`;
}

/** Quote one string as a PowerShell single-quoted literal. */
export function powerShellQuote(text: string): string {
  return `'${text.split("'").join("''")}'`;
}

/**
 * Whether a requested window id can be one: the OS's own ids are positive
 * integers, and a fractional or negative value would be a caller mistake the
 * helper would report as a missing window instead.
 */
export function usableWindowId(windowId: number): boolean {
  return Number.isInteger(windowId) && windowId > 0;
}

// ── Shared input validation ───────────────────────────────────────────────

export type Validation<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly refusal: string };

type ClickRequest = Extract<ComputerInputRequest, { action: "click" }>;
type MoveRequest = Extract<ComputerInputRequest, { action: "move" }>;
type ScrollRequest = Extract<ComputerInputRequest, { action: "scroll" }>;
type DragRequest = Extract<ComputerInputRequest, { action: "drag" }>;
type TypeRequest = Extract<ComputerInputRequest, { action: "type" }>;

export interface NormalizedClick {
  readonly x: number;
  readonly y: number;
  readonly clicks: 1 | 2;
  readonly button: "left" | "right" | "middle";
}

export interface NormalizedPoint {
  readonly x: number;
  readonly y: number;
}

export interface NormalizedScroll {
  readonly direction: "up" | "down" | "left" | "right";
  readonly amount: number;
  readonly point: NormalizedPoint | null;
  readonly vertical: number;
  readonly horizontal: number;
}

export interface NormalizedDrag {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly durationMs: number;
}

export function normalizeClickInput(request: ClickRequest): Validation<NormalizedClick> {
  const x = Math.round(request.x);
  const y = Math.round(request.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, refusal: "click coordinates must be finite numbers." };
  }
  if (request.clicks !== 1 && request.clicks !== 2) {
    return { ok: false, refusal: "clicks must be 1 or 2." };
  }
  if (request.button !== "left" && request.button !== "right" && request.button !== "middle") {
    return { ok: false, refusal: "click button must be left, right or middle." };
  }
  return { ok: true, value: { x, y, clicks: request.clicks, button: request.button } };
}

export function normalizeMoveInput(request: MoveRequest): Validation<NormalizedPoint> {
  const x = Math.round(request.x);
  const y = Math.round(request.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, refusal: "pointer coordinates must be finite numbers." };
  }
  return { ok: true, value: { x, y } };
}

export function normalizeScrollInput(request: ScrollRequest): Validation<NormalizedScroll> {
  if (!["up", "down", "left", "right"].includes(request.direction)) {
    return { ok: false, refusal: "scroll direction must be up, down, left or right." };
  }
  if (!Number.isInteger(request.amount) || request.amount < 1 || request.amount > 100) {
    return { ok: false, refusal: "scroll amount must be a whole number from 1 to 100 wheel ticks." };
  }
  if ((request.x === undefined) !== (request.y === undefined)) {
    return { ok: false, refusal: "scroll coordinates must include both x and y." };
  }
  let point: NormalizedPoint | null = null;
  if (request.x !== undefined && request.y !== undefined) {
    if (!Number.isFinite(request.x) || !Number.isFinite(request.y)) {
      return { ok: false, refusal: "scroll coordinates must be finite numbers." };
    }
    point = { x: Math.round(request.x), y: Math.round(request.y) };
  }
  const direction = request.direction;
  const vertical = direction === "up" ? request.amount : direction === "down" ? -request.amount : 0;
  const horizontal = direction === "left" ? request.amount : direction === "right" ? -request.amount : 0;
  return {
    ok: true,
    value: { direction, amount: request.amount, point, vertical, horizontal },
  };
}

export function normalizeDragInput(request: DragRequest): Validation<NormalizedDrag> {
  const points = [request.fromX, request.fromY, request.toX, request.toY];
  if (!points.every(Number.isFinite)) {
    return { ok: false, refusal: "drag coordinates must be finite numbers." };
  }
  if (!Number.isInteger(request.durationMs) || request.durationMs < 100 || request.durationMs > 5000) {
    return { ok: false, refusal: "drag duration must be a whole number from 100 to 5000 milliseconds." };
  }
  const [fromX, fromY, toX, toY] = points.map(Math.round);
  return { ok: true, value: { fromX, fromY, toX, toY, durationMs: request.durationMs } };
}

export function validateTypeText(request: TypeRequest): string | undefined {
  return request.text.length === 0 ? "computer_type needs non-empty text." : undefined;
}

/** Validate every platform-independent request field for one input action. */
export function validateComputerInputRequest(request: ComputerInputRequest): string | undefined {
  switch (request.action) {
    case "click": {
      const normalized = normalizeClickInput(request);
      return normalized.ok ? undefined : normalized.refusal;
    }
    case "move": {
      const normalized = normalizeMoveInput(request);
      return normalized.ok ? undefined : normalized.refusal;
    }
    case "scroll": {
      const normalized = normalizeScrollInput(request);
      return normalized.ok ? undefined : normalized.refusal;
    }
    case "drag": {
      const normalized = normalizeDragInput(request);
      return normalized.ok ? undefined : normalized.refusal;
    }
    case "type":
      return validateTypeText(request);
    default:
      return undefined;
  }
}
