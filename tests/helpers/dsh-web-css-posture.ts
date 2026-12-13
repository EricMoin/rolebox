/**
 * Shared CSS posture assertion templates for the dsh web UI tests.
 *
 * The panel stylesheets share the same design-token discipline (bare `var()`
 * consumption stays on host `--dsw-*` tokens, with panel-specific host frame
 * variable exceptions), class-map coverage, reduced-motion section slicing and
 * skeleton pulse recipe. These helpers keep those templates in one place
 * without weakening any panel's exact CSS assertions.
 *
 * @module
 */

import { expect } from "vitest";

/** The section marker every motion-bearing panel stylesheet carries. */
export const REDUCED_MOTION_MEDIA = "@media (prefers-reduced-motion: reduce)";

/** Assert each class name appears as `.class` in the stylesheet. */
export function expectCssClasses(cssText: string, classNames: Iterable<string>): void {
  for (const cls of classNames) {
    expect(cssText).toContain("." + cls);
  }
}

/** Assert each exact CSS fragment is present. */
export function expectCssContains(cssText: string, expected: Iterable<string>): void {
  for (const snippet of expected) {
    expect(cssText).toContain(snippet);
  }
}

/** Assert each exact CSS fragment is absent. */
export function expectCssExcludes(cssText: string, forbidden: Iterable<string>): void {
  for (const snippet of forbidden) {
    expect(cssText).not.toContain(snippet);
  }
}

/** Bare `var(--token)` references (no fallback argument). */
export function bareCssVarReferences(cssText: string): string[] {
  return [...cssText.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((match) => match[1]!);
}

/** Bare private `--rolebox-*` `var(--token)` consumptions (no fallback). */
export function bareRoleboxVarReferences(cssText: string): string[] {
  return [...cssText.matchAll(/var\((--rolebox-[a-z0-9-]+)\)/g)].map((match) => match[1]!);
}

export interface PanelCssContractOptions {
  /** The compiled stylesheet text. */
  cssText: string;
  /** Classes that must be mapped into the stylesheet. */
  classNames?: Iterable<string>;
  /**
   * Allowed bare-token prefixes; defaults to the host `--dsw-` design tokens.
   * A panel may widen this (e.g. tool rows allow pre-existing `--rolebox-*`).
   */
  allowedPrefixes?: readonly string[];
  /** Exact extra bare tokens allowed (host composer/content frame vars). */
  allowedTokens?: Iterable<string>;
  /** Also assert no bare private `--rolebox-*` token consumption. */
  forbidBareRoleboxVars?: boolean;
}

/** Shared panel CSS posture: class map + bare `var()` whitelist. */
export function assertPanelCssContract(options: PanelCssContractOptions): void {
  const {
    cssText,
    classNames,
    allowedPrefixes = ["--dsw-"],
    allowedTokens = [],
    forbidBareRoleboxVars = false,
  } = options;
  if (classNames !== undefined) expectCssClasses(cssText, classNames);
  const exact = new Set(allowedTokens);
  const leaks = bareCssVarReferences(cssText).filter(
    (token) =>
      !allowedPrefixes.some((prefix) => token.startsWith(prefix)) && !exact.has(token),
  );
  expect(leaks).toEqual([]);
  if (forbidBareRoleboxVars) {
    expect(bareRoleboxVarReferences(cssText)).toEqual([]);
  }
}

/** Assert the shared first-load skeleton pulse recipe. */
export function assertSkeletonPulseCss(options: {
  cssText: string;
  /** Scope asserting background + animation (default: the whole stylesheet). */
  declarationScope?: string;
  /** Namespaced animation/keyframes name. */
  animationName: string;
}): void {
  const scope = options.declarationScope ?? options.cssText;
  expect(scope).toContain("background: var(--dsw-alias-bg-skeleton)");
  expect(scope).toContain(
    `animation: ${options.animationName} 2s cubic-bezier(0.36, 0, 0.64, 1) infinite`,
  );
  expect(options.cssText).toContain(`@keyframes ${options.animationName}`);
  expect(options.cssText).toContain("opacity: 0.6");
}

/** The stylesheet text starting at the reduced-motion media block. */
export function reducedMotionSection(cssText: string): string {
  return cssText.slice(cssText.indexOf(REDUCED_MOTION_MEDIA));
}

/** Assert the stylesheet declares a reduced-motion block. */
export function expectReducedMotionMedia(cssText: string): void {
  expect(cssText).toContain(REDUCED_MOTION_MEDIA);
}
