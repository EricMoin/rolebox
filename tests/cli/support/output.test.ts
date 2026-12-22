import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bold, gray, red } from "../../../src/cli/format.ts";
import {
  writeJson,
  writeNdjson,
  writeStderrLine,
  writeStderrRaw,
  writeStdoutLine,
  writeStdoutRaw,
  writeWarningLine,
} from "../../../src/cli/support/output.ts";

const ENV_KEYS = ["NO_COLOR", "CI", "TERM"] as const;

let savedEnv: Record<string, string | undefined>;
let savedStdoutIsTTY: PropertyDescriptor | undefined;
let savedStderrIsTTY: PropertyDescriptor | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  savedStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  savedStderrIsTTY = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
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
  if (savedStderrIsTTY) {
    Object.defineProperty(process.stderr, "isTTY", savedStderrIsTTY);
  } else {
    delete (process.stderr as { isTTY?: boolean }).isTTY;
  }
});

function configureStreamTTY(
  stream: NodeJS.WriteStream,
  isTTY: boolean,
): void {
  Object.defineProperty(stream, "isTTY", {
    value: isTTY,
    configurable: true,
    writable: true,
  });
}

function configureStdout(
  isTTY: boolean,
  env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {},
): void {
  configureStreamTTY(process.stdout, isTTY);
  delete process.env.NO_COLOR;
  delete process.env.CI;
  process.env.TERM = "xterm-256color";
  Object.assign(process.env, env);
}

describe("human output writers", () => {
  it("sanitizes multiline stdout while preserving intentional lines and palette styling on an eligible TTY", () => {
    configureStdout(true);
    const styled = `${bold("Bold")} ${gray("gray")}`;
    writeStdoutLine(
      `${styled}\nline2 https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x\u001b[2J\u0007`,
    );

    expect(logSpy).toHaveBeenCalledTimes(1);
    const output = String(logSpy.mock.calls[0]![0]);
    expect(output).toContain("\u001b[1mBold\u001b[22m \u001b[38;5;244mgray\u001b[39m\n");
    expect(output).toContain("line2 https://***@example.com/x\\x1B[2J\\x07");
    expect(output.split("\n")).toHaveLength(2);
    expect(output).not.toContain("EXAMPLE_SECRET");
    expect(output).not.toContain("\u001b[2J");
    expect(output).not.toContain("\u0007");
  });

  it.each([
    { name: "an eligible TTY", configure: () => configureStdout(true) },
    { name: "NO_COLOR on a TTY", configure: () => configureStdout(true, { NO_COLOR: "1" }) },
    { name: "CI on a TTY", configure: () => configureStdout(true, { CI: "1" }) },
    { name: "TERM=dumb on a TTY", configure: () => configureStdout(true, { TERM: "dumb" }) },
    { name: "a non-TTY", configure: () => configureStdout(false) },
  ])("escapes data-derived SGR instead of emitting raw ESC for $name", ({ configure }) => {
    configure();
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["raw user \u001b[31mRED\u001b[39m", "raw user \\x1B[31mRED\\x1B[39m"],
      ["raw user \u001b[1mBold\u001b[22m", "raw user \\x1B[1mBold\\x1B[22m"],
    ];
    for (const [input, expected] of cases) {
      logSpy.mockClear();
      writeStdoutLine(input);
      expect(logSpy).toHaveBeenCalledTimes(1);
      const output = String(logSpy.mock.calls[0]![0]);
      expect(output).toBe(expected);
      expect(output).not.toContain("\u001b");
    }
  });

  it("escapes data-derived SGR while keeping palette styling on the same TTY line", () => {
    configureStdout(true);
    writeStdoutLine(`${bold("Safe")} raw \u001b[31mRED\u001b[39m`);

    const output = String(logSpy.mock.calls[0]![0]);
    expect(output).toContain("\u001b[1mSafe\u001b[22m");
    expect(output).not.toContain("\u001b[31m");
    expect(output).not.toContain("\u001b[39m");
    expect(output).toContain("raw \\x1B[31mRED\\x1B[39m");
  });

  it.each([
    { name: "an eligible TTY", isTTY: true, env: {}, styled: true },
    { name: "NO_COLOR on a TTY", isTTY: true, env: { NO_COLOR: "1" }, styled: false },
    { name: "CI on a TTY", isTTY: true, env: { CI: "1" }, styled: false },
    { name: "TERM=dumb on a TTY", isTTY: true, env: { TERM: "dumb" }, styled: false },
    { name: "a non-TTY", isTTY: false, env: {}, styled: false },
  ])("escapes data-derived SGR on stderr and warning lines for $name", ({ isTTY, env, styled }) => {
    configureStdout(isTTY, env);
    configureStreamTTY(process.stderr, isTTY);
    writeStderrLine(`${red("Bad")} raw \u001b[31mRED\u001b[39m`);
    writeWarningLine(`warn ${bold("Bold")} raw \u001b[1mBold\u001b[22m`);

    const expectedError = styled
      ? "\u001b[31mBad\u001b[39m raw \\x1B[31mRED\\x1B[39m"
      : "Bad raw \\x1B[31mRED\\x1B[39m";
    const expectedWarning = styled
      ? "warn \u001b[1mBold\u001b[22m raw \\x1B[1mBold\\x1B[22m"
      : "warn Bold raw \\x1B[1mBold\\x1B[22m";
    expect(String(errorSpy.mock.calls[0]![0])).toBe(expectedError);
    expect(String(warnSpy.mock.calls[0]![0])).toBe(expectedWarning);
  });

  it("sanitizes stderr and warning lines", () => {
    const hostile = "bad https://user:SECRET@example.com/x\u001b[2J";
    writeStderrLine(hostile);
    writeWarningLine(`warn ${hostile}`);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0]![0])).toBe(
      "bad https://***@example.com/x\\x1B[2J",
    );
    expect(String(warnSpy.mock.calls[0]![0])).toBe(
      "warn bad https://***@example.com/x\\x1B[2J",
    );
  });

  it("calls console methods dynamically rather than capturing them at import time", () => {
    const replacement = vi.fn();
    const original = console.log;
    console.log = replacement;
    try {
      writeStdoutLine("later");
    } finally {
      console.log = original;
    }
    expect(replacement).toHaveBeenCalledWith("later");
  });
});

