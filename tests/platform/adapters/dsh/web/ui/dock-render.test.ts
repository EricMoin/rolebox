/**
 * RoleSwitchDock — collapsed posture, probes, filtering and load recovery.
 *
 * Split from the former monolithic dock.test.ts; shared harness/state lives
 * in ./dock-fixture.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { beforeEach as resetBeforeEach } from "vitest";
import {
  allNodes,
  byClass,
  changeInput,
  click,
  keyDown,
  mount,
  rerender,
  textOf,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  fx,
  dock,
  dockLocales,
  css,
  loadingCss,
  ROLES,
  fakeResponse,
  mountDock,
  settle,
  headerButton,
  expand,
  filterInput,
  rows,
  roleRows,
  statusSeat,
  valueSeat,
  chipSeat,
  disclosureOpen,
  resetRoleSwitchDockFixture,
} from "./dock-fixture.ts";

beforeEach(resetRoleSwitchDockFixture);
resetBeforeEach(() => vi.resetModules());

describe("RoleSwitchDock", () => {
  describe("collapsed posture", () => {
    it("starts collapsed and hydrates the active role into the header value seat", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();

      expect(disclosureOpen()).toBe(false);
      expect(headerButton().props["aria-expanded"]).toBe(false);
      // The header VALUE seat names the role: a display name, never the id the
      // picker does not show.
      expect(textOf(valueSeat())).toBe("Engineer");
      // The FULL display name stays recoverable from both recovery channels
      // even though the 28px chip ellipsizes the visible copy.
      expect(valueSeat().props.title).toBe("Engineer");
      expect(String(headerButton().props["aria-label"])).toContain("Engineer");
      // The state chip spells the state out, so it survives total loss of hue.
      expect(textOf(chipSeat()!)).toBe("Active");
      // The chip seat carries the chevron that states the open direction.
      expect(byClass("rolebox-dock-chevron")).toHaveLength(1);
      // Reserved mark seat: the non-colour row channel carrying the check glyph.
      expect(byClass("rolebox-dock-mark-active")).toHaveLength(1);
      // The shipped 6px dot is gone entirely.
      expect(byClass("rolebox-dock-current")).toHaveLength(0);
      // The live region is ALWAYS mounted so it can announce later; at rest it
      // is empty and therefore silent.
      expect(byClass("rolebox-dock-status")).toHaveLength(1);
      expect(textOf(statusSeat())).toBe("");
    });

    it("localizes the chip and popover copy through the rolebox.dock locale seat", async () => {
      fx.cfg.active = "engineer";
      const t = (key: string) => dockLocales.zh[key] ?? key;
      dock.resetStagedBlankRoleForTests();
      fx.calls.length = 0;
      fx.focusCalls.length = 0;
      fx.releaseSwitch = null;
      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, {
        sessionId: "sess-1",
        t,
      });
      await settle();

      expect(textOf(chipSeat()!)).toBe("激活");
      expect(String(headerButton().props["aria-label"])).toContain("角色选择器：Engineer");
      expect(String(headerButton().props["aria-label"])).toContain("处于激活状态");
      expand();
      expect(filterInput().props.placeholder).toBe("筛选角色");
      expect(filterInput().props["aria-label"]).toBe("筛选角色");
      const list = byClass("rolebox-dock-list")[0]!;
      expect(list.props["aria-label"]).toBe("可切换角色");
    });

    it("reports the base agent without a dot when the session runs no role", async () => {
      mountDock();
      await settle();
      expect(textOf(valueSeat())).toBe("Base agent");
      // No state chip for the base agent: the name IS the state.
      expect(chipSeat()).toBeUndefined();
      expect(textOf(headerButton())).not.toContain("Active");
      expect(byClass("rolebox-dock-mark-active")).toHaveLength(0);
      expect(byClass("rolebox-dock-current")).toHaveLength(0);
      expect(textOf(statusSeat())).toBe("");
    });

    it("shows the shared loader and a skeleton list while hydrating", async () => {
      mountDock();

      // The trigger keeps its visible Loading… label and replaces the chevron
      // with the shared loader.
      expect(textOf(valueSeat())).toBe("Loading…");
      expect(String(headerButton().props["aria-label"])).toContain("Loading");
      const loaders = byClass(loadingCss.loadingIndicatorClass.spinner);
      expect(loaders).toHaveLength(1);
      expect(loaders[0]!.type).toBe("svg");
      expect(loaders[0]!.props["data-state"]).toBe("ongoing");
      expect(loaders[0]!.props["aria-hidden"]).toBe("true");
      expect(loaders[0]!.props.width).toBe(14);
      expect(byClass(css.dockClass.chevron)).toHaveLength(0);

      // The popover body is a skeleton, not a bare loading sentence, and it
      // adds no live region: the header status seat is the only role=status.
      const placeholder = byClass(css.dockClass.empty)[0]!;
      expect(placeholder.props["aria-hidden"]).toBe("true");
      expect(textOf(placeholder)).not.toContain("Loading roles");
      expect(byClass(css.dockClass.skeleton)).toHaveLength(1);
      expect(byClass(css.dockClass.skeletonRow)).toHaveLength(3);
      expect(byClass(css.dockClass.skeletonName)).toHaveLength(3);
      expect(byClass(css.dockClass.skeletonMeta)).toHaveLength(3);
      expect(byClass(css.dockClass.skeletonMark)).toHaveLength(3);
      const live = allNodes().filter((node) => node.props.role === "status");
      expect(live).toHaveLength(1);
      expect(live[0]).toBe(statusSeat());
      expect(textOf(statusSeat())).toBe("Loading roles…");

      await settle();
      expect(byClass(loadingCss.loadingIndicatorClass.spinner)).toHaveLength(0);
      expect(byClass(css.dockClass.chevron)).toHaveLength(1);
      expect(byClass(css.dockClass.skeleton)).toHaveLength(0);
      expect(roleRows()).toHaveLength(ROLES.length);
    });

    it("expands with one click and marks the active role with aria-current", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();
      expand();

      expect(disclosureOpen()).toBe(true);
      expect(headerButton().props["aria-expanded"]).toBe(true);
      expect(roleRows()).toHaveLength(ROLES.length);
      const current = roleRows().filter((row) => row.props["aria-current"] === "true");
      expect(current).toHaveLength(1);
      expect(textOf(current[0]!)).toContain("Engineer");
    });

    it("re-collapses on session change and resets the transient filter", async () => {
      mountDock();
      await settle();
      expand();
      changeInput(filterInput(), "eng");
      expect(rows()).toHaveLength(1);

      fx.cfg.active = "architect";
      rerender({ sessionId: "sess-2" });
      await settle();

      expect(headerButton().props["aria-expanded"]).toBe(false);
      expect(disclosureOpen()).toBe(false);
      expect(textOf(valueSeat())).toBe("Software Architect");
      const activeCalls = fx.calls.filter((call) => call.url.startsWith(dock.ACTIVE_ENDPOINT));
      expect(activeCalls.at(-1)!.url).toContain("sess-2");

      expand();
      expect(filterInput().props.value).toBe("");
      expect(roleRows()).toHaveLength(ROLES.length);
    });
  });

  describe("best-effort probes and session races", () => {
    function roleStateReady(): boolean {
      return textOf(valueSeat()) !== "Loading…" && textOf(valueSeat()) !== "Unknown";
    }

    it.each(["invalid-json", "network-error", "http-error"] as const)(
      "keeps the role list when the active probe fails with %s",
      async (failure) => {
        fx.cfg.active = "engineer";
        fx.cfg.activeProbe = failure;
        mountDock();
        await settle();

        expect(textOf(statusSeat())).not.toContain("Failed to load roles");
        expect(textOf(valueSeat())).toBe("Base agent");
        expect(roleStateReady()).toBe(true);
        expand();
        expect(roleRows()).toHaveLength(ROLES.length);
        expect(byClass("rolebox-dock-empty-action")).toHaveLength(0);
      },
    );

    it("drops a stale switch response after a session switch", async () => {
      fx.cfg.activeBySession = { "sess-1": null, "sess-2": "qa" };
      fx.cfg.gateSwitch = false;
      mountDock("sess-1");
      await settle();
      expand();

      // Gate the switch request manually by making the mock hang on the next POST.
      fx.cfg.gateSwitch = true;
      click(roleRows()[0]!); // Engineer on sess-1
      expect(fx.calls.some((call) => call.method === "POST" && call.body?.includes("sess-1"))).toBe(true);

      // The user switches session while the mutation is still in flight.
      fx.cfg.active = null;
      rerender({ sessionId: "sess-2" });
      await settle();
      expect(textOf(headerButton())).toContain("QA Lead");

      fx.releaseSwitch!(fakeResponse(200, { ok: true, session: "sess-1", role: "engineer" }));
      await settle();

      // The old session's answer must not overwrite sess-2.
      expect(textOf(valueSeat())).toBe("QA Lead");
      expect(textOf(statusSeat())).not.toContain("is now the active role");
      expect(textOf(statusSeat())).not.toContain("Switch failed");
    });

    it("never stages a stale blank-session mutation after switching sessions", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.gateSwitch = true;
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-ws2": null };
      const state = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
          "sess-ws2": { blank: true, cwd: "/path/to/ws-2" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1"] },
          { workspaceId: "ws-2", sessionIds: ["sess-ws2"] },
        ],
      };
      const propsFor = (sessionId: string) => ({
        sessionId,
        useSession: <T,>(selector: (s: typeof state.session | undefined) => T) => selector(state.session),
        useSessions: <T,>(selector: (s: { byId: typeof state.sessionsById } | undefined) => T) =>
          selector({ byId: state.sessionsById }),
        useWorkspaces: <T,>(selector: (s: { items: typeof state.workspaces } | undefined) => T) =>
          selector({ items: state.workspaces }),
      });
      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, propsFor("sess-ws1"));
      await settle();
      expand();
      click(roleRows()[0]!); // Engineer on sess-ws1, response gated

      rerender(propsFor("sess-ws2"));
      await settle();
      fx.releaseSwitch!(fakeResponse(200, { ok: true, session: "sess-ws1", role: "engineer" }));
      await settle();

      const staged = dock.getStagedBlankRoleForTests();
      expect(staged?.role ?? null).not.toBe("engineer");
      expect(textOf(headerButton())).toContain("Base agent");
    });
  });

  describe("filter", () => {
    it("narrows the list by name as the user types", async () => {
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "arch");
      expect(rows()).toHaveLength(1);
      expect(textOf(rows()[0]!)).toContain("Software Architect");

      changeInput(filterInput(), "");
      expect(rows()).toHaveLength(ROLES.length);
    });

    it("matches descriptions too", async () => {
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "test strategy");
      expect(rows()).toHaveLength(1);
      expect(textOf(rows()[0]!)).toContain("QA Lead");
    });

    it("offers a clear affordance that restores the full list", async () => {
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "eng");
      expect(rows()).toHaveLength(1);
      const clearButton = byClass("rolebox-dock-filter-clear")[0]!;
      expect(clearButton.props["aria-label"]).toBe("Clear filter");

      click(clearButton);
      expect(filterInput().props.value).toBe("");
      expect(rows()).toHaveLength(ROLES.length);
      expect(byClass("rolebox-dock-filter-clear")).toHaveLength(0);
    });

    it("clears the query on Escape", async () => {
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "eng");
      expect(rows()).toHaveLength(1);
      keyDown(filterInput(), "Escape");
      expect(filterInput().props.value).toBe("");
      expect(rows()).toHaveLength(ROLES.length);
    });

    it("shows an explicit no-match row when nothing matches", async () => {
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "zzz");
      expect(rows()).toHaveLength(0);
      const empty = byClass("rolebox-dock-empty");
      expect(empty).toHaveLength(1);
      expect(textOf(empty[0]!)).toBe("No roles match “zzz”");
    });

    it("keeps the clear-to-base row reachable while the filter has no matches", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "zzz");
      expect(byClass("rolebox-dock-empty")).toHaveLength(1);
      expect(rows().some((row) => textOf(row).includes("Return to base agent"))).toBe(true);
    });

    it("preserves the query across collapse/expand (visible, never hidden)", async () => {
      mountDock();
      await settle();
      expand();

      changeInput(filterInput(), "eng");
      click(headerButton());
      expect(disclosureOpen()).toBe(false);
      click(headerButton());
      expect(filterInput().props.value).toBe("eng");
      expect(rows()).toHaveLength(1);
    });
  });

  describe("name legibility", () => {
    it("renders the full role name with title recovery on name and meta", async () => {
      mountDock();
      await settle();
      expand();

      const longName = "A Very Long Role Name That Must Never Be Clipped";
      const name = byClass("rolebox-dock-name").find((node) => textOf(node) === longName);
      expect(name).toBeDefined();
      expect(name!.props.title).toBe(longName);

      const meta = byClass("rolebox-dock-meta").find((node) => textOf(node).includes("Long description"));
      expect(meta).toBeDefined();
      expect(meta!.props.title).toBe("Long description · gpt-4 · chat");
    });

    it("protects the name seat from shrinking and lets meta absorb leftover space (CSS contract)", () => {
      const cssText = css.dockCss;
      const nameBlock = cssText.match(/\.rolebox-dock-name\s*\{([^}]*)\}/s)![1]!;
      expect(nameBlock).toContain("flex: none");
      expect(nameBlock).toContain("max-width: 100%");
      expect(nameBlock).toContain("text-overflow: ellipsis");

      const metaBlock = cssText.match(/\.rolebox-dock-meta\s*\{([^}]*)\}/s)![1]!;
      expect(metaBlock).toContain("flex: 1 1 auto");
      expect(metaBlock).toContain("min-width: 0");
      expect(metaBlock).toContain("text-overflow: ellipsis");
    });
  });

  describe("load failure recovery", () => {
    it("offers a Reload action that recovers the list", async () => {
      fx.cfg.rolesOk = false;
      mountDock();
      await settle();
      expand();

      expect(textOf(byClass("rolebox-dock-empty")[0]!)).toContain("Couldn't load roles");
      const reload = byClass("rolebox-dock-empty-action")[0]!;
      expect(reload).toBeDefined();
      expect(textOf(reload)).toBe("Reload");

      fx.cfg.rolesOk = true;
      click(reload);
      await settle();

      expect(fx.calls.filter((call) => call.url === dock.ROLES_ENDPOINT).length).toBeGreaterThanOrEqual(2);
      expect(roleRows()).toHaveLength(ROLES.length);
    });

    it("keeps an anchor on screen while the retry is in flight", async () => {
      fx.cfg.rolesOk = false;
      mountDock();
      await settle();
      expand();
      expect(textOf(byClass("rolebox-dock-empty")[0]!)).toContain("Couldn't load roles");

      fx.cfg.rolesOk = true;
      click(byClass("rolebox-dock-empty-action")[0]!);

      // The region the user clicked from must not blank out mid-retry, and the
      // placeholder is deliberately NOT a live region (the header seat already
      // announces the load, so a second one would double-announce).
      const placeholder = byClass("rolebox-dock-empty")[0]!;
      expect(textOf(placeholder)).not.toContain("Loading roles…");
      expect(byClass(css.dockClass.skeleton)).toHaveLength(1);
      expect(byClass(css.dockClass.skeletonRow)).toHaveLength(3);
      expect(placeholder.props["aria-hidden"]).toBe("true");
      expect(placeholder.props.role).toBeUndefined();

      await settle();
      expect(roleRows()).toHaveLength(ROLES.length);
    });
  });
});
