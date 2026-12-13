/**
 * RoleSwitchDock — CSS posture and disclosure motion contracts.
 *
 * Split from the former monolithic dock.test.ts; shared harness/state lives
 * in ./dock-fixture.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { beforeEach as resetBeforeEach } from "vitest";
import {
  assertPanelCssContract,
  assertSkeletonPulseCss,
  expectCssClasses,
  expectCssExcludes,
  reducedMotionSection,
} from "../../../../../helpers/dsh-web-css-posture.ts";
import {
  dock,
  css,
  rows,
  resetRoleSwitchDockFixture,
} from "./dock-fixture.ts";

beforeEach(resetRoleSwitchDockFixture);
resetBeforeEach(() => vi.resetModules());

describe("RoleSwitchDock", () => {
  describe("CSS posture", () => {
    it("ships filter/empty rules under the rolebox-dock namespace with only --dsw-* tokens", () => {
      const cssText = css.dockCss;
      // Every var() reference is either a dsw design token or one of the
      // pre-existing composer frame vars — no new --dsh-* token leaks in.
      const frameVars = new Set([
        "--dsh-composer-side-clearance",
        "--dsh-composer-dock-inset",
        "--dsh-composer-card-max-width",
        "--dsh-composer-stack-gap",
      ]);
      // Every rolebox token CONSUMPTION must carry a comma + fallback, so the
      // bare var() scan above can never become a loophole for minting a private
      // token namespace. Definitions are plain declarations and are not scanned.
      assertPanelCssContract({
        cssText,
        classNames: [
          "rolebox-dock-filter",
          "rolebox-dock-filter-input",
          "rolebox-dock-filter-clear",
          "rolebox-dock-empty",
        ],
        allowedTokens: frameVars,
        forbidBareRoleboxVars: true,
      });

      // The popover must carry the host's menu MATERIAL, not just its fill:
      // the fill is translucent, so without the paired blur the page content
      // behind the popover reads through crisply (found in live browser
      // verification, which the unit tests did not cover).
      const disclosure =
        /\.rolebox-dock-disclosure\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(disclosure).toContain("backdrop-filter: var(--dsw-menu-backdrop-filter");
      expect(cssText).not.toContain(".rolebox-dock-current");

      // Every mapped class exists in the sheet.
      expectCssClasses(cssText, Object.values(css.dockClass));

      // The role-list skeleton uses the host fill + opacity pulse.
      assertSkeletonPulseCss({ cssText, animationName: "rolebox-dock-skeleton-pulse" });
      const reduced = reducedMotionSection(cssText);
      expect(reduced).toContain(".rolebox-dock-skeleton-name");
      expect(reduced).toContain("animation: none");
      expectCssExcludes(cssText, ["spinner", "animation-delay"]);
    });
  });

  describe("disclosure motion", () => {
    it("animates open/close, rotates the chevron, and honours reduced motion", () => {
      const cssText = css.dockCss;

      // Spatial continuity: the list extends downward out from under the header
      // by animating a grid track rather than teleporting into place.
      expect(cssText).toContain("grid-template-rows");
      expect(cssText).toContain('.rolebox-dock-disclosure[data-open="false"]');
      // The chevron states which way the control will move the surface.
      expect(cssText).toContain('.rolebox-dock-chevron[data-open="true"]');
      expect(cssText).toContain("rotate(180deg)");
      // Exits run faster than entrances so the UI is never held back.
      expect(cssText).toContain("--rolebox-dur-exit");
      // Every motion has a reduced-motion fallback.
      expect(cssText).toContain("@media (prefers-reduced-motion: reduce)");
      // Focus is deliberately instantaneous on both the header and the rows.
      expect(cssText).toContain(".rolebox-dock-header:focus-visible");
      expect(cssText).toContain(".rolebox-dock-row:focus-visible");

      // The chevron must not run AGAINST the disclosure it is paired with: the
      // closed state carries the exit duration, the open state the enter one.
      const chevronClosed =
        /\.rolebox-dock-chevron\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(chevronClosed).toContain("--rolebox-dur-exit");
      const chevronOpen =
        /\.rolebox-dock-chevron\[data-open="true"\]\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(chevronOpen).toContain("--rolebox-dur-base");

      // The sr-only seat must actually BE sr-only, not merely named so.
      const srBlock =
        /\.rolebox-dock-status-sr\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(srBlock).toContain("position: absolute");
      expect(srBlock).toContain("clip-path: inset(50%)");

      // ONE easing curve, the host's. An earlier invented pair made the opening
      // cover half its distance in the first fifth of its duration (which reads
      // as a stutter) and the closing hesitate through its first half.
      expect(cssText.match(/--rolebox-ease[a-z-]*:/g)).toEqual(["--rolebox-ease:"]);

      // Height and opacity must share a duration so the content finishes
      // appearing exactly when the box finishes revealing it. They used to
      // disagree (200ms of height against 130ms of opacity on open, and 160ms
      // against 90ms on close, so the content vanished half way through a close).
      const openBlock =
        /\.rolebox-dock-disclosure\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(openBlock).toContain("grid-template-rows var(--rolebox-dur-base");
      expect(openBlock).toContain("opacity var(--rolebox-dur-base");
      const closedBlock =
        /\.rolebox-dock-disclosure\[data-open="false"\]\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(closedBlock).toContain("grid-template-rows var(--rolebox-dur-exit");
      expect(closedBlock).toContain("opacity var(--rolebox-dur-exit");

      // The collapsed subtree must skip its OWN layout: a 0fr grid track clips
      // and visibility: hidden skips paint, but neither skips layout, so the
      // invisible list was laid out on every pass. Guarded by @supports so a
      // browser without allow-discrete keeps the close animation.
      expect(cssText).toContain("@supports (transition-behavior: allow-discrete)");
      expect(cssText).toContain("content-visibility: hidden");
      expect(cssText).toContain("transition-behavior: normal, allow-discrete");
    });
  });
});
