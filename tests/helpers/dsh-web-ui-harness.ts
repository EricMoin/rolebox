/**
 * Shared stateful mini-React renderer and virtual-DOM query helpers for the
 * dsh web UI tests.
 *
 * The browser UI modules are written against React + the JSX runtime, but the
 * repository intentionally carries no React dependency (a structural stub
 * under `src/platform/adapters/dsh/web/ui/react.stub.d.ts` covers types). The
 * tests therefore install a synchronous hook-fiber double BEFORE dynamically
 * importing the component under test. This module owns that double and the
 * tree queries once duplicated across the panel tests.
 *
 * Install order is load-bearing: call {@link installReactHarness} (or
 * {@link installJsxRuntimeMock}) before `await import(...)` of the component.
 *
 * @module
 */

import { vi } from "vitest";

/** A rendered virtual node; JSX factories produce these. */
export interface VNode {
  type: unknown;
  props: Record<string, unknown>;
}

/** The React fragment sentinel shared by the mocked runtime. */
export const FRAGMENT = Symbol.for("react.fragment");

/** One hook slot record for effects. */
interface EffectSlot {
  deps: readonly unknown[] | undefined;
  cleanup: (() => void) | undefined;
}

interface PendingEffect {
  slot: number;
  effect: () => void | (() => void);
  deps: readonly unknown[] | undefined;
}

/** Per-mount hook slots (the mini-React "fiber"). */
interface RenderState {
  /** Shared slot array for `useState` values and `useRef` cells. */
  states: unknown[];
  effects: Array<EffectSlot | undefined>;
  pending: PendingEffect[];
}

let renderState: RenderState | null = null;
let currentComponent: ((props: unknown) => unknown) | null = null;
let currentProps: unknown = null;
let hookIndex = 0;
let rendering = false;
let dirty = false;
let tree: VNode | null = null;
let refHandler: ((type: unknown) => void) | undefined;

/**
 * `useState` — one state slot per hook call, synchronous re-render on change.
 * Mirrors React's `Object.is` bail-out.
 */
export function useState<S>(
  initial: S | (() => S),
): [S, (value: S | ((previous: S) => S)) => void] {
  const rs = renderState!;
  const slot = hookIndex++;
  if (rs.states.length <= slot) {
    rs.states.push(typeof initial === "function" ? (initial as () => S)() : initial);
  }
  return [
    rs.states[slot] as S,
    (value) => {
      const next =
        typeof value === "function"
          ? (value as (previous: S) => S)(rs.states[slot] as S)
          : value;
      if (Object.is(next, rs.states[slot])) return;
      rs.states[slot] = next;
      if (rendering) {
        dirty = true;
        return;
      }
      renderNow();
    },
  ];
}

/**
 * `useEffect` — runs after the commit; re-runs on dependency change (with
 * cleanup first). An absent dependency list runs after every render.
 */
export function useEffect(
  effect: () => void | (() => void),
  deps?: readonly unknown[],
): void {
  const rs = renderState!;
  const slot = hookIndex++;
  const prev = rs.effects[slot];
  const prevDeps = prev?.deps;
  const changed =
    prev === undefined ||
    deps === undefined ||
    prevDeps === undefined ||
    deps.length !== prevDeps.length ||
    deps.some((dep, index) => !Object.is(dep, prevDeps[index]));
  if (changed) rs.pending.push({ slot, effect, deps });
}

/**
 * `useRef` — a per-slot mutable cell sharing the hook-order slot array with
 * `useState` so hook positions stay stable.
 */
export function useRef<T>(initial: T): { current: T } {
  const rs = renderState!;
  const slot = hookIndex++;
  if (rs.states.length <= slot) rs.states.push({ current: initial });
  return rs.states[slot] as { current: T };
}

function renderNow(): void {
  if (currentComponent === null || renderState === null) return;
  rendering = true;
  hookIndex = 0;
  try {
    tree = currentComponent(currentProps) as VNode;
    const due = renderState.pending.splice(0);
    for (const { slot, effect, deps } of due) {
      const prev = renderState.effects[slot];
      if (prev?.cleanup) prev.cleanup();
      // Record the slot BEFORE running the body: a setState inside the effect
      // marks the tree dirty and the re-registration must see this effect's
      // deps (otherwise the same effect re-queues forever).
      renderState.effects[slot] = { deps, cleanup: undefined };
      const cleanup = effect();
      renderState.effects[slot] = {
        deps,
        cleanup: typeof cleanup === "function" ? cleanup : undefined,
      };
    }
  } finally {
    rendering = false;
  }
  // React batches state writes across the effect commit before rendering again.
  if (dirty) {
    dirty = false;
    renderNow();
  }
}

/** Mount a component (fresh hook slots) and run its mount effects. */
export function mount(component: (props: unknown) => unknown, props: unknown): void {
  if (renderState !== null) unmount();
  currentComponent = component;
  currentProps = props;
  renderState = { states: [], effects: [], pending: [] };
  dirty = false;
  renderNow();
}

/** Re-render with new props (effects re-run only if their deps changed). */
export function rerender(props: unknown): void {
  currentProps = props;
  renderNow();
}

/** Unmount: run every effect cleanup and drop the rendered tree. */
export function unmount(): void {
  const rs = renderState;
  if (rs === null) return;
  for (const effect of [...rs.effects].reverse()) {
    if (effect?.cleanup) effect.cleanup();
  }
  renderState = null;
  currentComponent = null;
  currentProps = null;
  tree = null;
  dirty = false;
}

