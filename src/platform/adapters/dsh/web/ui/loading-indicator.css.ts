/**
 * Shared loading indicator CSS — copied from DSH's
 * `@deepseek-ai/dsh-client-ui-primitives` `StateDot.module.css` (`state="ongoing"`).
 * A plugin must not import host Client UI packages, so the primitive's markup,
 * geometry and behavior are copied under rolebox-prefixed class names while
 * the host `--dsw-*` theme tokens are kept.
 *
 * Ongoing is a quiet full ring behind a centered breathing arc while the
 * complete glyph rotates continuously. Both animations share one 1.5s period
 * so pinning their start times aligns them together; reduced motion stops both
 * and leaves a static intermediate arc.
 *
 * Injection: guarded one-time `style[data-plugin-css=...]` head append, the
 * same pattern as the sibling panel stylesheets.
 *
 * @module
 */

/** The namespaced CSS text injected into the document on module load. */
export const loadingIndicatorCss = `
.rolebox-loading-spinner {
  flex: none;
  color: var(--dsw-alias-label-tertiary);
}

.rolebox-loading-spinner-motion {
  transform-origin: center;
  animation: rolebox-loading-spinner-spin 1.5s linear infinite;
}

.rolebox-loading-spinner-track,
.rolebox-loading-spinner-arc {
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
}

.rolebox-loading-spinner-track {
  opacity: 0.25;
}

.rolebox-loading-spinner-arc {
  stroke-dasharray: 12 150;
  animation: rolebox-loading-spinner-dash 1.5s ease-in-out infinite;
}

@keyframes rolebox-loading-spinner-spin {
  to { transform: rotate(360deg); }
}

@keyframes rolebox-loading-spinner-dash {
  0% {
    stroke-dasharray: 12 150;
    stroke-dashoffset: 0;
  }

  50% {
    stroke-dasharray: 24 150;
    stroke-dashoffset: -6;
  }

  100% {
    stroke-dasharray: 12 150;
    stroke-dashoffset: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .rolebox-loading-spinner-motion,
  .rolebox-loading-spinner-arc {
    animation: none;
  }

  .rolebox-loading-spinner-arc {
    stroke-dasharray: 18 150;
    stroke-dashoffset: -3;
  }
}
`;

/** Plain class-name map — the `rolebox-loading-spinner-` prefixed names used by the component. */
export const loadingIndicatorClass = {
  spinner: "rolebox-loading-spinner",
  motion: "rolebox-loading-spinner-motion",
  track: "rolebox-loading-spinner-track",
  arc: "rolebox-loading-spinner-arc",
} as const;

if (
  typeof document !== "undefined" &&
  document.querySelector(
    "style[data-plugin-css=" +
      JSON.stringify("rolebox/LoadingIndicator") +
      "]",
  ) === null
) {
  const tag = document.createElement("style");
  tag.dataset.plugin = "rolebox";
  tag.dataset.pluginCss = "rolebox/LoadingIndicator";
  tag.textContent = loadingIndicatorCss;
  document.head.appendChild(tag);
}
