/**
 * Pi TUI startup header — replaces Pi's built-in logo/version/key-hint header
 * with a rolebox-branded header after rolebox initializes in an interactive
 * TUI session.
 *
 * Pi exposes `ctx.ui.setHeader(factory | undefined)` only on event-handler
 * contexts and only in interactive TUI mode (`ctx.mode === "tui"`). Pi resets
 * extension UI (restoring its built-in header) on reload and session switches,
 * then emits `session_start` again, so this module installs the header on every
 * TUI `session_start`. Pi's built-in header is hidden when `quietStartup` is
 * `true`; the extension cannot observe that from the UI context, so the setting
 * is read through `pi.getSettings()` and the header is skipped in that case
 * (`quietStartup: "header"` still shows the header). Handlers never throw into
 * Pi: contexts without `mode`/`ui.setHeader`, non-TUI modes and failing host
 * calls simply leave Pi's header untouched.
 *
 * The logo art is embedded here from the brand palette rather than loaded from
 * `assets/` at runtime: sky-400 `#38BDF8` (cube top), sky-500 `#0EA5E9` (left),
 * sky-600 `#0284C7` (right), dark tile `#0D1117` and a white R. Text uses Pi
 * theme tokens (`text`, `muted`) so the wordmark and tagline follow light and
 * dark themes. Apple Terminal draws gaps between half-block rows, so it and
 * widths too narrow for the full art get a compact colored badge + wordmark
 * text header.
 *
 * Every rendered line is measured with the shared ANSI/wide-character
 * `displayWidth` helper and truncated to the supplied width.
 *
 * @module
 */

import { createSubLogger, formatError } from "../../../logger.ts";
import { displayWidth, truncateText } from "../../../utils/text-format.ts";
import {
  extensionContext,
  extensionField,
  subscribeExtensionEvent,
  type PiExtensionComponent,
  type PiExtensionEventHost,
  type PiExtensionTheme,
  type PiHeaderFactory,
} from "./extension-api.ts";

const log = createSubLogger("pi-header");

/** Brand palette from `assets/logo.svg`. */
interface BrandColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

const SKY_400: BrandColor = { r: 56, g: 189, b: 248 }; // #38BDF8
const SKY_500: BrandColor = { r: 14, g: 165, b: 233 }; // #0EA5E9
const SKY_600: BrandColor = { r: 2, g: 132, b: 199 }; // #0284C7
const TILE_DARK: BrandColor = { r: 13, g: 17, b: 23 }; // #0D1117
const WHITE: BrandColor = { r: 255, g: 255, b: 255 };

/**
 * 8x8 pixel isometric cube on a dark tile, derived from `assets/logo.svg`:
 * top face `T`, left face `L`, right face `R`, dark tile `D`, white R `W`,
 * transparent ` `. Each pair of pixel rows renders as one half-block line.
 */
const LOGO_PIXELS: readonly string[] = [
  " DDDDDD ",
  "DTWWWTTD",
  "DTWTTWRD",
  "DLWWWRRD",
  "DLWLWRRD",
  "DLWLLWRD",
  "DDLLRRDD",
  " DDDDDD ",
];
const LOGO_WIDTH = 8;
const LOGO_HEIGHT = 8;

const WORDMARK = "rolebox";
const TAGLINE = "Composable AI agent teams, defined in YAML.";
const INDENT = 1;
const GAP = 2;
const BADGE = " R ";
const BADGE_WIDTH = 3;
const WORDMARK_WIDTH = displayWidth(WORDMARK);
const TAGLINE_WIDTH = displayWidth(TAGLINE);
const BADGE_LINE_WIDTH = BADGE_WIDTH + 1 + WORDMARK_WIDTH;
const ART_MIN_WIDTH = INDENT + LOGO_WIDTH + GAP + WORDMARK_WIDTH;
const TAGLINE_MIN_WIDTH = INDENT + LOGO_WIDTH + GAP + TAGLINE_WIDTH;

