import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPiTeamWiring,
  PI_TEAM_MEMBER_TOOLS,
  PI_TEAM_TOOL_NAMES,
  type PiTeamWiring,
} from "../../../../src/platform/adapters/pi/team-wiring.ts";
import type { PiTeamProcessAdapter } from "../../../../src/platform/adapters/pi/session/team-session.ts";
import type { PiProcessAgentConfig } from "../../../../src/platform/adapters/pi/session/process-session-types.ts";
import type { PiInteractiveSessionSeam } from "../../../../src/platform/adapters/pi/session/interactive-session.ts";
import { createActiveAgentRef } from "../../../../src/platform/adapters/pi/roles/active-agent.ts";
import type { CanonicalEvent, CanonicalToolContext } from "../../../../src/platform/types.ts";
import type { IEventBridge } from "../../../../src/platform/ports/event-bridge.ts";
import type { ISessionClient } from "../../../../src/platform/ports/session-client.ts";
import type { Message, SessionInfo } from "../../../../src/platform/types.ts";
import type { ResolvedRole } from "../../../../src/types.ts";
import { TeamRuntime } from "../../../../src/team/runtime.ts";
import type { TeamState } from "../../../../src/team/types.ts";

function role(id: string, options: { model?: string; tools?: Record<string, boolean> } = {}): ResolvedRole {
  return {
    id,
    config: {
      name: id,
      description: `${id} specialty`,
      prompt: `You are the ${id} specialist.`,
      ...(options.model === undefined ? {} : { model: options.model }),
      ...(options.tools === undefined ? {} : { tools: options.tools }),
    },
    prompt: `## Role instructions\n\nYou are the ${id} specialist.`,
    skills: [],
    functions: [],
    references: [],
    subagents: [],
  } as unknown as ResolvedRole;
}

const roles: ResolvedRole[] = [
  role("developer", { model: "provider/developer-model" }),
  role("designer", { model: "provider/designer-model" }),
  role("reviewer", { model: "provider/reviewer-model", tools: { team_create: false } }),
  role("writer", {}),
];

function msg(id: string, sessionID: string, roleName: string, text: string, finish?: string): Message {
  return {
    info: {
      id,
      sessionID,
      role: roleName as Message["info"]["role"],
      time: { created: 1, ...(finish === undefined ? {} : { completed: 2 }) },
      ...(finish === undefined ? {} : { finish }),
    },
    parts: [{ id: `${id}-part`, sessionID, messageID: id, type: "text", text }],
  } as unknown as Message;
}

class FakeTeamProcessAdapter implements PiTeamProcessAdapter {
  readonly configs = new Map<string, PiProcessAgentConfig>();
  readonly sessions = new Map<string, { messages: Message[]; running: boolean }>();
  readonly created: Array<{ directory: string; agent?: string }> = [];
  readonly prompts: Array<{ id: string; agent?: string; text: string }> = [];
  readonly aborted: string[] = [];
  private nextId = 0;
  private nextMessageId = 0;
  private nextPromptId = 0;

  setEventBridge(): void {}

  registerAgentConfig(agentId: string, config: PiProcessAgentConfig): void {
    this.configs.set(agentId, config);
  }

  async create(options: { directory: string; agent?: string }): Promise<SessionInfo | null> {
    this.created.push(options);
    const id = `team-peer-${++this.nextId}`;
    this.sessions.set(id, { messages: [], running: false });
    return {
      id,
      directory: options.directory,
      title: options.agent ?? "peer",
      version: "1",
      time: { created: Date.now(), updated: Date.now() },
    };
  }

  async prompt(
    id: string,
    options: { parts: Array<{ type: string; text: string }>; agent?: string },
  ): Promise<{ id: string } | null> {
    const text = options.parts.map((part) => part.text).join("\n");
    this.prompts.push({ id, text, ...(options.agent === undefined ? {} : { agent: options.agent }) });
    const session = this.sessions.get(id);
    if (session) {
      session.running = true;
      session.messages.push(
        msg(`u-${++this.nextMessageId}`, id, "user", `Task: ${text}`),
      );
    }
    return { id: `prompt-${++this.nextPromptId}` };
  }

  async messages(id: string): Promise<Message[]> {
    return this.sessions.get(id)?.messages ?? [];
  }

