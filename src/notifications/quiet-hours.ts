// ── Quiet Hours / Do-Not-Disturb Evaluation ──────────────────────────

import { createSubLogger } from "../logger.ts";
import type { QuietHoursConfig, QuietHoursRange } from "./types.ts";
import type { Logger } from "../logger.ts";
import type { ILogObj } from "../logger.ts";

const log: Logger<ILogObj> = createSubLogger("quiet-hours");

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

// ── Helpers ──────────────────────────────────────────────────────────

/**
 * Parse a "HH:MM" time string into minutes since midnight.
 * Returns -1 on parse failure (invalid format, out-of-range values).
 */
function parseTimeToMinutes(time: string): number {
  if (typeof time !== "string") return -1;
  const trimmed = time.trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (!match) return -1;

  const hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);

  if (hours < 0 || hours > 23) return -1;
  if (minutes < 0 || minutes > 59) return -1;

  return hours * 60 + minutes;
}

interface WallDate {
  year: number;
  month: number;
  day: number;
}

interface WallTime extends WallDate {
  hour: number;
  minute: number;
}

interface TimeZoneClock {
  now(date: Date): WallTime;
  toDate(wall: WallTime): Date;
}

const localClock: TimeZoneClock = {
  now(date) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
    };
  },
  toDate(wall) {
    return new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
  },
};

const clockCache = new Map<string, TimeZoneClock>();
const invalidTimezonesWarned = new Set<string>();

function createClock(timeZone: string | undefined): TimeZoneClock {
  if (!timeZone) return localClock;
  const cached = clockCache.get(timeZone);
  if (cached) return cached;

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    if (!invalidTimezonesWarned.has(timeZone)) {
      invalidTimezonesWarned.add(timeZone);
      log.warn(`Unrecognized timezone: "${timeZone}"; falling back to local time`);
    }
    clockCache.set(timeZone, localClock);
    return localClock;
  }

  const fields = (date: Date): Record<string, string> => {
    const result: Record<string, string> = {};
    for (const part of formatter.formatToParts(date)) {
      if (part.type !== "literal") result[part.type] = part.value;
    }
    return result;
  };

  const clock: TimeZoneClock = {
    now(date) {
      const p = fields(date);
      return {
        year: parseInt(p.year ?? "0", 10),
        month: parseInt(p.month ?? "1", 10),
        day: parseInt(p.day ?? "1", 10),
        hour: parseInt(p.hour ?? "0", 10),
        minute: parseInt(p.minute ?? "0", 10),
      };
    },
    toDate(wall) {
      const target = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
      let instant = target;
      // Converge on the instant whose local wall time equals the target
      // (handles daylight-saving offsets).
      for (let i = 0; i < 4; i++) {
        const actual = clock.now(new Date(instant));
        const actualUtc = Date.UTC(actual.year, actual.month - 1, actual.day, actual.hour, actual.minute, 0, 0);
        const delta = actualUtc - target;
        if (delta === 0) break;
        instant -= delta;
      }
      return new Date(instant);
    },
  };
  clockCache.set(timeZone, clock);
  return clock;
}

