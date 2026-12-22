/**
 * Shared CLI output helpers.
 *
 * - Human stdout/stderr lines are passed through display-safety at the write
 *   boundary. Only CLI-owned palette markup (resolved from
 *   `support/color.ts`) may become ANSI on an eligible TTY; every raw control
 *   character in data — including SGR-shaped input — is escaped and credential
 *   shapes are redacted. Multi-line stdout keeps its intentional line structure
 *   (each line is sanitized).
 * - JSON and NDJSON always go through the redacting serializer. Pre-serialized
 *   JSON text (e.g. a query's NDJSON record) is emitted through
 *   {@link writeJsonText} so it never passes through the human sanitizer.
 * - `writeStdoutRaw`/`writeStderrRaw` are reserved for already-safe structured
 *   output, help usage and explicit terminal control sequences.
 *
 * Console methods are called dynamically (never captured at import time) so
 * programmatic callers and tests that replace `console.log`/`error`/`warn`
 * keep observing command output.
 *
 * @module
 */

import {
  sanitizeTextForDisplay,
  stringifyJsonForDisplay,
} from "../display-safety.ts";
import { maskPaletteMarkup } from "./color.ts";
import { isColorSupported } from "./terminal.ts";

/** Sanitize one human line and restore only CLI-owned palette styling. */
function sanitizeHumanText(text: string, stream: { readonly isTTY?: boolean } | undefined | null): string {
  const { masked, restore } = maskPaletteMarkup(text);
  return restore(sanitizeTextForDisplay(masked), isColorSupported(stream));
}

/** Write one human stdout message (may contain intentional newlines/styles). */
export function writeStdoutLine(text = ""): void {
  const safe = text
    .split("\n")
    .map((line) => sanitizeHumanText(line, process.stdout))
    .join("\n");
  console.log(safe);
}

/** Write an already-safe raw chunk to stdout (exports, JSON streams, controls). */
export function writeStdoutRaw(chunk: string): void {
  process.stdout.write(chunk);
}

/**
 * Depth of active writes handed to the console by this module. The CLI entry
 * installs a defensive `console.error` sanitizer for raw calls; already-safe
 * lines (whose palette styling was resolved to SGR here) must pass through it
 * unchanged or their canonical styling would be escaped a second time.
 */
let sanitizedConsoleWriteDepth = 0;

/** Whether the current console write was sanitized by this module. */
export function isSanitizedConsoleWrite(): boolean {
  return sanitizedConsoleWriteDepth > 0;
}

function writeSanitizedConsoleError(text: string): void {
  sanitizedConsoleWriteDepth++;
  try {
    console.error(text);
  } finally {
    sanitizedConsoleWriteDepth--;
  }
}

/** Write one display-safe error/diagnostic line to stderr. */
export function writeStderrLine(text = ""): void {
  writeSanitizedConsoleError(sanitizeHumanText(text, process.stderr));
}

/** Write an already-formatted/styled chunk to stderr (e.g. usage text). */
export function writeStderrRaw(chunk: string): void {
  process.stderr.write(chunk);
}

/** Write one display-safe warning line to stderr via `console.warn`. */
export function writeWarningLine(text = ""): void {
  console.warn(sanitizeHumanText(text, process.stderr));
}

/** Emit a pretty JSON document through the redacting serializer. */
export function writeJson(value: unknown, space: number | string = 2): void {
  writeJsonText(stringifyJsonForDisplay(value, space));
}

/** Emit one JSON document per line (NDJSON) through the redacting serializer. */
export function writeNdjson(value: unknown): void {
  writeJsonText(stringifyJsonForDisplay(value, 0));
}

/**
 * Emit pre-serialized JSON/NDJSON text without human control sanitization.
 * Callers must produce it through {@link stringifyJsonForDisplay} (or trusted
 * JSON) so credential redaction is preserved while JSON keeps valid escapes.
 */
export function writeJsonText(text: string): void {
  console.log(text);
}
