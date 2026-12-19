import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiTeamSessionAdapter, type PiTeamProcessAdapter } from "../../../../../src/platform/adapters/pi/session/team-session.ts";
import type { PiProcessAgentConfig } from "../../../../../src/platform/adapters/pi/session/process-session-types.ts";
import { readPiSessionHeader } from "../../../../../src/platform/adapters/pi/session/native-session.ts";
import type { Message, SessionInfo } from "../../../../../src/platform/types.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";
import { TeamRuntime } from "../../../../../src/team/runtime.ts";
import {
  PiInteractiveSessionTracker,
  type PiInteractiveSessionSeam,
} from "../../../../../src/platform/adapters/pi/session/interactive-session.ts";
import { createMockLogger } from "../../../../helpers/pi-mocks.ts";

const roles = ["developer", "designer", "reviewer"].map((id) => ({
  id,
  config: {
    name: id,
    description: `${id} role`,
    prompt: `You are the ${id}.`,
    model: `provider/${id}-model`,
  },
  prompt: `You are the ${id}.`,
  skills: [],
  functions: [],
  references: [],
  subagents: [],
})) as unknown as ResolvedRole[];

function message(role: string, text: string, finish?: string, extraInfo: Record<string, unknown> = {}): Message {
  return {
    info: {
      id: `${role}-${text.length}`,
      sessionID: "peer",
      role: role as Message["info"]["role"],
      time: { created: 1, ...(finish === undefined ? {} : { completed: 2 }) },
      ...(finish === undefined ? {} : { finish }),
      ...extraInfo,
    },
    parts: [{ id: `part-${role}`, sessionID: "peer", messageID: `msg-${role}`, type: "text", text }],
  } as unknown as Message;
}

function toolMessage(finish = "toolUse"): Message {
  return {
    info: { id: "assistant-tool", sessionID: "peer", role: "assistant", finish, time: { created: 1, completed: 2 } },
    parts: [{ id: "tool-call", sessionID: "peer", messageID: "assistant-tool", type: "tool", callID: "c1", tool: "bash", state: { status: "completed", input: {} } }],
  } as unknown as Message;
}

class FakeTeamProcessAdapter implements PiTeamProcessAdapter {
  readonly configs = new Map<string, PiProcessAgentConfig>();
  readonly sessions = new Map<string, { messages: Message[]; running: boolean }>();
  readonly created: Array<{ directory: string; agent?: string }> = [];
  readonly prompts: Array<{ id: string; agent?: string; text: string }> = [];
  readonly aborted: string[] = [];
  private nextId = 0;

  constructor(private readonly options: { emptyMessages?: boolean } = {}) {}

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
        message("user", `Task: ${text}`),
      );
    }
    return { id: `prompt-${this.prompts.length}` };
  }

  async messages(id: string): Promise<Message[]> {
    if (this.options.emptyMessages) return [];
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

  restoreSession(id: string, config?: PiProcessAgentConfig): boolean {
    if (this.sessions.has(id)) {
      if (config && !this.sessions.get(id)!.running) this.configs.set(id, config);
      return true;
    }
    this.sessions.set(id, { messages: [], running: false });
    if (config) this.configs.set(id, config);
    return true;
  }

  dropSession(id: string): boolean {
    if (this.sessions.get(id)?.running) return false;
    return this.sessions.delete(id);
  }

  async confirmStopped(): Promise<boolean> {
    return true;
  }

  finish(id: string, text = "Design ready", finish = "stop"): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error("missing fake session");
    session.running = false;
    session.messages.push(message("assistant", text, finish));
  }

  setMessages(id: string, messages: Message[]): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error("missing fake session");
    session.running = false;
    session.messages = messages;
  }
}