  async abort(id: string): Promise<boolean> {
    this.aborted.push(id);
    const session = this.sessions.get(id);
    if (session) session.running = false;
    return true;
  }

  hasSession(id: string): boolean {
    return this.sessions.has(id);
  }

  hasRunningProcess(id: string): boolean {
    return this.sessions.get(id)?.running === true;
  }

  restoreSession(id: string): boolean {
    if (!this.sessions.has(id)) this.sessions.set(id, { messages: [], running: false });
    return true;
  }

  dropSession(id: string): boolean {
    if (this.sessions.get(id)?.running) return false;
    return this.sessions.delete(id);
  }

  async confirmStopped(): Promise<boolean> {
    return true;
  }

  finish(id: string, text = "Work complete"): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error("missing fake session");
    session.running = false;
    session.messages.push(
      msg(`a-${++this.nextMessageId}`, id, "assistant", text, "stop"),
    );
  }
}

class FakeEventBridge implements IEventBridge {
  readonly listeners = new Set<(event: CanonicalEvent) => void | Promise<void>>();

  on(handler: (event: CanonicalEvent) => void | Promise<void>): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  onType(type: CanonicalEvent["type"], handler: (event: CanonicalEvent) => void | Promise<void>): () => void {
    return this.on((event) => (event.type === type ? handler(event) : undefined));
  }

  normalize(rawEvent: unknown): CanonicalEvent {
    return rawEvent as CanonicalEvent;
  }

  async emit(event: CanonicalEvent): Promise<void> {
    for (const listener of [...this.listeners]) await listener(event);
  }
}

