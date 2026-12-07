/**
 * The rolebox tool row's running marker uses the shared loading indicator,
 * and its stylesheet no longer carries a bespoke spinner.
 */

import { describe, expect, it, vi } from "vitest";

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

const FRAGMENT = Symbol.for("react.fragment");
const jsx = (type: unknown, props: Record<string, unknown>): VNode => ({ type, props });

vi.doMock("react", () => ({
  useState: (initial: unknown) => [initial, () => undefined],
  useEffect: () => undefined,
  useRef: (initial: unknown) => ({ current: initial }),
  createElement: jsx,
  Fragment: FRAGMENT,
}));
vi.doMock("react/jsx-runtime", () => ({ jsx, jsxs: jsx, jsxDEV: jsx, Fragment: FRAGMENT }));
vi.doMock("react/jsx-dev-runtime", () => ({ jsx, jsxs: jsx, jsxDEV: jsx, Fragment: FRAGMENT }));

const row = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/tool-view-row.tsx"
);
const css = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/tool-view-css.ts"
);
const loadingCss = await import(
  "../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts"
);

function allNodes(node: unknown): VNode[] {
  const out: VNode[] = [];
  const visit = (entry: unknown): void => {
    if (entry === null || entry === undefined || typeof entry === "boolean") return;
    if (typeof entry === "string" || typeof entry === "number") return;
    const vnode = entry as VNode;
    if (typeof vnode !== "object" || vnode.type === undefined || vnode.props === undefined) {
      return;
    }
    out.push(vnode);
    const children = vnode.props.children;
    if (children === undefined || children === null) return;
    if (Array.isArray(children)) for (const child of children.flat(Infinity)) visit(child);
    else visit(children);
  };
  visit(node);
  return out;
}

function byClass(nodes: VNode[], cls: string): VNode[] {
  return nodes.filter((node) => {
    const className = node.props.className;
    return typeof className === "string" && className.split(" ").includes(cls);
  });
}

describe("RoleboxToolRow loading marker", () => {
  it("renders the shared spinner while the call is running", () => {
    const tree = row.RoleboxToolRow({
      callId: "call-1",
      toolName: "graph_declare",
      phase: "start",
      block: {
        argsRaw: JSON.stringify({
          declaration: { name: "build", nodes: [{ id: "a" }], edges: [] },
        }),
      },
    } as never) as unknown as VNode;
    const nodes = allNodes(tree);
    const loaders = byClass(nodes, loadingCss.loadingIndicatorClass.spinner);
    expect(loaders).toHaveLength(1);
    expect(loaders[0]!.type).toBe("svg");
    expect(loaders[0]!.props["data-state"]).toBe("ongoing");
    expect(loaders[0]!.props["aria-hidden"]).toBe("true");
    expect(loaders[0]!.props.width).toBe(14);
    expect(byClass(nodes, "rolebox-tool-spinner")).toHaveLength(0);
  });

  it("shows the completed chevron instead of the loader", () => {
    const tree = row.RoleboxToolRow({
      callId: "call-2",
      toolName: "graph_declare",
      phase: "result",
      block: {
        isError: false,
        content: [{ type: "text", text: "Declared" }],
      },
    } as never) as unknown as VNode;
    const nodes = allNodes(tree);
    expect(byClass(nodes, loadingCss.loadingIndicatorClass.spinner)).toHaveLength(0);
    expect(byClass(nodes, css.toolViewClasses.chevron)).toHaveLength(1);
    expect(tree.props["data-state"]).toBe("ok");
  });
});

describe("RoleboxToolRow CSS posture", () => {
  it("maps every class and leaves no hand-rolled spinner", () => {
    const cssText = css.toolViewCss;
    for (const cls of Object.values(css.toolViewClasses)) {
      expect(cssText).toContain("." + cls);
    }
    expect(cssText).not.toContain("rolebox-tool-spinner");
    expect(cssText).not.toContain("@keyframes");
    expect(cssText).not.toContain("800ms");
    expect(cssText).not.toContain("animation-delay");
    const reduced =
      cssText.slice(cssText.indexOf("@media (prefers-reduced-motion: reduce)")) ?? "";
    expect(reduced).not.toContain("rolebox-tool-spinner");
    expect(reduced).not.toContain("opacity: 0.6");

    const allVars = [...cssText.matchAll(/var\((--[a-z0-9-]+)\)/g)].map(
      (match) => match[1]!,
    );
    const frameVars = new Set([
      "--dsh-content-font-size-secondary",
      "--dsh-content-font-delta",
    ]);
    const leaks = allVars.filter(
      (token) =>
        !token.startsWith("--dsw-") &&
        !token.startsWith("--rolebox-") &&
        !frameVars.has(token),
    );
    expect(leaks).toEqual([]);
  });
});
