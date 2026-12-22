import { describe, expect, it } from "vitest";
import { chromiumSource } from "../../src/browse/chromium.ts";

describe("Chromium executable selection", () => {
  it("rejects missing executables and directories without launching", () => {
    expect(chromiumSource(true, [process.cwd()], process.execPath + ".missing")).toBeUndefined();
  });

  it("prefers the managed executable and falls back to an installed executable", () => {
    expect(chromiumSource(true, [process.execPath], process.execPath)?.source).toBe("playwright");
    expect(chromiumSource(true, [process.execPath], process.execPath + ".missing")).toEqual({
      executablePath: process.execPath, source: "system",
    });
  });
});
