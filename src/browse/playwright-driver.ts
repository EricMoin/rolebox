/**
 * The one module that value-imports Playwright.
 *
 * Everything above this boundary — the session manager, the tools, the tests —
 * talks to {@link BrowsePageDriver}. This file narrows the optional peer
 * dependency at a single point (the dynamic `await import("playwright")`), with
 * local structural types for exactly the calls it makes, in the same style as
 * `src/web/playwright-backend.ts`. Module load therefore starts no browser, opens
 * no socket and loads no Playwright code; `playwrightDriverFactory.status()`
 * answers availability synchronously from `detectPlaywright()`.
 *
 * The page driver, structural Playwright types, error translation, launch
 * constants and read helpers live in sibling modules so this file holds only
 * the factory/launch path and the browser driver.
 *
 * Behavior worth naming:
 *
 * - A launched browser gets `chromiumSandbox` kept on for Chromium (Playwright's
 *   own default is off) and the automation-controlled feature flag disabled.
 *   `connectOverCDP` attaches to a browser that already exists: its context is
 *   reused so cookies and logins survive, only pages this driver created are
 *   closed, and `Browser.close` is never sent.
 * - A `dialog` is only recorded. The page stays blocked until the session calls
 *   `acceptDialog`/`dismissDialog`; every other action refuses with
 *   `dialog_open`.
 * - Console, page errors, dialogs, network events and downloads go into the
 *   capped per-page buffers from `types.ts`; downloads are written under the
 *   session's `.rolebox/browse/downloads` directory as they arrive.
 * - Every Playwright error is translated into a {@link BrowseError} with a code
 *   and a next step (timeout, strict-mode ambiguity, closed target, invalid
 *   selector, missing browser).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { convertHtmlToMarkdown } from "../web/html-to-markdown.ts";
import { chromiumSource, chromiumOptions } from "./chromium.ts";
import { detectPlaywright } from "./availability.ts";
import type {
  BrowseDriver,
  BrowseDriverFactory,
  BrowseEngine,
  BrowseLaunchOptions,
  BrowsePageBuffers,
  BrowsePageDriver,
  BrowseViewport,
  DriverStatus,
} from "./types.ts";
import { browseError, createBrowsePageBuffers, type BrowseError } from "./types.ts";
import type {
  PlaywrightBrowserLike,
  PlaywrightBrowserTypeLike,
  PlaywrightContextLike,
  PlaywrightModuleLike,
  PlaywrightPageLike,
} from "./playwright-types.ts";
import {
  closeQuietly,
  errorMessage,
  firstSentence,
  mapLaunchError,
  mapPlaywrightError,
} from "./playwright-errors.ts";
import { PlaywrightPageDriver } from "./playwright-page-driver.ts";
import { validateCdpUrl } from "./cdp.ts";
import {
  AUTOMATION_CONTROLLED_ARG,
  BROWSE_MAX_WAIT_MS,
  DEFAULT_BROWSE_LAUNCH_TIMEOUT_MS,
  DEFAULT_BROWSE_TIMEOUT_MS,
  DEFAULT_BROWSE_VIEWPORT,
} from "./playwright-config.ts";

export {
  AUTOMATION_CONTROLLED_ARG,
  BROWSE_MAX_WAIT_MS,
  DEFAULT_BROWSE_LAUNCH_TIMEOUT_MS,
  DEFAULT_BROWSE_TIMEOUT_MS,
  DEFAULT_BROWSE_VIEWPORT,
} from "./playwright-config.ts";
export { mapPlaywrightError } from "./playwright-errors.ts";
export {
  READ_DEFAULT_MAX_CHARS,
  READ_MAX_CHARS,
  clampReadMaxChars,
  truncateReadContent,
} from "./read.ts";

// ── Factory and launch ───────────────────────────────────────────────────────

/**
 * The installed Playwright version, read from the resolved module's manifest.
 *
 * Resolution already proved the package exists; this only answers "which
 * version" for `browse_status`, and a manifest that cannot be read simply
 * leaves the version unknown rather than failing the status call.
 */