function pixelColor(code: string | undefined): BrandColor | undefined {
  switch (code) {
    case "D":
      return TILE_DARK;
    case "T":
      return SKY_400;
    case "L":
      return SKY_500;
    case "R":
      return SKY_600;
    case "W":
      return WHITE;
    default:
      return undefined;
  }
}

type HeaderColorMode = "truecolor" | "256color";

function readColorMode(theme: PiExtensionTheme | undefined): HeaderColorMode {
  try {
    const mode = theme?.getColorMode?.();
    return mode === "256color" ? "256color" : "truecolor";
  } catch {
    return "truecolor";
  }
}

const CUBE_VALUES = [0, 95, 135, 175, 215, 255] as const;
const GRAY_VALUES = Array.from({ length: 24 }, (_, index) => 8 + index * 10);

function closestIndex(values: readonly number[], target: number): number {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < values.length; index++) {
    const distance = Math.abs(target - (values[index] ?? 0));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }
  return best;
}

function colorDistance(first: BrandColor, second: BrandColor): number {
  const dr = first.r - second.r;
  const dg = first.g - second.g;
  const db = first.b - second.b;
  return dr * dr * 0.299 + dg * dg * 0.587 + db * db * 0.114;
}

/** Nearest xterm-256 index, matching Pi's `foregroundAnsi(..., "256color")`. */
function rgbToAnsi256(color: BrandColor): number {
  const rIndex = closestIndex(CUBE_VALUES, color.r);
  const gIndex = closestIndex(CUBE_VALUES, color.g);
  const bIndex = closestIndex(CUBE_VALUES, color.b);
  const cube: BrandColor = {
    r: CUBE_VALUES[rIndex] ?? 0,
    g: CUBE_VALUES[gIndex] ?? 0,
    b: CUBE_VALUES[bIndex] ?? 0,
  };
  const cubeIndex = 16 + 36 * rIndex + 6 * gIndex + bIndex;
  const gray = Math.round(0.299 * color.r + 0.587 * color.g + 0.114 * color.b);
  const grayOffset = closestIndex(GRAY_VALUES, gray);
  const grayValue = GRAY_VALUES[grayOffset] ?? 8;
  const spread =
    Math.max(color.r, color.g, color.b) - Math.min(color.r, color.g, color.b);
  const grayColor: BrandColor = { r: grayValue, g: grayValue, b: grayValue };
  if (spread < 10 && colorDistance(color, grayColor) < colorDistance(color, cube)) {
    return 232 + grayOffset;
  }
  return cubeIndex;
}

function ansiColorCode(
  color: BrandColor,
  mode: HeaderColorMode,
  background: boolean,
): string {
  const layer = background ? 48 : 38;
  if (mode === "256color") {
    return `\x1b[${layer};5;${rgbToAnsi256(color)}m`;
  }
  return `\x1b[${layer};2;${color.r};${color.g};${color.b}m`;
}

function styleRgb(
  theme: PiExtensionTheme | undefined,
  text: string,
  foreground: BrandColor,
  options: { readonly background?: BrandColor; readonly bold?: boolean } = {},
): string {
  if (text.length === 0) return text;
  const mode = readColorMode(theme);
  let open = ansiColorCode(foreground, mode, false);
  if (options.background !== undefined) {
    open += ansiColorCode(options.background, mode, true);
  }
  if (options.bold === true) open += "\x1b[1m";
  return `${open}${text}\x1b[0m`;
}

function themeFg(
  theme: PiExtensionTheme | undefined,
  token: string,
  text: string,
): string {
  if (text.length === 0) return text;
  const fg = theme?.fg;
  if (typeof fg !== "function") return text;
  try {
    const styled = fg.call(theme, token, text);
    return typeof styled === "string" ? styled : text;
  } catch {
    return text;
  }
}

function themeBold(theme: PiExtensionTheme | undefined, text: string): string {
  if (text.length === 0) return text;
  const bold = theme?.bold;
  if (typeof bold !== "function") return text;
  try {
    const styled = bold.call(theme, text);
    return typeof styled === "string" ? styled : text;
  } catch {
    return text;
  }
}

