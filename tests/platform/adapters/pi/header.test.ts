/**
 * Pi TUI startup header component and session_start wiring.
 *
 * The header replaces Pi's built-in startup header with rolebox branding in
 * interactive TUI sessions, fits every rendered line to the visible terminal
 * width, falls back to compact text on narrow terminals and Apple Terminal,
 * follows theme tokens/color mode, and never throws into Pi.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  createPiHeaderComponent,
  createPiHeaderFactory,
  wirePiHeader,
  type PiHeaderHost,
} from "../../../../src/platform/adapters/pi/header.ts";
import type { PiHeaderFactory } from "../../../../src/platform/adapters/pi/extension-api.ts";
import { displayWidth, stripAnsi } from "../../../../src/utils/text-format.ts";

const WORDMARK = "rolebox";
const TAGLINE = "Composable AI agent teams, defined in YAML.";
const HALF_BLOCK = /[\u2580\u2584\u2588]/;

let originalTermProgram: string | undefined;

beforeAll(() => {
  originalTermProgram = process.env.TERM_PROGRAM;
  delete process.env.TERM_PROGRAM;
});

afterEach(() => {
  delete process.env.TERM_PROGRAM;
});

afterAll(() => {
  if (originalTermProgram === undefined) delete process.env.TERM_PROGRAM;
  else process.env.TERM_PROGRAM = originalTermProgram;
});

function expectFits(lines: string[], width: number): void {
  for (const line of lines) {
    expect(typeof line).toBe("string");
    expect(displayWidth(line)).toBeLessThanOrEqual(width);
    // The header emits only single-column glyphs (ASCII, half-blocks, ellipsis);
    // this independent ANSI-stripped codepoint count catches ignored escapes.
    expect(Array.from(stripAnsi(line)).length).toBeLessThanOrEqual(width);
  }
}

describe("Pi TUI header component rendering", () => {
  it("renders the four-line rolebox logo/wordmark/tagline at wide widths", () => {
    const lines = createPiHeaderComponent().render(80);
    const plain = lines.map(stripAnsi);

    expect(plain).toHaveLength(4);
    expect(plain[0]).toMatch(/^ [\u2580\u2584\u2588]{8}$/);
    expect(plain[1]).toMatch(/^ [\u2580\u2584\u2588]{8}  rolebox$/);
    expect(plain[2]).toMatch(
      /^ [\u2580\u2584\u2588]{8}  Composable AI agent teams, defined in YAML\.$/,
    );
    expect(plain[3]).toMatch(/^ [\u2580\u2584\u2588]{8}$/);
    expectFits(lines, 80);
  });

  it("fits every line within the supplied width across narrow and wide widths", () => {
    const ansiiTheme = {
      fg: (token: string, text: string) =>
        token === "muted" ? `\x1b[2m${text}\x1b[22m` : `\x1b[39m${text}\x1b[39m`,
      bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
      getColorMode: () => "truecolor" as const,
    };
    const components = [createPiHeaderComponent(), createPiHeaderComponent(ansiiTheme)];
    for (const component of components) {
      for (let width = 1; width <= 100; width++) {
        const lines = component.render(width);
        expect(lines.length).toBeGreaterThan(0);
        expectFits(lines, width);
      }
    }
  });

  it("returns no lines for zero, negative or non-finite widths", () => {
    const component = createPiHeaderComponent();
    expect(component.render(0)).toEqual([]);
    expect(component.render(-1)).toEqual([]);
    expect(component.render(Number.NaN)).toEqual([]);
  });

  it("uses the compact wordmark-only/truncated layout below the badge threshold", () => {
    const component = createPiHeaderComponent();
    expect(stripAnsi(component.render(10)[0]!)).toBe(" rolebox");
    expect(stripAnsi(component.render(7)[0]!)).toBe("rolebox");
    expect(stripAnsi(component.render(6)[0]!)).toBe("roleb\u2026");
    expect(stripAnsi(component.render(2)[0]!)).toBe("r\u2026");
    expect(stripAnsi(component.render(1)[0]!)).toBe("\u2026");
    expect(component.render(10)[0]).not.toMatch(HALF_BLOCK);
  });

  it("shows the compact R badge from width 11 through 17", () => {
    const component = createPiHeaderComponent();
    expect(stripAnsi(component.render(11)[0]!)).toBe(" R  rolebox");
    expect(stripAnsi(component.render(12)[0]!)).toBe("  R  rolebox");
    for (const width of [11, 12, 17]) {
      const lines = component.render(width);
      expect(lines).toHaveLength(1);
      const plain = stripAnsi(lines[0]!);
      expect(plain).toContain(" R ");
      expect(plain).toContain(WORDMARK);
      expect(plain).not.toMatch(HALF_BLOCK);
      expect(plain).not.toContain(TAGLINE);
      expectFits(lines, width);
    }
  });

  it("switches from compact text to the half-block logo at width 18 and reveals the tagline at width 54", () => {
    const component = createPiHeaderComponent();

    const narrow = component.render(17);
    expect(narrow.join("")).not.toMatch(HALF_BLOCK);
    expect(stripAnsi(narrow.join("\n"))).toContain(WORDMARK);

    const art = component.render(18);
    expect(art).toHaveLength(4);
    const artPlain = art.map(stripAnsi);
    expect(artPlain.every((line) => HALF_BLOCK.test(line))).toBe(true);
    expect(artPlain[1]).toContain(WORDMARK);
    expect(artPlain.join("\n")).not.toContain(TAGLINE);
    expectFits(art, 18);

    const wideBeforeTagline = component.render(53);
    expect(wideBeforeTagline).toHaveLength(4);
    expect(wideBeforeTagline.map(stripAnsi).join("\n")).not.toContain(TAGLINE);
    expectFits(wideBeforeTagline, 53);

    const wideWithTagline = component.render(54);
    expect(wideWithTagline).toHaveLength(4);
    expect(stripAnsi(wideWithTagline[2]!)).toMatch(
      /^ [\u2580\u2584\u2588]{8}  Composable AI agent teams, defined in YAML\.$/,
    );
    expect(displayWidth(wideWithTagline[2]!)).toBe(54);
    expectFits(wideWithTagline, 54);
  });

  it("uses the compact text layout on Apple Terminal at every width", () => {
    process.env.TERM_PROGRAM = "Apple_Terminal";
    const component = createPiHeaderComponent();

    for (const width of [11, 17, 18, 43, 44, 54, 80]) {
      const lines = component.render(width);
      const plain = lines.map(stripAnsi).join("\n");
      expect(plain).not.toMatch(HALF_BLOCK);
      expect(plain).toContain(" R ");
      expect(plain).toContain(WORDMARK);
      if (width >= 44) expect(plain).toContain(TAGLINE);
      else expect(plain).not.toContain(TAGLINE);
      expectFits(lines, width);
    }

    const wide = component.render(80);
    expect(wide).toHaveLength(2);
    expect(stripAnsi(wide[1]!)).toBe(` ${TAGLINE}`);
    expect(displayWidth(wide[1]!)).toBe(44);
  });

  it("keeps the art layout for non-Apple TERM_PROGRAM values", () => {
    process.env.TERM_PROGRAM = "iTerm.app";
    const lines = createPiHeaderComponent().render(54);
    expect(lines).toHaveLength(4);
    expect(lines.join("")).toMatch(HALF_BLOCK);
    expect(stripAnsi(lines[2]!)).toContain(TAGLINE);
  });

  it("uses Pi theme tokens for the wordmark and tagline", () => {
    const fg = vi.fn((_token: string, text: string) => text);
    const bold = vi.fn((text: string) => text);
    const component = createPiHeaderComponent({ fg, bold });

    const lines = component.render(54).map(stripAnsi);
    expect(lines[1]).toContain(WORDMARK);
    expect(lines[2]).toContain(TAGLINE);
    expect(fg.mock.calls).toContainEqual(["text", WORDMARK]);
    expect(fg.mock.calls).toContainEqual(["muted", TAGLINE]);
    expect(bold).toHaveBeenCalledWith(WORDMARK);
    expect(fg.mock.calls.every(([token]) => token === "text" || token === "muted")).toBe(true);
  });

  it("re-renders with updated width and theme without caching", () => {
    let color = 31;
    const theme = {
      fg: (_token: string, text: string) => `\x1b[${color}m${text}\x1b[0m`,
      bold: (text: string) => text,
    };
    const component = createPiHeaderComponent(theme);

    const narrow = component.render(17);
    expect(narrow).toHaveLength(1);
    expect(narrow[0]).toContain("\x1b[31m");
    expect(narrow.join("")).not.toMatch(HALF_BLOCK);

    const wide = component.render(54);
    expect(wide).toHaveLength(4);
    expect(wide.join("\n")).toContain(TAGLINE);
    expect(wide.join("\n")).toContain("\x1b[31m");

    color = 32;
    expect(() => component.invalidate()).not.toThrow();
    const restyled = component.render(54);
    expect(restyled.join("\n")).toContain("\x1b[32m");
    expect(restyled.join("\n")).not.toContain("\x1b[31m");
  });

  it("renders brand-palette truecolor by default and Pi's 256-color quantization when requested", () => {
    const truecolor = createPiHeaderComponent({ getColorMode: () => "truecolor" })
      .render(54)
      .join("\n");
    for (const code of [
      "38;2;56;189;248", // sky-400 cube top
      "38;2;14;165;233", // sky-500 cube left
      "38;2;2;132;199", // sky-600 cube right
      "38;2;13;17;23", // #0D1117 tile
      "38;2;255;255;255", // white R
    ]) {
      expect(truecolor).toContain(code);
    }
    expect(truecolor).not.toMatch(/\x1b\[(?:38|48);5;/);

    const color256 = createPiHeaderComponent({ getColorMode: () => "256color" })
      .render(54)
      .join("\n");
    for (const code of [
      "38;5;75", // #38BDF8
      "38;5;38", // #0EA5E9
      "38;5;32", // #0284C7
      "38;5;16", // #0D1117
      "38;5;231", // white
    ]) {
      expect(color256).toContain(code);
    }
    expect(color256).not.toMatch(/\x1b\[(?:38|48);2;/);

    const badgeTruecolor = createPiHeaderComponent().render(17).join("\n");
    expect(badgeTruecolor).toContain(
      "\x1b[38;2;255;255;255m\x1b[48;2;2;132;199m\x1b[1m R \x1b[0m",
    );
    const badge256 = createPiHeaderComponent({ getColorMode: () => "256color" })
      .render(17)
      .join("\n");
    expect(badge256).toContain(
      "\x1b[38;5;231m\x1b[48;5;32m\x1b[1m R \x1b[0m",
    );
  });

  it("creates a factory that builds components for the supplied theme", () => {
    const factory = createPiHeaderFactory();
    expect(typeof factory).toBe("function");
    const fg = vi.fn((_token: string, text: string) => text);
    const bold = vi.fn((text: string) => text);
    const component = factory({ terminal: { columns: 80 } }, { fg, bold });

    expect(typeof component.render).toBe("function");
    expect(typeof component.invalidate).toBe("function");
    const lines = component.render(54);
    expect(lines.map(stripAnsi).join("\n")).toContain(WORDMARK);
    expect(lines.map(stripAnsi).join("\n")).toContain(TAGLINE);
    expect(fg.mock.calls).toContainEqual(["text", WORDMARK]);
    expect(fg.mock.calls).toContainEqual(["muted", TAGLINE]);
  });
});

type SessionHandler = (event: unknown, ctx: unknown) => unknown;

interface HeaderCall {
  self: unknown;
  factory: unknown;
}

function createUi(calls: HeaderCall[] = []) {
  const ui = {
    setHeader(this: unknown, factory: unknown) {
      calls.push({ self: this, factory });
    },
  };
  return { ui, calls };
}

function createHost(options: {
  getSettings?: () => unknown;
  unsubscribe?: (() => void) | void;
} = {}) {
  const handlers: SessionHandler[] = [];
  const unsubscribe = vi.fn();
  const on = vi.fn((event: string, handler: SessionHandler) => {
    handlers.push(handler);
    events.push(event);
    return options.unsubscribe ?? unsubscribe;
  });
  const events: string[] = [];
  const pi: PiHeaderHost = {
    on,
    ...(options.getSettings === undefined ? {} : { getSettings: options.getSettings }),
  };
  return {
    pi,
    on,
    events,
    handlers,
    unsubscribe,
    fire(ctx: unknown, event: unknown = { type: "session_start", reason: "startup" }) {
      for (const handler of [...handlers]) {
        expect(() => handler(event, ctx)).not.toThrow();
      }
    },
  };
}

function createHeaderCtx(options: { mode?: unknown; withMode?: boolean } = {}) {
  const calls: HeaderCall[] = [];
  const { ui } = createUi(calls);
  const ctx: Record<string, unknown> = { ui };
  if (options.withMode !== false) {
    ctx.mode = "mode" in options ? options.mode : "tui";
  }
  return { ctx, ui, calls };
}

describe("Pi TUI header wiring", () => {
  it("subscribes to session_start and installs a header factory on TUI ctx.ui.setHeader", () => {
    const host = createHost();
    const result = wirePiHeader({ pi: host.pi });

    expect(host.on).toHaveBeenCalledTimes(1);
    expect(host.on).toHaveBeenCalledWith("session_start", expect.any(Function));
    expect(host.events).toEqual(["session_start"]);
    expect(host.handlers).toHaveLength(1);
    expect(host.unsubscribe).not.toHaveBeenCalled();

    const { ctx, ui, calls } = createHeaderCtx();
    host.fire(ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.self).toBe(ui);
    expect(typeof calls[0]!.factory).toBe("function");

    const component = (calls[0]!.factory as PiHeaderFactory)(
      {},
      { fg: (_token, text) => text, bold: (text) => text },
    );
    const lines = component.render(80);
    const plain = lines.map(stripAnsi).join("\n");
    expect(plain).toContain(WORDMARK);
    expect(plain).toContain(TAGLINE);
    expect(plain).toMatch(HALF_BLOCK);
    expectFits(lines, 80);

    result.unsubscribe();
    expect(host.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("re-applies the header on every TUI session_start reason", () => {
    const host = createHost();
    wirePiHeader({ pi: host.pi });

    for (const reason of ["startup", "reload", "new", "resume", "fork"]) {
      const { ctx, calls } = createHeaderCtx();
      host.fire(ctx, { type: "session_start", reason });
      expect(calls).toHaveLength(1);
      expect(typeof calls[0]!.factory).toBe("function");
    }
  });

  it("skips non-TUI modes and missing mode/ui/setHeader without throwing", () => {
    const host = createHost();
    wirePiHeader({ pi: host.pi });

    for (const mode of ["rpc", "json", "print", "TUI", undefined]) {
      const { ctx, calls } = createHeaderCtx({ mode });
      host.fire(ctx);
      expect(calls).toHaveLength(0);
    }

    // Missing mode property entirely.
    const noMode = createHeaderCtx({ withMode: false });
    host.fire(noMode.ctx);
    expect(noMode.calls).toHaveLength(0);

    // Contexts that are missing ui, missing setHeader, or carry a non-function.
    for (const ctx of [
      undefined,
      null,
      "not-a-context",
      [],
      { mode: "tui" },
      { mode: "tui", ui: undefined },
      { mode: "tui", ui: {} },
      { mode: "tui", ui: { setHeader: undefined } },
      { mode: "tui", ui: { setHeader: "not-a-function" } },
    ]) {
      expect(() => host.fire(ctx)).not.toThrow();
    }
  });

  it("suppresses the header when quietStartup is true and allows 'header'/false/missing settings", () => {
    let settings: unknown = { quietStartup: true };
    const host = createHost({ getSettings: () => settings });
    wirePiHeader({ pi: host.pi });

    let state = createHeaderCtx();
    host.fire(state.ctx);
    expect(state.calls).toHaveLength(0);

    settings = { quietStartup: "header" };
    state = createHeaderCtx();
    host.fire(state.ctx);
    expect(state.calls).toHaveLength(1);

    settings = { quietStartup: false };
    state = createHeaderCtx();
    host.fire(state.ctx);
    expect(state.calls).toHaveLength(1);

    settings = {};
    state = createHeaderCtx();
    host.fire(state.ctx);
    expect(state.calls).toHaveLength(1);

    // Re-read per session_start: toggle back to true suppresses again.
    settings = { quietStartup: true };
    state = createHeaderCtx();
    host.fire(state.ctx, { type: "session_start", reason: "reload" });
    expect(state.calls).toHaveLength(0);
  });

  it("treats missing or throwing getSettings as not quiet (fail-open)", () => {
    const missing = createHost();
    wirePiHeader({ pi: missing.pi });
    const missingState = createHeaderCtx();
    missing.fire(missingState.ctx);
    expect(missingState.calls).toHaveLength(1);

    const throwing = createHost({
      getSettings: () => {
        throw new Error("settings unavailable");
      },
    });
    wirePiHeader({ pi: throwing.pi });
    const throwingState = createHeaderCtx();
    expect(() => throwing.fire(throwingState.ctx)).not.toThrow();
    expect(throwingState.calls).toHaveLength(1);
  });

  it("contains setHeader and mode-getter failures without throwing and retries on the next session_start", () => {
    const host = createHost();
    wirePiHeader({ pi: host.pi });

    let attempts = 0;
    const throwingUi = {
      setHeader() {
        attempts++;
        throw new Error("host rejected header");
      },
    };
    expect(() => host.fire({ mode: "tui", ui: throwingUi })).not.toThrow();
    expect(attempts).toBe(1);

    const throwingMode = {
      get mode(): string {
        throw new Error("mode unavailable");
      },
    };
    expect(() => host.fire(throwingMode)).not.toThrow();
    expect(attempts).toBe(1);

    const state = createHeaderCtx();
    host.fire(state.ctx);
    expect(state.calls).toHaveLength(1);
  });

  it("handles missing, failed or absent unsubscribe subscriptions safely", () => {
    const missingOn = wirePiHeader({ pi: {} });
    expect(typeof missingOn.unsubscribe).toBe("function");
    expect(() => missingOn.unsubscribe()).not.toThrow();

    const thrownOn = wirePiHeader({
      pi: {
        on: () => {
          throw new Error("subscription rejected");
        },
      },
    });
    expect(typeof thrownOn.unsubscribe).toBe("function");
    expect(() => thrownOn.unsubscribe()).not.toThrow();

    const undefinedDisposer = wirePiHeader({ pi: { on: () => undefined } });
    expect(() => undefinedDisposer.unsubscribe()).not.toThrow();

    const throwingUnsubscribeHost = createHost({
      unsubscribe: () => {
        throw new Error("unsubscribe rejected");
      },
    });
    const throwingUnsubscribe = wirePiHeader({ pi: throwingUnsubscribeHost.pi });
    expect(() => throwingUnsubscribe.unsubscribe()).not.toThrow();
    expect(() => throwingUnsubscribe.unsubscribe()).not.toThrow();
  });
});
