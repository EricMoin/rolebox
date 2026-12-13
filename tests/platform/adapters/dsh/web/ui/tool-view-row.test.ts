/**
 * The rolebox tool row's running marker uses the shared loading indicator,
 * and its stylesheet no longer carries a bespoke spinner.
 */

import { describe, expect, it, vi } from "vitest";
import {
  allNodes,
  byClass,
  click,
  currentTree,
  installReactHarness,
  mount,
  nodesByClass,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  assertPanelCssContract,
  expectCssClasses,
  expectCssExcludes,
  reducedMotionSection,
} from "../../../../../helpers/dsh-web-css-posture.ts";

// React + JSX runtime mocks must precede the dynamic imports of the component.
installReactHarness();

const row = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/tool-view-row.tsx"
);
const css = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/tool-view-css.ts"
);
const loadingCss = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts"
);

describe("RoleboxToolRow loading marker", () => {
  it("renders the shared spinner while the call is running", () => {
    mount(row.RoleboxToolRow as unknown as (props: unknown) => unknown, {
      callId: "call-1",
      toolName: "graph_declare",
      phase: "start",
      block: {
        argsRaw: JSON.stringify({
          declaration: { name: "build", nodes: [{ id: "a" }], edges: [] },
        }),
      },
    });
    const nodes = allNodes();
    const loaders = nodesByClass(nodes, loadingCss.loadingIndicatorClass.spinner);
    expect(loaders).toHaveLength(1);
    expect(loaders[0]!.type).toBe("svg");
    expect(loaders[0]!.props["data-state"]).toBe("ongoing");
    expect(loaders[0]!.props["aria-hidden"]).toBe("true");
    expect(loaders[0]!.props.width).toBe(14);
    expect(nodesByClass(nodes, "rolebox-tool-spinner")).toHaveLength(0);
  });

  it("shows the completed chevron instead of the loader", () => {
    mount(row.RoleboxToolRow as unknown as (props: unknown) => unknown, {
      callId: "call-2",
      toolName: "graph_declare",
      phase: "result",
      block: {
        isError: false,
        content: [{ type: "text", text: "Declared" }],
      },
    });
    const tree = currentTree()!;
    const nodes = allNodes(tree);
    expect(nodesByClass(nodes, loadingCss.loadingIndicatorClass.spinner)).toHaveLength(0);
    expect(nodesByClass(nodes, css.toolViewClasses.chevron)).toHaveLength(1);
    expect(tree.props["data-state"]).toBe("ok");
  });
});

describe("RoleboxToolRow CSS posture", () => {
  it("maps every class and leaves no hand-rolled spinner", () => {
    const cssText = css.toolViewCss;
    expectCssClasses(cssText, Object.values(css.toolViewClasses));
    expectCssExcludes(cssText, [
      "rolebox-tool-spinner",
      "@keyframes",
      "800ms",
      "animation-delay",
    ]);
    const reduced = reducedMotionSection(cssText);
    expect(reduced).not.toContain("rolebox-tool-spinner");
    expect(reduced).not.toContain("opacity: 0.6");

    const frameVars = new Set([
      "--dsh-content-font-size-secondary",
      "--dsh-content-font-delta",
    ]);
    assertPanelCssContract({
      cssText,
      allowedPrefixes: ["--dsw-", "--rolebox-"],
      allowedTokens: frameVars,
    });
  });
});

describe("RoleboxToolRow lazy details", () => {
  it("does not stringify result parts or pretty-print args while collapsed", () => {
    const toJSON = vi.fn(() => ({ payload: "big" }));
    const argsRaw = JSON.stringify({ graph: "g1" });
    // Build the fixture before installing the spy.
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      mount(row.RoleboxToolRow as unknown as (props: unknown) => unknown, {
        callId: "call-collapsed",
        toolName: "test_tool",
        phase: "result",
        block: {
          call: { name: "test_tool", argsRaw },
          isError: false,
          content: [{ type: "image", toJSON }],
        },
      });
      const nodes = allNodes();
      expect(toJSON).not.toHaveBeenCalled();
      // prettyArgs re-serializes with JSON.stringify(parsed, null, 2); it must
      // not run on a collapsed row.
      expect(stringifySpy.mock.calls.some((call) => call[2] === 2)).toBe(false);
      expect(byClass(css.toolViewClasses.details)).toHaveLength(0);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("clips before joining and stringifies only consumed parts when open", () => {
    const toJSON = vi.fn(() => ({ payload: "unreached" }));
    const huge = "a".repeat(5_000);
    mount(row.RoleboxToolRow as unknown as (props: unknown) => unknown, {
      callId: "call-open",
      toolName: "test_tool",
      phase: "result",
      block: {
        isError: false,
        content: [{ type: "text", text: huge }, { type: "image", toJSON }],
      },
    });
    click(byClass(css.toolViewClasses.head)[0]!);
    const pres = byClass(css.toolViewClasses.pre);
    expect(pres).toHaveLength(1);
    const text = String(pres[0]!.props.children);
    expect(text.length).toBeLessThanOrEqual(4_002);
    expect(text.endsWith("\n…")).toBe(true);
    expect(text.startsWith("aaaa")).toBe(true);
    // The second part is beyond the clip budget, so it is never joined/stringified.
    expect(toJSON).not.toHaveBeenCalled();
  });
});
