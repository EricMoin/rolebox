import { describe, expect, it } from "vitest";
import {
  isCiEnvironment,
  isColorSupported,
  isDumbTerminal,
  isFullscreenSupported,
  isInteractiveInput,
  isTTY,
} from "../../../src/cli/support/terminal.ts";

describe("stream TTY detection", () => {
  it("reports TTY only when the stream explicitly says so", () => {
    expect(isTTY({ isTTY: true })).toBe(true);
    expect(isTTY({ isTTY: false })).toBe(false);
    expect(isTTY(undefined)).toBe(false);
    expect(isTTY(null)).toBe(false);
  });

  it("uses the same predicate for interactive stdin", () => {
    expect(isInteractiveInput({ isTTY: true })).toBe(true);
    expect(isInteractiveInput({ isTTY: false })).toBe(false);
    expect(isInteractiveInput(undefined)).toBe(false);
  });
});

describe("terminal environment detection", () => {
  it("treats any non-empty CI value as CI", () => {
    expect(isCiEnvironment({})).toBe(false);
    expect(isCiEnvironment({ CI: "" })).toBe(false);
    for (const value of ["1", "0", "true", "false"]) {
      expect(isCiEnvironment({ CI: value }), value).toBe(true);
    }
  });

  it("detects only the exact TERM=dumb value", () => {
    expect(isDumbTerminal({})).toBe(false);
    expect(isDumbTerminal({ TERM: "xterm-256color" })).toBe(false);
    expect(isDumbTerminal({ TERM: "dumb" })).toBe(true);
    expect(isDumbTerminal({ TERM: "DUMB" })).toBe(false);
  });
});

describe("isColorSupported", () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };

  it("requires a TTY stream and a clean environment", () => {
    expect(isColorSupported(tty, {})).toBe(true);
    expect(isColorSupported(tty, { TERM: "xterm-256color" })).toBe(true);
    expect(isColorSupported(pipe, {})).toBe(false);
    expect(isColorSupported(pipe, { TERM: "xterm-256color" })).toBe(false);
    expect(isColorSupported(undefined, {})).toBe(false);
  });

  it("disables color for NO_COLOR including the explicit value 0", () => {
    expect(isColorSupported(tty, { NO_COLOR: "1" })).toBe(false);
    expect(isColorSupported(tty, { NO_COLOR: "0" })).toBe(false);
    expect(isColorSupported(tty, { NO_COLOR: "false" })).toBe(false);
  });

  it("disables color for CI and TERM=dumb", () => {
    expect(isColorSupported(tty, { CI: "1" })).toBe(false);
    expect(isColorSupported(tty, { CI: "true" })).toBe(false);
    expect(isColorSupported(tty, { TERM: "dumb" })).toBe(false);
  });
});

describe("isFullscreenSupported", () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };

  it("requires a TTY without CI or TERM=dumb", () => {
    expect(isFullscreenSupported(tty, {})).toBe(true);
    expect(isFullscreenSupported(tty, { TERM: "xterm-256color" })).toBe(true);
    expect(isFullscreenSupported(pipe, {})).toBe(false);
    expect(isFullscreenSupported(tty, { CI: "1" })).toBe(false);
    expect(isFullscreenSupported(tty, { TERM: "dumb" })).toBe(false);
  });

  it("ignores NO_COLOR because it suppresses styling, not full-screen controls", () => {
    expect(isFullscreenSupported(tty, { NO_COLOR: "1" })).toBe(true);
    expect(isFullscreenSupported(tty, { NO_COLOR: "0" })).toBe(true);
  });
});
