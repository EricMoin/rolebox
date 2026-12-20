/**
 * Pi role switcher — top-level role mode filtering.
 *
 * `/role <id>`, the `/role` selector, `Ctrl+Shift+R` cycling and defaultRole
 * resolution all share one switchable predicate: top-level roles with mode
 * `primary` or `all` (undefined mode defaults to `primary`). `subagent`-mode
 * roles stay excluded.
 */
import { describe, expect, it, vi } from "vitest";
import { wireRoleSwitcher } from "../../../../../src/platform/adapters/pi/roles/role-switcher.ts";
import { createActiveAgentRef } from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import type { PiAgentRegistrar } from "../../../../../src/platform/adapters/pi/roles/agent-registrar.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";

function role(id: string, name: string, mode?: string): AgentDefinition {
  return {
    id,
    name,
    description: `${name} role`,
    systemPrompt: `You are ${name}.`,
    ...(mode === undefined ? {} : { mode }),
  };
}

const ROLES: AgentDefinition[] = [
  role("alpha-all", "Alpha All", "all"),
  role("beta-primary", "Beta Primary", "primary"),
  role("gamma-unset", "Gamma Unset"),
  role("delta-subagent", "Delta Subagent", "subagent"),
];

function makeHarness(options: { defaultRoleId?: string } = {}) {
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> }>();
  const appended: Array<{ customType: string; data: unknown }> = [];
  const pi: any = {
    on: vi.fn((name: string, handler: (event?: unknown, ctx?: unknown) => unknown) => {
      handlers.set(name, handler);
      return vi.fn();
    }),
    registerCommand: vi.fn(
      (name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
        commands.set(name, definition);
      },
    ),
    registerShortcut: vi.fn(
      (shortcut: string, definition: { handler: (ctx: unknown) => Promise<void> }) => {
        shortcuts.set(shortcut, definition);
      },
    ),
    appendEntry: vi.fn((customType: string, data: unknown) => {
      appended.push({ customType, data });
    }),
    setModel: vi.fn(async () => true),
  };
  const registrar = {
    getRegisteredAgents: () => ROLES,
  } as unknown as PiAgentRegistrar;
  const activeAgent = createActiveAgentRef();
  wireRoleSwitcher({
    pi,
    registrar,
    activeAgent,
    ...(options.defaultRoleId === undefined ? {} : { defaultRoleId: options.defaultRoleId }),
  });
  return { handlers, commands, shortcuts, appended, activeAgent };
}

function commandCtx(options: { sessionId?: string; selectResult?: string } = {}) {
  const notify = vi.fn();
  const setStatus = vi.fn();
  const select = vi.fn(async () => options.selectResult);
  const ctx: Record<string, unknown> = {
    hasUI: true,
    ui: { notify, setStatus, select },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "sess-a",
      getEntries: () => [],
    },
    reload: vi.fn(async () => {}),
  };
  return { ctx, notify, setStatus, select };
}

describe("Pi role switcher — top-level mode filtering", () => {
  it("switches all and primary roles by /role id and resolves an all-mode defaultRole", async () => {
    const harness = makeHarness();
    const command = harness.commands.get("role");
    expect(command).toBeDefined();

    for (const [id, name] of [
      ["alpha-all", "Alpha All"],
      ["beta-primary", "Beta Primary"],
    ] as const) {
      const sessionId = `sess-${id}`;
      const { ctx, notify, setStatus } = commandCtx({ sessionId });
      await command!.handler(id, ctx);
      expect(harness.activeAgent.get(sessionId)).toBe(id);
      expect(notify).toHaveBeenCalledWith(`Switched to ${name} (${id})`, "info");
      expect(setStatus).toHaveBeenCalledWith("rolebox-role", `role: ${name}`);
    }

    const defaultHarness = makeHarness({ defaultRoleId: "alpha-all" });
    const defaultCtx = commandCtx({ sessionId: "sess-default" });
    await defaultHarness.handlers.get("session_start")!(
      { type: "session_start", reason: "new" },
      defaultCtx.ctx,
    );
    expect(defaultHarness.activeAgent.get("sess-default")).toBe("alpha-all");
    expect(defaultHarness.appended).toEqual([
      { customType: "rolebox-active-role", data: { id: "alpha-all" } },
    ]);
    expect(defaultCtx.notify).not.toHaveBeenCalledWith(
      expect.stringContaining("Switched to"),
      "info",
    );

    const subagentDefault = makeHarness({ defaultRoleId: "delta-subagent" });
    const subagentDefaultCtx = commandCtx({ sessionId: "sess-sub-default" });
    await subagentDefault.handlers.get("session_start")!(
      { type: "session_start", reason: "new" },
      subagentDefaultCtx.ctx,
    );
    expect(subagentDefault.activeAgent.get("sess-sub-default")).toBeNull();
    expect(subagentDefault.appended).toEqual([]);
  });

  it("lists only switchable roles in the /role selector and rejects subagent roles", async () => {
    const harness = makeHarness();
    const command = harness.commands.get("role");
    expect(command).toBeDefined();

    const { ctx, select } = commandCtx({
      sessionId: "sess-select",
      selectResult: "Alpha All (alpha-all) — Alpha All role",
    });
    await command!.handler("", ctx);
    expect(select).toHaveBeenCalledWith("Switch to role:", [
      "Alpha All (alpha-all) — Alpha All role",
      "Beta Primary (beta-primary) — Beta Primary role",
      "Gamma Unset (gamma-unset) — Gamma Unset role",
      "· clear active role ·",
    ]);
    expect(harness.activeAgent.get("sess-select")).toBe("alpha-all");

    const subagentCtx = commandCtx({ sessionId: "sess-subagent" });
    await command!.handler("delta-subagent", subagentCtx.ctx);
    expect(subagentCtx.notify).toHaveBeenCalledWith(
      "Unknown role: delta-subagent",
      "warning",
    );
    expect(harness.activeAgent.get("sess-subagent")).toBeNull();
    expect(harness.appended).not.toContainEqual({
      customType: "rolebox-active-role",
      data: { id: "delta-subagent" },
    });
  });

  it("includes all, primary and undefined-mode roles in Ctrl+Shift+R cycling", async () => {
    const harness = makeHarness();
    const shortcut = harness.shortcuts.get("ctrl+shift+r");
    expect(shortcut).toBeDefined();

    const { ctx } = commandCtx({ sessionId: "sess-cycle" });
    const visited: Array<string | null> = [];
    for (let i = 0; i < 4; i++) {
      await shortcut!.handler(ctx);
      visited.push(harness.activeAgent.get("sess-cycle"));
    }
    expect(visited).toEqual(["alpha-all", "beta-primary", "gamma-unset", "alpha-all"]);
  });
});
