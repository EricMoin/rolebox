import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bold, green, printField, printHeader } from "../../src/cli/format.ts";
import { writeStdoutLine } from "../../src/cli/support/output.ts";

const ENV_KEYS = ["NO_COLOR", "CI", "TERM"] as const;

let savedEnv: Record<string, string | undefined>;
let savedStdoutIsTTY: PropertyDescriptor | undefined;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  savedStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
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
});

function configureStdout(isTTY: boolean, env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}): void {
  Object.defineProperty(process.stdout, "isTTY", {
    value: isTTY,
    configurable: true,
    writable: true,
  });
  delete process.env.NO_COLOR;
  delete process.env.CI;
  process.env.TERM = "xterm-256color";
  Object.assign(process.env, env);
}

describe("format color helpers", () => {
  it("apply the shared policy at call time", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    configureStdout(true);
    writeStdoutLine(`${bold("title")} ${green("ok")}`);
    expect(String(log.mock.calls[0]![0])).toBe(
      "\u001b[1mtitle\u001b[22m \u001b[32mok\u001b[39m",
    );

    process.env.NO_COLOR = "1";
    writeStdoutLine(`${bold("title")} ${green("ok")}`);
    expect(String(log.mock.calls[1]![0])).toBe("title ok");

    delete process.env.NO_COLOR;
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    writeStdoutLine(`${bold("title")} ${green("ok")}`);
    expect(String(log.mock.calls[2]![0])).toBe("title ok");
  });

  it("styles palette labels on an eligible TTY while escaping data-derived SGR in values", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    configureStdout(true);

    printField("Label:", "value \u001b[31mRED\u001b[39m and \u001b[1mBold\u001b[22m");

    const output = String(log.mock.calls[0]![0]);
    expect(output).toContain("\u001b[2m");
    expect(output).not.toContain("\u001b[31m");
    expect(output).not.toContain("\u001b[1mBold");
    expect(output).toContain("value \\x1B[31mRED\\x1B[39m and \\x1B[1mBold\\x1B[22m");
  });

  it("keeps header and field output display-safe through the stdout writer", () => {
    configureStdout(false);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    printHeader("Title\u001b[2J");
    printField("Label:", "value https://user:SECRET@example.com/x");

    expect(log).toHaveBeenCalledTimes(4);
    expect(String(log.mock.calls[0]![0])).toBe("");
    expect(String(log.mock.calls[1]![0])).toBe("Title\\x1B[2J");
    expect(String(log.mock.calls[2]![0])).toBe("─".repeat(50));
    expect(String(log.mock.calls[3]![0])).toContain("value https://***@example.com/x");
    expect(String(log.mock.calls[3]![0])).not.toContain("SECRET");
    expect(String(log.mock.calls[3]![0])).not.toContain("\u001b");
  });
});
