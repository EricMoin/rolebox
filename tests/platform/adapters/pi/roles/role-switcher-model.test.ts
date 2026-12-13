import { describe, expect, it, vi } from "vitest";
import { wireRoleSwitcher } from "../../../../../src/platform/adapters/pi/roles/role-switcher.ts";
import {
  createActiveAgentRef,
  type ActiveAgentRef,
} from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import type { PiAgentRegistrar } from "../../../../../src/platform/adapters/pi/roles/agent-registrar.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";

type HostModel = { provider: string; id: string };

interface AppendEntryCall {
  customType: string;
  data: unknown;
}

interface Harness {
  pi: Record<string, unknown>;
  ctx: Record<string, unknown>;
  activeAgent: ActiveAgentRef;
  handlers: Map<string, (event?: unknown, ctx?: unknown) => Promise<unknown> | unknown>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  shortcuts: Map<string, { handler: (ctx: unknown) => Promise<void> }>;
  appended: AppendEntryCall[];
  setModelCalls: unknown[];
  currentModel: () => unknown;
  setModelImpl: (impl: (model: unknown) => Promise<boolean> | boolean) => void;
  warn?: ReturnType<typeof vi.fn>;
}

const BASE_MODEL: HostModel = { provider: "base-provider", id: "base-model" };
const ROLE_A_MODEL: HostModel = { provider: "role-provider", id: "model-a" };
const ROLE_B_MODEL: HostModel = { provider: "role-provider", id: "model-b" };

function makeRoles(): AgentDefinition[] {
  return [
    {
      id: "role-a",
      name: "Role A",
      description: "A role",
      systemPrompt: "You are A.",
      model: "role-provider/model-a",
    },
    {
      id: "role-b",
      name: "Role B",
      description: "B role",
      systemPrompt: "You are B.",
      model: "role-provider/model-b",
    },
  ];
}

function makeHarness(options: {
  initialModel?: unknown;
  activeAgent?: ActiveAgentRef;
  entries?: unknown[];
} = {}): Harness {
  let currentModel = options.initialModel ?? BASE_MODEL;
  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => Promise<unknown> | unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> }>();
  const appended: AppendEntryCall[] = [];
  const setModelCalls: unknown[] = [];
  const setStatus = vi.fn();
  const notify = vi.fn();
  let setModelImpl: (model: unknown) => Promise<boolean> | boolean = () => true;

  const registry = {
    find: (provider: string, id: string): HostModel | undefined =>
      [BASE_MODEL, ROLE_A_MODEL, ROLE_B_MODEL].find(
        (model) => model.provider === provider && model.id === id,
      ),
  };

  const activeAgent = options.activeAgent ?? createActiveAgentRef();
  const pi: Record<string, unknown> = {
    on: vi.fn((name: string, handler: (event?: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
      handlers.set(name, handler);
      return vi.fn();
    }),
    registerCommand: vi.fn((name: string, definition: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, definition);
    }),
    registerShortcut: vi.fn((shortcut: string, definition: { handler: (ctx: unknown) => Promise<void> }) => {
      shortcuts.set(shortcut, definition);
    }),
    appendEntry: vi.fn((customType: string, data: unknown) => {
      appended.push({ customType, data });
    }),
    setModel: vi.fn(async (model: unknown) => {
      setModelCalls.push(model);
      const ok = await setModelImpl(model);
      if (ok && model && typeof model === "object") currentModel = model;
      return ok;
    }),
  };

  const ctx: Record<string, unknown> = {
    get model() {
      return currentModel;
    },
    modelRegistry: registry,
    sessionManager: {
      getEntries: () => options.entries ?? [],
    },
    hasUI: true,
    ui: {
      setStatus,
      notify,
      select: vi.fn(),
    },
  };

  const registrar = {
    getRegisteredAgents: () => makeRoles(),
  } as unknown as PiAgentRegistrar;

  wireRoleSwitcher({ pi, registrar, activeAgent });

  return {
    pi,
    ctx,
    activeAgent,
    handlers,
    commands,
    shortcuts,
    appended,
    setModelCalls,
    currentModel: () => currentModel,
    setModelImpl: (impl) => {
      setModelImpl = impl;
    },
  };
}

async function runRole(harness: Harness, args: string): Promise<void> {
  const command = harness.commands.get("role");
  if (!command) throw new Error("/role command was not registered");
  await command.handler(args, harness.ctx);
}