/** The currently mounted tree, or null after unmount. */
export function currentTree(): VNode | null {
  return tree;
}

/**
 * JSX element factory. When an `onRef` handler was installed (the dock focus
 * spy), object refs are attached to a DOM-like `{ focus }` stand-in.
 */
export const jsx = (type: unknown, props: Record<string, unknown>): VNode => {
  const ref = props?.ref as { current: unknown } | undefined;
  if (
    refHandler !== undefined &&
    ref !== undefined &&
    ref !== null &&
    typeof ref === "object"
  ) {
    ref.current = { focus: () => refHandler!(type) };
  }
  return { type, props };
};

function installJsxRuntimeMocks(): void {
  vi.doMock("react/jsx-runtime", () => ({
    jsx,
    jsxs: jsx,
    jsxDEV: jsx,
    Fragment: FRAGMENT,
  }));
  vi.doMock("react/jsx-dev-runtime", () => ({
    jsx,
    jsxs: jsx,
    jsxDEV: jsx,
    Fragment: FRAGMENT,
  }));
}

/** Install the mocked JSX runtimes (only — no React hook runtime). */
export function installJsxRuntimeMock(
  options: { onRef?: (type: unknown) => void } = {},
): void {
  refHandler = options.onRef;
  installJsxRuntimeMocks();
}

/**
 * Install the mocked `react` + JSX runtimes. Must run before the module under
 * test is dynamically imported.
 */
export function installReactHarness(
  options: { onRef?: (type: unknown) => void } = {},
): void {
  refHandler = options.onRef;
  vi.doMock("react", () => ({
    useState,
    useEffect,
    useRef,
    createElement: jsx,
    Fragment: FRAGMENT,
  }));
  installJsxRuntimeMocks();
}

// ── Tree query helpers ─────────────────────────────────────────────────────

/** Direct children of a vnode, flattening nested arrays like React children. */
export function childNodes(node: VNode): Array<VNode | string | number> {
  const children = node.props.children;
  if (children === undefined || children === null || typeof children === "boolean") {
    return [];
  }
  if (Array.isArray(children)) {
    // Like React, a falsy entry of a children array contributes nothing.
    return (children as unknown[]).flat(Infinity).filter(
      (entry) => entry !== null && entry !== undefined && typeof entry !== "boolean",
    ) as Array<VNode | string | number>;
  }
  return [children as VNode | string | number];
}

/** The element children of a vnode (text, numbers and falsy entries removed). */
export function vnodeChildren(node: VNode): VNode[] {
  return childNodes(node).filter(
    (child): child is VNode =>
      typeof child === "object" && child !== null && typeof (child as VNode).type !== "undefined",
  );
}

export function walk(node: unknown, visit: (vnode: VNode) => void): void {
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (typeof node === "string" || typeof node === "number") return;
  const vnode = node as VNode;
  if (
    typeof vnode !== "object" ||
    vnode.type === undefined ||
    vnode.props === undefined
  ) {
    return;
  }
  visit(vnode);
  for (const child of childNodes(vnode)) walk(child, visit);
}

/**
 * Every vnode under `root`, or under the currently mounted tree when no root
 * is supplied.
 */
export function allNodes(root: unknown = tree): VNode[] {
  const out: VNode[] = [];
  walk(root, (node) => out.push(node));
  return out;
}

/** Nodes whose className token list includes `cls`. */
export function nodesByClass(nodes: readonly VNode[], cls: string): VNode[] {
  return nodes.filter((node) => {
    const className = node.props.className;
    return typeof className === "string" && className.split(" ").includes(cls);
  });
}

/** Class query over the currently mounted tree. */
export function byClass(cls: string): VNode[] {
  return nodesByClass(allNodes(), cls);
}

/** Class query scoped to one subtree (including the scope node itself). */
export function withinClass(scope: VNode, cls: string): VNode[] {
  const out: VNode[] = [];
  walk(scope, (node) => {
    const className = node.props.className;
    if (typeof className === "string" && className.split(" ").includes(cls)) {
      out.push(node);
    }
  });
  return out;
}

/** Visible text of a vnode subtree, in tree order. */
export function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (node === null || node === undefined || typeof node === "boolean") return "";
  const vnode = node as VNode;
  if (
    typeof vnode !== "object" ||
    vnode.type === undefined ||
    vnode.props === undefined
  ) {
    return "";
  }
  return childNodes(vnode).map(textOf).join("");
}

/** Invoke a vnode's click handler, if it has one. */
export function click(node: VNode): void {
  const onClick = node.props.onClick;
  if (typeof onClick === "function") (onClick as () => void)();
}

/** Drive a controlled input's change handler with `{ target: { value } }`. */
export function changeInput(input: VNode, value: string): void {
  const onChange = input.props.onChange;
  if (typeof onChange === "function") {
    (onChange as (event: { target: { value: string } }) => void)({ target: { value } });
  }
}

/** Drive a keydown handler with `{ key }`. */
export function keyDown(input: VNode, key: string): void {
  const onKeyDown = input.props.onKeyDown;
  if (typeof onKeyDown === "function") (onKeyDown as (event: { key: string }) => void)({ key });
}
