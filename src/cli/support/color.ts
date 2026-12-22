/**
 * Shared ANSI color palette and policy.
 *
 * `ansiPalette(enabled)` builds a palette with either real SGR escapes or
 * identity functions for callers that own an explicit sink/policy (e.g. the
 * download progress renderer or the update notice). `currentPalette()` returns
 * an ownership-marked palette used by human CLI helpers: its styling is encoded
 * as process-private markers that `support/output.ts` resolves to canonical SGR
 * only at the human-output boundary and only when the shared TTY/NO_COLOR/CI
 * policy allows styling. That keeps data-derived escape sequences from being
 * mistaken for CLI-owned styling.
 *
 * @module
 */

import { randomUUID } from "node:crypto";
import { displayWidth, truncateText } from "../../utils/text-format.ts";

export interface AnsiPalette {
  readonly bold: (value: string) => string;
  readonly dim: (value: string) => string;
  readonly red: (value: string) => string;
  readonly green: (value: string) => string;
  readonly yellow: (value: string) => string;
  readonly cyan: (value: string) => string;
  readonly magenta: (value: string) => string;
  readonly white: (value: string) => string;
  readonly gray: (value: string) => string;
  readonly soft: (value: string) => string;
  readonly border: (value: string) => string;
  readonly sub: (value: string) => string;
  readonly bright: (value: string) => string;
}

const STYLE_CODES: Record<keyof AnsiPalette, readonly [string, string]> = {
  bold: ["1", "22"],
  dim: ["2", "22"],
  red: ["31", "39"],
  green: ["32", "39"],
  yellow: ["33", "39"],
  cyan: ["36", "39"],
  magenta: ["35", "39"],
  white: ["37", "39"],
  gray: ["38;5;244", "39"],
  soft: ["38;5;240", "39"],
  border: ["38;5;238", "39"],
  sub: ["38;5;236", "39"],
  bright: ["97", "39"],
};

const ALLOWED_SGR_CODES: ReadonlySet<string> = new Set(
  Object.values(STYLE_CODES).flat(),
);

const MARKER_NONCE = randomUUID().replace(/-/g, "");
const MARKER_SOURCE = `\\x1b\\]rolebox-palette:${MARKER_NONCE}:([0-9;]+)\\x07`;
const MARKER_RE = new RegExp(MARKER_SOURCE, "g");
const MARKER_AT_RE = new RegExp(MARKER_SOURCE, "y");
/** Closing SGR code for each palette opening code (styles share reset codes). */
const CLOSE_CODE_BY_OPEN_CODE: ReadonlyMap<string, string> = new Map(
  Object.values(STYLE_CODES).map(([open, close]) => [open, close]),
);
// Braces are excluded from the credential-username grammar, so a masked style
// boundary cannot join an adjacent label into a false `user:pass@` match.
const PLACEHOLDER_PREFIX = `{${MARKER_NONCE}-`;
const PLACEHOLDER_SUFFIX = "}";
const PLACEHOLDER_RE = new RegExp(
  `\\{${MARKER_NONCE}-(\\d+)\\}`,
  "g",
);

function wrapRaw(open: string, close: string, enabled: boolean): (value: string) => string {
  return enabled
    ? (value: string) => `\x1b[${open}m${value}\x1b[${close}m`
    : (value: string) => value;
}

function paletteMarker(code: string): string {
  return `\x1b]rolebox-palette:${MARKER_NONCE}:${code}\x07`;
}

function wrapOwned(open: string, close: string): (value: string) => string {
  return (value: string) => `${paletteMarker(open)}${value}${paletteMarker(close)}`;
}

function buildPalette(
  wrap: (open: string, close: string) => (value: string) => string,
): AnsiPalette {
  const palette = {} as Record<keyof AnsiPalette, (value: string) => string>;
  for (const [name, [open, close]] of Object.entries(STYLE_CODES) as Array<
    [keyof AnsiPalette, readonly [string, string]]
  >) {
    palette[name] = wrap(open, close);
  }
  return palette;
}

