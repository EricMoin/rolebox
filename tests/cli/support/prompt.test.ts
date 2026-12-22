import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PassThrough } from "node:stream";
import {
  TtyRequiredError,
  assertInteractiveContext,
  confirmDestructiveAction,
  readlinePrompt,
  requireInteractive,
} from "../../../src/cli/support/prompt.ts";

let savedStdinIsTTY: PropertyDescriptor | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedStdinIsTTY) {
    Object.defineProperty(process.stdin, "isTTY", savedStdinIsTTY);
  } else {
    delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
});

function setStdinTTY(value: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", {
    value,
    configurable: true,
    writable: true,
  });
}

describe("TTY guard helpers", () => {
  it("requireInteractive throws one sanitized TtyRequiredError only on non-TTY stdin", () => {
    setStdinTTY(false);
    let caught: unknown;
    try {
      requireInteractive("needs a TTY https://user:SECRET@example.com/x\u001b[2J");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TtyRequiredError);
    expect((caught as Error).name).toBe("TtyRequiredError");
    expect((caught as Error).message).toBe(
      "needs a TTY https://***@example.com/x\\x1B[2J",
    );

    setStdinTTY(true);
    expect(() => requireInteractive("needs a TTY")).not.toThrow();
  });

  it("assertInteractiveContext names the command and non-interactive alternative", () => {
    setStdinTTY(false);
    expect(() =>
      assertInteractiveContext("install", "Pass a role specifier explicitly."),
    ).toThrow(
      "Interactive role selection for `rolebox install` requires a TTY. Pass a role specifier explicitly.",
    );

    setStdinTTY(true);
    expect(() =>
      assertInteractiveContext("install", "Pass a role specifier explicitly."),
    ).not.toThrow();
  });
});

describe("confirmDestructiveAction", () => {
  const base = {
    message: "Delete thing?",
    nonInteractiveMessage: "Confirmation requires a TTY. Re-run with --yes.",
  };

  it("returns true immediately for --yes without drawing a prompt", async () => {
    const prompt = vi.fn(async () => {
      throw new Error("must not prompt");
    });
    await expect(
      confirmDestructiveAction({
        ...base,
        yes: true,
        isInteractive: () => false,
        prompt,
      }),
    ).resolves.toBe(true);
    expect(prompt).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();
  });

  it("rejects with a sanitized TtyRequiredError on non-TTY stdin", async () => {
    const prompt = vi.fn(async () => {
      throw new Error("must not prompt");
    });
    await expect(
      confirmDestructiveAction({
        ...base,
        yes: false,
        isInteractive: () => false,
        prompt,
        nonInteractiveMessage: "denied https://user:SECRET@example.com/x\u001b[2J",
      }),
    ).rejects.toThrow(TtyRequiredError);
    expect(prompt).not.toHaveBeenCalled();
    expect(logSpy).not.toHaveBeenCalled();

    await expect(
      confirmDestructiveAction({
        ...base,
        yes: false,
        isInteractive: () => false,
        prompt: async () => "y",
      }),
    ).rejects.toThrow("Confirmation requires a TTY. Re-run with --yes.");
  });

  it.each(["y", "Y", "yes", " YES \n"])(
    "accepts %j after printing the (y/N) question",
    async (answer) => {
      const prompt = vi.fn(async () => answer);
      await expect(
        confirmDestructiveAction({
          ...base,
          yes: false,
          isInteractive: () => true,
          prompt,
        }),
      ).resolves.toBe(true);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(prompt).toHaveBeenCalledWith("");
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith("Delete thing? (y/N)");
    },
  );

  it.each(["", "n", "no", "maybe"])(
    "declines %j, prints Cancelled. and returns false",
    async (answer) => {
      const prompt = vi.fn(async () => answer);
      await expect(
        confirmDestructiveAction({
          ...base,
          yes: false,
          isInteractive: () => true,
          prompt,
        }),
      ).resolves.toBe(false);
      expect(prompt).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toEqual([
        "Delete thing? (y/N)",
        "Cancelled.",
      ]);
    },
  );

  it("sanitizes the question text written to stdout", async () => {
    await confirmDestructiveAction({
      yes: false,
      message: "Delete https://user:SECRET@example.com/x\u001b[2J?",
      nonInteractiveMessage: "requires TTY",
      isInteractive: () => true,
      prompt: async () => "n",
    });
    const output = String(logSpy.mock.calls[0]![0]);
    expect(output).toBe("Delete https://***@example.com/x\\x1B[2J? (y/N)");
    expect(output).not.toContain("SECRET");
  });
});

describe("readlinePrompt", () => {
  it("reads one line from injected streams", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const pending = readlinePrompt("confirm: ", { input, output });
    input.end("y\n");
    await expect(pending).resolves.toBe("y");
    expect(String(output.read())).toContain("confirm: ");
  });
});
