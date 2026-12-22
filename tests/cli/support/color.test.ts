import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ansiPalette, currentPalette } from "../../../src/cli/support/color.ts";
import { writeStdoutLine } from "../../../src/cli/support/output.ts";

const ENV_KEYS = ["NO_COLOR", "CI", "TERM"] as const;

let savedEnv: Record<string, string | undefined>;
let savedStdoutIsTTY: PropertyDescriptor | undefined;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  savedStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedStdoutIsTTY) {
    Object.defineProperty(process.stdout, "isTTY", savedStdoutIsTTY);
  } else {
    delete (process.stdout as { isTTY?: boolean }).isTTY;
  }
});

function configureStdout(options: {
  isTTY?: boolean;
  env?: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;
} = {}): void {
  Object.defineProperty(process.stdout, "isTTY", {
    value: options.isTTY ?? true,
    configurable: true,
    writable: true,
  });
  delete process.env.NO_COLOR;
  delete process.env.CI;
  process.env.TERM = "xterm-256color";
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("ansiPalette", () => {
  it("builds SGR wrappers when enabled", () => {
    const styles = ansiPalette(true);
    expect(styles.bold("x")).toBe("\u001b[1mx\u001b[22m");
    expect(styles.dim("x")).toBe("\u001b[2mx\u001b[22m");
    expect(styles.red("x")).toBe("\u001b[31mx\u001b[39m");
    expect(styles.green("x")).toBe("\u001b[32mx\u001b[39m");
    expect(styles.yellow("x")).toBe("\u001b[33mx\u001b[39m");
    expect(styles.cyan("x")).toBe("\u001b[36mx\u001b[39m");
    expect(styles.magenta("x")).toBe("\u001b[35mx\u001b[39m");
    expect(styles.white("x")).toBe("\u001b[37mx\u001b[39m");
    expect(styles.gray("x")).toBe("\u001b[38;5;244mx\u001b[39m");
    expect(styles.soft("x")).toBe("\u001b[38;5;240mx\u001b[39m");
    expect(styles.border("x")).toBe("\u001b[38;5;238mx\u001b[39m");
    expect(styles.sub("x")).toBe("\u001b[38;5;236mx\u001b[39m");
    expect(styles.bright("x")).toBe("\u001b[97mx\u001b[39m");
  });

  it("is an identity palette when disabled", () => {
    const styles = ansiPalette(false);
    for (const name of [
      "bold",
      "dim",
      "red",
      "green",
      "yellow",
      "cyan",
      "magenta",
      "white",
      "gray",
      "soft",
      "border",
      "sub",
      "bright",
    ] as const) {
      expect(styles[name]("x"), name).toBe("x");
    }
  });
});

describe("currentPalette", () => {
  function renderThroughWriter(value: string): string {
    let output = "";
    const original = console.log;
    console.log = (...args: unknown[]) => {
      output = args.map(String).join(" ");
    };
    try {
      writeStdoutLine(value);
    } finally {
      console.log = original;
    }
    return output;
  }

  it.each([
    { name: "eligible TTY", isTTY: true, env: {}, styled: true },
    { name: "non-TTY", isTTY: false, env: {}, styled: false },
    { name: "NO_COLOR=1", isTTY: true, env: { NO_COLOR: "1" }, styled: false },
    { name: "NO_COLOR=0", isTTY: true, env: { NO_COLOR: "0" }, styled: false },
    { name: "CI=1", isTTY: true, env: { CI: "1" }, styled: false },
    { name: "TERM=dumb", isTTY: true, env: { TERM: "dumb" }, styled: false },
  ])("follows the shared policy for $name", ({ isTTY, env, styled }) => {
    configureStdout({ isTTY, env });
    expect(renderThroughWriter(currentPalette().green("ok"))).toBe(
      styled ? "\u001b[32mok\u001b[39m" : "ok",
    );
  });

  it("re-evaluates TTY and environment state on every call", () => {
    configureStdout({ isTTY: true, env: {} });
    expect(renderThroughWriter(currentPalette().bold("x"))).toContain("\u001b[");
    process.env.NO_COLOR = "1";
    expect(renderThroughWriter(currentPalette().bold("x"))).toBe("x");
    delete process.env.NO_COLOR;
    expect(renderThroughWriter(currentPalette().bold("x"))).toContain("\u001b[");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    expect(renderThroughWriter(currentPalette().bold("x"))).toBe("x");
  });
});