const COLORED = buildPalette((open, close) => wrapRaw(open, close, true));
const PLAIN = buildPalette((_open, _close) => (value) => value);
const OWNED = buildPalette(wrapOwned);

/** Choose a palette for an explicit policy decision (e.g. injected progress sink). */
export function ansiPalette(enabled: boolean): AnsiPalette {
  return enabled ? COLORED : PLAIN;
}

/**
 * The ownership-marked palette for human stdout/stderr helpers. The output
 * writer applies the shared NO_COLOR/CI/TTY policy when resolving its markers,
 * so the decision is evaluated at write time without re-importing.
 */
export function currentPalette(): AnsiPalette {
  return OWNED;
}

/**
 * Truncate display text to `maxWidth` display columns (ellipsis included)
 * while keeping CLI-owned palette markers balanced.
 *
 * Generic `truncateText` treats markers as zero-width ANSI and appends a raw
 * reset when it cuts through a styled span; raw resets are data and would be
 * escaped by the output boundary. This variant records the palette styles
 * still open at the cut and emits their closing markers after the ellipsis, so
 * resolved SGR is always closed before the remainder/border and the visible
 * width still honors `maxWidth`.
 */
export function truncatePaletteText(
  input: string,
  maxWidth: number,
  ellipsis = "\u2026",
): string {
  if (maxWidth === Number.POSITIVE_INFINITY) return input;
  if (!Number.isFinite(maxWidth) || maxWidth <= 0) return "";
  if (displayWidth(input) <= maxWidth) return input;

  const ellipsisWidth = displayWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) return truncateText(ellipsis, maxWidth);

  const budget = maxWidth - ellipsisWidth;
  let prefix = "";
  let width = 0;
  let hasBase = false;
  const openCloses: string[] = [];
  let index = 0;

  while (index < input.length) {
    MARKER_AT_RE.lastIndex = index;
    const marker = MARKER_AT_RE.exec(input);
    if (marker !== null) {
      const code = marker[1]!;
      const closeCode = CLOSE_CODE_BY_OPEN_CODE.get(code);
      if (closeCode !== undefined) {
        openCloses.push(closeCode);
      } else {
        for (let i = openCloses.length - 1; i >= 0; i--) {
          if (openCloses[i] === code) {
            openCloses.splice(i, 1);
            break;
          }
        }
      }
      prefix += marker[0];
      index = MARKER_AT_RE.lastIndex;
      continue;
    }

    const char = String.fromCodePoint(input.codePointAt(index)!);
    const charWidth = displayWidth(char);
    if (width + charWidth > budget) break;
    prefix += char;
    width += charWidth;
    if (charWidth > 0) hasBase = true;
    index += char.length;
  }

  if (!hasBase) return ellipsis;
  const closing = openCloses
    .reverse()
    .map(paletteMarker)
    .join("");
  return `${prefix}${ellipsis}${closing}`;
}

/**
 * Temporarily mask ownership markers before a line is sanitized, then restore
 * only allowlisted palette SGR codes when styling is enabled for the stream.
 */
export function maskPaletteMarkup(line: string): {
  readonly masked: string;
  readonly restore: (safe: string, colorEnabled: boolean) => string;
} {
  const codes: string[] = [];
  const masked = line.replace(MARKER_RE, (_match, code: string) => {
    const index = codes.push(code) - 1;
    return `${PLACEHOLDER_PREFIX}${index}${PLACEHOLDER_SUFFIX}`;
  });
  return {
    masked,
    restore(safe: string, colorEnabled: boolean): string {
      return safe.replace(PLACEHOLDER_RE, (_match, index: string) => {
        if (!colorEnabled) return "";
        const code = codes[Number(index)];
        return code !== undefined && ALLOWED_SGR_CODES.has(code) ? `\x1b[${code}m` : "";
      });
    },
  };
}