describe("wireRoleSwitcher — base model restoration on /role clear", () => {
  it("captures the pre-role base model, persists it, and restores it on /role none", async () => {
    const harness = makeHarness({ initialModel: BASE_MODEL });
    const activeAgent = harness.activeAgent;

    await runRole(harness, "role-a");
    expect(activeAgent.get()).toBe("role-a");
    expect(harness.setModelCalls).toEqual([ROLE_A_MODEL]);
    expect(harness.currentModel()).toBe(ROLE_A_MODEL);
    expect(harness.appended).toEqual([
      {
        customType: "rolebox-active-role",
        data: {
          id: "role-a",
          baseModel: { provider: "base-provider", id: "base-model" },
        },
      },
    ]);

    await runRole(harness, "none");
    expect(activeAgent.get()).toBeNull();
    expect(harness.setModelCalls).toEqual([ROLE_A_MODEL, BASE_MODEL]);
    expect(harness.currentModel()).toBe(BASE_MODEL);
    expect(harness.appended.at(-1)).toEqual({
      customType: "rolebox-active-role",
      data: { id: null },
    });
    const ui = harness.ctx.ui as { notify: ReturnType<typeof vi.fn> };
    expect(ui.notify).toHaveBeenCalledWith("Role cleared — using base agent", "info");
  });

  it("keeps the original base model across consecutive role switches", async () => {
    const harness = makeHarness({ initialModel: BASE_MODEL });

    await runRole(harness, "role-a");
    await runRole(harness, "role-b");
    expect(harness.activeAgent.get()).toBe("role-b");
    expect(harness.currentModel()).toBe(ROLE_B_MODEL);
    expect(harness.appended.at(-1)).toEqual({
      customType: "rolebox-active-role",
      data: {
        id: "role-b",
        baseModel: { provider: "base-provider", id: "base-model" },
      },
    });

    await runRole(harness, "none");
    expect(harness.activeAgent.get()).toBeNull();
    expect(harness.currentModel()).toBe(BASE_MODEL);
    expect(harness.setModelCalls).toEqual([ROLE_A_MODEL, ROLE_B_MODEL, BASE_MODEL]);
  });

  it("clears the active role and persists the clear even when base model restore fails", async () => {
    const harness = makeHarness({ initialModel: BASE_MODEL });
    await runRole(harness, "role-a");
    harness.setModelImpl(() => {
      throw new Error("host auth missing for base model");
    });

    await expect(runRole(harness, "none")).resolves.toBeUndefined();
    expect(harness.activeAgent.get()).toBeNull();
    expect(harness.appended.at(-1)).toEqual({
      customType: "rolebox-active-role",
      data: { id: null },
    });
  });

  it("uses the persisted base model ref on session restore instead of the role's current model", async () => {
    // A resumed session restores the role's model_change from the host session
    // file, so ctx.model is the role model when session_start fires.
    const harness = makeHarness({
      initialModel: ROLE_A_MODEL,
      entries: [
        {
          type: "custom",
          id: "entry-1",
          customType: "rolebox-active-role",
          data: {
            id: "role-a",
            baseModel: { provider: "base-provider", id: "base-model" },
          },
        },
      ],
    });
    const sessionStart = harness.handlers.get("session_start");
    expect(sessionStart).toBeDefined();
    await sessionStart?.({ type: "session_start", reason: "resume" }, harness.ctx);
    expect(harness.activeAgent.get()).toBe("role-a");

    await runRole(harness, "none");
    expect(harness.activeAgent.get()).toBeNull();
    expect(harness.currentModel()).toBe(BASE_MODEL);
    expect(harness.setModelCalls.at(-1)).toBe(BASE_MODEL);
  });

  it("restores a persisted role from attached pi.ctx when session_start ctx is undefined", async () => {
    const harness = makeHarness({
      initialModel: ROLE_A_MODEL,
      entries: [
        {
          type: "custom",
          id: "entry-1",
          customType: "rolebox-active-role",
          data: {
            id: "role-a",
            baseModel: { provider: "base-provider", id: "base-model" },
          },
        },
      ],
    });
    harness.pi.ctx = harness.ctx;
    const sessionStart = harness.handlers.get("session_start");
    await sessionStart?.({ type: "session_start", reason: "resume" }, undefined);
    expect(harness.activeAgent.get()).toBe("role-a");
    const ui = harness.ctx.ui as { setStatus: ReturnType<typeof vi.fn> };
    expect(ui.setStatus).toHaveBeenCalledWith("rolebox-role", "role: Role A");
  });

  it("notifies with the host warning level for an unknown role", async () => {
    const harness = makeHarness();
    await runRole(harness, "missing-role");
    const ui = harness.ctx.ui as { notify: ReturnType<typeof vi.fn> };
    expect(ui.notify).toHaveBeenCalledWith("Unknown role: missing-role", "warning");
  });

  it("does not treat the host custom entry's own id as the role on a persisted clear entry", async () => {
    const activeAgent = createActiveAgentRef("role-a");
    const harness = makeHarness({
      initialModel: BASE_MODEL,
      activeAgent,
      entries: [
        {
          type: "custom",
          id: "entry-clear-id",
          customType: "rolebox-active-role",
          data: { id: null },
        },
      ],
    });
    const sessionStart = harness.handlers.get("session_start");
    await sessionStart?.({ type: "session_start", reason: "resume" }, harness.ctx);
    expect(activeAgent.get()).toBeNull();
    expect(harness.setModelCalls).toEqual([]);
  });
});