function toolContext(sessionID: string, directory: string, agent = ""): CanonicalToolContext {
  return {
    sessionID,
    messageID: `msg-${sessionID}`,
    agent,
    directory,
    worktree: directory,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

async function callTool(
  tools: Record<string, unknown>,
  name: string,
  args: Record<string, unknown>,
  context: CanonicalToolContext,
): Promise<unknown> {
  const tool = tools[name] as {
    execute(input: Record<string, unknown>, ctx: CanonicalToolContext): Promise<unknown>;
  };
  expect(tool, `tool ${name} should be registered`).toBeDefined();
  const result = await tool.execute(args, context);
  return typeof result === "string" && (result.startsWith("{") || result.startsWith("["))
    ? JSON.parse(result)
    : result;
}

async function eventually(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  await vi.waitFor(async () => {
    expect(await check(), label).toBe(true);
  }, { timeout: 3_000, interval: 10 });
}

let workspace: string;
const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-team-wiring-")));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function wiringCleanup(wiring: PiTeamWiring): void {
  cleanups.push(async () => {
    wiring.markStopping();
    wiring.stopSubscriptions();
    await Promise.allSettled(wiring.disposeRuntimes());
    wiring.clearRuntimes();
  });
}

function parentWiring(options: {
  eventBridge?: FakeEventBridge;
  processes?: FakeTeamProcessAdapter;
  activeAgent?: ReturnType<typeof createActiveAgentRef>;
  interactive?: PiInteractiveSessionSeam;
} = {}) {
  const eventBridge = options.eventBridge ?? new FakeEventBridge();
  const processes = options.processes ?? new FakeTeamProcessAdapter();
  const activeAgent = options.activeAgent ?? createActiveAgentRef(null);
  const wiring = createPiTeamWiring({
    mode: "parent",
    resolvedRoles: roles,
    activeAgent,
    eventBridge,
    resolveModel: (raw) => (raw === "default" ? "" : raw),
    baseSubagentTools: ["read", "bash"],
    workspace,
    createProcessAdapter: () => processes,
    ...(options.interactive === undefined ? {} : { interactive: options.interactive }),
  });
  cleanups.push(async () => {
    wiring.markStopping();
    wiring.stopSubscriptions();
    await Promise.allSettled(wiring.disposeRuntimes());
    wiring.clearRuntimes();
  });
  return { wiring, eventBridge, processes, activeAgent };
}

class FakeInteractiveSession {
  readonly id = "owner-live";
  busy = false;
  role: string | null = "developer";
  readonly messages: Message[] = [];
  readonly prompts: Array<{ sessionId: string; text: string; noReply?: boolean }> = [];
  private nextMessage = 0;

  readonly seam: PiInteractiveSessionSeam = {
    currentSessionId: () => this.id,
    filePath: () => undefined,
    isBusy: (sessionId?: string) => {
      if (sessionId !== undefined && sessionId !== this.id) return undefined;
      return this.busy;
    },
    activeAgent: () => this.role,
    messages: async () => [...this.messages],
    prompt: async (input) => {
      this.prompts.push({
        sessionId: input.sessionId,
        text: input.text,
        ...(input.noReply === undefined ? {} : { noReply: input.noReply }),
      });
      this.messages.push(msg(`live-${++this.nextMessage}`, this.id, "user", input.text));
      if (input.noReply !== true) this.busy = true;
      return { id: input.sessionId };
    },
  };

  finish(text = "Creator finished"): void {
    this.busy = false;
    this.messages.push(msg(`live-${++this.nextMessage}`, this.id, "assistant", text, "stop"));
  }
}

describe("Pi team wiring — parent mode", () => {
  it("exposes the full team surface and runs create/add/send/status/task flow", async () => {
    const { wiring, eventBridge, processes, activeAgent } = parentWiring();
    expect(wiring.wired).toBe(true);
    expect(wiring.memberMode).toBe(false);
    expect(Object.keys(wiring.tools).sort()).toEqual([...PI_TEAM_TOOL_NAMES].sort());
    wiring.markReady();

    const owner = toolContext("owner-session", workspace);
    const unselected = toolContext("unselected-session", workspace);
    const listed = await callTool(wiring.tools, "team_list_roles", {}, unselected) as Array<{ id: string }>;
    expect(listed.map((entry) => entry.id)).toEqual(expect.arrayContaining(["developer", "designer"]));
    await expect(callTool(wiring.tools, "team_create", { name: "No role", goal: "Nope" }, unselected))
      .rejects.toThrow("active top-level role");

    activeAgent.setForSession("owner-session", "developer");
    activeAgent.setForSession("reviewer-session", "reviewer");
    await expect(callTool(wiring.tools, "team_create", { name: "Policy", goal: "Nope" }, toolContext("reviewer-session", workspace)))
      .rejects.toThrow("disabled for the active role");

    const team = await callTool(wiring.tools, "team_create", {
      name: "Page",
      goal: "Design and build the page",
      max_turns: 6,
    }, owner) as TeamState;
    expect(team.ownerRoleId).toBe("developer");
    expect(team.maxTurns).toBe(6);

    await expect(callTool(wiring.tools, "team_add", { team_id: team.id, role_id: "writer" }, owner))
      .rejects.toThrow('Role "writer" has no usable model');
    const peer = await callTool(wiring.tools, "team_add", { team_id: team.id, role_id: "designer" }, owner) as { id: string; roleId: string };
    expect(peer.roleId).toBe("designer");
    expect(processes.created).toEqual([]);

    const offer = await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "task_offer",
      content: "Design the page layout",
    }, owner) as { taskId: string };
    await eventBridge.emit({
      type: "session.status",
      rawType: "test",
      properties: { sessionID: "owner-session", status: { type: "idle" } },
    });
    await eventually(() => processes.created.length === 1 && processes.prompts.length === 1, "peer wake");
    expect(processes.created[0]).toEqual({ directory: workspace, agent: "designer" });
    const config = processes.configs.get("designer")!;
    expect(config).toMatchObject({
      model: "provider/designer-model",
      teamMember: true,
      teamWorkspace: workspace,
    });
    expect(config.tools).toEqual(expect.arrayContaining([
      "read", "bash", "team_list_roles", "team_send_event", "team_status",
    ]));
    expect(config.systemPrompt).toContain("designer specialist");
    expect(processes.prompts[0]!.text).toContain("Design and build the page");
    expect(processes.prompts[0]!.text).toContain("Design the page layout");
    expect(processes.prompts[0]!.text).toContain("[rolebox-team ");
    const peerSessionId = processes.prompts[0]!.id;
    // The team session adapter binds the member session's active role.
    expect(activeAgent.get(peerSessionId)).toBe("designer");

    const peerContext = toolContext(peerSessionId, workspace);
    const claimed = await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "task_claim",
      task_id: offer.taskId,
      content: "I will design the layout",
    }, peerContext) as { sender: string; taskId: string };
    expect(claimed.taskId).toBe(offer.taskId);
    await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "task_complete",
      task_id: offer.taskId,
      content: "Layout specification ready",
    }, peerContext);
    const status = await callTool(wiring.tools, "team_status", {
      team_id: team.id,
      after_seq: 0,
    }, owner) as TeamState;
    expect(status.members.find((member) => member.roleId === "designer")?.sessionId).toBe(peerSessionId);
    expect(status.tasks).toEqual([{
      id: offer.taskId,
      description: "Design the page layout",
      status: "completed",
      owner: peer.id,
      result: "Layout specification ready",
    }]);

    processes.finish(peerSessionId, "Layout ready");
    await eventBridge.emit({
      type: "session.idle",
      rawType: "test",
      properties: { sessionID: peerSessionId },
    });
    await eventually(async () => {
      const current = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
      return current.events.some((event) => event.type === "turn_completed");
    }, "turn completion");

    activeAgent.setForSession(peerSessionId, "reviewer");
    await eventBridge.emit({
      type: "session.status",
      rawType: "test",
      properties: { sessionID: "owner-session", status: { type: "idle" } },
    });
    await eventually(async () => {
      const current = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
      return current.status === "paused" &&
        (current.members.find((member) => member.sessionId === peerSessionId)?.error ?? "").includes("no longer the assigned role");
    }, "member authorization pause");

    wiring.markStopping();
    wiring.stopSubscriptions();
    await expect(callTool(wiring.tools, "team_list_roles", {}, owner)).rejects.toThrow("shutting down");
    expect(eventBridge.listeners.size).toBe(0);
    await Promise.allSettled(wiring.disposeRuntimes());
    wiring.clearRuntimes();
  });

  it("supports creator remove/delete/resume lifecycle through the shared runtime", async () => {
    const { wiring, eventBridge, processes, activeAgent } = parentWiring();
    wiring.markReady();
    activeAgent.setForSession("owner-session", "developer");
    const owner = toolContext("owner-session", workspace);
    const team = await callTool(wiring.tools, "team_create", {
      name: "Lifecycle",
      goal: "Manage membership",
    }, owner) as TeamState;
    const peer = await callTool(wiring.tools, "team_add", {
      team_id: team.id,
      role_id: "designer",
    }, owner) as { id: string };
    await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "message",
      content: "First task",
    }, owner);
    await eventBridge.emit({
      type: "session.status",
      rawType: "test",
      properties: { sessionID: "owner-session", status: { type: "idle" } },
    });
    await eventually(() => processes.prompts.length === 1, "first peer turn");
    const peerSessionId = processes.prompts[0]!.id;
    processes.finish(peerSessionId);
    await eventBridge.emit({
      type: "session.idle",
      rawType: "test",
      properties: { sessionID: peerSessionId },
    });
    await eventually(async () => {
      const current = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
      return current.events.some((event) => event.type === "turn_completed");
    }, "first turn completion");

    await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "message",
      content: "Second task",
    }, owner);
    await eventBridge.emit({
      type: "session.status",
      rawType: "test",
      properties: { sessionID: "owner-session", status: { type: "idle" } },
    });
    await eventually(() => processes.prompts.length === 2, "second peer turn");
    expect(processes.hasRunningProcess(peerSessionId)).toBe(true);

    const removed = await callTool(wiring.tools, "team_remove", {
      team_id: team.id,
      member_id: peer.id,
    }, owner);
    expect(removed).toContain("Member removed");
    expect(processes.aborted).toContain(peerSessionId);
    expect(existsSync(join(workspace, ".rolebox", "pi-team-sessions", `${peerSessionId}.json`))).toBe(false);
    const paused = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
    expect(paused.status).toBe("paused");
    expect(paused.members.find((member) => member.id === peer.id)?.status).toBe("removed");

    const resumed = await callTool(wiring.tools, "team_resume", { team_id: team.id }, owner);
    expect(String(resumed)).toContain("Team resumed");
    expect((await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState).status).toBe("active");

    const deleted = await callTool(wiring.tools, "team_delete", { team_id: team.id }, owner);
    expect(deleted).toBe("Team closed");
    expect(await callTool(wiring.tools, "team_status", {}, owner)).toEqual([]);
    expect(await callTool(wiring.tools, "team_status", {
      team_id: team.id,
      include_deleted: true,
    }, owner)).toMatchObject({ status: "deleted" });
  });

  it("recovers durable team state at boot and aborts running peers on disposal", async () => {
    const seed = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: {} as ISessionClient,
      roles: () => roles,
      canPollStatus: false,
    });
    const owner = { sessionID: "owner-session", agent: "developer" };
    const team = seed.create(owner, "Recovered", "Continue after restart");
    seed.add(owner, team.id, "designer");
    seed.send(owner, team.id, { kind: "message", content: "Keep working" });
    await seed.dispose();

    const eventBridge = new FakeEventBridge();
    const processes = new FakeTeamProcessAdapter();
    const activeAgent = createActiveAgentRef(null);
    const wiring = createPiTeamWiring({
      mode: "parent",
      resolvedRoles: roles,
      activeAgent,
      eventBridge,
      resolveModel: (raw) => (raw === "default" ? "" : raw),
      baseSubagentTools: ["read"],
      workspace,
      createProcessAdapter: () => processes,
    });
    wiringCleanup(wiring);
    expect(wiring.observe().map((entry) => entry.id)).toContain(team.id);
    expect(wiring.pendingWork()).toBe(true);
    wiring.markReady();

    await eventually(() => processes.created.length === 1 && processes.prompts.length === 1, "boot recovery delivery");
    const peerSessionId = processes.prompts[0]!.id;
    expect(processes.prompts[0]!.text).toContain("Continue after restart");
    expect(processes.hasRunningProcess(peerSessionId)).toBe(true);

    const pending = wiring.disposeRuntimes();
    await Promise.allSettled(pending);
    wiring.clearRuntimes();
    expect(processes.aborted).toContain(peerSessionId);
  });

  it("does not subscribe or expose tools when disabled", () => {
    const eventBridge = new FakeEventBridge();
    const wiring = createPiTeamWiring({
      mode: "disabled",
      resolvedRoles: roles,
      activeAgent: createActiveAgentRef(null),
      eventBridge,
      resolveModel: (raw) => raw,
      baseSubagentTools: ["read"],
      workspace,
    });
    expect(wiring.wired).toBe(false);
    expect(wiring.tools).toEqual({});
    expect(eventBridge.listeners.size).toBe(0);
  });
  it("auto-wakes the interactive creator, gates while busy and keeps managed peers working", async () => {
    const interactive = new FakeInteractiveSession();
    const { wiring, eventBridge, processes, activeAgent } = parentWiring({
      interactive: interactive.seam,
    });
    wiring.markReady();
    activeAgent.setForSession(interactive.id, "developer");
    const owner = toolContext(interactive.id, workspace);
    const team = await callTool(wiring.tools, "team_create", {
      name: "Live team",
      goal: "Collaborate with the interactive creator",
    }, owner) as TeamState;
    await callTool(wiring.tools, "team_add", {
      team_id: team.id,
      role_id: "designer",
    }, owner);
    await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "message",
      content: "Start design work",
    }, owner);
    await eventBridge.emit({
      type: "session.status",
      rawType: "test",
      properties: { sessionID: interactive.id, status: { type: "idle" } },
    });
    await eventually(() => processes.prompts.length === 1, "managed peer wake");
    const peerSessionId = processes.prompts[0]!.id;
    expect(processes.configs.get("designer")).toMatchObject({
      teamMember: true,
      teamWorkspace: workspace,
    });
    expect(activeAgent.get(peerSessionId)).toBe("designer");

    const peer = toolContext(peerSessionId, workspace);
    await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "message",
      content: "Design ready for review",
    }, peer);
    processes.finish(peerSessionId);
    await eventBridge.emit({
      type: "session.idle",
      rawType: "test",
      properties: { sessionID: peerSessionId },
    });
    await eventually(() => interactive.prompts.length === 1, "interactive creator wake");
    const marker = interactive.prompts[0]!.text;
    expect(marker.startsWith("[rolebox-team ")).toBe(true);
    expect(marker).toContain("Design ready for review");
    expect(interactive.prompts[0]!.noReply).toBe(false);
    expect(interactive.busy).toBe(true);

    const before = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
    expect(before.members[0]!.delivery).toBeDefined();
    expect(before.members[0]!.cursor).toBe(0);
    expect(before.turns).toBe(2);
    expect(before.events.some((event) =>
      event.type === "turn_completed" && event.sender === before.members[1]!.id)).toBe(true);
    expect(existsSync(join(workspace, ".rolebox", "pi-team-sessions", `${peerSessionId}.json`))).toBe(true);

    // Repeated idle events while the creator is busy must not duplicate the wake.
    await eventBridge.emit({
      type: "session.status",
      rawType: "test",
      properties: { sessionID: interactive.id, status: { type: "idle" } },
    });
    await eventBridge.emit({
      type: "session.idle",
      rawType: "test",
      properties: { sessionID: interactive.id },
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(interactive.prompts).toHaveLength(1);

    interactive.finish("Creator reviewed the design");
    await eventBridge.emit({
      type: "session.idle",
      rawType: "test",
      properties: { sessionID: interactive.id },
    });
    await eventually(async () => {
      const current = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
      return current.members[0]!.delivery === undefined &&
        current.members[0]!.cursor > 0 &&
        current.events.some((event) =>
          event.type === "turn_completed" && event.sender === current.members[0]!.id);
    }, "creator delivery acknowledgement");
    const after = await callTool(wiring.tools, "team_status", { team_id: team.id }, owner) as TeamState;
    expect(after.members[0]!.cursor).toBe(before.members[0]!.delivery!.throughSeq);
    expect(after.events.some((event) =>
      event.type === "member_failed" && event.sender === after.members[0]!.id)).toBe(false);
  });

});

