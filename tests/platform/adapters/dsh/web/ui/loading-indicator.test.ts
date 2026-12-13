/**
 * Shared loading indicator contract.
 *
 * The loader is copied from DSH's StateDot `state="ongoing"` primitive because
 * plugins may not import host Client UI packages. These tests pin the copied
 * contract (SVG structure/geometry, size, animation-phase pinning, CSS timing
 * and reduced motion, style injection) and the import boundary against host
 * Client UI packages.
 */

import { afterAll, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import {
  forbiddenImports,
  hasImport,
  readSource,
} from "../../../../../helpers/ast-inspect.ts";
import {
  installJsxRuntimeMock,
  vnodeChildren as childNodes,
  type VNode,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  assertPanelCssContract,
  expectCssClasses,
  reducedMotionSection,
} from "../../../../../helpers/dsh-web-css-posture.ts";

installJsxRuntimeMock();

// ── Fake document for the guarded style injection ─────────────────────────

interface FakeStyleTag {
  dataset: Record<string, string>;
  textContent: string;
}

const styles: FakeStyleTag[] = [];
const styleSelector =
  "style[data-plugin-css=" + JSON.stringify("rolebox/LoadingIndicator") + "]";
const documentDouble = {
  querySelector(selector: string) {
    return selector === styleSelector && styles.length > 0 ? styles[0] : null;
  },
  createElement(): FakeStyleTag {
    return { dataset: {}, textContent: "" };
  },
  head: {
    appendChild(tag: FakeStyleTag) {
      styles.push(tag);
      return tag;
    },
  },
};
(globalThis as { document?: unknown }).document = documentDouble;

const loading = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.tsx"
);
const loadingCss = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts"
);

const SRC_UI = resolve(
  import.meta.dirname,
  "../../../../../../src/platform/adapters/dsh/web/ui",
);

afterAll(() => {
  delete (globalThis as { document?: unknown }).document;
});

describe("shared loading indicator", () => {
  it("renders the DSH ongoing StateDot geometry as a decorative svg", () => {
    const loader = loading.renderLoadingSpinner() as unknown as VNode;
    expect(loader.type).toBe("svg");
    expect(loader.props["data-state"]).toBe("ongoing");
    expect(loader.props["aria-hidden"]).toBe("true");
    expect(loader.props.viewBox).toBe("0 0 24 24");
    expect(loader.props.width).toBe(14);
    expect(loader.props.height).toBe(14);
    expect(String(loader.props.className)).toContain(
      loadingCss.loadingIndicatorClass.spinner,
    );
    expect(typeof loader.props.ref).toBe("function");

    const group = childNodes(loader);
    expect(group).toHaveLength(1);
    expect(group[0]!.type).toBe("g");
    expect(group[0]!.props.className).toBe(loadingCss.loadingIndicatorClass.motion);
    const circles = childNodes(group[0]!);
    expect(circles).toHaveLength(2);
    expect(circles.map((circle) => circle.type)).toEqual(["circle", "circle"]);
    expect(circles.map((circle) => circle.props.className)).toEqual([
      loadingCss.loadingIndicatorClass.track,
      loadingCss.loadingIndicatorClass.arc,
    ]);
    for (const circle of circles) {
      expect(circle.props.cx).toBe("12");
      expect(circle.props.cy).toBe("12");
      expect(circle.props.r).toBe("9.5");
    }
  });

  it("supports an explicit size for page-level loads", () => {
    const loader = loading.renderLoadingSpinner({ size: 20 }) as unknown as VNode;
    expect(loader.props.width).toBe(20);
    expect(loader.props.height).toBe(20);
  });

  it("pins animation start times on mount and re-pins on animationstart", () => {
    const loader = loading.renderLoadingSpinner() as unknown as VNode;
    const ref = loader.props.ref as (element: SVGSVGElement | null) => void;
    const animations = [{ startTime: 12 as number | null }, { startTime: 34 as number | null }];
    let options: unknown;
    let listener: (() => void) | undefined;
    const element = {
      getAnimations(value: unknown) {
        options = value;
        return animations;
      },
      addEventListener(type: string, handler: () => void) {
        if (type === "animationstart") listener = handler;
      },
    };

    expect(() => ref(null)).not.toThrow();
    ref(element as unknown as SVGSVGElement);
    expect(options).toEqual({ subtree: true });
    expect(animations.map((animation) => animation.startTime)).toEqual([0, 0]);
    expect(typeof listener).toBe("function");

    animations[0]!.startTime = 99;
    listener!();
    expect(animations[0]!.startTime).toBe(0);

    // jsdom exposes no getAnimations: the optional call must stay silent.
    const silent = { addEventListener() {} };
    expect(() => ref(silent as unknown as SVGSVGElement)).not.toThrow();
  });

  it("ships the copied CSS timing, tokens and reduced-motion arc", () => {
    const cssText = loadingCss.loadingIndicatorCss;
    expectCssClasses(cssText, Object.values(loadingCss.loadingIndicatorClass));
    expect(cssText).toContain("color: var(--dsw-alias-label-tertiary)");
    expect(cssText).toContain(
      "animation: rolebox-loading-spinner-spin 1.5s linear infinite",
    );
    expect(cssText).toContain(
      "animation: rolebox-loading-spinner-dash 1.5s ease-in-out infinite",
    );
    expect(cssText).toContain("@keyframes rolebox-loading-spinner-spin");
    expect(cssText).toContain("transform: rotate(360deg)");
    expect(cssText).toContain("@keyframes rolebox-loading-spinner-dash");
    expect(cssText).toContain("stroke-dasharray: 12 150");
    expect(cssText).toContain("stroke-dasharray: 24 150");
    expect(cssText).toContain("stroke-dashoffset: -6");
    expect(cssText).toContain("stroke-width: 2");
    expect(cssText).toContain("stroke-linecap: round");
    expect(cssText).toContain("opacity: 0.25");

    const reduced = reducedMotionSection(cssText);
    expect(reduced).toContain("animation: none");
    expect(reduced).toContain("stroke-dasharray: 18 150");
    expect(reduced).toContain("stroke-dashoffset: -3");
    expect(reduced).not.toContain("display: none");
    expect(cssText).not.toContain("display: none");

    // Only host dsw tokens, no private token consumption or fallback leak.
    assertPanelCssContract({ cssText });
  });

  it("injects one guarded style tag under the rolebox plugin id", () => {
    expect(styles).toHaveLength(1);
    expect(styles[0]!.dataset.plugin).toBe("rolebox");
    expect(styles[0]!.dataset.pluginCss).toBe("rolebox/LoadingIndicator");
    expect(styles[0]!.textContent).toBe(loadingCss.loadingIndicatorCss);
  });

  it("does not inject a second copy when the stylesheet already exists", async () => {
    vi.resetModules();
    const again = await import(
      "../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts"
    );
    expect(again.loadingIndicatorCss).toBe(loadingCss.loadingIndicatorCss);
    expect(styles).toHaveLength(1);
  });

  it("does not import a host Client UI package", () => {
    const source = readSource(resolve(SRC_UI, "loading-indicator.tsx"));
    // Positive control: the AST scan observes the local stylesheet import.
    expect(hasImport(source, "./loading-indicator.css.ts")).toBe(true);
    expect(
      forbiddenImports(
        source,
        (specifier) => specifier.includes("@deepseek-ai/") || specifier.includes("@opencode-ai/"),
      ),
    ).toEqual([]);
  });
});
