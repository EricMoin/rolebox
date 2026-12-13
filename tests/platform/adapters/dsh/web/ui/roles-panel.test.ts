import { beforeEach as resetBeforeEach } from "vitest";

/**
 * RoleboxRolesPanel behavior tests — the browser-half "Rolebox" settings page
 * (`src/platform/adapters/dsh/web/ui/rolebox-roles-panel.tsx`), which lists
 * the loaded roles and owns the manual role-reload control.
 *
 * Verifies the page's interaction contract:
 *   - `GET /rolebox/roles` is fetched on mount, and each rendered card carries
 *     the role's identity (display name, id, description), its model / mode
 *     (or the explicit "default" / "primary" fallbacks) and its catalog
 *     configuration (tool policy allow/deny counts + names, maxSteps);
 *   - missing / absent seats render explicit fallbacks ("not set",
 *     "none declared", "Unnamed role", "No description") rather than blanks;
 *   - a long tool-name list caps with the untruncated list in the `title`;
 *   - manual Refresh re-fetches the list (busy-gating the controls) and
 *     updates the cards, and a second gesture while a request is in flight is
 *     ignored (in-flight guard);
 *   - the manual role-reload control POSTs `/rolebox/reload` exactly once per
 *     click, reports discovered / resolved / skipped, re-fetches the list on
 *     success, reports failures on the status seat WITHOUT a follow-up fetch,
 *     and never schedules a timer (no polling);
 *   - the loading / error / empty states: a pending initial fetch shows the
 *     skeleton, an HTTP failure shows a `role="alert"` error with Retry, a
 *     malformed (non-array) body is reported as an invalid response, an empty
 *     array shows the explicit "No roles loaded" state, and a refresh failure
 *     with cards already rendered keeps the cards and reports on the status
 *     seat;
 *   - "Open monitor" closes the settings shell first, then calls the injected
 *     `openMonitor`; a non-null return lands on the status seat (never thrown);
 *   - accessibility posture: one live-region status seat (`role="status"`)
 *     that wraps no control, an `<h1>Rolebox</h1>`, keyboard-operable buttons,
 *     and the `data-rolebox-roles` marker plus `aria-busy`;
 *   - the CSS module ships `rolebox-roles-` namespaced rules whose only
 *     design tokens are `--dsw-*` (no bare `--rolebox-*` consumption).
 *
 * ── Harness ────────────────────────────────────────────────────────────────
 * React is NOT a devDependency of this repo (the temporary
 * `react.stub.d.ts` covers the type surface), so — like the sibling
 * `dsh-web-ui-monitor-panel.test.ts` — `react` and the JSX runtime are
 * mocked BEFORE the panel module is imported, with the same STATEFUL
 * mini-React double (hook slots per component instance, synchronous re-render
 * on `setState`, effect flush with dependency comparison and cleanup) plus a
 * virtual-DOM tree with query helpers — both shared from
 * `tests/helpers/dsh-web-ui-harness.ts`.
 *
 * @module
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  allNodes,
  byClass,
  childNodes,
  click,
  currentTree,
  installReactHarness,
  mount,
  textOf,
  walk,
  withinClass as within,
  type VNode,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  assertPanelCssContract,
  assertSkeletonPulseCss,
  expectCssClasses,
  expectCssExcludes,
  reducedMotionSection,
} from "../../../../../helpers/dsh-web-css-posture.ts";

// ── Module mocks (must precede the panel import) ───────────────────────────

installReactHarness();

// ── Module under test (dynamic import: mocks must precede the graph) ───────

const panel = await import("../../../../../../src/platform/adapters/dsh/web/ui/rolebox-roles-panel.tsx");
const dockLocales = await import("../../../../../../src/platform/adapters/dsh/web/ui/dock-locales.ts");
const css = await import("../../../../../../src/platform/adapters/dsh/web/ui/rolebox-roles-panel.css.ts");
const loadingCss = await import("../../../../../../src/platform/adapters/dsh/web/ui/loading-indicator.css.ts");

// ── fetch double ───────────────────────────────────────────────────────────

interface FetchConfig {
  roles: unknown;
  rolesOk: boolean;
  /** When true, the roles fetch hangs until `releaseGate` resolves it. */
  gate: boolean;
  /** `POST /rolebox/reload` response body (the success shape by default). */
  reload: unknown;
  /** When false, the reload POST answers 409 with `reload` as the error body. */
  reloadOk: boolean;
}

