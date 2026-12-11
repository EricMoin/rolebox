import { err, ok, type Result } from "../utils/result.ts";
import { validateResolvedUrl } from "./ssrf-guard.ts";

/**
 * Per-request SSRF guard shared by the browser fetch backends.
 *
 * The static fetch primitive re-validates every redirect hop in Node. Browser
 * engines navigate themselves, so the same check has to run in the browser's
 * request layer: every request/redirect the page makes goes through a route
 * handler that resolves the target and aborts it when it points at a blocked
 * (loopback/private/link-local/special) address.
 */

/** The request fields the guard needs; structural so Playwright/Crawlee fit. */
export interface BrowserRequestLike {
  url(): string;
  isNavigationRequest?(): boolean;
}

/** The route action surface shared by Playwright and Crawlee pages/contexts. */
export interface BrowserRouteLike {
  request(): BrowserRequestLike;
  abort(errorCode?: string): Promise<unknown> | unknown;
  continue(): Promise<unknown> | unknown;
}

/** Anything the guard can attach a catch-all route to (a page or context). */
export interface BrowserRouteTargetLike {
  route(
    url: string,
    handler: (route: BrowserRouteLike) => Promise<void> | void,
  ): Promise<unknown> | unknown;
}

/** One request the guard refused. */
export interface BrowserGuardViolation {
  readonly url: string;
  readonly reason: string;
  readonly navigation: boolean;
}

/** A guard instance plus a way to read back the strongest recorded violation. */
export interface BrowserRequestGuard {
  /** Route handler to register for every browser request. */
  readonly handle: (route: BrowserRouteLike) => Promise<void>;
  /** The violation that should fail the whole fetch, if any (navigation wins). */
  readonly violation: () => BrowserGuardViolation | null;
}

/** Browser-internal schemes that cannot reach the network. */
const PASSIVE_SCHEMES = new Set(["about:", "data:", "blob:"]);

/**
 * Decide whether one browser request URL is allowed. HTTP(S) URLs get the full
 * resolved-SSRF check (literal host/range plus DNS); passive browser schemes
 * are allowed; any other scheme (file:, ftp:, javascript:, ...) is refused when
 * it is a navigation and ignored for passive subresources.
 */
export async function checkBrowserRequestUrl(
  rawUrl: string,
  isNavigation: boolean,
): Promise<Result<void, string>> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return isNavigation ? err("URL is malformed and cannot be parsed") : ok();
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return validateResolvedUrl(rawUrl);
  }
  if (PASSIVE_SCHEMES.has(parsed.protocol)) return ok();
  if (isNavigation) {
    return err(`Protocol '${parsed.protocol}' is not allowed. Only http: and https: are permitted`);
  }
  return ok();
}

/**
 * Build a request handler that validates every browser request/redirect and
 * aborts unapproved ones immediately.
 *
 * @param onViolation - Optional observer invoked once per blocked request.
 * @returns A guard exposing the route handler and the recorded violation.
 */
export function createBrowserRequestGuard(
  onViolation?: (violation: BrowserGuardViolation) => void,
): BrowserRequestGuard {
  let recorded: BrowserGuardViolation | null = null;

  const record = (violation: BrowserGuardViolation): void => {
    // A blocked navigation is the terminal failure; a blocked subresource must
    // not downgrade it if it was recorded first.
    if (recorded === null || (violation.navigation && !recorded.navigation)) {
      recorded = violation;
    }
    try {
      onViolation?.(violation);
    } catch {
      // An observer must not break the guard.
    }
  };

  const abortRoute = async (route: BrowserRouteLike, code: string): Promise<void> => {
    try {
      await route.abort(code);
    } catch {
      // The request may already be gone; nothing else can be done.
    }
  };

  const handle = async (route: BrowserRouteLike): Promise<void> => {
    let requestUrl = "";
    let navigation = false;
    try {
      const request = route.request();
      requestUrl = request.url();
      navigation = typeof request.isNavigationRequest === "function"
        ? request.isNavigationRequest()
        : false;
    } catch {
      await abortRoute(route, "blockederror");
      return;
    }

    let allowed;
    try {
      allowed = await checkBrowserRequestUrl(requestUrl, navigation);
    } catch {
      allowed = err("browser request validation failed");
    }
    if (!allowed.ok) {
      record({ url: requestUrl, reason: allowed.error, navigation });
      await abortRoute(route, "blockedbyclient");
      return;
    }
    try {
      await route.continue();
    } catch {
      // The request may already be gone (page navigating/closing); it was
      // validated and is simply not being forwarded by us.
      await abortRoute(route, "blockederror");
    }
  };

  return {
    handle,
    violation: () => recorded,
  };
}

/**
 * Attach the request guard to a page or browser context and return its
 * violation reader. Throws when the target exposes no `route` facility so a
 * backend fails closed instead of navigating unguarded.
 */
export async function installBrowserRequestGuard(
  target: BrowserRouteTargetLike,
  onViolation?: (violation: BrowserGuardViolation) => void,
): Promise<BrowserRequestGuard> {
  if (typeof target.route !== "function") {
    throw new Error("browser backend target does not support request routing; refusing unguarded navigation");
  }
  const guard = createBrowserRequestGuard(onViolation);
  await target.route("**/*", (route) => guard.handle(route));
  return guard;
}