describe("structured output writers", () => {
  it("emits redacted, parseable pretty JSON with credential-shaped keys and values", () => {
    const payload = {
      id: "role-a",
      url: "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/repo",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/key": 1,
      "registry:role@2.0.0": "kept",
    };
    writeJson(payload);

    expect(logSpy).toHaveBeenCalledTimes(1);
    const raw = String(logSpy.mock.calls[0]![0]);
    expect(raw).toContain("\n  \"id\": \"role-a\"");
    expect(raw).not.toContain("EXAMPLE_USER");
    expect(raw).not.toContain("EXAMPLE_SECRET");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed).toEqual({
      id: "role-a",
      url: "https://***@example.com/repo",
      "https://***@example.com/key": 1,
      "registry:role@2.0.0": "kept",
    });
  });

  it("emits one redacted JSON document per NDJSON line", () => {
    const first = {
      id: "a",
      token: "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/x",
      "https://EXAMPLE_USER:EXAMPLE_SECRET@example.com/key": "value",
    };
    const second = {
      id: "b",
      token: "https://example.com/plain",
      "registry:role@2.0.0": "kept",
    };
    writeNdjson(first);
    writeNdjson(second);

    expect(logSpy).toHaveBeenCalledTimes(2);
    const lines = logSpy.mock.calls.map((call: unknown[]) => String(call[0]));
    for (const line of lines) expect(line).not.toContain("\n");
    expect(lines[0]).not.toContain("EXAMPLE_USER");
    expect(lines[0]).not.toContain("EXAMPLE_SECRET");
    expect(JSON.parse(lines[0]!)).toEqual({
      id: "a",
      token: "https://***@example.com/x",
      "https://***@example.com/key": "value",
    });
    expect(JSON.parse(lines[1]!)).toEqual(second);
  });

  it("passes raw chunks through unchanged for trusted structured output", () => {
    const stdoutWrite = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderrWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    writeStdoutRaw("raw-out");
    writeStderrRaw("raw-err");

    expect(stdoutWrite).toHaveBeenCalledWith("raw-out");
    expect(stderrWrite).toHaveBeenCalledWith("raw-err");
  });
});
