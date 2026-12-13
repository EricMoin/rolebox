import { describe, it, expect } from "vitest";
import { relativeTime, formatDate, formatDuration } from "../../src/session/formatters.ts";

describe("relativeTime", () => {
  const now = Date.now();

  it('returns "just now" for future timestamps', () => {
    expect(relativeTime(now + 100_000)).toBe("just now");
  });

  it("returns seconds for < 1 minute", () => {
    expect(relativeTime(now - 5_000)).toBe("5s ago");
    expect(relativeTime(now - 59_000)).toBe("59s ago");
  });

  it("returns minutes for < 1 hour", () => {
    expect(relativeTime(now - 60_000)).toBe("1m ago");
    expect(relativeTime(now - 3_540_000)).toBe("59m ago");
  });

  it("returns hours for < 1 day", () => {
    expect(relativeTime(now - 3_600_000)).toBe("1h ago");
    expect(relativeTime(now - 23 * 3_600_000)).toBe("23h ago");
  });

  it('returns "1 day ago" for exactly 1 day', () => {
    expect(relativeTime(now - 86_400_000)).toBe("1 day ago");
  });

  it("returns plural days for > 1 day", () => {
    expect(relativeTime(now - 2 * 86_400_000)).toBe("2 days ago");
    expect(relativeTime(now - 30 * 86_400_000)).toBe("30 days ago");
  });

  it("degrades non-finite input instead of rendering NaN", () => {
    expect(relativeTime(NaN)).toBe("unknown");
    expect(relativeTime(Infinity)).toBe("unknown");
    expect(relativeTime(-Infinity)).toBe("unknown");
  });
});

describe("formatDate", () => {
  it("formats a timestamp as ISO-like string without milliseconds", () => {
    // 2024-01-15T10:30:00.000Z
    const result = formatDate(1705314600000);
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(result).toBe("2024-01-15 10:30:00");
  });

  it("handles epoch", () => {
    expect(formatDate(0)).toBe("1970-01-01 00:00:00");
  });

  it("never throws on non-finite or out-of-range timestamps", () => {
    expect(() => formatDate(NaN)).not.toThrow();
    expect(formatDate(NaN)).toBe("unknown");
    expect(formatDate(Infinity)).toBe("unknown");
    expect(formatDate(-Infinity)).toBe("unknown");
    expect(() => formatDate(8.7e15)).not.toThrow();
    expect(formatDate(8.7e15)).toBe("unknown");
  });

  it("renders negative epochs", () => {
    expect(formatDate(-1)).toBe("1969-12-31 23:59:59");
  });
});

describe("formatDuration", () => {
  it("returns 0s for negative ms", () => {
    expect(formatDuration(-1)).toBe("0s");
  });

  it("returns seconds for < 1 minute", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(42_000)).toBe("42s");
  });

  it("returns minutes and seconds for < 1 hour", () => {
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(65_000)).toBe("1m 5s");
    expect(formatDuration(3_599_000)).toBe("59m 59s");
  });

  it("returns hours and minutes for >= 1 hour", () => {
    expect(formatDuration(3_600_000)).toBe("1h 0m");
    expect(formatDuration(7_200_000)).toBe("2h 0m");
    expect(formatDuration(7_500_000)).toBe("2h 5m");
    expect(formatDuration(25 * 3_600_000)).toBe("25h 0m");
  });

  it("degrades non-finite durations instead of rendering NaN", () => {
    expect(formatDuration(NaN)).toBe("0s");
    expect(formatDuration(Infinity)).toBe("0s");
    expect(formatDuration(-Infinity)).toBe("0s");
  });
});
