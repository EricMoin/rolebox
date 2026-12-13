/**
 * RoleSwitchDock — blank-session workspace switching and role carryover.
 *
 * Split from the former monolithic dock.test.ts; shared harness/state lives
 * in ./dock-fixture.ts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { beforeEach as resetBeforeEach } from "vitest";
import {
  click,
  mount,
  rerender,
  textOf,
} from "../../../../../helpers/dsh-web-ui-harness.ts";
import {
  fx,
  dock,
  settle,
  headerButton,
  expand,
  rows,
  roleRows,
  resetRoleSwitchDockFixture,
} from "./dock-fixture.ts";

beforeEach(resetRoleSwitchDockFixture);
resetBeforeEach(() => vi.resetModules());

describe("RoleSwitchDock", () => {
  describe("workspace switching on blank sessions", () => {
    interface WorkspaceHarness {
      session: { blank?: boolean; openState?: string; subagent?: unknown };
      sessionsById: Record<string, { blank?: boolean; cwd?: string }>;
      workspaces: Array<{ workspaceId: string; sessionIds: string[] }>;
    }

    function dockProps(sessionId: string, state: WorkspaceHarness) {
      return {
        sessionId,
        useSession: <T,>(selector: (s: WorkspaceHarness["session"] | undefined) => T) =>
          selector(state.session),
        useSessions: <T,>(selector: (s: { byId: WorkspaceHarness["sessionsById"] } | undefined) => T) =>
          selector({ byId: state.sessionsById }),
        useWorkspaces: <T,>(selector: (s: { items: WorkspaceHarness["workspaces"] } | undefined) => T) =>
          selector({ items: state.workspaces }),
      };
    }

    it("preserves the selected role when switching workspaces on a blank session and clears the vacated blank session", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-ws2": null };
      const state: WorkspaceHarness = {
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

      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expect(textOf(headerButton())).toContain("Base agent");

      expand();
      click(roleRows()[1]!); // Software Architect
      await settle();
      expect(textOf(headerButton())).toContain("Software Architect");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("architect");

      // Switch workspace: DSH moves the blank composer to ws-2's blank session.
      rerender(dockProps("sess-ws2", state));
      await settle();
      expect(textOf(headerButton())).toContain("Software Architect");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBe("architect");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBeNull();
    });

    it("survives unmount/remount across workspace switches and chained hops", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-ws2": null, "sess-ws3": null };
      const state: WorkspaceHarness = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
          "sess-ws2": { blank: true, cwd: "/path/to/ws-2" },
          "sess-ws3": { blank: true, cwd: "/path/to/ws-3" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1"] },
          { workspaceId: "ws-2", sessionIds: ["sess-ws2"] },
          { workspaceId: "ws-3", sessionIds: ["sess-ws3"] },
        ],
      };

      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expand();
      click(roleRows()[0]!); // Engineer
      await settle();
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("engineer");

      // Simulate InputBar unmounting conversation.input.right while sessionId briefly becomes undefined,
      // then remounting on ws-2's blank session.
      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws2", state));
      await settle();
      expect(textOf(headerButton())).toContain("Engineer");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBe("engineer");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBeNull();

      // Chain to ws-3 and back to ws-1.
      rerender(dockProps("sess-ws3", state));
      await settle();
      expect(textOf(headerButton())).toContain("Engineer");
      expect(fx.cfg.activeBySession["sess-ws3"]).toBe("engineer");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBeNull();

      rerender(dockProps("sess-ws1", state));
      await settle();
      expect(textOf(headerButton())).toContain("Engineer");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("engineer");
      expect(fx.cfg.activeBySession["sess-ws3"]).toBeNull();
    });

    it("completes carryover when workspace metadata hydrates after the initial session load", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-ws2": null };
      const state: WorkspaceHarness = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1"] },
          { workspaceId: "ws-2", sessionIds: [] },
        ],
      };

      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expand();
      click(roleRows()[1]!); // Software Architect
      await settle();

      // Switch to sess-ws2 while its workspace list and openState are still loading.
      state.session = { blank: true, openState: "loading", subagent: null };
      rerender(dockProps("sess-ws2", state));
      await settle();
      expect(fx.cfg.activeBySession["sess-ws2"]).toBeNull();

      // Store hydrates sess-ws2 as blank in ws-2.
      state.session = { blank: true, openState: "open", subagent: null };
      state.sessionsById["sess-ws2"] = { blank: true, cwd: "/path/to/ws-2" };
      state.workspaces[1]!.sessionIds.push("sess-ws2");
      rerender(dockProps("sess-ws2", state));
      await settle();
      expect(textOf(headerButton())).toContain("Software Architect");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBe("architect");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBeNull();
    });

    it("preserves an explicit clear-to-base when the target workspace has a host default role", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": "engineer", "sess-ws2": "engineer" };
      const state: WorkspaceHarness = {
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

      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expect(textOf(headerButton())).toContain("Engineer");

      expand();
      click(rows().find((row) => textOf(row).includes("Return to base agent"))!);
      await settle();
      expect(textOf(headerButton())).toContain("Base agent");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBeNull();

      rerender(dockProps("sess-ws2", state));
      await settle();
      expect(textOf(headerButton())).toContain("Base agent");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBeNull();
    });

    it("does not carry a staged role into a same-workspace new blank session", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-ws1-new": null };
      const state: WorkspaceHarness = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
          "sess-ws1-new": { blank: true, cwd: "/path/to/ws-1" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1", "sess-ws1-new"] },
        ],
      };

      // Stage a role on the blank session, then open a new blank session in the same workspace.
      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expand();
      click(roleRows()[1]!); // Software Architect
      await settle();
      expect(textOf(headerButton())).toContain("Software Architect");
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("architect");
      rerender(dockProps("sess-ws1-new", state));
      await settle();
      expect(textOf(headerButton())).toContain("Base agent");
      expect(fx.cfg.activeBySession["sess-ws1-new"]).toBeNull();
    });

    it("keeps an existing non-blank conversation's own role even while loading", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": "architect", "sess-existing": "qa" };
      const state: WorkspaceHarness = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
          "sess-existing": { blank: false, cwd: "/path/to/ws-2" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1"] },
          { workspaceId: "ws-2", sessionIds: ["sess-existing"] },
        ],
      };

      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expect(textOf(headerButton())).toContain("Software Architect");
      state.session = { blank: true, openState: "loading", subagent: null };
      rerender(dockProps("sess-existing", state));
      await settle();
      expect(textOf(headerButton())).toContain("QA Lead");
      expect(fx.cfg.activeBySession["sess-existing"]).toBe("qa");
    });

    it("starts fresh on ws-2's blank session after leaving into a non-blank chat", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = {
        "sess-ws1": null,
        "sess-ws1-new": null,
        "sess-existing": "qa",
        "sess-ws2": null,
      };
      const state: WorkspaceHarness = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
          "sess-ws1-new": { blank: true, cwd: "/path/to/ws-1" },
          "sess-existing": { blank: false, cwd: "/path/to/ws-2" },
          "sess-ws2": { blank: true, cwd: "/path/to/ws-2" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1", "sess-ws1-new"] },
          { workspaceId: "ws-2", sessionIds: ["sess-existing", "sess-ws2"] },
        ],
      };

      // Stage a role on a blank session in ws-1.
      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expand();
      click(roleRows()[1]!); // Software Architect
      await settle();
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("architect");

      // Leave into an existing non-blank session in ws-2 while loading.
      state.session = { blank: true, openState: "loading", subagent: null };
      rerender(dockProps("sess-existing", state));
      await settle();
      expect(textOf(headerButton())).toContain("QA Lead");
      expect(fx.cfg.activeBySession["sess-existing"]).toBe("qa");

      // After leaving into a non-blank chat, opening ws-2's blank session starts fresh.
      state.session = { blank: true, openState: "open", subagent: null };
      rerender(dockProps("sess-ws2", state));
      await settle();
      expect(textOf(headerButton())).toContain("Base agent");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBeNull();
    });

    it("clears staged blank state after a first message so later workspace switches start fresh", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-ws2": null };
      const state: WorkspaceHarness = {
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

      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expand();
      click(roleRows()[1]!); // Software Architect
      await settle();
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("architect");

      // Sending a first message on sess-ws1 clears staged blank state so later workspace switch starts fresh.
      state.session = { blank: false, openState: "open", subagent: null };
      state.sessionsById["sess-ws1"] = { blank: false, cwd: "/path/to/ws-1" };
      rerender(dockProps("sess-ws1", state));
      await settle();
      state.session = { blank: true, openState: "open", subagent: null };
      rerender(dockProps("sess-ws2", state));
      await settle();
      expect(textOf(headerButton())).toContain("Base agent");
      expect(fx.cfg.activeBySession["sess-ws2"]).toBeNull();
    });

    it("never carries a staged role into a subagent session", async () => {
      dock.resetStagedBlankRoleForTests();
      fx.cfg.activeBySession = { "sess-ws1": null, "sess-sub": null };
      const state: WorkspaceHarness = {
        session: { blank: true, openState: "open", subagent: null },
        sessionsById: {
          "sess-ws1": { blank: true, cwd: "/path/to/ws-1" },
          "sess-sub": { blank: true, cwd: "/path/to/ws-2" },
        },
        workspaces: [
          { workspaceId: "ws-1", sessionIds: ["sess-ws1"] },
          { workspaceId: "ws-2", sessionIds: ["sess-sub"] },
        ],
      };

      // Stage a role on sess-ws1 first so a subagent would receive carryover if broken.
      mount(dock.RoleSwitchDock as unknown as (props: unknown) => unknown, dockProps("sess-ws1", state));
      await settle();
      expand();
      click(roleRows()[1]!); // Software Architect
      await settle();
      expect(fx.cfg.activeBySession["sess-ws1"]).toBe("architect");

      // Subagent sessions never receive carryover.
      state.sessionsById["sess-ws1"] = { blank: true, cwd: "/path/to/ws-1" };
      state.session = { blank: true, openState: "open", subagent: { id: "sub-1" } };
      rerender(dockProps("sess-sub", state));
      await settle();
      expect(fx.cfg.activeBySession["sess-sub"]).toBeNull();
    });
  });
});