function addDays(date: WallDate, days: number): WallDate {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function dayName(date: WallDate): string {
  return DAY_NAMES[new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay()]!;
}

function dayIncluded(range: QuietHoursRange, date: WallDate): boolean {
  if (!range.days || range.days.length === 0) return true;
  const name = dayName(date).toLowerCase();
  return range.days.some(day => day.toLowerCase() === name);
}

type RangeEvaluation =
  | { readonly active: false }
  | { readonly active: true; readonly startMinutes: number; readonly endMinutes: number; readonly crossOver: boolean };

function evaluateRange(
  range: QuietHoursRange,
  wall: WallTime,
): RangeEvaluation {
  const startMinutes = parseTimeToMinutes(range.start);
  const endMinutes = parseTimeToMinutes(range.end);
  if (startMinutes < 0 || endMinutes < 0) return { active: false };

  if (startMinutes === endMinutes) {
    return dayIncluded(range, wall)
      ? { active: true, startMinutes, endMinutes, crossOver: true }
      : { active: false };
  }

  const minutes = wall.hour * 60 + wall.minute;
  if (endMinutes > startMinutes) {
    return dayIncluded(range, wall) && minutes >= startMinutes && minutes < endMinutes
      ? { active: true, startMinutes, endMinutes, crossOver: false }
      : { active: false };
  }

  // Midnight crossover: the early-morning tail belongs to the previous day's
  // range, so its day filter is evaluated against yesterday.
  const previous = addDays(wall, -1);
  const inEvening = minutes >= startMinutes && dayIncluded(range, wall);
  const inMorning = minutes < endMinutes && dayIncluded(range, previous);
  return inEvening || inMorning
    ? { active: true, startMinutes, endMinutes, crossOver: true }
    : { active: false };
}

// ── QuietHours Class ─────────────────────────────────────────────────

/**
 * Evaluates do-not-disturb / quiet-hours conditions from a config.
 *
 * - If config is undefined or `enabled: false`, all checks return `false`
 *   (never quiet).
 * - Supports per-range day-of-week filtering (the day filter applies to the
 *   day the range starts; midnight-crossover ranges include the next morning).
 * - Supports midnight-crossover ranges (e.g., 22:00–07:00).
 * - Supports timezone-aware evaluation via one cached `Intl.DateTimeFormat`.
 */
export class QuietHours {
  private config?: QuietHoursConfig;
  private readonly clock: TimeZoneClock;

  constructor(config?: QuietHoursConfig) {
    this.config = config;
    this.clock = createClock(config?.timezone);
  }

  // ── Public API ───────────────────────────────────────────────────

  /**
   * Check if the given time (default: now) falls within any configured
   * quiet range.
   */
  isQuiet(now?: Date): boolean {
    const config = this.config;
    if (!config || !config.enabled) return false;
    if (!config.ranges || config.ranges.length === 0) return false;

    const wall = this.clock.now(now ?? new Date());
    for (const range of config.ranges) {
      const evaluation = evaluateRange(range, wall);
      if (evaluation.active) return true;
      if (parseTimeToMinutes(range.start) < 0 || parseTimeToMinutes(range.end) < 0) {
        log.warn(
          `Invalid time format in quiet hours range: start="${range.start}", end="${range.end}"`,
        );
      }
    }
    return false;
  }

  /**
   * Return the Date when the currently active quiet period ends.
   * Returns `null` if not currently quiet. Overlapping active ranges end at the
   * latest of their end instants. For a full-day range (start === end) the end
   * is that boundary on the following local day.
   */
  nextActiveTime(now?: Date): Date | null {
    const config = this.config;
    if (!config || !config.enabled) return null;
    if (!config.ranges || config.ranges.length === 0) return null;

    const base = now ?? new Date();
    const wall = this.clock.now(base);
    let latest: Date | null = null;

    for (const range of config.ranges) {
      const evaluation = evaluateRange(range, wall);
      if (!evaluation.active) continue;

      const endHour = Math.floor(evaluation.endMinutes / 60);
      const endMinute = evaluation.endMinutes % 60;
      let endWall: WallTime;
      if (evaluation.startMinutes === evaluation.endMinutes) {
        endWall = { ...addDays(wall, 1), hour: endHour, minute: endMinute };
      } else if (evaluation.crossOver) {
        const minutes = wall.hour * 60 + wall.minute;
        const nextDay = minutes >= evaluation.startMinutes;
        endWall = { ...(nextDay ? addDays(wall, 1) : wall), hour: endHour, minute: endMinute };
      } else {
        endWall = { ...wall, hour: endHour, minute: endMinute };
      }
      const end = this.clock.toDate(endWall);
      if (!Number.isFinite(end.getTime())) continue;
      if (latest === null || end.getTime() > latest.getTime()) latest = end;
    }
    return latest;
  }

  /** No-op for interface consistency. */
  dispose(): void {
    // No resources to clean up.
  }
}