let workspace: string;
const adapters: PiTeamSessionAdapter[] = [];
const runtimes: TeamRuntime[] = [];

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-team-session-")));
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
  for (const adapter of adapters.splice(0)) await adapter.dispose();
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeAdapter(
  overrides: Partial<ConstructorParameters<typeof PiTeamSessionAdapter>[0]> = {},
  processes = new FakeTeamProcessAdapter(),
) {
  const selected = new Map<string, string | null>();
  const adapter = new PiTeamSessionAdapter({
    directory: workspace,
    processes,
    resolveRole: (roleId) => {
      const role = roles.find((candidate) => candidate.id === roleId);
      if (!role) return undefined;
      return {
        model: role.config.model ?? "default",
        tools: ["read", "team_send_event", "team_status", "team_list_roles"],
        systemPrompt: role.prompt,
      };
    },
    roleOf: (id) => selected.get(id),
    bindRole: (id, roleId) => {
      selected.set(id, roleId);
    },
    unbindRole: (id) => {
      selected.set(id, null);
    },
    ...overrides,
  });
  adapters.push(adapter);
  return { adapter, processes, selected };
}

describe("Pi team session adapter", () => {
  it("creates a peer with a durable descriptor, native session identity and role binding", async () => {
    const { adapter, processes, selected } = makeAdapter();
    expect(await adapter.create({ directory: workspace, agent: "designer" })).not.toBeNull();
    const session = await adapter.create({ directory: workspace, agent: "designer" });
    expect(session).not.toBeNull();
    expect(await adapter.create({ directory: workspace, agent: "missing" })).toBeNull();
    expect(await adapter.create({ directory: join(workspace, "other"), agent: "designer" })).toBeNull();

    expect(processes.created).toContainEqual({ directory: workspace, agent: "designer" });
    const config = processes.configs.get("designer");
    expect(config).toMatchObject({
      model: "provider/designer-model",
      systemPrompt: "You are the designer.",
      teamMember: true,
      teamWorkspace: workspace,
    });
    expect(config?.tools).toEqual(expect.arrayContaining(["read", "team_send_event", "team_status", "team_list_roles"]));
    expect(selected.get(session!.id)).toBe("designer");
    const descriptorPath = join(workspace, ".rolebox", "pi-team-sessions", `${session!.id}.json`);
    expect(existsSync(descriptorPath)).toBe(true);
    const nativePath = join(workspace, ".rolebox", "pi-sessions", "native", `${session!.id}.jsonl`);
    expect(readPiSessionHeader(nativePath)?.id).toBe(session!.id);
    expect(await adapter.observeActivity(session!.id)).toBe("idle");
    expect(adapter.memberAuthorized(session!.id, "designer")).toBe(true);
    expect(adapter.memberAuthorized(session!.id, "developer")).toBe(false);
    selected.set(session!.id, "developer");
    expect(adapter.memberAuthorized(session!.id, "designer")).toBe(false);
  });

  it("prompts with the assigned role and normalizes the Pi Task marker prefix", async () => {
    const { adapter, processes, selected } = makeAdapter();
    const session = (await adapter.create({ directory: workspace, agent: "designer" }))!;
    const delivery = "[rolebox-team delivery-1]\nTeam: team-1; member: m-1";
    expect(await adapter.prompt(session.id, {
      agent: "designer",
      parts: [{ type: "text", text: delivery }],
    })).toEqual({ id: "prompt-1" });
    expect(processes.prompts[0]).toMatchObject({ id: session.id, agent: "designer", text: delivery });
    const raw = (await processes.messages(session.id))[0]!;
    expect((raw.parts[0] as { text?: string }).text).toBe(`Task: ${delivery}`);
    const normalized = (await adapter.messages(session.id))[0]!;
    expect((normalized.parts[0] as { text?: string }).text?.startsWith("[rolebox-team delivery-1]")).toBe(true);

    selected.set(session.id, "developer");
    await expect(adapter.prompt(session.id, {
      agent: "designer",
      parts: [{ type: "text", text: "[rolebox-team delivery-2]" }],
    })).rejects.toThrow("active role changed");
    await expect(adapter.prepareResume(session.id, { agent: "designer" })).rejects.toThrow("active role changed");
  });

  it("derives activity from process liveness and transcript state", async () => {
    const { adapter, processes } = makeAdapter();
    const session = (await adapter.create({ directory: workspace, agent: "designer" }))!;
    expect(await adapter.observeActivity(session.id)).toBe("idle");
    await adapter.prompt(session.id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team d] go" }] });
    expect(await adapter.observeActivity(session.id)).toBe("running");
    expect(await adapter.status(session.id)).toEqual({ type: "busy" });

    processes.setMessages(session.id, [
      message("user", "Task: [rolebox-team d] go"),
      toolMessage(),
    ]);
    expect(await adapter.observeActivity(session.id)).toBe("interrupted");
    processes.setMessages(session.id, [message("user", "Task: [rolebox-team d] go")]);
    expect(await adapter.observeActivity(session.id)).toBe("interrupted");
    processes.setMessages(session.id, [
      message("user", "Task: [rolebox-team d] go"),
      message("assistant", "Design ready", "stop"),
    ]);
    expect(await adapter.observeActivity(session.id)).toBe("idle");
    expect(await adapter.status(session.id)).toEqual({ type: "idle" });
    expect(await adapter.observeActivity("unrelated-session")).toBe("unknown");
  });

  it("restores a peer after restart, prepares resume, and forgets its descriptor idempotently", async () => {
    const first = makeAdapter();
    const session = (await first.adapter.create({ directory: workspace, agent: "designer" }))!;
    await first.adapter.prompt(session.id, {
      agent: "designer",
      parts: [{ type: "text", text: "[rolebox-team original] go" }],
    });
    first.processes.finish(session.id);
    await first.adapter.dispose();
    adapters.splice(adapters.indexOf(first.adapter), 1);

    const processes = new FakeTeamProcessAdapter();
    const second = makeAdapter({}, processes);
    expect(await second.adapter.prepareResume(session.id, { agent: "designer" })).toBe(true);
    expect(processes.hasSession(session.id)).toBe(true);
    expect(await second.adapter.prompt(session.id, {
      agent: "designer",
      parts: [{ type: "text", text: "[rolebox-team resumed] next" }],
    })).toEqual({ id: "prompt-1" });

    expect(await second.adapter.abort(session.id)).toBe(true);
    await second.adapter.forget(session.id);
    expect(existsSync(join(workspace, ".rolebox", "pi-team-sessions", `${session.id}.json`))).toBe(false);
    await expect(second.adapter.forget(session.id)).resolves.toBeUndefined();
  });

  it("falls back to the native Pi session transcript when no sidecar record is present", async () => {
    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const processes = new FakeTeamProcessAdapter({ emptyMessages: true });
    const { adapter } = makeAdapter({}, processes);
    const session = (await adapter.create({ directory: workspace, agent: "designer" }))!;
    const nativePath = join(workspace, ".rolebox", "pi-sessions", "native", `${session.id}.jsonl`);
    const manager = SessionManager.open(nativePath);
    manager.appendMessage({ role: "user", content: "Task: [rolebox-team native] go", timestamp: 1000 } as never);
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Native answer" }],
      stopReason: "stop",
      timestamp: 2000,
    } as never);

    const messages = await adapter.messages(session.id);
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect((messages[0]!.parts[0] as { text?: string }).text?.startsWith("[rolebox-team native]")).toBe(true);
    expect(messages.at(-1)!.info.role).toBe("assistant");
  });

  it("pauses a runtime when a member's active role is switched", async () => {
    const { adapter, processes, selected } = makeAdapter();
    const runtime = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: adapter,
      roles: () => roles,
      canPollStatus: true,
      memberAuthorized: (member) =>
        !member.sessionId || adapter.memberAuthorized(member.sessionId, member.roleId),
    });
    runtimes.push(runtime);
    const owner = { sessionID: "owner-session", agent: "developer" };
    const team = runtime.create(owner, "Design", "Build the page");
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Prepare the design" });
    await runtime.tick();
    expect(processes.prompts).toHaveLength(1);
    const peerSessionId = processes.prompts[0]!.id;
    processes.finish(peerSessionId);
    await runtime.tick();
    const completed = runtime.status(owner, team.id);
    expect(completed.events.some((event) => event.type === "turn_completed")).toBe(true);

    selected.set(peerSessionId, "reviewer");
    await runtime.tick();
    const paused = runtime.status(owner, team.id);
    expect(paused.status).toBe("paused");
    expect(paused.members.find((member) => member.sessionId === peerSessionId)?.error)
      .toContain("no longer the assigned role");
  });
});


