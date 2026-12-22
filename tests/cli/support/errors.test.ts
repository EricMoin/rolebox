import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UsageError,
  parseChoiceOption,
  parseIntegerOption,
  parseNumericOptionText,
  reportCommandFailure,
  reportFailureLine,
} from "../../../src/cli/support/errors.ts";

let savedExitCode: typeof process.exitCode;

beforeEach(() => {
  savedExitCode = process.exitCode;
  process.exitCode = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = savedExitCode;
});

describe("UsageError", () => {
  it("sanitizes its message and keeps a distinct error name", () => {
    const error = new UsageError("bad https://user:SECRET@example.com/x\u001b[2J");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("UsageError");
    expect(error.message).toBe("bad https://***@example.com/x\\x1B[2J");
  });
});

describe("failure presentation", () => {
  it("writes one error line, sets exitCode 1 and returns it by default", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const code = reportFailureLine("boom https://user:SECRET@example.com/x\u001b[2J");
    expect(code).toBe(1);
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]![0])).toBe(
      "Error: boom https://***@example.com/x\\x1B[2J",
    );
  });

  it("supports custom sink, prefix, usage and exit code", () => {
    const lines: string[] = [];
    const code = reportFailureLine("bad\u001b[2J", {
      exitCode: 2,
      prefix: false,
      usage: "rolebox demo <value>\u0007",
      write: (line) => lines.push(line),
    });
    expect(code).toBe(2);
    expect(process.exitCode).toBe(2);
    expect(lines).toEqual(["bad\\x1B[2J", "Usage: rolebox demo <value>\\x07"]);
  });

  it("renders thrown errors through the same sanitized contract", () => {
    const lines: string[] = [];
    const hostile = new Error("failed https://user:SECRET@example.com/x\u001b[2J", {
      cause: new Error("inner https://user:INNER_SECRET@example.com/y"),
    });
    const code = reportCommandFailure(hostile, { write: (line) => lines.push(line) });
    expect(code).toBe(1);
    expect(process.exitCode).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("Error: failed https://***@example.com/x\\x1B[2J");
    expect(lines[0]).not.toContain("SECRET");
    expect(lines[0]).not.toContain("INNER_SECRET");
    expect(lines[0]).not.toContain("[cause]");
  });
});

describe("numeric option parsing", () => {
  it("returns finite and whole values that satisfy the minimum", () => {
    expect(parseNumericOptionText("42", { name: "limit" })).toBe(42);
    expect(parseNumericOptionText("-1.5", { name: "ratio" })).toBe(-1.5);
    expect(parseNumericOptionText("0", { name: "limit", integer: true, min: 0 })).toBe(0);
  });

  it("rejects non-numeric, fractional and below-minimum values with option context", () => {
    expect(() => parseNumericOptionText("12x", { name: "limit" })).toThrow(
      /--limit must be a number.*12x/,
    );
    expect(() => parseNumericOptionText("1.5", { name: "limit", integer: true })).toThrow(
      /--limit must be a whole number.*1\.5/,
    );
    expect(() => parseNumericOptionText("0", { name: "limit", min: 1 })).toThrow(
      /--limit must be at least 1.*0/,
    );
  });

  it("uses the injected error factory", () => {
    class CustomError extends Error {}
    expect(() =>
      parseNumericOptionText("oops", { name: "limit" }, (message) => new CustomError(message)),
    ).toThrow(CustomError);
  });

  it("parseIntegerOption trims, validates integers and honours custom messages", () => {
    expect(parseIntegerOption(" 12 ", { name: "limit", min: 1 })).toBe(12);
    expect(parseIntegerOption("-2", { name: "offset" })).toBe(-2);
    for (const invalid of ["1.5", "abc", "", "1e2", "999999999999999999999"]) {
      expect(() => parseIntegerOption(invalid, { name: "limit" }), invalid).toThrow(
        /--limit must be a whole number/,
      );
    }
    expect(() =>
      parseIntegerOption("0", { name: "limit", min: 1, message: "custom limit message" }),
    ).toThrow("custom limit message");
  });

  it("parseChoiceOption accepts trimmed members and names valid choices on rejection", () => {
    expect(parseChoiceOption(" json ", ["markdown", "json"] as const, { name: "format" })).toBe(
      "json",
    );
    expect(() =>
      parseChoiceOption("xml", ["markdown", "json"] as const, { name: "format" }),
    ).toThrow(/--format must be one of: markdown, json/);
    expect(() =>
      parseChoiceOption("xml", ["markdown", "json"] as const, {
        name: "format",
        message: 'Unknown format "xml". Use "markdown" or "json".',
      }),
    ).toThrow('Unknown format "xml". Use "markdown" or "json".');
  });
});
