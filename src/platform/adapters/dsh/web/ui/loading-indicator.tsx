/**
 * Shared rolebox loading indicator — the DSH "ongoing" StateDot spinner,
 * copied locally instead of imported.
 *
 * Source of truth: `StateDot.tsx` / `StateDot.module.css` in DSH's
 * `@deepseek-ai/dsh-client-ui-primitives` package. Plugins must not import
 * host Client UI packages (the browser bundle would couple to an unpublished
 * module surface), so this module copies the ongoing markup, geometry, CSS and
 * animation-phase behavior under rolebox-prefixed class names while keeping
 * the host `--dsw-*` tokens. Every rolebox loading state renders THIS spinner
 * so one shared loading treatment is used across the plugin.
 *
 * Plain render function (not a component): callers invoke
 * {@link renderLoadingSpinner} directly, so the mini-React test harnesses see
 * the actual `<svg>` vnode without a nested component boundary.
 *
 * This module is BROWSER code: no node builtins and no DOM access outside the
 * guarded style injection in `loading-indicator.css.ts`.
 *
 * @module
 */

import { loadingIndicatorClass } from "./loading-indicator.css.ts";

/** Default inline/control diameter in px (the host StateDot default). */
export const LOADING_INDICATOR_SIZE = 14;

/**
 * Pin the loader's CSS animations to document time zero, the same behavior as
 * DSH's StateDot. A CSS animation starts when its element is inserted and
 * restarts when the element is moved or shown again, so loaders started at
 * different moments would rotate out of phase; one shared start time keeps
 * every visible loader in step. Mount pins the first start; the element's own
 * `animationstart` listener pins each restart.
 * @param element - the mounted loader, or null on unmount.
 */
export function syncLoadingSpinner(element: SVGSVGElement | null): void {
  if (element === null) return;
  const spinner = element;
  pinLoadingSpinner(spinner);
  spinner.addEventListener("animationstart", () => {
    pinLoadingSpinner(spinner);
  });
}

/**
 * Set every CSS animation in the loader's subtree to start at document time
 * zero.
 * @param element - the mounted loader.
 */
function pinLoadingSpinner(element: SVGSVGElement): void {
  // jsdom (the unit lane) implements no Web Animations despite lib.dom's
  // non-optional typing; the optional call leaves that lane unsynced.
  const spinner = element as { getAnimations?: SVGSVGElement["getAnimations"] };
  for (const animation of spinner.getAnimations?.({ subtree: true }) ?? []) {
    animation.startTime = 0;
  }
}

/** Options for {@link renderLoadingSpinner}. */
export interface LoadingSpinnerOptions {
  /** Outer diameter in px; controls default to 14, page-level loads use 20. */
  size?: number;
  /** Extra class for layout placement, appended to the loader class. */
  className?: string;
}

/**
 * Render the shared decorative loading indicator.
 * @param options - optional size override and layout class.
 * @returns the aria-hidden `ongoing` loader SVG (pair with a labelled control
 *   or the surface's existing live region).
 */
export function renderLoadingSpinner(options: LoadingSpinnerOptions = {}) {
  const edge = options.size ?? LOADING_INDICATOR_SIZE;
  return (
    <svg
      ref={syncLoadingSpinner}
      className={
        loadingIndicatorClass.spinner +
        (options.className === undefined ? "" : " " + options.className)
      }
      data-state="ongoing"
      width={edge}
      height={edge}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <g className={loadingIndicatorClass.motion}>
        <circle className={loadingIndicatorClass.track} cx="12" cy="12" r="9.5" />
        <circle className={loadingIndicatorClass.arc} cx="12" cy="12" r="9.5" />
      </g>
    </svg>
  );
}