interface InteractiveDouble {
  sessionId: string | undefined;
  busy: boolean;
  role: string | null;
  messages: Message[];
  promptMode: "ok" | "null" | "throw";
  readonly prompts: Array<{ sessionId: string; text: string; noReply?: boolean }>;
  seam: PiInteractiveSessionSeam;
}

function makeInteractive(
  overrides: Partial<Pick<InteractiveDouble, "sessionId" | "busy" | "role" | "messages" | "promptMode">> = {},
): InteractiveDouble {
  const state: InteractiveDouble = {
    sessionId: overrides.sessionId ?? "owner-interactive",
    busy: overrides.busy ?? false,
    role: overrides.role === undefined ? "developer" : overrides.role,
    messages: overrides.messages ? [...overrides.messages] : [],
    promptMode: overrides.promptMode ?? "ok",
    prompts: [],
    seam: undefined as unknown as PiInteractiveSessionSeam,
  };
  const seam: PiInteractiveSessionSeam = {
    currentSessionId: () => state.sessionId,
    filePath: () => undefined,
    isBusy: (sessionId?: string) => {
      if (state.sessionId === undefined) return undefined;
      if (sessionId !== undefined && sessionId !== state.sessionId) return undefined;
      return state.busy;
    },
    activeAgent: () => state.role,
    messages: async () => [...state.messages],
    prompt: async (input) => {
      state.prompts.push({
        sessionId: input.sessionId,
        text: input.text,
        ...(input.noReply === undefined ? {} : { noReply: input.noReply }),
      });
      if (state.promptMode === "throw") throw new Error("host prompt failed");
      if (state.promptMode === "null") return null;
      state.messages.push(message("user", input.text));
      if (input.noReply !== true) state.busy = true;
      return { id: input.sessionId };
    },
  };
  state.seam = seam;
  return state;
}