function resolvedModuleVersion(resolvedPath: string | undefined): string | undefined {
  if (resolvedPath === undefined) return undefined;
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(dirname(resolvedPath), "package.json"), "utf8"));
    if (typeof manifest !== "object" || manifest === null) return undefined;
    const version = (manifest as { version?: unknown }).version;
    return typeof version === "string" && version.trim() !== "" ? version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The default driver factory.
 *
 * `status()` probes executables without launching and reads the installed
 * version from the package manifest; `launch()` is the only place a browser
 * process is created.
 */
export const playwrightDriverFactory: BrowseDriverFactory = {
  status(): DriverStatus {
    const availability = detectPlaywright();
    const version = resolvedModuleVersion(availability.resolvedPath);
    const source = availability.available ? chromiumSource() : undefined;
    return {
      available: availability.available,
      resolvedPath: availability.resolvedPath,
      ...(version === undefined ? {} : { version }),
      reason: availability.reason,
      browsersPath: availability.browsersPath,
      chromiumInstalled: !!source,
      chromiumSource: source?.source,
      guidance: source ? undefined : availability.guidance ?? "Install Playwright Chromium or a system Chrome browser.",
    };
  },
  launch(options?: BrowseLaunchOptions): Promise<BrowseDriver> {
    return launchPlaywrightDriver(options);
  },
};

/**
 * Launch a browser (or attach to one over CDP) and return its driver.
 *
 * The launch boundary loads Playwright lazily. A missing module
 * or browser is a {@link BrowseError} with the install command as its hint.
 */
export async function launchPlaywrightDriver(options: BrowseLaunchOptions = {}): Promise<BrowseDriver> {
  const availability = detectPlaywright();
  if (!availability.available) {
    throw browseError(
      "driver_unavailable",
      availability.reason ?? "the playwright module is not available",
      availability.guidance,
    );
  }

  let module: PlaywrightModuleLike;
  try {
    // The one assertion at this boundary: the ambient declaration is too narrow,
    // so the import result is narrowed to the contract used in this file.
    module = (await import("playwright")) as unknown as PlaywrightModuleLike;
  } catch (error) {
    throw browseError(
      "driver_unavailable",
      `the playwright module resolved but could not be loaded (${errorMessage(error)})`,
      availability.guidance,
      error,
    );
  }

  const engine: BrowseEngine = options.engine ?? "chromium";
  const browserType = module[engine];
  if (browserType === undefined) {
    throw browseError(
      "driver_unavailable",
      `playwright exposes no ${engine} browser type`,
      "Use engine=chromium, firefox or webkit.",
    );
  }

  const viewport = options.viewport ?? DEFAULT_BROWSE_VIEWPORT;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BROWSE_TIMEOUT_MS;
  const launchTimeout = DEFAULT_BROWSE_LAUNCH_TIMEOUT_MS;
  const cdpUrl = options.cdpUrl?.trim();

  if (cdpUrl !== undefined && cdpUrl !== "") {
    if (engine !== "chromium") {
      throw browseError(
        "browser_launch_failed",
        `CDP attach is only available for chromium, not ${engine}`,
        "Use engine=chromium with cdp_url, or launch a browser instead of attaching.",
      );
    }
    const validatedCdpUrl = validateCdpUrl(cdpUrl, options.allowRemote === true);
    let browser: PlaywrightBrowserLike;
    try {
      browser = await browserType.connectOverCDP(validatedCdpUrl, { timeout: launchTimeout });
    } catch (error) {
      throw browseError(
        "browser_launch_failed",
        `could not attach to the Chromium at ${validatedCdpUrl} (${firstSentence(errorMessage(error))})`,
        "Check that the endpoint is running and reachable, or launch a browser instead of attaching.",
        error,
      );
    }
    // Attach mode: reuse the existing context so cookies/logins survive. Only
    // create one when the browser has none; never close the browser itself.
    const existing = browser.contexts()[0];
    const context = existing ?? await browser.newContext({ viewport });
    return new PlaywrightBrowserDriver({
      engine,
      browser,
      context,
      owned: false,
      contextOwned: existing === undefined,
      viewport,
      downloadsDirectory: options.downloadsDirectory,
      timeoutMs,
    });
  }

  let browser: PlaywrightBrowserLike;
  try {
    browser = await browserType.launch({
      headless: options.headless !== false,
      // The automation flag is Chromium-specific; other engines ignore args at
      // best and can fail at worst.
      ...(engine === "chromium" ? { args: [AUTOMATION_CONTROLLED_ARG] } : {}),
      // Playwright's own Chromium default is no sandbox; this family keeps it on
      // unless a host explicitly opts out for a constrained environment.
      ...(engine === "chromium" ? { ...chromiumOptions(options.headless !== false), chromiumSandbox: options.chromiumSandbox !== false } : {}),
      timeout: launchTimeout,
      viewport,
    });
  } catch (error) {
    throw mapLaunchError(error, engine);
  }

  let context: PlaywrightContextLike;
  try {
    context = await browser.newContext({ viewport });
  } catch (error) {
    await closeQuietly(() => browser.close());
    throw mapLaunchError(error, engine);
  }

  return new PlaywrightBrowserDriver({
    engine,
    browser,
    context,
    owned: true,
    contextOwned: true,
    viewport,
    downloadsDirectory: options.downloadsDirectory,
    timeoutMs,
  });
}

