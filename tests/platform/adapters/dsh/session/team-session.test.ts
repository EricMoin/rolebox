import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { createDshSession, mountDshSessionHost } from "../../../../helpers/dsh-session-host.ts";
import { MessageId } from "@deepseek-ai/dsh-llm";
import { DshTeamSessionAdapter, type DshTeamAgent, type DshTeamAgentHandle, type DshTeamAgentOptions, type DshTeamAgents } from "../../../../../src/platform/adapters/dsh/session/team-session.ts";
import type { DshSessionEventLike, DshSessionLike, DshSessionStoreLike } from "../../../../../src/platform/adapters/dsh/session/session.ts";
import { DshTeamSessionLease } from "../../../../../src/platform/adapters/dsh/session/team-session-lease.ts";
import { TeamRuntime } from "../../../../../src/team/runtime.ts";
import type { ResolvedRole } from "../../../../../src/types.ts";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type PendingPrompt = Omit<Parameters<DshTeamAgent["followup"]>[0], "source"> & { source: { kind: string; form?: string; summary?: string } };
type RequestHook = Parameters<NonNullable<NonNullable<DshTeamAgent["ctx"]>["on"]>>[1];

function fixture(existingDirectory?: string) {
  const directory = existingDirectory ?? mkdtempSync(join(tmpdir(), "rolebox-dsh-team-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const stored = new Map<string, DshSessionEventLike[]>();
  const sessions = new Map<string, DshSessionLike>();
  const agents = new Map<string, DshTeamAgent>();
  const roles = new Map<string, string | null>();
  const pending = new Map<string, PendingPrompt[]>();
  const requestHooks = new Map<string, RequestHook[]>();
  const created: Array<Parameters<DshTeamAgents["create"]>[0]> = [];
  const resumed: Array<Parameters<DshTeamAgents["resume"]>[0]> = [];
  const cleared: string[] = [];
  const attachCalls: string[] = [];
  const composeCalls: Array<string | undefined> = [];
  const mounted: Array<{ presetId: string; context: unknown }> = [];
  const contexts = new Map<string, unknown>();
  let attachAccepted = true;
  let composeAccepted = true;
  let mountAccepted = true;
  let flushAccepted = true;
  let cancellationAccepted = true;
  let disposalAccepted = true;
  let designerOptions: { provider?: string; model?: string } | undefined = { provider: "example-provider", model: "design-model" };
  let hookDisposals = 0;
  let flushCalls = 0;

  function makeSession(id: string, initial: readonly DshSessionEventLike[] = []): DshSessionLike {
    const events = structuredClone(initial) as DshSessionEventLike[];
    return { id, get seq() { return events.length; }, events, header: { cwd: directory }, deriveMessages: () => [],
      append(type, data) { const event = { type, data, seq: events.length, time: 100 + events.length }; events.push(event); return event; } };
  }
  function makeAgent(session: DshSessionLike) {
    let status: "idle" | "running" = "idle";
    pending.set(session.id, []);
    requestHooks.set(session.id, []);
    const agent: DshTeamAgent = { id: session.id, session, get status() { return status; },
      ctx: { on(_event, listener) {
        const hooks = requestHooks.get(session.id)!;
        hooks.push(listener);
        return () => {
          const index = hooks.indexOf(listener);
          if (index >= 0) hooks.splice(index, 1);
          hookDisposals++;
        };
      } },
      inbox: { get nextTurn() { return pending.get(session.id)!; }, nextStep: [],
        remove(messageId) { const messages = pending.get(session.id)!; const index = messages.findIndex(message => message.id === messageId);
          if (index < 0) return false; messages.splice(index, 1); cleared.push(session.id); return true; } },
      followup(message) { pending.get(session.id)!.push(message); status = "running"; },
      inject(message) { pending.get(session.id)!.push(message); },
      cancel(_cause, options) { if (cancellationAccepted) { if (!options?.keepInbox) pending.set(session.id, []); status = "idle"; } },
      async whenIdle() {},
    };
    return { agent, setIdle() { status = "idle"; } };
  }
  const idle = new Map<string, () => void>();
  async function dispose(id: string) {
    if (!disposalAccepted) throw new Error("Peer disposal failed");
    agents.delete(id);
    sessions.delete(id);
    requestHooks.delete(id);
  }
  const registry: DshTeamAgents = {
    get: id => agents.get(id),
    async create(options) {
      created.push(options);
      const session = makeSession(options.sessionId);
      const made = makeAgent(session);
      const context = { agentContextFor: session.id };
      contexts.set(session.id, context);
      await options.setup(context, made.agent);
      expect(roles.get(session.id)).toBe("designer");
      sessions.set(session.id, session);
      agents.set(session.id, made.agent);
      idle.set(session.id, made.setIdle);
      return { agent: made.agent, dispose: () => dispose(session.id) };
    },
    async resume(options) {
      resumed.push(options);
      const saved = stored.get(options.resumeSessionId);
      if (!saved) throw new Error("No persisted session");
      const session = makeSession(options.resumeSessionId, saved);
      let open = false;
      for (const event of saved) { if (event.type === "turn/start") open = true; if (event.type === "turn/end") open = false; }
      if (open) session.append("turn/end", { turn: 1, reason: { kind: "interrupted" } });
      const made = makeAgent(session);
      pending.get(session.id)!.push({ id: "stale", role: "user", content: [{ type: "text", text: "[rolebox-team stale] old queued turn" }],
        source: { kind: "rolebox", form: "notice", summary: "old" } });
      const context = { agentContextFor: session.id };
      contexts.set(session.id, context);
      await options.setup(context, made.agent);
      sessions.set(session.id, session);
      agents.set(session.id, made.agent);
      idle.set(session.id, made.setIdle);
      return { agent: made.agent, dispose: () => dispose(session.id) };
    },
  };
  const store: DshSessionStoreLike = {
    get: id => sessions.get(id), list: () => [...sessions.values()],
    create() { throw new Error("SessionStore.create must never execute team work"); },
    fork() { throw new Error("unused"); },
    async flush(session) {
      flushCalls++;
      if (!flushAccepted) return false;
      stored.set(session.id, structuredClone(session.events) as DshSessionEventLike[]);
      return true;
    },
  };
  const unbound: string[] = [];
  const options = { directory, sessions: store, agents: registry,
    bindRole(id: string, role: string) { roles.set(id, role); },
    unbindRole(id: string) { roles.delete(id); unbound.push(id); },
    roleOf(id: string) { return roles.get(id); },
    resolveRole(role: string) { return role === "designer" ? { agentOptions: designerOptions } : undefined; },
    async readExecutionEvents(id: string) { return stored.get(id); },
    async attachWorkspace(id: string) {
      attachCalls.push(id);
      if (!attachAccepted) throw new Error("Workspace registry unavailable");
    },
  };
  const composePeer = async (presetId: string | undefined) => {
    composeCalls.push(presetId);
    if (!composeAccepted) throw new Error("Agent preset registry unavailable");
    return { presetId: "standard", mount: async (context: unknown) => {
      if (!mountAccepted) throw new Error("Agent preset mount failed");
      mounted.push({ presetId: "standard", context });
    } };
  };
  const makeAdapter = (attach = true, compose = false) => {
    const adapter = new DshTeamSessionAdapter({ ...options,
      ...(attach ? {} : { attachWorkspace: undefined }),
      ...(compose ? { composePeer } : {}) });
    cleanups.push(() => adapter.dispose());
    return adapter;
  };
  function complete(id: string, reason = "completed") {
    const session = sessions.get(id)!;
    session.append("turn/start", { turn: 1 });
    for (const message of pending.get(id)!.splice(0)) session.append("user/message", message);
    session.append("assistant/message", { turn: 1, step: 1, stream: [], message: { id: `answer-${session.seq}`, role: "assistant",
      content: [{ type: "text", text: "Design ready" }], source: { kind: "model", provider: "example-provider", model: "design-model" } } });
    session.append("turn/end", { turn: 1, reason: { kind: reason } });
    idle.get(id)!();
  }
  async function requestOptions(id: string): Promise<DshTeamAgentOptions> {
    const selected = [...created, ...resumed].reverse().find(input => ("sessionId" in input ? input.sessionId : input.resumeSessionId) === id)?.agentOptions;
    const seed = async () => ({ ...selected });
    return requestHooks.get(id)!.reduceRight<() => Promise<DshTeamAgentOptions>>((next, listener) => () => listener({}, next), seed)();
  }
  return { directory, sessions, store, agents, registry, roles, unbound, pending, created, resumed, cleared, stored, makeAdapter, complete, requestOptions,
    attachCalls, composeCalls, mounted, contexts,
    hookDisposals: () => hookDisposals,
    flushCalls: () => flushCalls,
    requestHookCount: (id: string) => requestHooks.get(id)?.length ?? 0,
    setFlush(value: boolean) { flushAccepted = value; }, setCancellation(value: boolean) { cancellationAccepted = value; },
    setDisposal(value: boolean) { disposalAccepted = value; },
    setAttach(value: boolean) { attachAccepted = value; },
    setCompose(value: boolean) { composeAccepted = value; },
    setMount(value: boolean) { mountAccepted = value; },
    setRoleOptions(value: { provider?: string; model?: string } | undefined) { designerOptions = value; } };
}

describe("DSH team execution sessions", () => {
  it("creates a live peer with role/model configured before publication and durable acknowledgement", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    expect(await adapter.create({ directory: f.directory, agent: "designer--private" })).toBeNull();
    const session = await adapter.create({ directory: f.directory, agent: "designer" });
    expect(session).not.toBeNull();
    expect(f.created[0].agentOptions).toEqual({ provider: "example-provider", model: "design-model" });
    expect(f.created[0].meta).toEqual({ cwd: f.directory });
    expect(f.stored.has(session!.id)).toBe(true);
    expect(await adapter.status(session!.id)).toEqual({ type: "idle" });
  });

  it("attaches a created peer session to its workspace exactly once", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const session = await adapter.create({ directory: f.directory, agent: "designer" });

    expect(session).not.toBeNull();
    expect(f.attachCalls).toEqual([session!.id]);
  });

  it("does not fail peer creation when the host cannot attach it to a workspace", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    f.setAttach(false);

    const session = await adapter.create({ directory: f.directory, agent: "designer" });

    expect(session).not.toBeNull();
    expect(f.stored.has(session!.id)).toBe(true);
  });

  it("resolves workspace attachment when the host has no grouping accounting", async () => {
    const f = fixture(); const adapter = f.makeAdapter(false);

    await expect(adapter.attachWorkspace("rolebox-team-00000000-0000-0000-0000-000000000000")).resolves.toBeUndefined();
    expect(f.attachCalls).toEqual([]);
  });

  it("composes a created peer with the host default preset before creation returns", async () => {
    const f = fixture(); const adapter = f.makeAdapter(true, true);
    const session = await adapter.create({ directory: f.directory, agent: "designer" });

    expect(session).not.toBeNull();
    expect(f.composeCalls).toEqual([undefined]);
    expect(f.created[0].meta).toEqual({ cwd: f.directory, agentPreset: "standard" });
    expect(JSON.parse(readFileSync(join(f.directory, ".rolebox", "team-sessions", `${session!.id}.json`), "utf8")).agentPreset)
      .toBe("standard");
    expect(f.mounted).toEqual([{ presetId: "standard", context: f.contexts.get(session!.id) }]);
  });

  it("resumes a peer with its recorded preset and mounts it", async () => {
    const f = fixture(); const first = f.makeAdapter(true, true);
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    await first.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    f.complete(id); await first.messages(id); await first.dispose();
    const restored = f.makeAdapter(true, true);

    await restored.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team second]" }] });

    expect(f.composeCalls).toEqual([undefined, "standard"]);
    expect(f.mounted.map(entry => entry.presetId)).toEqual(["standard", "standard"]);
    expect(f.mounted[1].context).toBe(f.contexts.get(id));
    expect(f.resumed).toHaveLength(1);
  });

  it("persists the resolved preset into a descriptor created before presets existed", async () => {
    const f = fixture(); const first = f.makeAdapter(true, false);
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    expect(JSON.parse(readFileSync(path, "utf8")).agentPreset).toBeUndefined();
    await first.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    f.complete(id); await first.messages(id); await first.dispose();
    const restored = f.makeAdapter(true, true);

    await restored.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team second]" }] });

    expect(f.composeCalls).toEqual([undefined]);
    expect(f.resumed).toHaveLength(1);
    expect(JSON.parse(readFileSync(path, "utf8")).agentPreset).toBe("standard");
  });

  it("rejects a descriptor whose agent preset is not a non-empty string", async () => {
    const f = fixture(); const adapter = f.makeAdapter(true, true);
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    const descriptor = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

    for (const agentPreset of ["", 7, null]) {
      writeFileSync(path, JSON.stringify({ ...descriptor, agentPreset }));
      await expect(adapter.status(id)).rejects.toThrow("Invalid DSH team session descriptor");
    }
  });

  it("fails peer creation when the host composition rejects or its mount fails", async () => {
    const f = fixture();
    f.setCompose(false);
    const adapter = f.makeAdapter(true, true);

    await expect(adapter.create({ directory: f.directory, agent: "designer" }))
      .rejects.toThrow("Agent preset registry unavailable");
    expect(f.sessions.size).toBe(0);
    expect(f.stored.size).toBe(0);

    f.setCompose(true); f.setMount(false);
    await expect(adapter.create({ directory: f.directory, agent: "designer" })).rejects.toThrow("Agent preset mount failed");
    expect(f.sessions.size).toBe(0);
    expect(f.stored.size).toBe(0);
  });

  it("removes a failed peer's descriptor and role binding and allows a clean retry", async () => {
    const f = fixture();
    f.setMount(false);
    const adapter = f.makeAdapter(true, true);

    await expect(adapter.create({ directory: f.directory, agent: "designer" })).rejects.toThrow("Agent preset mount failed");
    const failedId = f.created[0].sessionId;
    expect(existsSync(join(f.directory, ".rolebox", "team-sessions", `${failedId}.json`))).toBe(false);
    expect(f.roles.has(failedId)).toBe(false);
    expect(f.unbound).toContain(failedId);
    expect(f.sessions.has(failedId)).toBe(false);

    f.setMount(true);
    const session = await adapter.create({ directory: f.directory, agent: "designer" });
    expect(session).not.toBeNull();
    expect(f.roles.get(session!.id)).toBe("designer");
  });

  it("rolls back a role binding through the disposer returned by bindRole", async () => {
    const f = fixture();
    const roles = new Map<string, string>();
    let rollbackCalls = 0;
    let capturedId = "";
    const agents: DshTeamAgents = {
      get: () => undefined,
      async create(input) {
        capturedId = input.sessionId;
        await input.setup({}, {
          id: input.sessionId,
          session: { id: input.sessionId, events: [], header: { cwd: f.directory } },
        } as unknown as DshTeamAgent);
        throw new Error("Host create failed after setup");
      },
      async resume() { throw new Error("unused"); },
    };
    const adapter = new DshTeamSessionAdapter({
      directory: f.directory, sessions: f.store, agents,
      bindRole(id, role) {
        roles.set(id, role);
        return () => { roles.delete(id); rollbackCalls++; };
      },
      resolveRole(role) { return role === "designer" ? { agentOptions: { provider: "p", model: "m" } } : undefined; },
      readExecutionEvents: async () => undefined,
    });
    cleanups.push(() => adapter.dispose());

    await expect(adapter.create({ directory: f.directory, agent: "designer" }))
      .rejects.toThrow("Host create failed after setup");
    expect(roles.size).toBe(0);
    expect(rollbackCalls).toBe(1);
    expect(capturedId).toMatch(/^rolebox-team-/);
    expect(existsSync(join(f.directory, ".rolebox", "team-sessions", `${capturedId}.json`))).toBe(false);
  });

  it("rejects a hanging host create after the setup timeout and disposes a late handle", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      let capturedSignal: AbortSignal | undefined;
      let capturedId = "";
      let resolveLate!: (handle: DshTeamAgentHandle) => void;
      const agents: DshTeamAgents = {
        get: () => undefined,
        create(input) {
          capturedId = input.sessionId;
          capturedSignal = input.signal;
          return new Promise<DshTeamAgentHandle>(resolve => { resolveLate = resolve; });
        },
        async resume() { throw new Error("unused"); },
      };
      const adapter = new DshTeamSessionAdapter({
        directory: f.directory, sessions: f.store, agents,
        bindRole(id, role) { f.roles.set(id, role); },
        roleOf(id) { return f.roles.get(id); },
        resolveRole(role) { return role === "designer" ? { agentOptions: { provider: "p", model: "m" } } : undefined; },
        readExecutionEvents: async () => undefined,
      });
      cleanups.push(() => adapter.dispose());

      const creation = adapter.create({ directory: f.directory, agent: "designer" });
      const rejected = expect(creation).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(25_000);
      await rejected;
      expect(capturedSignal?.aborted).toBe(true);
      expect(existsSync(join(f.directory, ".rolebox", "team-sessions", `${capturedId}.json`))).toBe(false);

      let lateDisposals = 0;
      resolveLate({ agent: {} as DshTeamAgent, dispose: async () => { lateDisposals++; } });
      await vi.advanceTimersByTimeAsync(0);
      expect(lateDisposals).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("queues separate waking turns and preserves only actually claimed delivery markers", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const text = "[rolebox-team delivery-1]\nPrepare a design";
    const receipt = await adapter.prompt(id, { agent: "designer", noReply: false, parts: [{ type: "text", text }] });
    expect(receipt?.id).toBe(f.pending.get(id)![0].id);
    expect(await adapter.status(id)).toEqual({ type: "busy" });
    expect(await adapter.messages(id)).toEqual([]);
    f.complete(id);
    const messages = await adapter.messages(id);
    expect(messages.find(message => message.info.id === receipt!.id)?.parts[0]).toMatchObject({ type: "text", text });
    expect(messages.at(-1)?.info).toMatchObject({ role: "idle", finish: "succeeded" });
    expect(messages.at(-2)?.parts[0]).toMatchObject({ type: "text", text: "Design ready" });
    await adapter.prompt(id, { noReply: true, parts: [{ type: "text", text: "context only" }] });
    expect(await adapter.status(id)).toEqual({ type: "idle" });
  });

  it("reads cold history without execution, then restores the same peer and configured model", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    await first.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    f.complete(id); await first.messages(id); await first.dispose();
    const restored = f.makeAdapter();
    expect(await restored.status(id)).toEqual({ type: "idle" });
    expect((await restored.get(id))?.id).toBe(id);
    expect((await restored.messages(id)).at(-1)?.info.finish).toBe("succeeded");
    expect(f.resumed).toHaveLength(0);
    await restored.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team second]" }] });
    expect(f.resumed).toHaveLength(1);
    expect(f.resumed[0].resumeSessionId).toBe(id);
    expect(f.resumed[0].agentOptions).toEqual(f.created[0].agentOptions);
    expect(f.pending.get(id)).toHaveLength(1);
    expect(f.pending.get(id)![0].content[0].text).toBe("[rolebox-team second]");
    expect(f.created).toHaveLength(1);
    expect(await restored.status("user-session-not-restored")).toBeNull();
    expect(await restored.prompt("user-session-not-restored", { parts: [{ type: "text", text: "wake" }] })).toBeNull();
    expect(await restored.abort("user-session-not-restored")).toBe(false);
    expect(f.resumed).toHaveLength(1);
  });

  it("repairs a crash-interrupted peer only under explicit cancellation, preserving a failed outcome", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    f.sessions.get(id)!.append("turn/start", { turn: 1 });
    await first.messages(id); await first.dispose();
    const restored = f.makeAdapter();
    expect(await restored.status(id)).toEqual({ type: "busy" });
    expect(f.resumed).toHaveLength(0);
    expect(await restored.abort(id)).toBe(true);
    expect(f.resumed).toHaveLength(1);
    expect((await restored.messages(id)).at(-1)?.info).toMatchObject({ role: "idle", finish: "interrupted" });
    expect(f.pending.get(id)).toEqual([]);
  });

  it("observes disconnected open turns without restoring or changing their history", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    expect(await first.observeActivity(id)).toBe("idle");
    await first.prompt(id, { parts: [{ type: "text", text: "[rolebox-team initial]" }] });
    expect(await first.observeActivity(id)).toBe("running");
    f.sessions.get(id)!.append("turn/start", { turn: 1 });
    await first.messages(id);
    await first.dispose();
    const restored = f.makeAdapter();
    const saved = structuredClone(f.stored.get(id));

    expect(await restored.observeActivity(id)).toBe("interrupted");
    expect(await restored.status(id)).toEqual({ type: "busy" });
    expect(await restored.observeActivity("unknown-session")).toBe("unknown");
    expect(await restored.observeActivity(id, join(f.directory, "other"))).toBe("unknown");
    expect(f.stored.get(id)).toEqual(saved);
    expect(f.resumed).toEqual([]);
    expect(f.agents.has(id)).toBe(false);
  });

  it("explicitly restores a disconnected peer in its existing session without replaying work", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    f.sessions.get(id)!.append("turn/start", { turn: 1 });
    await first.messages(id);
    await first.dispose();
    f.roles.delete(id);
    const restored = f.makeAdapter();

    expect(restored.memberAuthorized(id, "designer")).toBe(true);
    expect(restored.memberAuthorized(id, "developer")).toBe(false);
    expect(await restored.prepareResume(id, { agent: "designer" })).toBe(true);
    expect(f.resumed).toHaveLength(1);
    expect(f.resumed[0].resumeSessionId).toBe(id);
    expect(f.created).toHaveLength(1);
    expect(f.roles.get(id)).toBe("designer");
    expect(f.pending.get(id)).toEqual([]);
    expect(await restored.observeActivity(id)).toBe("idle");
    expect((await restored.messages(id)).at(-1)?.info.finish).toBe("interrupted");
    expect(await restored.prepareResume("user-session", { agent: "designer" })).toBe(false);
  });

  it("preserves a running resident and user input during explicit resume preparation", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const original = f.agents.get(id);
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team running]" }] });
    const userMessage = { id: "user-pending", role: "user", content: [{ type: "text", text: "Keep this input" }],
      source: { kind: "user" } } satisfies PendingPrompt;
    f.pending.get(id)!.push(userMessage);
    const pending = [...f.pending.get(id)!];
    f.setRoleOptions({ provider: "example-provider", model: "new-model" });

    expect(await adapter.prepareResume(id, { agent: "designer" })).toBe(true);
    expect(f.agents.get(id)).toBe(original);
    expect(await adapter.observeActivity(id)).toBe("running");
    expect(f.pending.get(id)).toEqual(pending);
    expect(f.resumed).toEqual([]);
    expect(await f.requestOptions(id)).toMatchObject({ model: "design-model" });
  });

  it("does not restore peers owned by another live host", async () => {
    const f = fixture(); const owner = f.makeAdapter(); const observer = f.makeAdapter();
    const id = (await owner.create({ directory: f.directory, agent: "designer" }))!.id;
    expect(await observer.observeActivity(id)).toBe("running");
    await expect(observer.prepareResume(id, { agent: "designer" })).rejects.toThrow("another running host");
    expect(f.resumed).toEqual([]);
    expect(await owner.observeActivity(id)).toBe("idle");
  });

  it("recognizes a remote-owned peer's role without acquiring its session", async () => {
    const f = fixture(); const owner = f.makeAdapter();
    const id = (await owner.create({ directory: f.directory, agent: "designer" }))!.id;
    const observer = new DshTeamSessionAdapter({
      directory: f.directory, sessions: f.store, agents: { ...f.registry, get: () => undefined },
      bindRole() { throw new Error("Observer must not bind a remote peer"); },
      roleOf: () => undefined,
      resolveRole: () => ({ agentOptions: { provider: "example-provider", model: "design-model" } }),
      readExecutionEvents: async sessionId => f.stored.get(sessionId),
    });
    cleanups.push(() => observer.dispose());

    expect(observer.memberAuthorized(id, "designer")).toBe(true);
    expect(observer.memberAuthorized(id, "developer")).toBe(false);
    expect(await observer.observeActivity(id)).toBe("running");
    await expect(observer.prepareResume(id, { agent: "designer" })).rejects.toThrow("another running host");
    expect(await observer.abort(id)).toBe(false);
    expect(f.resumed).toEqual([]);
    expect(await owner.observeActivity(id)).toBe("idle");
  });

  it("preserves explicit role changes on cold peers and missing bindings on resident peers", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    f.roles.delete(id);
    expect(first.memberAuthorized(id, "designer")).toBe(false);
    await expect(first.prepareResume(id, { agent: "designer" })).rejects.toThrow("active role changed");
    await first.dispose();
    const restored = f.makeAdapter();
    for (const selected of ["developer", null]) {
      f.roles.set(id, selected);
      expect(restored.memberAuthorized(id, "designer")).toBe(false);
      await expect(restored.prepareResume(id, { agent: "designer" })).rejects.toThrow("active role changed");
      await expect(restored.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team retry]" }] }))
        .rejects.toThrow("active role changed");
      expect(f.roles.get(id)).toBe(selected);
    }
    expect(f.resumed).toEqual([]);
  });

  it("resumes a disconnected team member with no delivery through its existing session", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const creator = { sessionID: "owner", agent: "developer" };
    const roles = ["developer", "designer"].map(id => ({ id, config: { name: id } })) as ResolvedRole[];
    const makeRuntime = (session: DshTeamSessionAdapter) => {
      const runtime = new TeamRuntime({ directory: f.directory, platformId: "dsh", session, roles: () => roles,
        canPollStatus: true, memberAuthorized: member => !member.sessionId || session.memberAuthorized(member.sessionId, member.roleId) });
      cleanups.push(() => runtime.dispose());
      return runtime;
    };
    const origin = makeRuntime(first);
    const team = origin.create(creator, "Build", "Prepare the design");
    const member = origin.add(creator, team.id, "designer");
    origin.send(creator, team.id, { kind: "message", content: "Prepare the first design" });
    await origin.tick();
    const id = origin.status(creator, team.id).members.find(item => item.id === member.id)!.sessionId!;
    f.complete(id, "error");
    await origin.tick();
    expect(origin.status(creator, team.id).members.find(item => item.id === member.id)?.delivery).toBeUndefined();
    f.sessions.get(id)!.append("turn/start", { turn: 2 });
    await first.messages(id);
    await origin.dispose();
    await first.dispose();
    f.roles.delete(id);

    const session = f.makeAdapter();
    const restored = makeRuntime(session);
    expect(await session.observeActivity(id)).toBe("interrupted");
    await restored.resume(creator, team.id);
    await restored.tick();

    expect(f.resumed).toHaveLength(1);
    expect(f.resumed[0].resumeSessionId).toBe(id);
    expect(f.created).toHaveLength(1);
    expect(restored.status(creator, team.id).status).toBe("active");
    expect(restored.status(creator, team.id).members.find(item => item.id === member.id)?.sessionId).toBe(id);
    expect(f.pending.get(id)).toHaveLength(1);
  });

  it("does not acknowledge unconfirmed cancellation or durability", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    await adapter.prompt(id, { parts: [{ type: "text", text: "start" }] });
    f.setCancellation(false);
    expect(await adapter.abort(id)).toBe(false);
    f.setCancellation(true); f.setFlush(false);
    expect(await adapter.abort(id)).toBe(false);
    // Reads degrade to the in-memory transcript; writes still require durability.
    await expect(adapter.messages(id)).resolves.toEqual(expect.any(Array));
    await expect(adapter.prompt(id, { parts: [{ type: "text", text: "again" }] })).rejects.toThrow("durable team session storage");
  });

  it("preserves non-team input while cancelling the managed peer", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team pending]" }] });
    const userMessage = { id: "user-pending", role: "user", content: [{ type: "text", text: "Please also review this" }], source: { kind: "user" } } satisfies PendingPrompt;
    f.pending.get(id)!.push(userMessage);
    expect(await adapter.abort(id)).toBe(true);
    expect(f.pending.get(id)).toEqual([userMessage]);
  });

  it("holds residency across idle turns so another host cannot recreate the same peer", async () => {
    const f = fixture(); const first = f.makeAdapter(); const second = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    expect(await second.status(id)).toEqual({ type: "busy" });
    await expect(second.prompt(id, { parts: [{ type: "text", text: "race" }] })).rejects.toThrow("another running host");
    expect(await second.abort(id)).toBe(false);
    await first.dispose();
    await second.prompt(id, { parts: [{ type: "text", text: "accepted after release" }] });
    expect(f.resumed).toHaveLength(1);
  });

  it("refuses delivery after the peer's effective working directory changes", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    f.sessions.get(id)!.append("working-directory/change", { cwd: join(f.directory, "another-project") });
    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team workspace-change]" }] })).toBeNull();
    expect(f.pending.get(id)).toEqual([]);
  });

  it("delivers to a creator session whose recorded cwd reaches the adapter's real workspace through a symlink", async () => {
    // The benchmark runner creates trial workspaces with mkdtemp and wires the
    // team adapter with the realpath'd workspace, while the host may record the
    // session cwd through the symlinked path. A creator misclassified as foreign
    // silently drops team delivery and pauses the team.
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-dsh-team-link-")));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const workspace = join(parent, "workspace"); mkdirSync(workspace);
    const link = join(parent, "linked-workspace"); symlinkSync(workspace, link, "dir");
    const f = fixture(workspace); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: workspace, agent: "designer" }))!.id;
    (f.sessions.get(id) as unknown as { header?: { cwd?: string } }).header = { cwd: link };

    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team symlinked creator]" }] })).not.toBeNull();
    expect(f.pending.get(id)!.map(message => message.content)).toEqual([[{ type: "text", text: "[rolebox-team symlinked creator]" }]]);
    expect(await adapter.prepareResume(id, { agent: "designer" })).toBe(true);
  });

  it("still refuses a symlinked cwd that resolves to a different workspace", async () => {
    const parent = realpathSync(mkdtempSync(join(tmpdir(), "rolebox-dsh-team-link-foreign-")));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const workspace = join(parent, "workspace"); mkdirSync(workspace);
    const foreign = join(parent, "foreign"); mkdirSync(foreign);
    const foreignLink = join(parent, "foreign-link"); symlinkSync(foreign, foreignLink, "dir");
    const dangling = join(parent, "dangling-link"); symlinkSync(join(parent, "missing"), dangling, "dir");
    const f = fixture(workspace); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: workspace, agent: "designer" }))!.id;
    const session = f.sessions.get(id) as unknown as { header?: { cwd?: string } };

    session.header = { cwd: foreignLink };
    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team foreign-link]" }] })).toBeNull();
    expect(f.pending.get(id)).toEqual([]);
    session.header = { cwd: dangling };
    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team dangling-link]" }] })).toBeNull();
    expect(f.pending.get(id)).toEqual([]);
    expect(await adapter.prepareResume(id, { agent: "designer" })).toBe(false);
  });

  it("keeps the workspace when a malformed trailing directory change falls back to the header cwd", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    f.sessions.get(id)!.append("working-directory/change", { cwd: "" });
    expect(await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team malformed-change]" }] })).not.toBeNull();
  });

  it("rejects a peer with no working directory instead of resolving it to process.cwd()", async () => {
    const temp = mkdtempSync(join(tmpdir(), "rolebox-dsh-team-cwd-"));
    cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
    const previousCwd = process.cwd();
    try {
      process.chdir(temp);
      const cwd = process.cwd();
      const f = fixture(cwd);
      const adapter = f.makeAdapter();
      const id = (await adapter.create({ directory: cwd, agent: "designer" }))!.id;
      const session = f.sessions.get(id) as unknown as { header?: { cwd?: string } };
      session.header = {};
      expect(await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team missing-workspace]" }] })).toBeNull();
      expect(f.pending.get(id)).toEqual([]);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it("refuses a resident peer after a user role change without replacing the user's selection", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    f.roles.set(id, "developer");
    await expect(adapter.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team role-change]" }] }))
      .rejects.toThrow("active role changed");
    expect(f.roles.get(id)).toBe("developer");
    expect(f.pending.get(id)).toEqual([]);
    expect(await adapter.abort(id)).toBe(true);
  });

  it("repairs an existing peer with the role's current options on the next resume", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    await first.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    f.complete(id); await first.messages(id); await first.dispose();
    const descriptorPath = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    expect(JSON.parse(readFileSync(descriptorPath, "utf8")).agentOptions).toEqual({ provider: "example-provider", model: "design-model" });

    f.setRoleOptions({ provider: "example-provider", model: "repaired-model" });
    const restored = f.makeAdapter();
    await restored.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team second]" }] });

    expect(f.resumed[0].agentOptions).toEqual({ provider: "example-provider", model: "repaired-model" });
    expect(JSON.parse(readFileSync(descriptorPath, "utf8")).agentOptions).toEqual({ provider: "example-provider", model: "repaired-model" });
  });

  it("updates idle resident requests with the current model and preserves history", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    f.complete(id);
    const history = await adapter.messages(id);
    const original = f.agents.get(id);
    f.setRoleOptions({ provider: "example-provider", model: "repaired-model" });

    await Promise.all(["second", "third"].map(delivery => adapter.prompt(id, {
      agent: "designer", parts: [{ type: "text", text: `[rolebox-team ${delivery}]` }],
    })));

    expect(f.created).toHaveLength(1);
    expect(f.resumed).toHaveLength(0);
    expect(await f.requestOptions(id)).toMatchObject({ provider: "example-provider", model: "repaired-model" });
    expect(f.agents.get(id)).toBe(original);
    expect((await adapter.messages(id)).slice(0, history.length)).toEqual(history);
    expect(f.pending.get(id)!.map(message => message.content[0].text)).toEqual(["[rolebox-team second]", "[rolebox-team third]"]);
  });

  it("defers resident model changes until idle without interrupting its running turn", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    const original = f.agents.get(id);
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    f.setRoleOptions({ provider: "example-provider", model: "repaired-model" });
    const input = { agent: "designer", parts: [{ type: "text" as const, text: "[rolebox-team retry]" }] };

    await expect(adapter.prompt(id, input)).rejects.toThrow("idle");
    expect(f.agents.get(id)).toBe(original);
    expect(await adapter.status(id)).toEqual({ type: "busy" });
    expect(JSON.parse(readFileSync(path, "utf8")).agentOptions.model).toBe("design-model");
    f.complete(id);
    await adapter.prompt(id, input);
    expect(f.resumed).toHaveLength(0);
    expect(f.agents.get(id)).toBe(original);
    expect(await f.requestOptions(id)).toMatchObject({ model: "repaired-model" });
  });

  it("does not rewrite another host's descriptor when a model change is rejected", async () => {
    const f = fixture(); const owner = f.makeAdapter(); const other = f.makeAdapter();
    const id = (await owner.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    f.setRoleOptions({ provider: "example-provider", model: "repaired-model" });

    await expect(other.prompt(id, { parts: [{ type: "text", text: "[rolebox-team rejected]" }] }))
      .rejects.toThrow("another running host");
    expect(JSON.parse(readFileSync(path, "utf8")).agentOptions.model).toBe("design-model");
    await owner.prompt(id, { parts: [{ type: "text", text: "[rolebox-team accepted]" }] });
    expect(f.resumed).toHaveLength(0);
    expect(await f.requestOptions(id)).toMatchObject({ model: "repaired-model" });
  });

  it("refuses a peer whose role lost its usable provider/model", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    await first.prompt(id, { parts: [{ type: "text", text: "[rolebox-team first]" }] });
    f.complete(id); await first.messages(id); await first.dispose();

    f.setRoleOptions(undefined);
    const restored = f.makeAdapter();
    await expect(restored.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team second]" }] }))
      .rejects.toThrow('role "designer" has no usable provider/model');
    expect(f.resumed).toHaveLength(0);
  });

  it("forgets a removed peer's descriptor, handle and lease but never a user session", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const descriptorPath = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    expect(existsSync(descriptorPath)).toBe(true);

    await adapter.forget(id);

    expect(existsSync(descriptorPath)).toBe(false);
    expect(f.agents.has(id)).toBe(false);
    // The role can join a team again as a fresh peer.
    expect(await adapter.create({ directory: f.directory, agent: "designer" })).not.toBeNull();
    await expect(adapter.forget("user-session-not-restored")).resolves.toBeUndefined();
  });

  it("preserves a foreign peer's descriptor and lease until its owner releases it", async () => {
    const f = fixture(); const owner = f.makeAdapter(); const other = f.makeAdapter();
    const id = (await owner.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);

    await other.forget(id);
    expect(existsSync(path)).toBe(true);
    expect(f.agents.has(id)).toBe(true);
    expect(await other.status(id)).toEqual({ type: "busy" });
    await owner.forget(id);
    expect(existsSync(path)).toBe(false);
    expect(f.agents.has(id)).toBe(false);
  });

  it("releases the peer lease on a failed forget while keeping descriptor and handle for retry", async () => {
    const f = fixture(); const first = f.makeAdapter();
    const id = (await first.create({ directory: f.directory, agent: "designer" }))!.id;
    await first.dispose();
    const handle = await f.registry.resume({ resumeSessionId: id, setup() {}, signal: new AbortController().signal });
    cleanups.push(() => handle.dispose());
    const adapter = f.makeAdapter();
    const lease = new DshTeamSessionLease(f.directory);
    cleanups.push(() => lease.dispose());
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    f.setFlush(false);

    await expect(adapter.forget(id)).rejects.toThrow("durable team session storage");
    expect(existsSync(path)).toBe(true);
    expect(f.agents.get(id)).toBe(handle.agent);
    // The failed path released the lease so another process may resume it.
    expect(lease.acquire(id)).toBe(true);
    lease.release(id);
    f.setFlush(true);
    await adapter.forget(id);

    expect(existsSync(path)).toBe(false);
    expect(f.agents.get(id)).toBe(handle.agent);
    expect(f.pending.get(id)).toEqual([]);
    expect(lease.acquire(id)).toBe(true);
    lease.release(id);
  });

  it("releases the lease but keeps descriptor and handle when disposal fails so cleanup can retry", async () => {
    const f = fixture(); const owner = f.makeAdapter();
    const id = (await owner.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    f.setDisposal(false);
    const probe = new DshTeamSessionLease(f.directory);
    cleanups.push(() => probe.dispose());
    try {
      await expect(owner.forget(id)).rejects.toThrow("Peer disposal failed");
      expect(existsSync(path)).toBe(true);
      expect(f.agents.has(id)).toBe(true);
      expect(probe.acquire(id)).toBe(true);
      probe.release(id);
    } finally { f.setDisposal(true); }

    await owner.forget(id);
    expect(existsSync(path)).toBe(false);
    expect(f.agents.has(id)).toBe(false);
  });

  it("releases the lease on a failed resident refresh while keeping the descriptor", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team running]" }] });
    f.setRoleOptions({ provider: "example-provider", model: "repaired-model" });
    const probe = new DshTeamSessionLease(f.directory);
    cleanups.push(() => probe.dispose());

    await expect(adapter.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team retry]" }] }))
      .rejects.toThrow("idle");
    expect(existsSync(path)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).agentOptions.model).toBe("design-model");
    expect(probe.acquire(id)).toBe(true);
    probe.release(id);

    f.complete(id);
    await adapter.prompt(id, { agent: "designer", parts: [{ type: "text", text: "[rolebox-team retry]" }] });
    expect(await f.requestOptions(id)).toMatchObject({ model: "repaired-model" });
  });

  it("releases the lease when prepareResume fails while keeping the descriptor", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team running]" }] });
    f.setFlush(false);
    const probe = new DshTeamSessionLease(f.directory);
    cleanups.push(() => probe.dispose());

    await expect(adapter.prepareResume(id, { agent: "designer" }))
      .rejects.toThrow("durable team session storage");
    expect(existsSync(path)).toBe(true);
    expect(probe.acquire(id)).toBe(true);
    probe.release(id);
  });

  for (const operation of ["remove", "delete"] as const) {
    for (const releaseOwner of [false, true]) {
      it(`retries ${operation} cleanup ${releaseOwner ? "after the owning host exits" : "on the owning host"}`, async () => {
        const f = fixture(); const owner = f.makeAdapter(); const other = f.makeAdapter();
        const roles: ResolvedRole[] = ["developer", "designer"].map(id => ({ id, config: { name: id, description: id, prompt: "" },
          prompt: "", skills: [], functions: [], references: [], subagents: [] }));
        const creator = { sessionID: "owner", agent: "developer" };
        const makeRuntime = (session: DshTeamSessionAdapter) => {
          const runtime = new TeamRuntime({ directory: f.directory, platformId: "dsh", session, roles: () => roles, canPollStatus: true });
          cleanups.push(() => runtime.dispose());
          return runtime;
        };
        const origin = makeRuntime(owner); const observer = makeRuntime(other);
        const team = origin.create(creator, "Build", "Prepare the design");
        const member = origin.add(creator, team.id, "designer");
        origin.send(creator, team.id, { kind: "message", content: "Prepare the first design" });
        await origin.tick();
        const id = origin.status(creator, team.id).members.find(item => item.id === member.id)!.sessionId!;
        f.complete(id); await origin.tick();
        const path = join(f.directory, ".rolebox", "team-sessions", `${id}.json`);

        if (operation === "remove") await observer.remove(creator, team.id, member.id);
        else await observer.delete(creator, team.id);
        await observer.tick();
        expect(existsSync(path)).toBe(true);
        expect(f.agents.has(id)).toBe(true);

        if (releaseOwner) { await owner.dispose(); await observer.tick(); }
        else await origin.tick();
        expect(existsSync(path)).toBe(false);
        expect(f.agents.has(id)).toBe(false);
        expect(f.created).toHaveLength(1);
        expect(f.resumed).toHaveLength(0);
        expect(origin.status(creator, team.id).status).toBe(operation === "delete" ? "deleted" : "paused");
      });
    }
  }

  it("maps the installed DSH SessionStore's actual user, assistant and terminal envelopes", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const ctx = new Context();
    const host = await mountDshSessionHost(ctx);
    cleanups.push(() => host.dispose());
    const created = await createDshSession(ctx, SessionId("actual-session"), { cwd: f.directory });
    cleanups.push(() => created.dispose());
    const session = created.session;
    session.append("turn/start", { turn: 1 });
    session.append("user/message", { id: MessageId("actual-prompt"), role: "user", source: { kind: "user" },
      content: [{ type: "text", text: "[rolebox-team actual-delivery]" }] }, { surfaceOp: "append" });
    session.append("assistant/message", { turn: 1, step: 1, stream: [], message: { id: MessageId("actual-answer"), role: "assistant",
      source: { kind: "model", provider: "example-provider", model: "example-model" }, content: [{ type: "text", text: "Actual output" }] } }, { surfaceOp: "append" });
    session.append("turn/end", { turn: 1, reason: { kind: "error", error: { message: "model failed", code: "UNKNOWN" } } });
    f.stored.set(session.id, [...session.snapshotEvents()]);
    const messages = await adapter.messages(session.id);
    expect(messages.find(message => message.info.id === "actual-prompt")?.parts[0]).toMatchObject({ text: "[rolebox-team actual-delivery]" });
    expect(messages.find(message => message.info.id === "actual-answer")?.parts[0]).toMatchObject({ text: "Actual output" });
    expect(messages.at(-1)?.info).toMatchObject({ role: "idle", finish: "failed", error: { message: "model failed" } });
  });

  it("completes request-hook and lease cleanup when a handle disposal fails", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    f.setRoleOptions({ provider: "example-provider", model: "updated-model" });
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team run]" }] });
    expect(f.requestHookCount(id)).toBe(1);
    const probe = new DshTeamSessionLease(f.directory);
    cleanups.push(() => probe.dispose());

    f.setDisposal(false);
    try {
      await expect(adapter.dispose()).rejects.toThrow("did not finish disposal");
      expect(f.hookDisposals()).toBe(1);
      expect(f.requestHookCount(id)).toBe(0);
      expect(probe.acquire(id)).toBe(true);
      probe.release(id);
    } finally {
      f.setDisposal(true);
    }
  });

  it("disposes the resident agent/request hook on adapter dispose (M-6)", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    expect(f.requestHookCount(id)).toBe(0);
    f.setRoleOptions({ provider: "example-provider", model: "updated-model" });
    await adapter.prompt(id, { parts: [{ type: "text", text: "[rolebox-team run]" }] });
    expect(f.requestHookCount(id)).toBe(1);
    expect(f.hookDisposals()).toBe(0);
    await adapter.dispose();
    expect(f.hookDisposals()).toBe(1);
  });

  it("flushes changed session state once on read and degrades without retrying failed flushes (M-6)", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    const afterCreate = f.flushCalls();
    f.sessions.get(id)!.append("turn/start", { turn: 1 });
    await adapter.messages(id);
    const afterChangedRead = f.flushCalls();
    expect(afterChangedRead).toBe(afterCreate + 1);
    await adapter.messages(id);
    await adapter.get(id);
    expect(f.flushCalls()).toBe(afterChangedRead);

    f.sessions.get(id)!.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    f.setFlush(false);
    const beforeFailedRead = f.flushCalls();
    await expect(adapter.messages(id)).resolves.toEqual(expect.any(Array));
    expect(f.flushCalls()).toBe(beforeFailedRead + 1);
    await expect(adapter.messages(id)).resolves.toEqual(expect.any(Array));
    expect(f.flushCalls()).toBe(beforeFailedRead + 1);
  });

  it("messages(limit) returns the most recent tail window (H-1)", async () => {
    const f = fixture(); const adapter = f.makeAdapter();
    const id = (await adapter.create({ directory: f.directory, agent: "designer" }))!.id;
    f.complete(id);
    const all = await adapter.messages(id);
    expect(all.length).toBeGreaterThan(1);
    const limited = await adapter.messages(id, { limit: 1 });
    expect(limited).toEqual(all.slice(-1));
  });
});