function renderWordmark(
  theme: PiExtensionTheme | undefined,
  maxWidth: number,
): string {
  if (maxWidth <= 0) return "";
  const text =
    WORDMARK_WIDTH <= maxWidth ? WORDMARK : truncateText(WORDMARK, maxWidth);
  if (text.length === 0) return "";
  return themeFg(theme, "text", themeBold(theme, text));
}

function renderBadge(theme: PiExtensionTheme | undefined): string {
  return styleRgb(theme, BADGE, WHITE, { background: SKY_600, bold: true });
}

function renderTagline(theme: PiExtensionTheme | undefined): string {
  return themeFg(theme, "muted", TAGLINE);
}

function renderPixelPair(
  theme: PiExtensionTheme | undefined,
  top: BrandColor | undefined,
  bottom: BrandColor | undefined,
): string {
  if (top === undefined && bottom === undefined) return " ";
  if (top !== undefined && bottom !== undefined) {
    if (top === bottom) return styleRgb(theme, "█", top);
    return styleRgb(theme, "▀", top, { background: bottom });
  }
  if (top !== undefined) return styleRgb(theme, "▀", top);
  if (bottom !== undefined) return styleRgb(theme, "▄", bottom);
  return " ";
}

function renderLogoLines(theme: PiExtensionTheme | undefined): string[] {
  const lines: string[] = [];
  for (let row = 0; row < LOGO_HEIGHT; row += 2) {
    const topRow = LOGO_PIXELS[row] ?? "";
    const bottomRow = LOGO_PIXELS[row + 1] ?? "";
    let line = "";
    for (let column = 0; column < LOGO_WIDTH; column++) {
      line += renderPixelPair(
        theme,
        pixelColor(topRow[column]),
        pixelColor(bottomRow[column]),
      );
    }
    lines.push(line);
  }
  return lines;
}

function isAppleTerminal(): boolean {
  // Apple Terminal sets this; its half-block rows draw with gaps/misalignment.
  return process.env.TERM_PROGRAM === "Apple_Terminal";
}

function renderArtLayout(
  theme: PiExtensionTheme | undefined,
  maxWidth: number,
): string[] {
  const logoLines = renderLogoLines(theme);
  const indent = " ".repeat(INDENT);
  const gap = " ".repeat(GAP);
  const wordmark = renderWordmark(theme, maxWidth - INDENT - LOGO_WIDTH - GAP);
  const tagline = renderTagline(theme);
  const showTagline = maxWidth >= TAGLINE_MIN_WIDTH;
  return logoLines.map((logoLine, index) => {
    let text = "";
    if (index === 1) text = wordmark;
    else if (index === 2 && showTagline) text = tagline;
    return text.length > 0
      ? `${indent}${logoLine}${gap}${text}`
      : `${indent}${logoLine}`;
  });
}

function renderTextLayout(
  theme: PiExtensionTheme | undefined,
  maxWidth: number,
): string[] {
  let indentWidth = 0;
  let line: string;
  if (maxWidth >= INDENT + BADGE_LINE_WIDTH) {
    indentWidth = INDENT;
    const wordmarkWidth = maxWidth - indentWidth - BADGE_WIDTH - 1;
    line = `${" ".repeat(indentWidth)}${renderBadge(theme)} ${renderWordmark(theme, wordmarkWidth)}`;
  } else if (maxWidth >= BADGE_LINE_WIDTH) {
    line = `${renderBadge(theme)} ${renderWordmark(theme, maxWidth - BADGE_WIDTH - 1)}`;
  } else {
    indentWidth = maxWidth >= INDENT + WORDMARK_WIDTH ? INDENT : 0;
    line = `${" ".repeat(indentWidth)}${renderWordmark(theme, maxWidth - indentWidth)}`;
  }

  const lines = [line];
  if (indentWidth + TAGLINE_WIDTH <= maxWidth) {
    lines.push(`${" ".repeat(indentWidth)}${renderTagline(theme)}`);
  }
  return lines;
}