interface InteractiveHostFixture {
  readonly entries: unknown[];
  readonly ctx: {
    sessionManager: {
      getSessionId: () => string;
      getEntries: () => unknown[];
    };
    hasUI: boolean;
    isIdle: () => boolean;
  };
  appendCustom(content: string): void;
  appendAssistant(text: string, stopReason?: string, errorMessage?: string): void;
}

function makeInteractiveHost(sessionId: string, isIdle: () => boolean): InteractiveHostFixture {
  const entries: unknown[] = [];
  let parentId: string | null = null;
  let seq = 0;
  const baseTime = Date.now();
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getEntries: () => [...entries],
    },
    hasUI: false,
    isIdle,
  };
  const push = (entry: Record<string, unknown>) => {
    const id = `e${++seq}`;
    entries.push({ id, parentId, timestamp: new Date(baseTime + seq).toISOString(), ...entry });
    parentId = id;
  };
  return {
    entries,
    ctx,
    appendCustom(content: string) {
      push({
        type: "custom_message",
        customType: "rolebox-team-delivery",
        content,
        display: true,
      });
    },
    appendAssistant(text: string, stopReason = "stop", errorMessage?: string) {
      push({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          stopReason,
          ...(errorMessage === undefined ? {} : { errorMessage }),
          timestamp: baseTime + seq,
          provider: "test",
          model: "test-model",
        },
      });
    },
  };
}