describe("Pi team wiring — member mode", () => {
  it("shares the team store for send/status without starting a delivery loop", async () => {
    const storeSession = {
      async create() { return { id: "team-member-session", directory: workspace, title: "designer", version: "1", time: { created: 1, updated: 1 } }; },
      async prompt() { return { id: "prompt-1" }; },
      async status() { return { type: "idle" }; },
      async messages() { return []; },
      async abort() { return true; },
    } as unknown as ISessionClient;
    const seed = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: storeSession,
      roles: () => roles,
      canPollStatus: true,
    });
    const owner = { sessionID: "owner-session", agent: "developer" };
    const team = seed.create(owner, "Shared", "Work together");
    const member = seed.add(owner, team.id, "designer");
    seed.send(owner, team.id, { kind: "message", content: "Start work" });
    await seed.tick();
    const stored = seed.status(owner, team.id);
    expect(stored.members.find((entry) => entry.id === member.id)?.sessionId).toBe("team-member-session");
    await seed.dispose();

    const startSpy = vi.spyOn(TeamRuntime.prototype, "start");
    const eventBridge = new FakeEventBridge();
    const activeAgent = createActiveAgentRef("designer");
    const wiring = createPiTeamWiring({
      mode: "member",
      resolvedRoles: roles,
      activeAgent,
      eventBridge,
      resolveModel: (raw) => (raw === "default" ? "" : raw),
      baseSubagentTools: ["read"],
      workspace,
    });
    wiringCleanup(wiring);
    expect(wiring.wired).toBe(true);
    expect(wiring.memberMode).toBe(true);
    expect(Object.keys(wiring.tools).sort()).toEqual([...PI_TEAM_MEMBER_TOOLS].sort());
    expect(wiring.tools.team_create).toBeUndefined();
    expect(wiring.tools.team_resume).toBeUndefined();
    expect(eventBridge.listeners.size).toBe(0);
    wiring.markReady();
    expect(startSpy).not.toHaveBeenCalled();

    const memberContext = toolContext("team-member-session", workspace);
    const receipt = await callTool(wiring.tools, "team_send_event", {
      team_id: team.id,
      kind: "message",
      content: "Peer progress update",
    }, memberContext) as { sender: string; type: string };
    expect(receipt.type).toBe("message");
    expect(receipt.sender).toBe(member.id);
    const status = await callTool(wiring.tools, "team_status", { team_id: team.id }, memberContext) as TeamState;
    expect(status.events.some((event) => event.content === "Peer progress update")).toBe(true);
    await expect(callTool(wiring.tools, "team_status", { team_id: team.id }, toolContext("other-session", workspace)))
      .rejects.toThrow("not an active member");
    startSpy.mockRestore();
  });
});
