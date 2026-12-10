/**
 * Tuning constants for the Playwright driver boundary.
 */

import type { BrowseViewport } from "./types.ts";

/** Per-action timeout when a caller names none. */
export const DEFAULT_BROWSE_TIMEOUT_MS = 30_000;

/** How long launching one browser may take. */
export const DEFAULT_BROWSE_LAUNCH_TIMEOUT_MS = 60_000;

/** A realistic desktop viewport, so the page is not in a 1280x720 test frame. */
export const DEFAULT_BROWSE_VIEWPORT: BrowseViewport = { width: 1366, height: 768 };

/** The longest a single `wait` may sleep. */
export const BROWSE_MAX_WAIT_MS = 60_000;

/** Default character cap for `read`. */
export const READ_DEFAULT_MAX_CHARS = 20_000;

/** Hard ceiling for `read`, even when a caller asks for more. */
export const READ_MAX_CHARS = 200_000;

/** The Chromium flag that keeps `navigator.webdriver` from identifying automation. */
export const AUTOMATION_CONTROLLED_ARG = "--disable-blink-features=AutomationControlled";