function fitLine(line: string, maxWidth: number): string {
  if (displayWidth(line) <= maxWidth) return line;
  return truncateText(line, maxWidth);
}

function renderHeader(
  theme: PiExtensionTheme | undefined,
  width: number,
): string[] {
  if (!Number.isFinite(width) || width <= 0) return [];
  const maxWidth = Math.floor(width);
  if (maxWidth <= 0) return [];
  const lines =
    !isAppleTerminal() && maxWidth >= ART_MIN_WIDTH
      ? renderArtLayout(theme, maxWidth)
      : renderTextLayout(theme, maxWidth);
  return lines.map((line) => fitLine(line, maxWidth));
}

/**
 * Create the rolebox-branded Pi startup header component for a Pi theme.
 * Rendering is stateless so Pi theme changes and terminal width changes are
 * reflected on the next `render()` call.
 */
export function createPiHeaderComponent(
  theme?: PiExtensionTheme,
): PiExtensionComponent {
  return {
    render(width: number): string[] {
      return renderHeader(theme, width);
    },
    invalidate(): void {
      // Nothing is cached between renders.
    },
  };
}

/** Create the component factory passed to Pi's `ctx.ui.setHeader()`. */
export function createPiHeaderFactory(): PiHeaderFactory {
  return (_tui, theme) => createPiHeaderComponent(theme);
}

/** Structural Pi host surface used by the header wiring. */
export interface PiHeaderHost extends PiExtensionEventHost {
  /** Effective Pi settings, when exposed (`quietStartup` is read from here). */
  getSettings?(): unknown;
}

export interface PiHeaderWiringOptions {
  /** Pi ExtensionAPI host used for event subscription and settings lookup. */
  readonly pi: PiHeaderHost;
}

export interface PiHeaderWiringResult {
  /** Remove the Pi-side `session_start` subscription owned by this wiring. */
  unsubscribe: () => void;
}

function isQuietStartup(pi: PiHeaderHost): boolean {
  if (typeof pi.getSettings !== "function") return false;
  try {
    return extensionField(pi.getSettings.call(pi), "quietStartup") === true;
  } catch {
    return false;
  }
}

/**
 * Wire the rolebox header into a Pi extension runtime. The header is applied on
 * every interactive TUI `session_start` (startup, reload, new, resume, fork)
 * because Pi resets extension UI and restores its built-in header each time.
 * Non-TUI contexts, handlers without `mode`/`ui.setHeader`, and quiet startups
 * are skipped without throwing or changing Pi's header.
 */
export function wirePiHeader(
  options: PiHeaderWiringOptions,
): PiHeaderWiringResult {
  const { pi } = options;
  const onSessionStart = (_event: unknown, ctx: unknown): void => {
    try {
      const context = extensionContext(ctx);
      if (context?.mode !== "tui") return;
      const ui = context.ui;
      const setHeader = ui?.setHeader;
      if (typeof setHeader !== "function") return;
      if (isQuietStartup(pi)) {
        log.debug("Pi TUI header skipped: quietStartup is enabled");
        return;
      }
      setHeader.call(ui, createPiHeaderFactory());
      log.debug("Pi TUI header installed");
    } catch (err) {
      log.debug("Pi TUI header installation failed", {
        error: formatError(err),
      });
    }
  };

  const subscription = subscribeExtensionEvent(
    pi,
    "session_start",
    onSessionStart,
  );
  if (!subscription.ok) {
    log.debug("Pi TUI header session_start subscription failed", {
      error: formatError(subscription.error),
    });
    return { unsubscribe: () => {} };
  }
  const unsubscribeHost = subscription.unsubscribe;
  return {
    unsubscribe: () => {
      if (unsubscribeHost === undefined) return;
      try {
        unsubscribeHost();
      } catch (err) {
        log.debug("Pi TUI header unsubscribe failed", {
          error: formatError(err),
        });
      }
    },
  };
}