// ── Browser driver ───────────────────────────────────────────────────────────

interface BrowserDriverOptions {
  engine: BrowseEngine;
  browser: PlaywrightBrowserLike;
  context: PlaywrightContextLike;
  owned: boolean;
  contextOwned: boolean;
  viewport: BrowseViewport;
  downloadsDirectory?: string;
  timeoutMs: number;
}

/** One launched (or attached) browser and the pages this driver created. */
class PlaywrightBrowserDriver implements BrowseDriver {
  readonly engine: BrowseEngine;
  readonly owned: boolean;
  private readonly browser: PlaywrightBrowserLike;
  private readonly context: PlaywrightContextLike;
  private readonly contextOwned: boolean;
  private readonly downloadsDirectory?: string;
  private readonly timeoutMs: number;
  private readonly pages = new Set<BrowsePageDriver>();
  private closed = false;

  constructor(options: BrowserDriverOptions) {
    this.engine = options.engine;
    this.owned = options.owned;
    this.browser = options.browser;
    this.context = options.context;
    this.contextOwned = options.contextOwned;
    this.downloadsDirectory = options.downloadsDirectory;
    this.timeoutMs = options.timeoutMs;
  }

  async newPage(buffers?: BrowsePageBuffers): Promise<BrowsePageDriver> {
    if (this.closed) {
      throw browseError("browser_closed", "the browser is closed", "Launch the session again to open a page.");
    }
    let page: PlaywrightPageLike;
    try {
      page = await this.context.newPage();
    } catch (error) {
      throw mapPlaywrightError(error, "open a page");
    }
    const driver = new PlaywrightPageDriver(page, this.context, {
      downloadsDirectory: this.downloadsDirectory,
      timeoutMs: this.timeoutMs,
      buffers,
    });
    this.pages.add(driver);
    return driver;
  }

  async closePage(page: BrowsePageDriver): Promise<void> {
    this.pages.delete(page);
    await page.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const page of [...this.pages]) {
      await closeQuietly(() => page.close());
    }
    this.pages.clear();
    if (this.contextOwned) await closeQuietly(() => this.context.close());
    // Playwright closes an owned browser, but only disconnects a connectOverCDP client.
    await closeQuietly(() => this.browser.close());
  }
}