function interactiveRuntime(
  adapter: PiTeamSessionAdapter,
  ownerSessionId: string,
): { runtime: TeamRuntime; owner: { sessionID: string; agent: string } } {
  const runtime = new TeamRuntime({
    directory: workspace,
    platformId: "pi",
    session: adapter,
    roles: () => roles,
    canPollStatus: true,
    memberAuthorized: (member) =>
      !member.sessionId || adapter.memberAuthorized(member.sessionId, member.roleId),
  });
  runtimes.push(runtime);
  return { runtime, owner: { sessionID: ownerSessionId, agent: "developer" } };
}

describe("Pi team session adapter — interactive creator session", () => {
  it("handles interactive activity, messages and prompt injection without touching managed descriptors", async () => {
    const interactive = makeInteractive({
      messages: [message("user", "earlier user message")],
    });
    const { adapter, processes, selected } = makeAdapter({ interactive: interactive.seam });

    expect(await adapter.observeActivity(interactive.sessionId!)).toBe("idle");
    expect(await adapter.status(interactive.sessionId!)).toEqual({ type: "idle" });
    expect(await adapter.observeActivity(interactive.sessionId!, join(workspace, "other"))).toBe("unknown");
    expect(await adapter.observeActivity("unrelated-session")).toBe("unknown");

    const prompt = "[rolebox-team owner-delivery-1]\nTeam: team-1; member: owner";
    expect(await adapter.prompt(interactive.sessionId!, {
      agent: "developer",
      parts: [{ type: "text", text: prompt }],
      noReply: false,
    })).toEqual({ id: interactive.sessionId });
    expect(interactive.prompts).toEqual([{
      sessionId: interactive.sessionId,
      text: prompt,
      noReply: false,
    }]);
    expect(await adapter.observeActivity(interactive.sessionId!)).toBe("running");
    expect(await adapter.status(interactive.sessionId!)).toEqual({ type: "busy" });

    interactive.messages.push(message("assistant", "Owner reply", "stop"));
    const messages = await adapter.messages(interactive.sessionId!);
    expect(messages.length).toBeGreaterThanOrEqual(3);
    expect((messages[1]!.parts[0] as { text?: string }).text?.startsWith("[rolebox-team owner-delivery-1]")).toBe(true);
    expect(messages.at(-1)!.info.role).toBe("assistant");

    // Managed-only operations ignore/refuse the interactive id safely.
    expect(await adapter.prepareResume(interactive.sessionId!, { agent: "developer" })).toBe(false);
    expect(await adapter.abort(interactive.sessionId!)).toBe(false);
    await expect(adapter.forget(interactive.sessionId!)).resolves.toBeUndefined();
    expect(existsSync(join(workspace, ".rolebox", "pi-team-sessions", `${interactive.sessionId}.json`))).toBe(false);
    expect(processes.created).toEqual([]);

    expect(adapter.memberAuthorized(interactive.sessionId!, "developer")).toBe(true);
    selected.set(interactive.sessionId!, "designer");
    expect(adapter.memberAuthorized(interactive.sessionId!, "developer")).toBe(false);
    expect(adapter.memberAuthorized(interactive.sessionId!, "designer")).toBe(true);

    // Managed peers keep their descriptor/process behavior alongside the interactive seam.
    const peer = (await adapter.create({ directory: workspace, agent: "designer" }))!;
    expect(peer).not.toBeNull();
    expect(existsSync(join(workspace, ".rolebox", "pi-team-sessions", `${peer.id}.json`))).toBe(true);
    expect(await adapter.prompt(peer.id, {
      agent: "designer",
      parts: [{ type: "text", text: "[rolebox-team peer-delivery] go" }],
    })).toEqual({ id: "prompt-1" });
    expect(processes.prompts[0]).toMatchObject({ id: peer.id, agent: "designer" });
  });

  it("wakes the interactive creator, waits while busy, and acknowledges the delivery marker", async () => {
    const interactive = makeInteractive();
    const { adapter, processes } = makeAdapter({ interactive: interactive.seam });
    const runtime = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: adapter,
      roles: () => roles,
      canPollStatus: true,
      memberAuthorized: (member) =>
        !member.sessionId || adapter.memberAuthorized(member.sessionId, member.roleId),
    });
    runtimes.push(runtime);
    const owner = { sessionID: interactive.sessionId!, agent: "developer" };
    const team = runtime.create(owner, "Design", "Build the page");
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Start design work" });
    await runtime.tick();
    expect(processes.prompts).toHaveLength(1);
    const peerId = processes.prompts[0]!.id;
    expect(interactive.prompts).toHaveLength(0);

    const peer = { sessionID: peerId, agent: "designer" };
    runtime.send(peer, team.id, { kind: "message", content: "Design ready for review" });
    processes.finish(peerId);
    await runtime.tick();

    expect(interactive.prompts).toHaveLength(1);
    const deliveryText = interactive.prompts[0]!.text;
    expect(deliveryText.startsWith("[rolebox-team ")).toBe(true);
    expect(deliveryText).toContain(`Team: ${team.id}; member: ${runtime.status(owner, team.id).members[0]!.id}; goal: Build the page`);
    let state = runtime.status(owner, team.id);
    expect(state.members[0]!.delivery).toBeDefined();
    expect(state.members[0]!.cursor).toBe(0);
    expect(state.turns).toBe(2);
    expect(await adapter.observeActivity(interactive.sessionId!)).toBe("running");

    // A follow-up event while the interactive creator is busy must not wake it again.
    runtime.send(peer, team.id, { kind: "message", content: "Check contrast too" });
    await runtime.tick();
    expect(interactive.prompts).toHaveLength(1);
    expect(runtime.status(owner, team.id).members[0]!.delivery?.id).toBe(state.members[0]!.delivery?.id);

    // Settling the creator turn appends a final assistant message after the marker.
    interactive.busy = false;
    interactive.messages.push(message("assistant", "Owner reviewed the design", "stop"));
    await runtime.tick();
    state = runtime.status(owner, team.id);
    // The first delivery is acknowledged; the queued follow-up is then delivered once.
    expect(interactive.prompts).toHaveLength(2);
    expect(state.members[0]!.cursor).toBeGreaterThan(0);
    expect(state.events.some((event) =>
      event.type === "turn_completed" && event.sender === state.members[0]!.id)).toBe(true);
    expect(state.events.some((event) =>
      event.type === "turn_completed" && event.sender === state.members[1]!.id)).toBe(true);
  });

  it("pauses without corrupting state when interactive host delivery fails", async () => {
    const interactive = makeInteractive({ promptMode: "null" });
    const { adapter, processes } = makeAdapter({ interactive: interactive.seam });
    const runtime = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: adapter,
      roles: () => roles,
      canPollStatus: true,
      memberAuthorized: (member) =>
        !member.sessionId || adapter.memberAuthorized(member.sessionId, member.roleId),
    });
    runtimes.push(runtime);
    const owner = { sessionID: interactive.sessionId!, agent: "developer" };
    const team = runtime.create(owner, "Design", "Build the page");
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Start design work" });
    await runtime.tick();
    const peerId = processes.prompts[0]!.id;
    runtime.send({ sessionID: peerId, agent: "designer" }, team.id, {
      kind: "message",
      content: "Design ready for review",
    });
    processes.finish(peerId);
    await runtime.tick();

    expect(interactive.prompts).toHaveLength(1);
    const failed = runtime.status(owner, team.id);
    expect(failed.status).toBe("paused");
    expect(failed.members[0]!.cursor).toBe(0);
    expect(failed.members[0]!.error).toContain("Host did not confirm event delivery");
    expect(failed.events.some((event) =>
      event.type === "turn_completed" && event.sender === failed.members[0]!.id)).toBe(false);
    // A further tick does not duplicate the failed host call.
    await runtime.tick();
    expect(interactive.prompts).toHaveLength(1);
  });

  it("enforces the turn budget before waking the interactive creator", async () => {
    const interactive = makeInteractive();
    const { adapter, processes } = makeAdapter({ interactive: interactive.seam });
    const runtime = new TeamRuntime({
      directory: workspace,
      platformId: "pi",
      session: adapter,
      roles: () => roles,
      canPollStatus: true,
      memberAuthorized: (member) =>
        !member.sessionId || adapter.memberAuthorized(member.sessionId, member.roleId),
    });
    runtimes.push(runtime);
    const owner = { sessionID: interactive.sessionId!, agent: "developer" };
    const team = runtime.create(owner, "Design", "Build the page", 1);
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Start design work" });
    await runtime.tick();
    expect(runtime.status(owner, team.id).turns).toBe(1);
    const peerId = processes.prompts[0]!.id;
    processes.finish(peerId);
    await runtime.tick();
    runtime.send({ sessionID: peerId, agent: "designer" }, team.id, {
      kind: "message",
      content: "Design ready for review",
    });
    await runtime.tick();

    expect(interactive.prompts).toHaveLength(0);
    const exhausted = runtime.status(owner, team.id);
    expect(exhausted.status).toBe("paused");
    expect(exhausted.members[0]!.error).toBe("Team turn budget exhausted");
    expect(exhausted.members[0]!.cursor).toBe(0);
    expect(exhausted.turns).toBe(1);
  });

  it("refuses the interactive prompt when the tracked active role no longer matches", async () => {
    const interactive = makeInteractive({ role: "designer" });
    const { adapter } = makeAdapter({ interactive: interactive.seam });
    await expect(adapter.prompt(interactive.sessionId!, {
      agent: "developer",
      parts: [{ type: "text", text: "[rolebox-team peer-delivery] go" }],
    })).rejects.toThrow("active role changed");
    expect(interactive.prompts).toHaveLength(0);
  });

  it("pauses the team without prompting when the creator's active role changes before a peer wake", async () => {
    const interactive = makeInteractive();
    const { adapter, processes, selected } = makeAdapter({ interactive: interactive.seam });
    const ownerId = interactive.sessionId!;
    selected.set(ownerId, "developer");
    const { runtime, owner } = interactiveRuntime(adapter, ownerId);
    const team = runtime.create(owner, "Design", "Build the page");
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Start design work" });
    await runtime.tick();
    const peerId = processes.prompts[0]!.id;
    runtime.send({ sessionID: peerId, agent: "designer" }, team.id, {
      kind: "message",
      content: "Design ready for review",
    });
    processes.finish(peerId);

    // The interactive creator switches away from its team role before the wake.
    selected.set(ownerId, "designer");
    await runtime.tick();

    expect(interactive.prompts).toHaveLength(0);
    const state = runtime.status(owner, team.id);
    expect(state.status).toBe("paused");
    expect(state.members[0]!.cursor).toBe(0);
    expect(state.members[0]!.error).toContain("active role changed");
    expect(state.events.some((event) => event.type === "member_failed")).toBe(true);
  });

  it("does not reconcile, pause or re-deliver on a mid-retry agent_end from the interactive creator", async () => {
    const ownerId = "owner-retry";
    let hostIdle = true;
    const host = makeInteractiveHost(ownerId, () => hostIdle);
    let tracker!: PiInteractiveSessionTracker;
    const sendMessage = vi.fn((message: { content: string }) => {
      hostIdle = false;
      host.appendCustom(message.content);
      tracker.observe("agent_start", { type: "agent_start" }, host.ctx);
    });
    tracker = new PiInteractiveSessionTracker(
      { ctx: host.ctx, sendMessage },
      { log: createMockLogger(), confirmTimeoutMs: 200 },
    );
    const { adapter, processes } = makeAdapter({ interactive: tracker });
    const { runtime, owner } = interactiveRuntime(adapter, ownerId);
    const team = runtime.create(owner, "Design", "Build the page");
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Start design work" });
    await runtime.tick();
    const peerId = processes.prompts[0]!.id;
    runtime.send({ sessionID: peerId, agent: "designer" }, team.id, {
      kind: "message",
      content: "Design ready for review",
    });
    processes.finish(peerId);
    await runtime.tick();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const delivery = runtime.status(owner, team.id).members[0]!.delivery;
    expect(delivery).toBeDefined();
    expect(tracker.isBusy(ownerId)).toBe(true);

    // Auto-retry/compaction: the host emits extension agent_end (no willRetry)
    // while still busy and an error attempt is present in the transcript.
    host.appendAssistant("", "error", "transient provider error");
    tracker.observe("agent_end", { type: "agent_end", messages: [] }, host.ctx);
    expect(tracker.isBusy(ownerId)).toBe(true);
    expect(await adapter.observeActivity(ownerId)).toBe("running");
    await runtime.handleEvent({
      type: "session.idle",
      rawType: "agent_end",
      properties: { sessionID: ownerId },
    });
    await runtime.tick();

    const midRetry = runtime.status(owner, team.id);
    expect(midRetry.status).toBe("active");
    expect(midRetry.members[0]!.delivery?.id).toBe(delivery!.id);
    expect(midRetry.members[0]!.cursor).toBe(0);
    expect(midRetry.turns).toBe(2);
    expect(midRetry.events.some((event) => event.type === "member_failed")).toBe(false);
    expect(midRetry.events.some((event) =>
      event.type === "turn_completed" && event.sender === midRetry.members[0]!.id)).toBe(false);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Only the settled final assistant turn after the marker acknowledges it.
    host.appendAssistant("Owner reviewed the design", "stop");
    hostIdle = true;
    tracker.observe("agent_settled", { type: "agent_settled", aborted: false }, host.ctx);
    await runtime.handleEvent({
      type: "session.status",
      rawType: "agent_settled",
      properties: { sessionID: ownerId, status: "idle" },
    });
    const settled = runtime.status(owner, team.id);
    expect(settled.status).toBe("active");
    expect(settled.members[0]!.delivery).toBeUndefined();
    expect(settled.members[0]!.cursor).toBeGreaterThan(0);
    expect(settled.events.some((event) =>
      event.type === "turn_completed" && event.sender === settled.members[0]!.id)).toBe(true);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("pauses and keeps the cursor when the real tracker's void host call is never accepted", async () => {
    const ownerId = "owner-void";
    const host = makeInteractiveHost(ownerId, () => true);
    const sendMessage = vi.fn(() => undefined);
    const tracker = new PiInteractiveSessionTracker(
      { ctx: host.ctx, sendMessage },
      { log: createMockLogger(), confirmTimeoutMs: 20, confirmPollMs: 5 },
    );
    const { adapter, processes } = makeAdapter({ interactive: tracker });
    const { runtime, owner } = interactiveRuntime(adapter, ownerId);
    const team = runtime.create(owner, "Design", "Build the page");
    runtime.add(owner, team.id, "designer");
    runtime.send(owner, team.id, { kind: "message", content: "Start design work" });
    await runtime.tick();
    const peerId = processes.prompts[0]!.id;
    runtime.send({ sessionID: peerId, agent: "designer" }, team.id, {
      kind: "message",
      content: "Design ready for review",
    });
    processes.finish(peerId);
    await runtime.tick();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const failed = runtime.status(owner, team.id);
    expect(failed.status).toBe("paused");
    expect(failed.members[0]!.cursor).toBe(0);
    expect(failed.members[0]!.error).toContain("Host did not confirm event delivery");
    expect(failed.events.some((event) =>
      event.type === "turn_completed" && event.sender === failed.members[0]!.id)).toBe(false);
    await runtime.tick();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});
