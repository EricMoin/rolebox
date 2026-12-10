import { describe, expect, it } from "vitest";
import * as driver from "../../src/browse/playwright-driver.ts";
import * as session from "../../src/browse/session.ts";
import { BrowseSessionPage as SplitPage } from "../../src/browse/session-page.ts";
import { clampReadMaxChars, truncateReadContent } from "../../src/browse/read.ts";
import { buildBrowseAttachment, browseCaptureTimestamp, nextBrowseCaptureSequence } from "../../src/browse/capture.ts";
import { buildFileAttachment, captureTimestamp } from "../../src/utils/capture-artifacts.ts";

describe("browse module split compatibility", () => {
  it("keeps the driver public functions/constants exported", () => {
    expect(typeof driver.launchPlaywrightDriver).toBe("function");
    expect(typeof driver.mapPlaywrightError).toBe("function");
    expect(typeof driver.clampReadMaxChars).toBe("function");
    expect(typeof driver.truncateReadContent).toBe("function");
    expect(driver.DEFAULT_BROWSE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(driver.READ_DEFAULT_MAX_CHARS).toBeGreaterThan(0);
    expect(driver.AUTOMATION_CONTROLLED_ARG).toContain("disable-blink-features");
  });

  it("keeps read helpers and page class available through their historical modules", () => {
    expect(driver.clampReadMaxChars).toBe(clampReadMaxChars);
    expect(driver.truncateReadContent).toBe(truncateReadContent);
    expect(driver.clampReadMaxChars(0)).toBe(1);
    expect(driver.truncateReadContent("abcdef", 3).truncated).toBe(true);
    expect(session.BrowseSessionPage).toBe(SplitPage);
  });

  it("maps capture wrappers onto the shared implementation", () => {
    expect(buildBrowseAttachment(new Uint8Array([1]), "image/png", "a.png"))
      .toEqual(buildFileAttachment(new Uint8Array([1]), "image/png", "a.png"));
    expect(browseCaptureTimestamp(new Date("2026-01-02T03:04:05.006Z")))
      .toBe(captureTimestamp(new Date("2026-01-02T03:04:05.006Z")));
    expect(nextBrowseCaptureSequence()).toBeGreaterThan(0);
  });
});