let cfg: FetchConfig;
const calls: string[] = [];
const pendingGates: Array<() => void> = [];

function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function releaseGate(): void {
  const pending = pendingGates.splice(0);
  for (const resolve of pending) resolve();
}

globalThis.fetch = ((input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  calls.push(method + " " + url);
  if (url === panel.RELOAD_ENDPOINT) {
    // MANUAL ONLY: the POST is issued from the button's click, never a timer.
    if (method !== "POST") {
      return Promise.resolve(fakeResponse(405, { ok: false, error: "Method not allowed" }));
    }
    return Promise.resolve(fakeResponse(cfg.reloadOk ? 200 : 409, cfg.reload));
  }
  if (cfg.gate) {
    return new Promise<Response>((resolve) => {
      pendingGates.push(() => resolve(fakeResponse(200, cfg.roles)));
    });
  }
  if (url === panel.ROLES_ENDPOINT) {
    if (!cfg.rolesOk) return Promise.resolve(fakeResponse(500, { ok: false, error: "boom" }));
    return Promise.resolve(fakeResponse(200, cfg.roles));
  }
  return Promise.resolve(fakeResponse(404, { ok: false, error: "not found" }));
}) as typeof fetch;

// ── Fixtures and helpers ───────────────────────────────────────────────────

const ROLES_BODY = [
  {
    id: "engineer",
    name: "Engineer",
    description: "Builds and verifies changes",
    model: "example-provider/model-a",
    mode: "primary",
    tools: { allow: ["read", "write", "bash"], deny: ["browser"] },
    maxSteps: 40,
  },
  {
    id: "qa",
    name: "QA",
    description: "Reviews changes",
    model: null,
    mode: null,
    tools: null,
    maxSteps: null,
  },
];

function mountPanel(props: Record<string, unknown> = {}): void {
  calls.length = 0;
  pendingGates.length = 0;
  mount(panel.RoleboxRolesPanel as unknown as (props: unknown) => unknown, props);
}

/** Flush the microtask chain (fetch → json → setState) before asserting. */
async function settle(): Promise<void> {
  for (let i = 0; i < 60; i++) await Promise.resolve();
}

function root(): VNode {
  return byClass("rolebox-roles")[0]!;
}

function cards(): VNode[] {
  return byClass("rolebox-roles-card");
}

function refreshButton(): VNode {
  return byClass("rolebox-roles-refresh")[0]!;
}

function reloadButton(): VNode {
  return byClass("rolebox-roles-reload")[0]!;
}

function openMonitorButton(): VNode {
  return byClass("rolebox-roles-open-monitor")[0]!;
}

function statusSeat(): VNode {
  return byClass("rolebox-roles-status")[0]!;
}

function stateSeat(): VNode {
  return byClass("rolebox-roles-state")[0]!;
}

