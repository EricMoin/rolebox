import { describe, expect, it, vi } from "vitest";
import { wireRoleSwitcher } from "../../../../../src/platform/adapters/pi/roles/role-switcher.ts";
import { createActiveAgentRef } from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import type { PiAgentRegistrar } from "../../../../../src/platform/adapters/pi/roles/agent-registrar.ts";

const ROLES = [
  {
    id: "role-a",
    name: "Role A",
    description: "A role",
    systemPrompt: "You are A.",
  },
  {
    id: "role-b",
    name: "Role B",
    description: "B role",
    systemPrompt: "You are B.",
  },
];

function makeHarness(options: { defaultRoleId?: string } = {}) {
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> }>();
  const appended: unknown[] = [];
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
  return { pi, handlers, commands, shortcuts, appended, activeAgent };
}

function commandCtx(options: {
  sessionId?: string;
  entries?: unknown[];
  reload?: (this: unknown) => Promise<void> | void;
  selectResult?: string;
} = {}) {
  const notify = vi.fn();
  const select = vi.fn(async () => options.selectResult);
  const ctx: Record<string, unknown> = {
    cwd: "/workspace",
    hasUI: true,
    ui: { notify, setStatus: vi.fn(), select },
    sessionManager: {
      getSessionId: () => options.sessionId ?? "sess-a",
      getEntries: () => options.entries ?? [],
    },
    ...(options.reload === undefined ? {} : { reload: options.reload }),
  };
  return { ctx, notify, select };
}

describe("Pi role switcher — automatic role-scoped resource refresh", () => {
  it("invokes command-context reload() last on /role arg, /role none, selector and shortcut", async () => {
    const harness = makeHarness();
    const callOrder: string[] = [];
    const pid = harness.pi.appendEntry as ReturnType<typeof vi.fn>;
    pid.mockImplementation(() => {
      callOrder.push("append");
    });
    let reloadThis: unknown;
    const reload = vi.fn(function (this: unknown) {
      callOrder.push("reload");
      reloadThis = this;
      return Promise.resolve();
    });
    const { ctx, notify } = commandCtx({ reload });
    await harness.commands.get("role")!.handler("role-a", ctx);
    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reloadThis).toBe(ctx);
    expect(callOrder.at(-1)).toBe("reload");
    expect(notify).toHaveBeenCalledWith("Switched to Role A (role-a)", "info");

    await harness.commands.get("role")!.handler("none", ctx);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(harness.activeAgent.get("sess-a")).toBeNull();

    const selectorReload = vi.fn(async () => {});
    const selector = commandCtx({
      reload: selectorReload,
      selectResult: "Role B (role-b) — B role",
    });
    await harness.commands.get("role")!.handler("", selector.ctx);
    expect(harness.activeAgent.get("sess-a")).toBe("role-b");
    expect(selectorReload).toHaveBeenCalledTimes(1);

    const shortcutReload = vi.fn(async () => {});
    const shortcutCtx = commandCtx({ reload: shortcutReload }).ctx;
    await harness.shortcuts.get("ctrl+shift+r")!.handler(shortcutCtx);
    expect(shortcutReload).toHaveBeenCalledTimes(1);
  });

  it("keeps working and reminds the user to reload when reload() is unavailable", async () => {
    const harness = makeHarness();
    const { ctx, notify } = commandCtx();
    await expect(harness.commands.get("role")!.handler("role-a", ctx)).resolves.toBeUndefined();
    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    const reminder = notify.mock.calls.find(([message]) =>
      String(message).includes("/rolebox-reload"),
    );
    expect(reminder).toBeDefined();
    expect(String(reminder?.[0])).toContain("/reload");

    const shortcutNotify = vi.fn();
    const shortcutCtx = {
      hasUI: true,
      ui: { notify: shortcutNotify, setStatus: vi.fn() },
      sessionManager: { getSessionId: () => "sess-a", getEntries: () => [] },
    };
    await expect(
      harness.shortcuts.get("ctrl+shift+r")!.handler(shortcutCtx),
    ).resolves.toBeUndefined();
    expect(shortcutNotify).toHaveBeenCalledWith(
      expect.stringContaining("/rolebox-reload"),
      "info",
    );
  });

  it("contains a rejected reload without throwing or losing the role switch", async () => {
    const harness = makeHarness();
    const reload = vi.fn(async () => {
      throw new Error("Wait for the current response to finish before reloading.");
    });
    const { ctx, notify } = commandCtx({ reload });
    await expect(harness.commands.get("role")!.handler("role-a", ctx)).resolves.toBeUndefined();
    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("/rolebox-reload"),
      "warning",
    );
  });

  it("does not auto-reload on session_start restore or defaultRole activation", async () => {
    const harness = makeHarness({ defaultRoleId: "role-a" });
    const reload = vi.fn(async () => {});
    const { ctx } = commandCtx({
      sessionId: "new-session",
      reload,
    });
    await harness.handlers.get("session_start")!(
      { type: "session_start", reason: "new" },
      ctx,
    );
    expect(harness.activeAgent.get("new-session")).toBe("role-a");

    const restoreCtx = commandCtx({
      sessionId: "resume-session",
      entries: [
        { type: "custom", customType: "rolebox-active-role", data: { id: "role-b" } },
      ],
      reload,
    }).ctx;
    await harness.handlers.get("session_start")!(
      { type: "session_start", reason: "resume" },
      restoreCtx,
    );
    expect(harness.activeAgent.get("resume-session")).toBe("role-b");
    expect(reload).not.toHaveBeenCalled();
  });
});
