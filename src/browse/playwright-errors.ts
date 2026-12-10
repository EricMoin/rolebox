/**
 * Playwright failure translation and resource-close helpers.
 */

import { BrowseError, browseError, type BrowseEngine } from "./types.ts";

// ── Error translation ────────────────────────────────────────────────────────

/** The message of any caught value, without a stack. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The first line of a message, clipped — long Playwright errors are multi-line. */
export function firstSentence(value: string): string {
  const line = value.split("\n")[0]?.trim() ?? value;
  return line.length > 240 ? `${line.slice(0, 239)}…` : line;
}

/** Whether an error came from Playwright's timeout machinery. */
export function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  return error.message.includes("Timeout") && error.message.includes("exceeded");
}

export function mapEvaluationError(error: unknown): BrowseError {
  if (error instanceof BrowseError) return error;
  if (error instanceof Error && ["TimeoutError", "TargetClosedError", "ProtocolError"].includes(error.name)) {
    return mapPlaywrightError(error, "evaluate the expression");
  }
  const message = errorMessage(error);
  const detail = message.replace(/^(?:page|frame)\.evaluate:\s*/, "").replace(/^Evaluation failed:\s*/, "");
  const scriptError = /^(?:Error|[\w$]+(?:Error|Exception)):/.test(detail)
    || /\bUtilityScript\.evaluate\b|__playwright_evaluation_script__/.test(message);
  if (scriptError) {
    let hint = "Inspect expression and the current page with browse_snapshot; handle the thrown exception or rejected Promise before evaluating again.";
    if (/^TypeError:/.test(detail) && /\b(?:null|undefined)\b/.test(detail)) {
      hint = "Check the selected page and DOM selector with browse_snapshot; wait for the element with browse_wait and guard null or undefined before accessing its properties.";
    } else if (/^SyntaxError:/.test(detail)) {
      hint = "Fix the JavaScript syntax in expression before evaluating again.";
    } else if (/^ReferenceError:/.test(detail)) {
      hint = "Check variable names and page globals in expression; values from the host process are not available in the page.";
    }
    return browseError(
      "script_error",
      `the page script threw an exception (${firstSentence(message)})`,
      hint,
      error,
    );
  }
  if (/execution context (?:was destroyed|is not available)|cannot find context with (?:specified )?id|frame was detached/i.test(detail)) {
    return browseError(
      "execution_context_destroyed",
      `the page execution context became unavailable (${firstSentence(message)})`,
      "Wait for navigation to finish, then call browse_snapshot to confirm the selected page before evaluating again.",
      error,
    );
  }
  return mapPlaywrightError(error, "evaluate the expression");
}

/**
 * Translate any Playwright failure into a {@link BrowseError}.
 *
 * Codes are chosen so a model can act: `timeout` waits or re-snapshots,
 * `ambiguous_target` switches to a ref, `browser_closed` opens a new page,
 * `invalid_target` fixes the selector, `navigation_failed` fixes the URL.
 */
export function mapPlaywrightError(error: unknown, action: string): BrowseError {
  if (error instanceof BrowseError) return error;
  const message = errorMessage(error);
  const lower = message.toLowerCase();

  if (isTimeoutError(error)) {
    return browseError(
      "timeout",
      `${action} timed out (${firstSentence(message)})`,
      "Wait for the page to settle, raise timeout_ms, or call browse_snapshot to see the current state.",
      error,
    );
  }
  if (lower.includes("strict mode violation")) {
    return browseError(
      "ambiguous_target",
      `${action} matched more than one element (${firstSentence(message)})`,
      "Call browse_snapshot and use the element ref (for example e12) so exactly one element is targeted.",
      error,
    );
  }
  if (lower.includes("not a valid selector") || lower.includes("while parsing css selector")
    || (lower.includes("unexpected token") && lower.includes("selector"))) {
    return browseError(
      "invalid_target",
      `${action} received an invalid CSS selector (${firstSentence(message)})`,
      "Pass a plain CSS selector such as css=#submit, or use a ref from browse_snapshot.",
      error,
    );
  }
  if (lower.includes("has been closed") || lower.includes("target closed")
    || lower.includes("browser has been closed") || lower.includes("target page, context or browser")) {
    return browseError(
      "browser_closed",
      `${action} could not run because the page or browser is closed (${firstSentence(message)})`,
      "Open a page again with browse_tabs action=new, or start a new session.",
      error,
    );
  }
  if (lower.includes("element is not attached") || lower.includes("not attached to the dom")) {
    return browseError(
      "stale_ref",
      `${action} hit an element that is no longer in the DOM (${firstSentence(message)})`,
      "Call browse_snapshot again to refresh element refs, then retry.",
      error,
    );
  }
  if (lower.includes("executable doesn't exist") || lower.includes("is not installed")
    || lower.includes("browser is not installed")) {
    return browseError(
      "browser_launch_failed",
      `${action} failed because the browser binary is missing (${firstSentence(message)})`,
      "Run `npx playwright install chromium` (or the engine you selected) and retry.",
      error,
    );
  }
  if (lower.includes("net::err") || lower.includes("ns_error") || lower.includes("navigation failed")
    || lower.includes("cannot navigate to invalid url")) {
    return browseError(
      "navigation_failed",
      `${action} could not complete the navigation (${firstSentence(message)})`,
      "Check the URL, whether the site is reachable, and whether it refuses automated access.",
      error,
    );
  }
  return browseError(
    "protocol_error",
    `${action} failed (${firstSentence(message)})`,
    "Retry; if it persists, call browse_status to check the driver and the page state.",
    error,
  );
}

/** Launch failures get install/sandbox guidance instead of a generic retry. */
export function mapLaunchError(error: unknown, engine: BrowseEngine): BrowseError {
  if (error instanceof BrowseError) return error;
  const message = errorMessage(error);
  const lower = message.toLowerCase();
  if (lower.includes("executable doesn't exist") || lower.includes("browser is not installed")
    || lower.includes("is not installed") || lower.includes("playwright install")) {
    return browseError(
      "browser_launch_failed",
      `could not start ${engine}: ${firstSentence(message)}`,
      `Run \`npx playwright install ${engine}\` and retry.`,
      error,
    );
  }
  if (lower.includes("sandbox") || lower.includes("operation not permitted")
    || lower.includes("permission denied") || lower.includes("failed to launch")) {
    return browseError(
      "browser_launch_failed",
      `could not start ${engine}: ${firstSentence(message)}`,
      "This host may forbid the browser's own sandbox or require a display; check its permissions, or retry with chromium_sandbox=false only where that risk is acceptable.",
      error,
    );
  }
  return browseError(
    "browser_launch_failed",
    `could not start ${engine}: ${firstSentence(message)}`,
    `Check that this process may launch a browser and that \`npx playwright install ${engine}\` has completed.`,
    error,
  );
}

/** Close a resource without letting a close failure mask the real result. */
export async function closeQuietly(close: () => Promise<void>): Promise<void> {
  try {
    await close();
  } catch {
    // A close failure on an already-dead resource carries no useful information.
  }
}

