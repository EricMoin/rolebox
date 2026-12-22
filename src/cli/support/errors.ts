/**
 * Shared CLI error/usage presentation and option validation conventions.
 *
 * Commands throw ordinary errors (or `UsageError` for invalid flag input);
 * this module owns the consistent presentation: one sanitized `Error: ...`
 * line, an optional `Usage: ...` line for usage failures, and the process exit
 * code. Callers that print non-prefixed diagnostics can opt out of the prefix
 * while still sharing sanitization and exit-code handling.
 *
 * @module
 */

import { escapeErrorForDisplay, sanitizeTextForDisplay } from "../display-safety.ts";
import { writeStderrLine } from "./output.ts";

export interface FailurePresentationOptions {
  /** Process exit code to set; defaults to 1. */
  readonly exitCode?: number;
  /** Prefix the line with `Error: `; defaults to true. */
  readonly prefix?: boolean;
  /** Usage line to print after the error line. */
  readonly usage?: string;
  /** Custom sink (the `logs` command injects its stderr writer). */
  readonly write?: (line: string) => void;
}

/** An invalid option/usage value with a display-safe message. */
export class UsageError extends Error {
  constructor(message: string) {
    super(sanitizeTextForDisplay(message));
    this.name = "UsageError";
  }
}

function writeFailureMessage(
  body: string,
  options: FailurePresentationOptions,
): number {
  const exitCode = options.exitCode ?? 1;
  const write = options.write ?? writeStderrLine;
  write(options.prefix === false ? body : `Error: ${body}`);
  if (options.usage !== undefined) {
    write(`Usage: ${sanitizeTextForDisplay(options.usage)}`);
  }
  process.exitCode = exitCode;
  return exitCode;
}

/** Print one display-safe failure line, optional usage, set exit code, return it. */
export function reportFailureLine(
  message: string,
  options: FailurePresentationOptions = {},
): number {
  return writeFailureMessage(sanitizeTextForDisplay(message), options);
}

/** Present a thrown error/usage failure with the shared conventions. */
export function reportCommandFailure(
  error: unknown,
  options: FailurePresentationOptions = {},
): number {
  return writeFailureMessage(escapeErrorForDisplay(error), options);
}

export interface NumericOptionSpec {
  /** Option name without leading dashes, used in the default message. */
  readonly name: string;
  /** Require a whole number. */
  readonly integer?: boolean;
  /** Minimum accepted value (inclusive). */
  readonly min?: number;
}

/** Parse the textual value of a numeric option with a consistent message. */
export function parseNumericOptionText(
  text: string,
  spec: NumericOptionSpec,
  createError: (message: string) => Error = (message) => new UsageError(message),
): number {
  const parsed = Number(text);
  const shape = spec.integer ? "a whole number" : "a number";
  if (!Number.isFinite(parsed)) {
    throw createError(`--${spec.name} must be ${shape} (got "${text}")`);
  }
  if (spec.integer && !Number.isInteger(parsed)) {
    throw createError(`--${spec.name} must be ${shape} (got "${text}")`);
  }
  if (spec.min !== undefined && parsed < spec.min) {
    throw createError(`--${spec.name} must be at least ${spec.min} (got "${text}")`);
  }
  return parsed;
}

/** Parse an integer CLI option; a custom message keeps legacy command wording. */
export function parseIntegerOption(
  value: string,
  spec: { readonly name: string; readonly min?: number; readonly message?: string },
): number {
  const text = value.trim();
  const parsed = Number(text);
  const valid =
    /^-?\d+$/.test(text) &&
    Number.isSafeInteger(parsed) &&
    (spec.min === undefined || parsed >= spec.min);
  if (!valid) {
    throw new UsageError(
      spec.message ?? `--${spec.name} must be a whole number (got "${text}")`,
    );
  }
  return parsed;
}

/** Parse an enum-style CLI option after trimming surrounding whitespace; matching is exact and case-sensitive. */
export function parseChoiceOption<T extends string>(
  value: string,
  choices: readonly T[],
  spec: { readonly name: string; readonly message?: string },
): T {
  const trimmed = value.trim() as T;
  if (!choices.includes(trimmed)) {
    throw new UsageError(
      spec.message ?? `--${spec.name} must be one of: ${choices.join(", ")}`,
    );
  }
  return trimmed;
}
