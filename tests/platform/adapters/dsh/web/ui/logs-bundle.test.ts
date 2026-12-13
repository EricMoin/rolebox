import { build as bundle } from "esbuild";


import { describe, it, expect } from "vitest";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../../..");

/** The client entry the shipped bundle is built from. */
const CLIENT_ENTRY = resolve(REPO_ROOT, "src/platform/adapters/dsh/web/ui/client.ts");

const BUILD_OPTIONS: {
  entryPoints: string[];
  platform: "browser";
  format: "cjs";
  external: string[];
} = {
  entryPoints: [CLIENT_ENTRY],
  platform: "browser",
  format: "cjs",
  external: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "@deepseek-ai/*"],
};

/** Strings that must not appear in a browser bundle: a node builtin or the kernel. */
const FORBIDDEN_MARKERS: readonly string[] = [
  "node:async_hooks",
  "node:fs",
  "node:path",
  "node:os",
  "node:http",
  "node:url",
  "AsyncLocalStorage",
  "readLogView",
  "createLogger",
  "withLogScope",
  "subscribeLogRecords",
  "listLogFiles",
  "pruneLogs",
  "resolveLogDir",
  "src/log/",
];

// ── Build once, evaluate per test ──────────────────────────────────────────

const build = await bundle({ ...BUILD_OPTIONS, bundle: true, write: false, jsx: "automatic", jsxImportSource: "react" });
const bundleText = build.outputFiles![0]!.text;

// ── The emulated dsh module loader ─────────────────────────────────────────

/** A structural vnode, so the mocked JSX runtime is enough to render nothing. */
const jsx = (type: unknown, props: unknown): { type: unknown; props: unknown } => ({ type, props });
const FRAGMENT = Symbol.for("react.fragment");

const REACT = {
  useState: (initial: unknown) => [
    typeof initial === "function" ? (initial as () => unknown)() : initial,
    () => undefined,
  ],
  useEffect: () => undefined,
  useRef: (initial: unknown) => ({ current: initial }),
  createElement: jsx,
  Fragment: FRAGMENT,
};
const JSX_RUNTIME = { jsx, jsxs: jsx, jsxDEV: jsx, Fragment: FRAGMENT };

/**
 * Evaluate the bundle the way `@deepseek-ai/dsh-client-modules` does: the
 * factory receives `require` and its module's exports are the factory's
 * return value / `module.exports`. Any external other than the react runtimes
 * is refused LOUDLY — that is the difference between "the bundle happens not to
 * need it" and "the bundle silently got a stub".
 */
function evaluateBundle(code: string): {
  exports: Record<string, unknown>;
  required: string[];
} {
  const required: string[] = [];
  const moduleRecord = { exports: {} as Record<string, unknown> };
  const factory = new Function("require", "module", "exports", code) as (
    require: (id: string) => unknown,
    module: { exports: Record<string, unknown> },
    exports: Record<string, unknown>,
  ) => Record<string, unknown> | undefined;
  const returned = factory(
    (id: string) => {
      required.push(id);
      if (id === "react") return REACT;
      if (id === "react/jsx-runtime" || id === "react/jsx-dev-runtime") return JSX_RUNTIME;
      throw new Error("unexpected external require: " + id);
    },
    moduleRecord,
    moduleRecord.exports,
  );
  return { exports: returned ?? moduleRecord.exports, required };
}

/** A structural ctx double: declarations exist, so every inject callback runs now. */
function createFakeClientContext() {
  const registered: Array<{ options: Record<string, unknown>; component: unknown }> = [];
  const ctx = {
    slots: {
      inject: (_key: string, callback: () => unknown) => {
        const dispose = callback();
        return typeof dispose === "function" ? dispose : () => undefined;
      },
      register: (options: Record<string, unknown>, component: unknown) => {
        registered.push({ options, component });
        return () => undefined;
      },
    },
    locale: { register: () => () => undefined },
  };
  return { ctx, registered };
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("dsh web client bundle probe (target: browser)", () => {
  it("builds the client entry into a single browser bundle", () => {
    expect(build.errors).toHaveLength(0);
    expect(build.outputFiles).toHaveLength(1);
    expect(bundleText.length).toBeGreaterThan(1000);
  });

  it("imports neither the logging kernel nor a node builtin", () => {
    const found = FORBIDDEN_MARKERS.filter((marker) => bundleText.includes(marker));
    expect(found).toEqual([]);
    // The ONLY externals the browser half may reach are the react runtimes.
    expect(bundleText.includes('require("node:')).toBe(false);
  });

  it("evaluates in a browser-shaped loader without throwing", () => {
    const { exports, required } = evaluateBundle(bundleText);
    expect(required.every((id) => id === "react" || id.startsWith("react/"))).toBe(true);
    expect(typeof exports.apply).toBe("function");
    expect(exports.name).toBe("rolebox");
    expect(Array.isArray(exports.inject)).toBe(true);
    expect(exports.LOGS_VIEW_ID).toBe("rolebox-logs");
    expect(exports.LOGS_VIEW_LABEL).toBe("Logs");
    expect(exports.MONITOR_VIEW_ID).toBe("rolebox-monitor");
  });

  it("registers the original panels as Conversation views in the shipped bundle", () => {
    const { exports } = evaluateBundle(bundleText);
    const { ctx, registered } = createFakeClientContext();
    const dispose = (exports.apply as (context: unknown) => unknown)(ctx);
    const views = registered.filter((entry) => entry.options.name === "conversation.view");
    expect(views.map((entry) => entry.options.id)).toEqual(["rolebox-monitor", "rolebox-logs"]);
    expect(views.map((entry) => entry.options.order)).toEqual([30, 40]);
    expect((views[0]!.component as { name?: string }).name).toBe("RoleboxMonitorPanel");
    expect((views[1]!.component as { name?: string }).name).toBe("RoleboxLogsPanel");
    expect(bundleText).not.toContain("sidebar.right.pane.tab");
    expect(() => (dispose as () => void)()).not.toThrow();
  });
});
