/**
 * RoleSwitchDock — mutations, accessibility, dismissal, focus and live regions.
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
  rerender,
  textOf,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  fx,
  dock,
  css,
  ROLES,
  fakeResponse,
  mountDock,
  settle,
  headerButton,
  root,
  within,
  expand,
  filterInput,
  rows,
  statusSeat,
  valueSeat,
  chipSeat,
  disclosureOpen,
  resetRoleSwitchDockFixture,
} from "./dock-fixture.ts";

beforeEach(resetRoleSwitchDockFixture);
resetBeforeEach(() => vi.resetModules());

describe("RoleSwitchDock", () => {
  describe("mutations", () => {
    it("collapses after a successful switch and moves aria-current", async () => {
      mountDock();
      await settle();
      expand();

      click(rows().find((row) => textOf(row).includes("Engineer"))!);
      await settle();

      expect(disclosureOpen()).toBe(false);
      // The collapse IS the confirmation: no text banner. The value seat and
      // the chip carry the new state.
      expect(textOf(valueSeat())).toBe("Engineer");
      expect(textOf(chipSeat()!)).toBe("Active");
      // No visible banner — but the change is still announced (SC 4.1.3).
      expect(textOf(statusSeat())).toContain("is now the active role");
      expect(String(statusSeat().props.className)).toContain(
        "rolebox-dock-status-sr",
      );
      const posted = fx.calls.find((call) => call.method === "POST");
      expect(posted!.url).toBe("/rolebox/roles/switch");
      expect(posted!.body).toBe(JSON.stringify({ role: "engineer", session: "sess-1" }));
      expect(fx.calls.some((call) => call.url === "/rolebox/roles")).toBe(true);
      expect(fx.calls.some((call) => call.url === "/rolebox/roles/active?session=sess-1")).toBe(true);

      expand();
      const current = rows().find((row) => row.props["aria-current"] === "true");
      expect(current).toBeDefined();
      expect(textOf(current!)).toContain("Engineer");
    });

    it("keeps the list open on a failed switch and retries from the Retry row", async () => {
      fx.cfg.switchOk = false;
      mountDock();
      await settle();
      expand();

      click(rows().find((row) => textOf(row).includes("Engineer"))!);
      await settle();

      expect(byClass("rolebox-dock-list")).toHaveLength(1);
      expect(textOf(statusSeat())).toContain("Switch failed");
      const retry = rows().find((row) => textOf(row).includes("Retry"))!;
      // The retry names the DISPLAY NAME, never the id the picker never shows.
      expect(textOf(retry)).toContain("Switch to Engineer");
      expect(fx.calls.filter((call) => call.method === "POST")).toHaveLength(1);

      fx.cfg.switchOk = true;
      click(retry);
      await settle();

      expect(disclosureOpen()).toBe(false);
      expect(textOf(valueSeat())).toBe("Engineer");
      expect(textOf(chipSeat()!)).toBe("Active");
      expect(fx.calls.filter((call) => call.method === "POST")).toHaveLength(2);
    });

    it("returns to the base agent via the clear row and collapses", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();
      expand();

      click(rows().find((row) => textOf(row).includes("Return to base agent"))!);
      await settle();

      expect(disclosureOpen()).toBe(false);
      expect(textOf(valueSeat())).toBe("Base agent");
      expect(chipSeat()).toBeUndefined();
      const cleared = fx.calls.filter((call) => call.method === "DELETE");
      expect(cleared).toHaveLength(1);
      expect(cleared[0]!.url).toBe("/rolebox/roles/active?session=sess-1");

      expand();
      expect(rows().some((row) => row.props["aria-current"] === "true")).toBe(false);
    });

    it("keeps busy rows focusable with aria-disabled while keeping the filter usable", async () => {
      fx.cfg.gateSwitch = true;
      mountDock();
      await settle();
      expand();

      click(rows().find((row) => textOf(row).includes("Engineer"))!);
      // The progress message names the DISPLAY NAME, never the id.
      expect(textOf(statusSeat())).toContain("Switching to Engineer…");
      // Native disabled would drop focus to <body>; keep the control focusable
      // and gate activation in the handler instead.
      expect(rows().every((row) => row.props["aria-disabled"] === true)).toBe(true);
      expect(rows().every((row) => row.props.disabled === undefined)).toBe(true);
      expect(headerButton().props.disabled).toBeUndefined();

      // A second activation while busy is ignored without another POST.
      click(rows()[0]!);
      expect(fx.calls.filter((call) => call.method === "POST")).toHaveLength(1);

      // Filtering is not a mutation — it stays usable while busy.
      changeInput(filterInput(), "arch");
      expect(rows()).toHaveLength(1);

      fx.releaseSwitch!(fakeResponse(200, { ok: true, session: "sess-1", role: "engineer" }));
      await settle();
      expect(disclosureOpen()).toBe(false);
    });
  });

  describe("disclosure accessibility", () => {
    it("pairs aria-expanded with aria-controls on the always-mounted region", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();

      expect(headerButton().props["aria-controls"]).toBe(dock.DOCK_DISCLOSURE_ID);
      expect(byClass("rolebox-dock-disclosure")[0]!.props.id).toBe(dock.DOCK_DISCLOSURE_ID);
      expect(byClass("rolebox-dock-disclosure")).toHaveLength(1);

      const label = String(headerButton().props["aria-label"]);
      expect(label).toContain("Engineer");
      expect(label).toContain("is active");
      expect(label).toContain("Expand role list");

      expand();
      expect(String(headerButton().props["aria-label"])).toContain("Collapse role list");
    });

    it("keeps transient status text out of the toggle's own content", async () => {
      fx.cfg.switchOk = false;
      mountDock();
      await settle();
      expand();
      click(rows().find((row) => textOf(row).includes("Engineer"))!);
      await settle();

      // The live region is a SIBLING of the toggle inside the header row, so a
      // status message can never rewrite the control's accessible name.
      expect(textOf(statusSeat())).toContain("Switch failed");
      expect(textOf(headerButton())).not.toContain("Switch failed");
    });
  });

  describe("composer chip posture", () => {
    it("names the role in the trigger and shows the state chip only while active", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();

      // The trigger IS the chip: display name + state marker + chevron.
      expect(textOf(headerButton())).toContain("Engineer");
      expect(textOf(headerButton())).toContain("Active");
      expect(byClass("rolebox-dock-chevron")).toHaveLength(1);
      // No strip above the composer: the contribution renders inside the
      // composer tool row, not a full-width dock.
      expect(root().props["data-rolebox-dock"]).toBe(true);

      fx.cfg.active = null;
      rerender({ sessionId: "sess-2" });
      await settle();

      expect(textOf(headerButton())).toContain("Base agent");
      expect(textOf(headerButton())).not.toContain("Active");
      expect(chipSeat()).toBeUndefined();
    });

    it("styles the trigger as a 28px chip whose name ellipsizes", () => {
      const cssText = css.dockCss;
      const headerBlock = /\.rolebox-dock-header\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(headerBlock).toContain("height: 28px");
      expect(headerBlock).toContain("border-radius: var(--dsw-radius-sm)");
      expect(headerBlock).toContain("font-size: 13px");
      expect(headerBlock).toContain("max-width: min(240px, 45cqw)");
      expect(headerBlock).toContain("font-weight: 500");
      expect(headerBlock).toContain("cursor: pointer");

      // The visible name ellipsizes, but the full value survives in `title`
      // and in the trigger's aria-label (asserted above).
      const valueBlock = /\.rolebox-dock-value\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(valueBlock).toContain("min-width: 0");
      expect(valueBlock).toContain("overflow: hidden");
      expect(valueBlock).toContain("text-overflow: ellipsis");
      expect(valueBlock).toContain("white-space: nowrap");

      // The 40px list row height is untouched; the chip has its own rule.
      expect(cssText).toContain("--rolebox-row-height: 40px");
    });

    it("anchors the popover above the chip with no clip on its ancestors", () => {
      const cssText = css.dockCss;
      const disclosure = /\.rolebox-dock-disclosure\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(disclosure).toContain("position: absolute");
      expect(disclosure).toContain("bottom: calc(100% + 8px)");
      expect(disclosure).toContain("right: 0");
      expect(disclosure).toContain("width: min(340px, calc(100vw - 32px))");
      expect(disclosure).toContain("max-height: min(420px, calc(100vh - 160px))");
      expect(disclosure).toContain("overflow-y: auto");
      expect(disclosure).toContain("background: var(--dsw-specific-menu");
      expect(disclosure).toContain("box-shadow: var(--dsw-elevation-prominent)");
      expect(disclosure).toContain("border-radius: var(--rolebox-radius-card");
      expect(disclosure).toContain("z-index: 20");

      // The closed popover is not focusable and not in the a11y tree.
      const closed =
        /\.rolebox-dock-disclosure\[data-open="false"\]\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(closed).toContain("visibility: hidden");
      expect(closed).toContain("grid-template-rows: 0fr");

      // The panel and the header row must not clip the absolutely positioned
      // popover (the old strip had both `overflow: hidden`).
      const panel = /\.rolebox-dock-panel\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(panel).not.toContain("overflow");
      expect(panel).not.toContain("background");
      expect(cssText).not.toContain(".rolebox-dock-panel::after");
      const headerRow = /\.rolebox-dock-header-row\s*\{([^}]*)\}/s.exec(cssText)?.[1] ?? "";
      expect(headerRow).not.toContain("overflow");
      expect(headerRow).not.toContain("40px");
    });

    it("marks the root while open so the host raises the sticky composer seat", async () => {
      mountDock();
      await settle();
      expect(root().props["data-trigger-menu"]).toBeUndefined();
      expand();
      expect(root().props["data-trigger-menu"]).toBe("true");
      click(headerButton());
      expect(root().props["data-trigger-menu"]).toBeUndefined();
    });
  });

  describe("popover dismissal", () => {
    it("closes on Escape and returns focus to the trigger", async () => {
      mountDock();
      await settle();
      expand();
      expect(disclosureOpen()).toBe(true);
      fx.focusCalls.length = 0;

      keyDown(root(), "Escape");

      expect(disclosureOpen()).toBe(false);
      expect(headerButton().props["aria-expanded"]).toBe(false);
      // The popover is gone, so focus must land back on the chip.
      expect(fx.focusCalls.length).toBe(1);
    });

    it("lets the filter's Escape clear the query first and keeps the popover open", async () => {
      mountDock();
      await settle();
      expand();
      changeInput(filterInput(), "eng");
      expect(rows()).toHaveLength(1);

      keyDown(filterInput(), "Escape");

      expect(filterInput().props.value).toBe("");
      expect(rows()).toHaveLength(ROLES.length);
      expect(disclosureOpen()).toBe(true);
    });

    it("does nothing on Escape while already closed", async () => {
      mountDock();
      await settle();
      fx.focusCalls.length = 0;

      keyDown(root(), "Escape");
      keyDown(root(), "Enter");

      expect(disclosureOpen()).toBe(false);
      expect(fx.focusCalls).toHaveLength(0);
    });
  });

  describe("live region", () => {
    it("keeps the single role=status seat outside the trigger", async () => {
      mountDock();
      await settle();
      expand();

      const seat = statusSeat();
      expect(within(headerButton(), seat)).toBe(false);
      expect(headerButton().props.role).toBeUndefined();

      // EVERY live region in the dock lives outside the trigger, so a status
      // change can never rewrite the control's accessible name.
      const statusNodes = allNodes().filter((node) => node.props.role === "status");
      expect(statusNodes.length).toBeGreaterThanOrEqual(1);
      for (const node of statusNodes) {
        expect(within(headerButton(), node)).toBe(false);
      }
    });

    it("repeats a failure inside the popover without announcing it twice", async () => {
      fx.cfg.switchOk = false;
      mountDock();
      await settle();
      expand();
      click(rows().find((row) => textOf(row).includes("Engineer"))!);
      await settle();

      // The live region is the announcement channel…
      expect(textOf(statusSeat())).toContain("Switch failed");
      // …and the popover carries a VISIBLE copy that is hidden from the a11y
      // tree, so the message is never announced twice.
      const visible = byClass("rolebox-dock-status-error");
      expect(visible).toHaveLength(1);
      expect(textOf(visible[0]!)).toContain("Switch failed");
      expect(visible[0]!.props["aria-hidden"]).toBe("true");
      expect(within(visible[0]!, statusSeat())).toBe(false);
    });
  });

  describe("focus restoration", () => {
    it("returns focus to the toggle after a successful switch", async () => {
      mountDock();
      await settle();
      expand();
      expect(fx.focusCalls).toHaveLength(0);

      click(rows().find((row) => textOf(row).includes("Engineer"))!);
      await settle();

      // The activated row is hidden by the collapse, so focus must be handed
      // back to the toggle or it falls to <body> and the next keystroke is lost.
      expect(fx.focusCalls.length).toBeGreaterThan(0);
    });

    it("returns focus to the toggle after clearing back to the base agent", async () => {
      fx.cfg.active = "engineer";
      mountDock();
      await settle();
      expand();
      fx.focusCalls.length = 0;

      click(rows().find((row) => textOf(row).includes("Return to base agent"))!);
      await settle();

      expect(fx.focusCalls.length).toBeGreaterThan(0);
      expect(textOf(statusSeat())).toContain("Returned to the base agent");
    });
  });

  describe("live count", () => {
    it("reports the library size and the narrowed size while filtering", async () => {
      mountDock();
      await settle();
      expand();

      expect(textOf(byClass("rolebox-dock-count")[0]!)).toBe(String(ROLES.length));
      // The count is real feedback, so it is a live region rather than a
      // decoration a screen reader never learns about.
      expect(byClass("rolebox-dock-count")[0]!.props.role).toBe("status");
      changeInput(filterInput(), "engineer");
      expect(textOf(byClass("rolebox-dock-count")[0]!)).toBe("1 of " + ROLES.length);
    });
  });
});
