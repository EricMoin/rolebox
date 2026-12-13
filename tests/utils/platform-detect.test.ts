import { afterEach, describe, expect, it } from "vitest";
import { currentPlatform, setPlatformForTest } from "../../src/utils/platform-detect.ts";

afterEach(() => setPlatformForTest(undefined));

describe("platform detection seam", () => {
  it("defaults to process.platform and honors the test override", () => {
    expect(currentPlatform()).toBe(process.platform);
    setPlatformForTest("win32");
    expect(currentPlatform()).toBe("win32");
    setPlatformForTest("darwin");
    expect(currentPlatform()).toBe("darwin");
    setPlatformForTest(undefined);
    expect(currentPlatform()).toBe(process.platform);
  });
});