/** Text of the `dd` of the kv row whose `dt` label is `name`, inside `card`. */
function kvValue(card: VNode, name: string): string {
  const row = within(card, "rolebox-roles-kv-row").find((node) => {
    const children = childNodes(node);
    return children.length > 0 && textOf(children[0]!) === name;
  });
  expect(row).toBeDefined();
  const children = childNodes(row!);
  return textOf(children[1] ?? "");
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe("RoleboxRolesPanel", () => {
  beforeEach(() => {
    cfg = {
      roles: ROLES_BODY,
      rolesOk: true,
      gate: false,
      reload: { ok: true, discovered: 3, resolved: 2, skipped: 1 },
      reloadOk: true,
    };
  });

  describe("API contract", () => {
    it("localizes the settings panel through the rolebox.dock locale seat", async () => {
      mountPanel({ t: (key: string) => dockLocales.zh[key] ?? key });
      await settle();
      expect(textOf(root())).toContain("刷新");
      expect(textOf(root())).toContain("重新加载角色");
      expect(textOf(root())).toContain("已加载 2 个角色");
      expect(textOf(root())).toContain("模型");
      expect(textOf(root())).toContain("最大步数");
      expect(textOf(root())).toContain("工具策略");
    });

    it("fetches the role list on mount and marks the page", async () => {
      mountPanel();
      await settle();

      expect(calls).toEqual(["GET /rolebox/roles"]);
      expect(root().props["data-rolebox-roles"]).toBe(true);
      expect(root().props["aria-busy"]).toBe(false);
    });
  });

  describe("role cards", () => {
    it("renders one card per role in API order with identity and configuration", async () => {
      mountPanel();
      await settle();

      const rendered = cards();
      expect(rendered).toHaveLength(2);
      // API order is preserved: engineer first.
      const first = rendered[0]!;
      const firstText = textOf(first);
      expect(firstText).toContain("Engineer");
      expect(firstText).toContain("engineer");
      expect(firstText).toContain("Builds and verifies changes");
      expect(kvValue(first, "Model")).toBe("example-provider/model-a");
      expect(kvValue(first, "Mode")).toBe("primary");
      expect(kvValue(first, "Max steps")).toBe("40");
      // Tool policy: counts always visible, names compactly after them.
      expect(firstText).toContain("Allow (3)");
      expect(firstText).toContain("Deny (1)");
      expect(firstText).toContain("read, write, bash");
      expect(firstText).toContain("browser");
      // The header states how many roles are loaded.
      expect(textOf(byClass("rolebox-roles-count")[0]!)).toBe("2 roles");
    });

    it("renders explicit fallbacks for absent model / mode / tools / maxSteps", async () => {
      mountPanel();
      await settle();

      const second = cards()[1]!;
      const text = textOf(second);
      expect(text).toContain("QA");
      // Never a silently empty chip.
      expect(kvValue(second, "Model")).toBe("default");
      expect(kvValue(second, "Mode")).toBe("primary");
      expect(kvValue(second, "Max steps")).toBe("not set");
      expect(text).toContain("Tool policy: none declared");
    });

    it("normalizes malformed items defensively and never crashes", async () => {
      cfg.roles = [
        { id: "bare" }, // no name / description / model / mode / tools / maxSteps
        { id: 7, name: 42, description: null, model: 3, mode: [], tools: "nope", maxSteps: "many" },
        "not an object",
        { id: "half", name: "Half", tools: { allow: ["read", 5, null], deny: "all" } },
      ];
      mountPanel();
      await settle();

      const rendered = cards();
      // The non-record item is dropped; the rest render.
      expect(rendered).toHaveLength(3);
      expect(textOf(rendered[0]!)).toContain("bare");
      expect(textOf(rendered[0]!)).toContain("No description");
      expect(kvValue(rendered[0]!, "Max steps")).toBe("not set");
      // Wrong-typed halves degrade to the explicit fallbacks, not to a crash.
      expect(kvValue(rendered[1]!, "Model")).toBe("default");
      // A present policy with a malformed half keeps both counts visible.
      const half = textOf(rendered[2]!);
      expect(half).toContain("Allow (1)");
      expect(half).toContain("Deny (0)");
      expect(half).toContain("read");
    });

    it("caps a long tool list and recovers the full list through the title", async () => {
      cfg.roles = [
        {
          id: "many",
          name: "Many",
          description: "",
          model: null,
          mode: null,
          tools: { allow: ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"], deny: [] },
          maxSteps: 5,
        },
      ];
      mountPanel();
      await settle();

      const names = byClass("rolebox-roles-tool-names")[0]!;
      const shown = textOf(names);
      expect(shown).toContain("t1");
      expect(shown).not.toContain("t9");
      expect(shown).toContain("+3 more");
      // Every truncation is recoverable.
      expect(names.props.title).toBe("t1, t2, t3, t4, t5, t6, t7, t8, t9");
      expect(textOf(cards()[0]!)).toContain("Allow (9)");
    });

    it("shows the explicit empty state for an empty list", async () => {
      cfg.roles = [];
      mountPanel();
      await settle();

      expect(cards()).toHaveLength(0);
      expect(textOf(stateSeat())).toBe("No roles loaded");
      expect(textOf(byClass("rolebox-roles-count")[0]!)).toBe("0 roles");
    });
  });

  describe("manual refresh", () => {
    it("re-fetches the list, busy-gates the controls, and updates the cards", async () => {
      mountPanel();
      await settle();
      expect(calls).toHaveLength(1);

      cfg.roles = [ROLES_BODY[1]!];
      cfg.gate = true;
      click(refreshButton());
      // In flight: the page is busy; controls stay focusable via aria-disabled.
      expect(root().props["aria-busy"]).toBe(true);
      expect(refreshButton().props.disabled).toBeUndefined();
      expect(reloadButton().props.disabled).toBeUndefined();
      expect(refreshButton().props["aria-disabled"]).toBe(true);
      expect(reloadButton().props["aria-disabled"]).toBe(true);
      expect(textOf(statusSeat())).toBe("Refreshing…");
      // The in-flight control uses the shared DSH-shaped loader, not a
      // hand-rolled border spinner.
      const loaders = byClass(loadingCss.loadingIndicatorClass.spinner);
      expect(loaders).toHaveLength(1);
      expect(loaders[0]!.type).toBe("svg");
      expect(loaders[0]!.props["data-state"]).toBe("ongoing");
      expect(loaders[0]!.props["aria-hidden"]).toBe("true");
      expect(loaders[0]!.props.width).toBe(14);

      // The in-flight guard: a second gesture cannot queue another request.
      click(refreshButton());
      releaseGate();
      await settle();

      expect(calls).toHaveLength(2);
      expect(refreshButton().props["aria-disabled"]).toBeUndefined();
      expect(cards()).toHaveLength(1);
      expect(textOf(cards()[0]!)).toContain("QA");
      expect(textOf(statusSeat())).toContain("Loaded 1 role");
      expect(byClass(loadingCss.loadingIndicatorClass.spinner)).toHaveLength(0);
    });
  });

  describe("manual role reload", () => {
    it("POSTs /rolebox/reload exactly once per click, then re-fetches the list", async () => {
      mountPanel();
      await settle();
      expect(calls).toEqual(["GET /rolebox/roles"]);

      click(reloadButton());
      // In flight: the page is busy and both controls are gated via aria-disabled.
      expect(root().props["aria-busy"]).toBe(true);
      expect(reloadButton().props.disabled).toBeUndefined();
      expect(reloadButton().props["aria-disabled"]).toBe(true);
      expect(byClass(loadingCss.loadingIndicatorClass.spinner)).toHaveLength(1);
      await settle();

      expect(calls).toEqual([
        "GET /rolebox/roles",
        "POST /rolebox/reload",
        "GET /rolebox/roles",
      ]);
      expect(root().props["aria-busy"]).toBe(false);
      expect(byClass(loadingCss.loadingIndicatorClass.spinner)).toHaveLength(0);

      // The button is the only trigger: one click, one POST.
      click(reloadButton());
      await settle();
      expect(calls.filter((call) => call === "POST /rolebox/reload")).toHaveLength(2);
    });

    it("surfaces the reload success (discovered / resolved / skipped) on the status seat", async () => {
      mountPanel();
      await settle();

      click(reloadButton());
      expect(textOf(statusSeat())).toBe("Reloading roles…");
      await settle();

      // The confirmation survives the list re-fetch it triggered.
      expect(textOf(statusSeat())).toContain("Reloaded roles");
      expect(textOf(statusSeat())).toContain("3 discovered");
      expect(textOf(statusSeat())).toContain("2 resolved");
      expect(textOf(statusSeat())).toContain("1 skipped");
      expect(statusSeat().props.className).not.toContain("rolebox-roles-status-error");
      expect(cards()).toHaveLength(2);
    });

    it("surfaces a failed reload on the status seat and keeps the cards", async () => {
      cfg.reloadOk = false;
      cfg.reload = { ok: false, error: "reload already in progress" };
      mountPanel();
      await settle();

      click(reloadButton());
      await settle();

      expect(statusSeat().props.title).toContain("Role reload failed");
      expect(statusSeat().props.title).toContain("reload already in progress");
      expect(statusSeat().props.className).toContain("rolebox-roles-status-error");
      // A failed reload changed nothing: the cards stay and no follow-up
      // fetch is issued.
      expect(cards()).toHaveLength(2);
      expect(calls).toEqual(["GET /rolebox/roles", "POST /rolebox/reload"]);
    });

    it("never schedules a timer — only a click issues the next request", async () => {
      const scheduled: string[] = [];
      const realSetInterval = globalThis.setInterval;
      const realSetTimeout = globalThis.setTimeout;
      globalThis.setInterval = ((...args: unknown[]) => {
        scheduled.push("setInterval");
        return (realSetInterval as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof globalThis.setInterval;
      globalThis.setTimeout = ((...args: unknown[]) => {
        scheduled.push("setTimeout");
        return (realSetTimeout as (...a: unknown[]) => unknown)(...args);
      }) as unknown as typeof globalThis.setTimeout;
      try {
        mountPanel();
        await settle();
        click(reloadButton());
        await settle();

        const afterReload = calls.length;
        expect(scheduled).toEqual([]);
        // Wait out a would-be polling tick with a REAL timer: the page still
        // fetches nothing on its own.
        await new Promise((resolve) => realSetTimeout(resolve, 25));
        expect(calls).toHaveLength(afterReload);
        expect(scheduled).toEqual([]);
      } finally {
        globalThis.setInterval = realSetInterval;
        globalThis.setTimeout = realSetTimeout;
      }
    });
  });

  describe("loading / error / empty states", () => {
    it("shows a content-shaped skeleton while the initial fetch is in flight", async () => {
      cfg.gate = true;
      mountPanel();

      expect(root().props["aria-busy"]).toBe(true);
      expect(byClass("rolebox-roles-skeleton")).toHaveLength(1);
      expect(byClass("rolebox-roles-skeleton")[0]!.props["aria-hidden"]).toBe("true");
      expect(byClass("rolebox-roles-skeleton-card")).toHaveLength(2);
      // Every placeholder shape is present, including the full / wide / half bars.
      expect(byClass("rolebox-roles-skeleton-bar")).toHaveLength(3);
      expect(byClass("rolebox-roles-skeleton-bar-wide")).toHaveLength(2);
      expect(byClass("rolebox-roles-skeleton-bar-half")).toHaveLength(1);
      expect(textOf(statusSeat())).toBe("Loading roles…");

      releaseGate();
      await settle();
      expect(byClass("rolebox-roles-skeleton")).toHaveLength(0);
      expect(root().props["aria-busy"]).toBe(false);
      expect(cards()).toHaveLength(2);
    });

    it("shows an alert error state with a Retry control when the fetch fails", async () => {
      cfg.rolesOk = false;
      mountPanel();
      await settle();

      const state = stateSeat();
      expect(state.props.role).toBe("alert");
      expect(textOf(state)).toContain("Failed to load roles");
      expect(textOf(state)).toContain("HTTP 500");
      expect(byClass("rolebox-roles-retry")).toHaveLength(1);

      // Retry re-runs the load once the backend recovers.
      cfg.rolesOk = true;
      click(byClass("rolebox-roles-retry")[0]!);
      await settle();
      expect(calls).toHaveLength(2);
      expect(cards()).toHaveLength(2);
    });

    it("reports a malformed body as an invalid response instead of an empty catalogue", async () => {
      cfg.roles = { ok: true, roles: [] };
      mountPanel();
      await settle();

      expect(stateSeat().props.role).toBe("alert");
      expect(textOf(stateSeat())).toContain("Invalid server response");
      // Never a false "No roles loaded" claim about a payload that says
      // nothing of the sort.
      expect(byClass("rolebox-roles-state")).toHaveLength(1);
    });

    it("keeps rendered cards visible when a refresh fails (error on the status seat)", async () => {
      mountPanel();
      await settle();

      cfg.rolesOk = false;
      click(refreshButton());
      await settle();

      // Cards stay on screen; the failure lands on the live-region seat.
      expect(cards()).toHaveLength(2);
      expect(textOf(cards()[0]!)).toContain("Engineer");
      expect(statusSeat().props.title).toContain("Failed to load roles");
      expect(statusSeat().props.className).toContain("rolebox-roles-status-error");
      expect(byClass("rolebox-roles-state")).toHaveLength(0);
    });
  });

  describe("open monitor", () => {
    it("closes the settings shell first, then opens the tab and reports success silently", async () => {
      const order: string[] = [];
      mountPanel({
        close: () => order.push("close"),
        openMonitor: () => {
          order.push("openMonitor");
          return null;
        },
      });
      await settle();

      click(openMonitorButton());
      expect(order).toEqual(["close", "openMonitor"]);
      // Success is silent: the seat still carries the load outcome.
      expect(statusSeat().props.className).not.toContain("rolebox-roles-status-error");
      expect(textOf(statusSeat())).toContain("Loaded 2 roles");
    });

    it("surfaces a non-null openMonitor return on the status seat instead of throwing", async () => {
      mountPanel({
        openMonitor: () => "Cannot open the monitor tab: no session surface is mounted",
      });
      await settle();

      click(openMonitorButton());
      expect(textOf(statusSeat())).toContain("Cannot open the monitor tab");
      expect(statusSeat().props.className).toContain("rolebox-roles-status-error");
      expect(statusSeat().props.title).toContain("no session surface is mounted");
    });

    it("points to the Conversation view when no navigation face is supplied", async () => {
      mountPanel();
      await settle();
      expect(byClass("rolebox-roles-open-monitor")).toHaveLength(0);
      expect(textOf(currentTree())).toContain("Open the Rolebox tab next to Chat and Trajectory");
    });
  });

  describe("accessibility posture", () => {
    it("exposes the page heading, one live region that wraps no control, and the marker", async () => {
      mountPanel();
      await settle();

      const heading = byClass("rolebox-roles-title")[0]!;
      expect(heading.type).toBe("h1");
      expect(textOf(heading)).toBe("Rolebox");

      const seat = statusSeat();
      expect(seat.props.role).toBe("status");
      expect(seat.type).toBe("span");
      // The live region is a text seat: nothing interactive inside it.
      expect(textOf(seat)).toContain("Loaded 2 roles");
      walk(seat, (node) => {
        expect(["button", "a", "input", "select", "textarea"]).not.toContain(node.type);
      });
      // Exactly one live region.
      expect(allNodes().filter((node) => node.props.role === "status")).toHaveLength(1);

      for (const button of [refreshButton(), reloadButton()]) {
        expect(button.type).toBe("button");
        expect(button.props.type).toBe("button");
      }
      // Keyboard-reachable: every control is focusable by default (a button)
      // and none is hidden from the tab order.
      expect(
        [refreshButton(), reloadButton()].every(
          (button) => button.props.tabIndex === undefined,
        ),
      ).toBe(true);
    });
  });

  describe("normalization", () => {
    it("tolerates missing, extra and malformed keys", () => {
      const normalized = panel.normalizeRoles([
        { id: "a", name: "A", extra: true },
        null,
      ]);
      expect(normalized).toEqual([
        {
          id: "a",
          name: "A",
          description: "",
          model: null,
          mode: null,
          tools: null,
          maxSteps: null,
        },
      ]);
      // A body that is not a list normalizes to nothing; the panel reports it.
      expect(panel.normalizeRoles(null)).toEqual([]);
      expect(panel.normalizeRoles({ roles: [] })).toEqual([]);
    });
  });

  describe("CSS posture", () => {
    it("ships namespaced roles rules with only --dsw-* tokens", () => {
      const cssText = css.rolesCss;
      // Every class is present; every bare var() is a dsw design token (no
      // --dsh-* leaks); private rolebox tokens are consumed with a fallback.
      assertPanelCssContract({
        cssText,
        classNames: [
          "rolebox-roles",
          "rolebox-roles-header",
          "rolebox-roles-title",
          "rolebox-roles-refresh",
          "rolebox-roles-reload",
          "rolebox-roles-open-monitor",
          "rolebox-roles-status",
          "rolebox-roles-state",
          "rolebox-roles-retry",
          "rolebox-roles-body",
          "rolebox-roles-card",
          "rolebox-roles-role-name",
          "rolebox-roles-role-id",
          "rolebox-roles-kv-row",
          "rolebox-roles-tool-row",
          "rolebox-roles-tool-label",
          "rolebox-roles-tool-names",
          "rolebox-roles-tools-none",
          "rolebox-roles-fallback",
        ],
        forbidBareRoleboxVars: true,
      });

      // Both settings-panel surfaces move on ONE curve — the host's.
      expect(cssText.match(/--rolebox-ease[a-z-]*:/g)).toEqual(["--rolebox-ease:"]);

      // Shared visual language: the 4pt spacing scale and the shared radius set.
      for (const step of [
        "--rolebox-space-1: 4px",
        "--rolebox-space-2: 8px",
        "--rolebox-space-3: 12px",
        "--rolebox-space-4: 16px",
      ]) {
        expect(cssText).toContain(step);
      }
      // No fixed px width that could overflow the content column. Percentage
      // widths are the skeleton's shape and are deliberately not "fixed".
      const widthDeclarations = [
        ...cssText.matchAll(/(?:^|[;{\s])(?:min-|max-)?width:\s*([^;]+);/g),
      ];
      expect(widthDeclarations.length).toBeGreaterThan(0);
      const fixedWidths = widthDeclarations
        .map((match) => /^(\d+)px$/.exec(match[1]!.trim()))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => Number(match[1]));
      expect(fixedWidths.every((width) => width <= 280)).toBe(true);

      // Every mapped class exists in the sheet.
      expectCssClasses(cssText, Object.values(css.rolesClass));

      // The list's first-load skeleton uses the host's fill + opacity pulse
      // for every placeholder shape (full, wide and half bars).
      const skeletonBar =
        /\.rolebox-roles-skeleton-bar,\s*\.rolebox-roles-skeleton-bar-wide,\s*\.rolebox-roles-skeleton-bar-half\s*\{([^}]*)\}/s.exec(
          cssText,
        )?.[1] ?? "";
      assertSkeletonPulseCss({
        cssText,
        declarationScope: skeletonBar,
        animationName: "rolebox-roles-skeleton-pulse",
      });
      const reduced = reducedMotionSection(cssText);
      expect(reduced).toMatch(
        /\.rolebox-roles-skeleton-bar,\s*\.rolebox-roles-skeleton-bar-wide,\s*\.rolebox-roles-skeleton-bar-half\s*\{\s*animation:\s*none;\s*\}/,
      );
      expect(reduced).not.toContain("display: none");

      // No stale hand-rolled loading implementation remains.
      expectCssExcludes(cssText, [
        "rolebox-roles-spinner",
        "800ms",
        "1400ms",
        "animation-delay",
        "linear-gradient",
      ]);
      expect(cssText).not.toMatch(/@keyframes rolebox-roles-(?:spin|shimmer)\b/);
    });
  });
});

resetBeforeEach(() => vi.resetModules());
