/**
 * Pi role switcher — session-scoped state, restore, defaultRole, fork
 * inheritance and model-switch failure warnings.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { wireRoleSwitcher } from "../../../../../src/platform/adapters/pi/roles/role-switcher.ts";
import {
  createActiveAgentRef,
  type ActiveAgentRef,
} from "../../../../../src/platform/adapters/pi/roles/active-agent.ts";
import type { PiAgentRegistrar } from "../../../../../src/platform/adapters/pi/roles/agent-registrar.ts";
import type { AgentDefinition } from "../../../../../src/platform/types.ts";

type HostModel = { provider: string; id: string };

const BASE_A: HostModel = { provider: "base-provider", id: "base-a" };
const BASE_B: HostModel = { provider: "base-provider", id: "base-b" };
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

interface AppendRecord {
  sessionId: string | undefined;
  customType: string;
  data: unknown;
}

interface Harness {
  activeAgent: ActiveAgentRef;
  handlers: Map<string, (event?: unknown, ctx?: unknown) => Promise<unknown> | unknown>;
  commands: Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>;
  appended: AppendRecord[];
  setModelCalls: unknown[];
  notify: Map<string, ReturnType<typeof vi.fn>>;
  status: Map<string, ReturnType<typeof vi.fn>>;
  shortcuts: Map<string, { handler: (ctx: unknown) => Promise<void> }>;
  ctxFor(sessionId: string): Record<string, unknown>;
  setEntries(sessionId: string, entries: unknown[]): void;
  setModel(sessionId: string, model: HostModel): void;
  setActiveSession(sessionId: string | undefined): void;
  setModelImpl(impl: (model: unknown) => Promise<boolean> | boolean): void;
  binding: { unsubscribe: () => void };
}

function makeHarness(options: {
  sessions?: string[];
  entries?: Record<string, unknown[]>;
  models?: Record<string, HostModel>;
  activeAgent?: ActiveAgentRef;
  defaultRoleId?: string;
  roles?: AgentDefinition[];
  hasUI?: boolean;
} = {}): Harness {
  const sessionIds = options.sessions ?? ["sess-a", "sess-b"];
  const entries = new Map<string, unknown[]>(
    sessionIds.map((id) => [id, options.entries?.[id] ?? []]),
  );
  const models = new Map<string, HostModel>(
    sessionIds.map((id, index) => [
      id,
      options.models?.[id] ?? (index % 2 === 0 ? BASE_A : BASE_B),
    ]),
  );
  const notify = new Map<string, ReturnType<typeof vi.fn>>();
  const status = new Map<string, ReturnType<typeof vi.fn>>();
  let activeSession: string | undefined;
  let setModelImpl: (model: unknown) => Promise<boolean> | boolean = () => true;

  const handlers = new Map<string, (event?: unknown, ctx?: unknown) => Promise<unknown> | unknown>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const shortcuts = new Map<string, { handler: (ctx: unknown) => Promise<void> }>();
  const appended: AppendRecord[] = [];
  const setModelCalls: unknown[] = [];

  const registry = {
    find: (provider: string, id: string): HostModel | undefined =>
      [BASE_A, BASE_B, ROLE_A_MODEL, ROLE_B_MODEL].find(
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
      appended.push({ sessionId: activeSession, customType, data });
    }),
    setModel: vi.fn(async (model: unknown) => {
      setModelCalls.push(model);
      const ok = await setModelImpl(model);
      if (ok && activeSession !== undefined) {
        const index = [BASE_A, BASE_B, ROLE_A_MODEL, ROLE_B_MODEL].findIndex(
          (candidate) => candidate.provider === (model as HostModel)?.provider && candidate.id === (model as HostModel)?.id,
        );
        if (index >= 0) models.set(activeSession, [BASE_A, BASE_B, ROLE_A_MODEL, ROLE_B_MODEL][index]!);
      }
      return ok;
    }),
  };

  const ctxFor = (sessionId: string): Record<string, unknown> => {
    if (!notify.has(sessionId)) notify.set(sessionId, vi.fn());
    if (!status.has(sessionId)) status.set(sessionId, vi.fn());
    return {
      get model() {
        return models.get(sessionId) ?? BASE_A;
      },
      modelRegistry: registry,
      sessionManager: {
        getSessionId: () => sessionId,
        getEntries: () => entries.get(sessionId) ?? [],
      },
      hasUI: options.hasUI ?? true,
      ui: {
        setStatus: status.get(sessionId),
        notify: notify.get(sessionId),
        select: vi.fn(),
      },
    };
  };

  const registrar = {
    getRegisteredAgents: () => options.roles ?? makeRoles(),
  } as unknown as PiAgentRegistrar;

  const binding = wireRoleSwitcher({
    pi,
    registrar,
    activeAgent,
    ...(options.defaultRoleId === undefined ? {} : { defaultRoleId: options.defaultRoleId }),
  });

  return {
    activeAgent,
    handlers,
    commands,
    shortcuts,
    appended,
    setModelCalls,
    notify,
    status,
    ctxFor,
    setEntries: (sessionId, value) => entries.set(sessionId, value),
    setModel: (sessionId, model) => models.set(sessionId, model),
    setActiveSession: (sessionId) => {
      activeSession = sessionId;
    },
    setModelImpl: (impl) => {
      setModelImpl = impl;
    },
    binding,
  };
}

async function runRole(harness: Harness, sessionId: string, args: string): Promise<void> {
  const command = harness.commands.get("role");
  if (!command) throw new Error("/role command was not registered");
  harness.setActiveSession(sessionId);
  await command.handler(args, harness.ctxFor(sessionId));
}

async function runShortcut(harness: Harness, sessionId: string): Promise<void> {
  const shortcut = harness.shortcuts.get("ctrl+shift+r");
  if (!shortcut) throw new Error("cycle shortcut was not registered");
  harness.setActiveSession(sessionId);
  await shortcut.handler(harness.ctxFor(sessionId));
}

async function runSessionStart(
  harness: Harness,
  sessionId: string,
  event: Record<string, unknown>,
): Promise<void> {
  const handler = harness.handlers.get("session_start");
  expect(handler).toBeDefined();
  harness.setActiveSession(sessionId);
  await handler?.(event, harness.ctxFor(sessionId));
}

async function runBeforeAgentStart(
  harness: Harness,
  sessionId: string,
  systemPrompt = "Base prompt",
): Promise<string> {
  const handler = harness.handlers.get("before_agent_start");
  expect(handler).toBeDefined();
  const result = (await handler?.({ systemPrompt }, harness.ctxFor(sessionId))) as
    | { systemPrompt?: string }
    | undefined;
  return result?.systemPrompt ?? systemPrompt;
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSessionFile(lines: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-role-switcher-session-"));
  tempDirs.push(dir);
  const file = join(dir, "parent.jsonl");
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf-8");
  return file;
}

describe("Pi role switcher — per-session isolation", () => {
  it("keeps active roles, prompts and base-model snapshots isolated across live sessions", async () => {
    const harness = makeHarness();
    await runRole(harness, "sess-a", "role-a");
    await runRole(harness, "sess-b", "role-b");

    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    expect(harness.activeAgent.get("sess-b")).toBe("role-b");
    expect(harness.activeAgent.get()).toBeNull();

    expect(await runBeforeAgentStart(harness, "sess-a")).toContain("You are A.");
    expect(await runBeforeAgentStart(harness, "sess-a")).not.toContain("You are B.");
    expect(await runBeforeAgentStart(harness, "sess-b")).toContain("You are B.");
    expect(await runBeforeAgentStart(harness, "sess-b")).not.toContain("You are A.");

    expect(harness.appended).toEqual([
      {
        sessionId: "sess-a",
        customType: "rolebox-active-role",
        data: {
          id: "role-a",
          baseModel: { provider: "base-provider", id: "base-a" },
        },
      },
      {
        sessionId: "sess-b",
        customType: "rolebox-active-role",
        data: {
          id: "role-b",
          baseModel: { provider: "base-provider", id: "base-b" },
        },
      },
    ]);

    // Clearing session A must not clear session B or its base model.
    await runRole(harness, "sess-a", "none");
    expect(harness.activeAgent.get("sess-a")).toBeNull();
    expect(harness.activeAgent.get("sess-b")).toBe("role-b");
    expect(await runBeforeAgentStart(harness, "sess-b")).toContain("You are B.");
    expect(await runBeforeAgentStart(harness, "sess-a")).toBe("Base prompt");
  });

  it("cycles and clears each session independently through the shortcut and clear aliases", async () => {
    const harness = makeHarness({ sessions: ["sess-a", "sess-b"] });
    await runShortcut(harness, "sess-a");
    await runShortcut(harness, "sess-b");
    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    expect(harness.activeAgent.get("sess-b")).toBe("role-a");

    await runShortcut(harness, "sess-a");
    expect(harness.activeAgent.get("sess-a")).toBe("role-b");
    expect(harness.activeAgent.get("sess-b")).toBe("role-a");

    await runRole(harness, "sess-a", "off");
    expect(harness.activeAgent.get("sess-a")).toBeNull();
    expect(harness.activeAgent.get("sess-b")).toBe("role-a");
    await runRole(harness, "sess-b", "clear");
    expect(harness.activeAgent.get("sess-b")).toBeNull();
    expect(harness.appended.at(-1)).toMatchObject({ sessionId: "sess-b", data: { id: null } });
  });

  it("restores each session's own persisted role and explicit clear independently", async () => {
    const harness = makeHarness({
      defaultRoleId: "role-a",
      entries: {
        "sess-a": [
          { type: "custom", id: "e1", customType: "rolebox-active-role", data: { id: "role-a" } },
        ],
        "sess-b": [
          { type: "custom", id: "e2", customType: "rolebox-active-role", data: { id: null } },
        ],
      },
    });
    const before = harness.appended.length;
    await runSessionStart(harness, "sess-a", { type: "session_start", reason: "resume" });
    await runSessionStart(harness, "sess-b", { type: "session_start", reason: "resume" });

    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    expect(harness.activeAgent.get("sess-b")).toBeNull();
    // Explicit clear is never replaced by defaultRole on restore.
    expect(harness.activeAgent.has("sess-b")).toBe(true);
    expect(harness.activeAgent.getRecorded("sess-b")).toBeNull();
    // Restores are not re-persisted and do not announce a switch.
    expect(harness.appended).toHaveLength(before);
    expect(harness.notify.get("sess-a")).not.toHaveBeenCalledWith(
      expect.stringContaining("Switched to"),
      "info",
    );
    expect(await runBeforeAgentStart(harness, "sess-a")).toContain("You are A.");
    expect(await runBeforeAgentStart(harness, "sess-b")).toBe("Base prompt");
  });
});

describe("Pi role switcher — defaultRole", () => {
  it("applies defaultRole to new/startup sessions with no selection and persists it without announcing", async () => {
    const harness = makeHarness({ defaultRoleId: "role-b" });
    await runSessionStart(harness, "sess-a", { type: "session_start", reason: "new" });
    expect(harness.activeAgent.get("sess-a")).toBe("role-b");
    expect(harness.appended).toEqual([
      {
        sessionId: "sess-a",
        customType: "rolebox-active-role",
        data: {
          id: "role-b",
          baseModel: { provider: "base-provider", id: "base-a" },
        },
      },
    ]);
    expect(harness.notify.get("sess-a")).not.toHaveBeenCalledWith(
      expect.stringContaining("Switched to"),
      "info",
    );
    expect(await runBeforeAgentStart(harness, "sess-a")).toContain("You are B.");
    expect(harness.status.get("sess-a")).toHaveBeenCalledWith("rolebox-role", "role: Role B");

    // startup with no selection also takes the default; resume with no entry does not.
    await runSessionStart(harness, "sess-b", { type: "session_start", reason: "startup" });
    expect(harness.activeAgent.get("sess-b")).toBe("role-b");
    expect(harness.appended).toHaveLength(2);

    // The persisted default selection is restored on reload/resume without
    // being re-persisted or announced.
    const reloaded = makeHarness({
      defaultRoleId: "role-b",
      entries: {
        "sess-a": [
          {
            type: "custom",
            id: "e-default",
            customType: "rolebox-active-role",
            data: harness.appended[0]!.data,
          },
        ],
      },
    });
    await runSessionStart(reloaded, "sess-a", { type: "session_start", reason: "reload" });
    expect(reloaded.activeAgent.get("sess-a")).toBe("role-b");
    expect(reloaded.setModelCalls).toEqual([ROLE_B_MODEL]);
    expect(reloaded.appended).toHaveLength(0);
    expect(await runBeforeAgentStart(reloaded, "sess-a")).toContain("You are B.");

    const resumeHarness = makeHarness({ defaultRoleId: "role-b" });
    await runSessionStart(resumeHarness, "sess-a", { type: "session_start", reason: "resume" });
    expect(resumeHarness.activeAgent.get("sess-a")).toBeNull();
    expect(resumeHarness.activeAgent.has("sess-a")).toBe(false);

    // Clearing a defaulted role restores the base model captured before it.
    harness.setActiveSession("sess-a");
    harness.setModel("sess-a", ROLE_B_MODEL);
    await runRole(harness, "sess-a", "none");
    expect(harness.activeAgent.get("sess-a")).toBeNull();
    expect(harness.setModelCalls.at(-1)).toBe(BASE_A);
  });

  it("does not override a persisted selection/clear or an env-seeded child role", async () => {
    const persisted = makeHarness({
      defaultRoleId: "role-a",
      entries: {
        "sess-a": [
          { type: "custom", id: "e1", customType: "rolebox-active-role", data: { id: "role-b" } },
        ],
      },
    });
    await runSessionStart(persisted, "sess-a", { type: "session_start", reason: "new" });
    expect(persisted.activeAgent.get("sess-a")).toBe("role-b");

    const cleared = makeHarness({
      defaultRoleId: "role-a",
      entries: {
        "sess-a": [
          { type: "custom", id: "e1", customType: "rolebox-active-role", data: { id: null } },
        ],
      },
    });
    await runSessionStart(cleared, "sess-a", { type: "session_start", reason: "new" });
    expect(cleared.activeAgent.get("sess-a")).toBeNull();

    const child = makeHarness({
      defaultRoleId: "role-a",
      activeAgent: createActiveAgentRef("role-b"),
    });
    await runSessionStart(child, "sess-a", { type: "session_start", reason: "new" });
    expect(child.activeAgent.get("sess-a")).toBe("role-b");
    expect(child.activeAgent.has("sess-a")).toBe(false);
    expect(child.setModelCalls).toEqual([]);
  });

  it("ignores an invalid defaultRole without applying it", async () => {
    const harness = makeHarness({ defaultRoleId: "missing-role" });
    await runSessionStart(harness, "sess-a", { type: "session_start", reason: "new" });
    expect(harness.activeAgent.get("sess-a")).toBeNull();
    expect(harness.activeAgent.has("sess-a")).toBe(false);
    expect(harness.setModelCalls).toEqual([]);
  });
});

describe("Pi role switcher — fork inheritance", () => {
  it("inherits the parent session's persisted active role and base model on fork", async () => {
    const parentFile = writeSessionFile([
      { type: "session", version: 3, id: "parent-session", timestamp: "2026-01-01T00:00:00Z", cwd: "/workspace" },
      {
        type: "custom",
        id: "e1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01Z",
        customType: "rolebox-active-role",
        data: {
          id: "role-a",
          baseModel: { provider: "base-provider", id: "base-a" },
        },
      },
    ]);
    const harness = makeHarness({ sessions: ["fork-session"], defaultRoleId: "role-b" });
    await runSessionStart(harness, "fork-session", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: parentFile,
    });

    expect(harness.activeAgent.get("fork-session")).toBe("role-a");
    expect(harness.appended).toEqual([
      {
        sessionId: "fork-session",
        customType: "rolebox-active-role",
        data: {
          id: "role-a",
          baseModel: { provider: "base-provider", id: "base-a" },
        },
      },
    ]);
    expect(harness.setModelCalls).toEqual([ROLE_A_MODEL]);
    expect(await runBeforeAgentStart(harness, "fork-session")).toContain("You are A.");

    harness.setActiveSession("fork-session");
    harness.setModel("fork-session", ROLE_A_MODEL);
    await runRole(harness, "fork-session", "none");
    expect(harness.ctxFor("fork-session").model).toBe(BASE_A);
  });

  it("inherits an explicit parent clear as base and never falls back to defaultRole", async () => {
    const parentFile = writeSessionFile([
      { type: "session", version: 3, id: "parent-cleared", cwd: "/workspace" },
      {
        type: "custom",
        id: "e1",
        customType: "rolebox-active-role",
        data: { id: null },
      },
    ]);
    const harness = makeHarness({ sessions: ["fork-session"], defaultRoleId: "role-a" });
    await runSessionStart(harness, "fork-session", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: parentFile,
    });
    expect(harness.activeAgent.get("fork-session")).toBeNull();
    expect(harness.activeAgent.getRecorded("fork-session")).toBeNull();
    expect(harness.setModelCalls).toEqual([]);
    expect(harness.appended).toEqual([
      {
        sessionId: "fork-session",
        customType: "rolebox-active-role",
        data: { id: null },
      },
    ]);
  });

  it("inherits an in-memory parent selection when the fork file header names the parent", async () => {
    const harness = makeHarness({
      sessions: ["parent-session", "fork-session"],
      defaultRoleId: "role-a",
    });
    // Parent has an in-memory selection; the fork file header names the parent
    // but carries no persisted rolebox-active-role entry.
    await runSessionStart(harness, "parent-session", { type: "session_start", reason: "startup" });
    await runRole(harness, "parent-session", "role-b");
    expect(harness.activeAgent.get("parent-session")).toBe("role-b");

    const parentFile = writeSessionFile([
      { type: "session", version: 3, id: "parent-session", cwd: "/workspace" },
    ]);
    await runSessionStart(harness, "fork-session", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: parentFile,
    });
    expect(harness.activeAgent.get("fork-session")).toBe("role-b");
  });

  it("inherits from explicit previous entries when the host supplies no parent file", async () => {
    const harness = makeHarness({
      sessions: ["fork-session"],
      defaultRoleId: "role-b",
    });
    await runSessionStart(harness, "fork-session", {
      type: "session_start",
      reason: "fork",
      previousSessionEntries: [
        {
          type: "custom",
          id: "e1",
          customType: "rolebox-active-role",
          data: { id: "role-a", baseModel: { provider: "base-provider", id: "base-a" } },
        },
      ],
    });
    expect(harness.activeAgent.get("fork-session")).toBe("role-a");
    expect(harness.appended).toEqual([
      {
        sessionId: "fork-session",
        customType: "rolebox-active-role",
        data: {
          id: "role-a",
          baseModel: { provider: "base-provider", id: "base-a" },
        },
      },
    ]);
    expect(harness.setModelCalls).toEqual([ROLE_A_MODEL]);
  });

  it("persists defaultRole activation so forking a defaultRole-active parent inherits the role", async () => {
    const parent = makeHarness({
      sessions: ["parent-session"],
      defaultRoleId: "role-b",
    });
    await runSessionStart(parent, "parent-session", {
      type: "session_start",
      reason: "startup",
    });
    expect(parent.activeAgent.get("parent-session")).toBe("role-b");
    expect(parent.appended).toHaveLength(1);
    const parentRecord = parent.appended[0]!;
    expect(parentRecord.sessionId).toBe("parent-session");
    expect(parentRecord.data).toMatchObject({ id: "role-b" });

    const parentFile = writeSessionFile([
      { type: "session", version: 3, id: "parent-session", cwd: "/workspace" },
      {
        type: "custom",
        id: "e1",
        customType: parentRecord.customType,
        data: parentRecord.data,
      },
    ]);

    // Fresh runtime: the parent's in-memory selection is gone, so inheritance
    // relies on the defaultRole selection persisted when the parent started.
    const fork = makeHarness({
      sessions: ["fork-session"],
      defaultRoleId: "role-a",
    });
    await runSessionStart(fork, "fork-session", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: parentFile,
    });
    expect(fork.activeAgent.get("fork-session")).toBe("role-b");
    expect(fork.setModelCalls).toEqual([ROLE_B_MODEL]);
    expect(await runBeforeAgentStart(fork, "fork-session")).toContain("You are B.");
    expect(fork.appended).toHaveLength(1);
    const forkRecord = fork.appended[0]!;
    expect(forkRecord).toMatchObject({
      sessionId: "fork-session",
      customType: "rolebox-active-role",
      data: { id: "role-b" },
    });

    // The inherited selection is persisted into the fork, so a fork of that
    // fork inherits it too even though no /role switch ever occurred.
    const forkFile = writeSessionFile([
      { type: "session", version: 3, id: "fork-session", cwd: "/workspace" },
      {
        type: "custom",
        id: "e2",
        customType: forkRecord.customType,
        data: forkRecord.data,
      },
    ]);
    const forkOfFork = makeHarness({
      sessions: ["fork-of-fork"],
      defaultRoleId: "role-a",
    });
    await runSessionStart(forkOfFork, "fork-of-fork", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: forkFile,
    });
    expect(forkOfFork.activeAgent.get("fork-of-fork")).toBe("role-b");
    expect(forkOfFork.setModelCalls).toEqual([ROLE_B_MODEL]);
    expect(forkOfFork.appended).toHaveLength(1);
  });

  it("leaves a fork on base when neither the fork nor the parent carries a selection", async () => {
    const parentFile = writeSessionFile([
      { type: "session", version: 3, id: "parent-empty", cwd: "/workspace" },
    ]);
    const harness = makeHarness({ sessions: ["fork-session"], defaultRoleId: "role-a" });
    await runSessionStart(harness, "fork-session", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: parentFile,
    });
    expect(harness.activeAgent.get("fork-session")).toBeNull();
    expect(harness.setModelCalls).toEqual([]);
  });
});

describe("Pi role switcher — visible model-switch warnings", () => {
  it("warns through ui.notify when a role model is not in the registry and still switches role", async () => {
    const harness = makeHarness({
      roles: [
        {
          id: "role-a",
          name: "Role A",
          description: "A role",
          systemPrompt: "You are A.",
          model: "missing-provider/missing-model",
        },
      ],
    });
    await runRole(harness, "sess-a", "role-a");
    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    const notify = harness.notify.get("sess-a")!;
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("missing-provider/missing-model"),
      "warning",
    );
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("keeping the current model"),
      "warning",
    );
  });

  it("warns when setModel returns false or throws without throwing into Pi", async () => {
    const rejected = makeHarness();
    rejected.setModelImpl(() => false);
    await expect(runRole(rejected, "sess-a", "role-a")).resolves.toBeUndefined();
    expect(rejected.activeAgent.get("sess-a")).toBe("role-a");
    expect(rejected.notify.get("sess-a")).toHaveBeenCalledWith(
      expect.stringContaining("rejected the model switch"),
      "warning",
    );

    const thrown = makeHarness();
    thrown.setModelImpl(() => {
      throw new Error("host auth missing");
    });
    await expect(runRole(thrown, "sess-a", "role-a")).resolves.toBeUndefined();
    expect(thrown.activeAgent.get("sess-a")).toBe("role-a");
    expect(thrown.notify.get("sess-a")).toHaveBeenCalledWith(
      expect.stringContaining("Failed to switch to model"),
      "warning",
    );
  });

  it("keeps non-UI print/json hosts non-throwing and still applies the role", async () => {
    const harness = makeHarness({ hasUI: false });
    harness.setModelImpl(() => false);
    await expect(runRole(harness, "sess-a", "role-a")).resolves.toBeUndefined();
    expect(harness.activeAgent.get("sess-a")).toBe("role-a");
    expect(harness.notify.get("sess-a")).not.toHaveBeenCalled();
  });

  it("warns when restoring the pre-role base model fails but still clears the role", async () => {
    const harness = makeHarness();
    await runRole(harness, "sess-a", "role-a");
    harness.setActiveSession("sess-a");
    harness.setModel("sess-a", ROLE_A_MODEL);
    harness.setModelImpl(() => {
      throw new Error("host auth missing for base model");
    });
    await expect(runRole(harness, "sess-a", "none")).resolves.toBeUndefined();
    expect(harness.activeAgent.get("sess-a")).toBeNull();
    expect(harness.notify.get("sess-a")).toHaveBeenCalledWith(
      expect.stringContaining("Failed to restore the previous model"),
      "warning",
    );
  });
});
