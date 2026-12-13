import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  allNodes,
  byClass,
  changeInput,
  childNodes,
  click,
  currentTree,
  installReactHarness,
  jsx,
  keyDown,
  mount,
  nodesByClass,
  rerender,
  textOf,
  unmount,
  useEffect,
  useRef,
  useState,
  vnodeChildren,
  withinClass,
  type VNode,
} from "../../../../helpers/dsh-web-ui-harness.ts";
import {
  assertPanelCssContract,
  assertSkeletonPulseCss,
  bareCssVarReferences,
  bareRoleboxVarReferences,
  expectCssClasses,
  expectCssContains,
  expectCssExcludes,
  expectReducedMotionMedia,
  reducedMotionSection,
} from "../../../../helpers/dsh-web-css-posture.ts";
import {
  MockReq,
  MockRes,
  createFakeWebServer,
  invoke,
  json,
} from "../../../../helpers/dsh-web-route-harness.ts";
import type { DshWebRouteLike } from "../../../../../src/platform/adapters/dsh/web/routes/web-role-switch-route.ts";

describe("shared dsh web UI harness", () => {
  it("mounts stateful hooks and re-renders on state changes", () => {
    function Counter(props: unknown): VNode {
      const { start } = props as { start: number };
      const [count, setCount] = useState(start);
      const renders = useRef(0);
      renders.current += 1;
      return jsx("button", {
        className: "counter",
        children: `${count}:${renders.current}`,
        onClick: () => setCount((value) => value + 1),
      });
    }

    mount(Counter, { start: 3 });
    expect(byClass("counter")).toHaveLength(1);
    expect(textOf(byClass("counter")[0]!)).toBe("3:1");
    click(byClass("counter")[0]!);
    expect(textOf(byClass("counter")[0]!)).toBe("4:2");
    expect(byClass("counter")[0]!.props.className).toBe("counter");
  });

  it("runs effects by dependency, flushes effect state, and cleans up", () => {
    const events: string[] = [];
    function Panel(props: unknown): VNode {
      const { id } = props as { id: string };
      const [status, setStatus] = useState("idle");
      useEffect(() => {
        events.push(`run:${id}`);
        setStatus(`loaded:${id}`);
        return () => events.push(`cleanup:${id}`);
      }, [id]);
      return jsx("div", { className: "status", children: status });
    }

    mount(Panel, { id: "a" });
    expect(textOf(byClass("status")[0]!)).toBe("loaded:a");
    expect(events).toEqual(["run:a"]);
    rerender({ id: "a" });
    expect(events).toEqual(["run:a"]);
    rerender({ id: "b" });
    expect(events).toEqual(["run:a", "cleanup:a", "run:b"]);
    expect(textOf(byClass("status")[0]!)).toBe("loaded:b");

    // Mounting a new component unmounts the previous tree first.
    mount(Panel, { id: "c" });
    expect(events).toEqual(["run:a", "cleanup:a", "run:b", "cleanup:b", "run:c"]);
    unmount();
    expect(events).toEqual([
      "run:a",
      "cleanup:a",
      "run:b",
      "cleanup:b",
      "run:c",
      "cleanup:c",
    ]);
    expect(currentTree()).toBeNull();
    expect(byClass("status")).toEqual([]);
  });

  it("queries standalone and mounted trees and drives event handlers", () => {
    const events: string[] = [];
    const tree = jsx("div", {
      className: "root extra",
      onClick: () => events.push("root-click"),
      children: [
        null,
        false,
        "hello",
        jsx("span", { className: "child", children: " " }),
        jsx("input", {
          className: "field",
          onChange: (event: { target: { value: string } }) =>
            events.push(event.target.value),
        }),
        ["nested", jsx("b", { className: "deep", children: "!" })],
      ],
    });
    const keyNode: VNode = {
      type: "div",
      props: { onKeyDown: (event: { key: string }) => events.push(`key:${event.key}`) },
    };

    expect(childNodes(tree)).toHaveLength(5);
    expect(vnodeChildren(tree).map((node) => node.type)).toEqual(["span", "input", "b"]);
    expect(allNodes(tree)).toHaveLength(4);
    expect(nodesByClass(allNodes(tree), "deep")).toHaveLength(1);
    expect(withinClass(tree, "child")).toHaveLength(1);
    expect(withinClass(tree, "root")).toHaveLength(1);
    expect(textOf(tree)).toBe("hello nested!");

    mount(() => tree, {});
    expect(byClass("deep")).toHaveLength(1);
    expect(textOf(currentTree())).toBe("hello nested!");
    click(tree);
    changeInput(withinClass(tree, "field")[0]!, "typed");
    keyDown(keyNode, "Enter");
    expect(events).toEqual(["root-click", "typed", "key:Enter"]);
    unmount();
    expect(allNodes()).toEqual([]);
  });

  it("installs ref attachment spies and resets them", () => {
    const focused: unknown[] = [];
    installReactHarness({ onRef: (type) => focused.push(type) });
    const ref: { current: unknown } = { current: null };
    jsx("button", { ref });
    (ref.current as { focus: () => void }).focus();
    expect(focused).toEqual(["button"]);

    installReactHarness();
    const plain: { current: unknown } = { current: null };
    jsx("button", { ref: plain });
    expect(plain.current).toBeNull();
  });
});

describe("shared dsh web CSS posture helpers", () => {
  it("collects bare vars with the posture scan regex and checks whitelists", () => {
    expect(
      bareCssVarReferences("a: var(--dsw-a); b: var(--dsh-x); c: var(--dsw-b, red)"),
    ).toEqual(["--dsw-a", "--dsh-x"]);
    expect(
      bareRoleboxVarReferences("a: var(--rolebox-x); b: var(--rolebox-y, 1px)"),
    ).toEqual(["--rolebox-x"]);

    const css = ".a { color: var(--dsw-a); width: var(--dsh-frame); }";
    expect(() => assertPanelCssContract({ cssText: css, classNames: ["a"] })).toThrow();
    expect(() =>
      assertPanelCssContract({ cssText: css, allowedTokens: ["--dsh-frame"] }),
    ).not.toThrow();
    expect(() =>
      assertPanelCssContract({ cssText: ".a { color: var(--rolebox-private); }" }),
    ).toThrow();
    expect(() =>
      assertPanelCssContract({
        cssText: ".a { color: var(--rolebox-private); }",
        forbidBareRoleboxVars: true,
      }),
    ).toThrow();
    expect(() =>
      assertPanelCssContract({
        cssText: ".a { color: var(--rolebox-private); }",
        allowedPrefixes: ["--dsw-", "--rolebox-"],
      }),
    ).not.toThrow();
    expect(() =>
      assertPanelCssContract({ cssText: ".a {}", classNames: ["missing"] }),
    ).toThrow();
  });

  it("asserts classes, contains/excludes, reduced motion and skeleton recipe", () => {
    expectCssClasses(".a, .b {}", ["a", "b"]);
    expect(() => expectCssClasses(".a {}", ["missing"])).toThrow();
    expectCssContains(".a { color: red; }", ["color: red", ".a"]);
    expect(() => expectCssContains(".a {}", ["missing"])).toThrow();
    expectCssExcludes(".a {}", ["spinner", "@keyframes"]);
    expect(() => expectCssExcludes(".a-spinner {}", ["spinner"])).toThrow();

    const scope =
      ".sk { background: var(--dsw-alias-bg-skeleton); " +
      "animation: rolebox-x-skeleton-pulse 2s cubic-bezier(0.36, 0, 0.64, 1) infinite; }";
    const css =
      scope +
      "@keyframes rolebox-x-skeleton-pulse { to { opacity: 0.6; } }" +
      "@media (prefers-reduced-motion: reduce) { .sk { animation: none; } }";
    assertSkeletonPulseCss({ cssText: css, animationName: "rolebox-x-skeleton-pulse" });
    expect(() =>
      assertSkeletonPulseCss({ cssText: css, animationName: "rolebox-y-skeleton-pulse" }),
    ).toThrow();
    expect(() =>
      assertSkeletonPulseCss({
        cssText: css,
        declarationScope: scope,
        animationName: "rolebox-x-skeleton-pulse",
      }),
    ).not.toThrow();
    expect(() =>
      assertSkeletonPulseCss({
        cssText: css,
        declarationScope: ".empty {}",
        animationName: "rolebox-x-skeleton-pulse",
      }),
    ).toThrow();

    expectReducedMotionMedia(css);
    expect(reducedMotionSection(css)).toContain("animation: none");
    expect(() => expectReducedMotionMedia(".a {}")).toThrow();
  });
});

describe("shared dsh web route harness", () => {
  it("drives MockReq events and MockRes response state", () => {
    const req = new MockReq("POST", "/rolebox/x");
    const seen: string[] = [];
    const onData = (chunk?: unknown) => seen.push(`data:${String(chunk)}`);
    const onEnd = () => seen.push(`end:${req.complete}`);
    const onClose = () => seen.push(`close:${req.complete}`);
    req.on("data", onData).on("end", onEnd).on("close", onClose);
    req.push("ab");
    req.off("data", onData);
    req.push("cd");
    req.finish();
    req.disconnect();
    expect(seen).toEqual(["data:ab", "end:true", "close:false"]);
    expect(req.headers).toEqual({});

    const res = new MockRes();
    const closed: string[] = [];
    const onResponseClose = () => closed.push("closed");
    res.on("close", onResponseClose);
    res.off("close", onResponseClose);
    res.writeHead(201, { "Content-Type": "application/json" }).end("{}");
    expect(res.statusCode).toBe(201);
    expect(res.headers).toEqual({ "Content-Type": "application/json" });
    expect(res.headersSent).toBe(true);
    expect(res.writableEnded).toBe(true);
    expect(res.body).toBe("{}");
    expect(closed).toEqual([]);
  });

  it("invokes handlers with body and parses JSON", async () => {
    const handler = async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: string[] = [];
      req.on("data", (chunk) => chunks.push(String(chunk)));
      await new Promise<void>((resolve) => req.on("end", () => resolve()));
      (res as unknown as MockRes).writeHead(200, {
        "Content-Type": "application/json",
      });
      (res as unknown as MockRes).end(
        JSON.stringify({ method: req.method, url: req.url, body: chunks.join("") }),
      );
    };
    const result = await invoke(handler, "POST", "/rolebox/test?q=1", '{"ok":true}');
    expect(result.status).toBe(200);
    expect(json<{ method: string; url: string; body: string }>(result)).toEqual({
      method: "POST",
      url: "/rolebox/test?q=1",
      body: '{"ok":true}',
    });
    expect(() => json({ text: "{not json" })).toThrow(SyntaxError);
  });

  it("captures registered routes and disposes idempotently", () => {
    const { webServer, registered } = createFakeWebServer();
    const route = {
      kind: "prefix",
      path: "/rolebox/test",
      handler: () => {},
    } satisfies DshWebRouteLike;
    const dispose = webServer.register(route);
    expect(registered).toEqual([route]);
    dispose();
    dispose();
    expect(registered).toEqual([]);
  });
});
