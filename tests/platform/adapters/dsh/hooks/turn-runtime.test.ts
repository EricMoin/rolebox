import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSubLogger } from "../../../../../src/logger.ts";
import { clearHookModuleCache } from "../../../../../src/hooks/custom/loader.ts";
import { functionRuntime } from "../../../../../src/function/runtime-state.ts";
import { functionSessionState } from "../../../../../src/function/session-state.ts";
import { createDshTurnRuntime } from "../../../../../src/platform/adapters/dsh/hooks/turn-runtime.ts";
import type { CustomHookConfig } from "../../../../../src/hooks/custom/types.ts";
import type { ResolvedFunction, ResolvedRole } from "../../../../../src/types.ts";

const dirs: string[] = [];
afterEach(() => {
  clearHookModuleCache();
  functionSessionState.resetAll();
  functionRuntime.resetAll();
  for (const key of ["__turnChat", "__turnTool", "__turnEvent", "__turnDisposed", "__turnSettled"]) {
    delete (globalThis as Record<string, unknown>)[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bench-turn-runtime-"));
  dirs.push(dir);
  return dir;
}

function fn(name: string, overrides: Partial<ResolvedFunction> = {}): ResolvedFunction {
  return {
    name, description: `${name} description`, content: `${name} body`,
    filePath: `/fixture/${name}.md`, source: "role-local", ...overrides,
  };
}

function role(id: string, options: {
  functions?: ResolvedFunction[];
  custom?: CustomHookConfig[];
  auto?: string[];
} = {}): ResolvedRole {
  return {
    id,
    config: {
      name: id, description: id, prompt: id,
      ...(options.custom ? { hooks: { custom: options.custom } } : {}),
      ...(options.auto ? { auto_activate: options.auto } : {}),
    },
    prompt: id,
    skills: [],
    functions: options.functions ?? [],
    references: [],
    subagents: [],
  };
}

function createBus() {
  const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>();
  return {
    listeners,
    on(event: string, listener: (...args: unknown[]) => unknown) {
      const arr = listeners.get(event) ?? [];
      arr.push(listener);
      listeners.set(event, arr);
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(entry => entry !== listener));
      };
    },
    async emit(event: string, ...args: unknown[]) {
      const results: unknown[] = [];
      for (const listener of [...(listeners.get(event) ?? [])]) results.push(await listener(...args));
      return results;
    },
    count(event: string) { return (listeners.get(event) ?? []).length; },
  };
}

const HOOK_MODULE = [
  "export function onChatMessage(ctx, input){",
  "  globalThis.__turnChat = (globalThis.__turnChat ?? 0) + 1;",
  "  ctx.inject('CHAT_HOOK_NOTE');",
  "}",
  "export function onToolAfter(ctx, input){",
  "  globalThis.__turnTool = (globalThis.__turnTool ?? 0) + 1;",
  "  ctx.inject('TOOL_HOOK_NOTE ' + input.tool);",
  "}",
  "export function onEvent(){ globalThis.__turnEvent = (globalThis.__turnEvent ?? 0) + 1 }",
  "export function onDispose(){ globalThis.__turnDisposed = (globalThis.__turnDisposed ?? 0) + 1 }",
].join("\n");

function runtime(options: {
  dir: string;
  bus: ReturnType<typeof createBus>;
  roles: ResolvedRole[];
  acting: Record<string, string>;
  graphWorkers?: string[];
}) {
  const functions = new Map(options.roles.map(entry => [entry.id, entry.functions]));
  return createDshTurnRuntime({
    ctx: options.bus,
    roles: options.roles,
    roleFunctionsMap: functions,
    actingRole: sessionId => options.acting[sessionId] ?? null,
    isGraphWorker: sessionId => (options.graphWorkers ?? []).includes(sessionId ?? ""),
    workspace: options.dir,
    log: createSubLogger("bench-turn-runtime"),
  });
}

const preStepPayload = (sessionId: string, text: string, source = "user") => ({
  agent: { id: sessionId },
  messages: [{ role: "user", source: { kind: source }, content: [{ type: "text", text }] }],
});

describe("DSH turn runtime bus wiring", () => {
  it("owns exactly the hook/function seams and detaches them synchronously on dispose", async () => {
    const dir = tempDir();
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [role("coordinator")], acting: { "session-a": "coordinator" } });
    await instance.ready();
    for (const event of ["agent/pre-step", "tools/pre-execute", "tools/post-execute", "session/event"]) {
      expect(bus.count(event), event).toBe(1);
    }
    const pending = instance.dispose();
    for (const event of ["agent/pre-step", "tools/pre-execute", "tools/post-execute", "session/event"]) {
      expect(bus.count(event), event).toBe(0);
    }
    await pending;
    expect(instance.renderFunctionsContext("session-a")).toBe("");
  });

  it("scopes hooks to the acting role and excludes graph-worker sessions", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "hook.mjs"), HOOK_MODULE);
    const bus = createBus();
    const coordinator = role("coordinator", { custom: [{ name: "h", events: ["chat.message", "tool.execute.after"], module: "hook.mjs", phase: "before" }] });
    coordinator.directory = dir;
    const reviewer = role("reviewer");
    const instance = runtime({ dir, bus, roles: [coordinator, reviewer], acting: {
      "session-a": "coordinator", "session-b": "reviewer", "session-graph": "coordinator",
    }, graphWorkers: ["session-graph"] });
    await instance.ready();
    const next = async () => ({ kind: "enter" as const, messages: [] });
    await bus.emit("agent/pre-step", preStepPayload("session-b", "hello"), next);
    expect((globalThis as Record<string, unknown>).__turnChat).toBeUndefined();
    await bus.emit("agent/pre-step", preStepPayload("session-graph", "hello"), next);
    expect((globalThis as Record<string, unknown>).__turnChat).toBeUndefined();
    await bus.emit("agent/pre-step", preStepPayload("session-a", "hello"), next);
    expect((globalThis as Record<string, unknown>).__turnChat).toBe(1);
    expect(instance.getHookObservations().roles).toEqual([{
      roleId: "coordinator",
      hooks: [{ name: "h", events: ["chat.message", "tool.execute.after"], invocations: 1, failures: 0 }],
    }]);
    await instance.dispose();
  });
});

describe("DSH turn runtime pre-step and function prompt", () => {
  it("runs chat hooks, activates functions, and renders corrections + active functions", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "hook.mjs"), HOOK_MODULE);
    const checkpoint = fn("checkpoint", { observe: [{ on: "activate", inject: "CHECKPOINT_ACTIVE" }] });
    const coordinator = role("coordinator", {
      functions: [checkpoint],
      custom: [{ name: "h", events: ["chat.message"], module: "hook.mjs", phase: "before" }],
      auto: ["checkpoint"],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    let nextCalls = 0;
    const decision = await bus.emit("agent/pre-step", preStepPayload("session-a", "hello"), async () => {
      nextCalls++;
      return { kind: "enter", messages: [] };
    });
    expect(nextCalls).toBe(1);
    expect(decision).toEqual([{ kind: "enter", messages: [] }]);
    const rendered = instance.renderFunctionsContext("session-a");
    expect(rendered).toContain("CHECKPOINT_ACTIVE");
    expect(rendered).toContain("## Active functions");
    expect(rendered).toContain("checkpoint body");
    expect(instance.getFunctionObservations(["session-a"]).primary.active).toEqual(["checkpoint"]);
    await instance.dispose();
  });

  it("delivers a first-turn chat hook correction to the same step's prompt", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "hook.mjs"), HOOK_MODULE);
    const coordinator = role("coordinator", {
      custom: [{ name: "h", events: ["chat.message"], module: "hook.mjs", phase: "before" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    await bus.emit("agent/pre-step", preStepPayload("session-a", "hello"), async () => ({ kind: "enter", messages: [] }));
    expect(instance.renderFunctionsContext("session-a")).toContain("CHAT_HOOK_NOTE");
    await instance.dispose();
  });

  it("returns the rewritten messages only for an entering decision and passes a reject through", async () => {
    const dir = tempDir();
    const finish = fn("finish");
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [role("coordinator", { functions: [finish] })], acting: { "session-a": "coordinator" } });
    await instance.ready();
    const rewritten = await bus.emit("agent/pre-step", preStepPayload("session-a", "|finish| do the work"), async () => ({
      kind: "enter", messages: [{ role: "user", content: [{ type: "text", text: "unchanged" }] }],
    }));
    const result = rewritten[0] as { kind: string; messages: Array<{ content: Array<{ text: string }> }> };
    expect(result.kind).toBe("enter");
    expect(result.messages[0]!.content[0]!.text).toBe("do the work");
    const rejected = await bus.emit("agent/pre-step", preStepPayload("session-a", "|finish| again"), async () => ({ kind: "reject" }));
    expect(rejected).toEqual([{ kind: "reject" }]);
    await instance.dispose();
  });

  it("keeps semantic activation when the host rejects the rewritten messages", async () => {
    const dir = tempDir();
    const finish = fn("finish");
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [role("coordinator", { functions: [finish] })], acting: { "session-a": "coordinator" } });
    await instance.ready();
    // A host that refuses the message replacement still keeps the semantic
    // activation; the listener returns the host decision unchanged.
    const decision = await bus.emit("agent/pre-step", preStepPayload("session-a", "|finish| do the work"), async () => ({ kind: "reject" }));
    expect(decision).toEqual([{ kind: "reject" }]);
    expect(instance.getFunctionObservations(["session-a"]).primary.active).toEqual(["finish"]);
    await instance.dispose();
  });

  it("does not run hooks or functions for unknown sessions or malformed payloads", async () => {
    const dir = tempDir();
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [role("coordinator")], acting: {} });
    await instance.ready();
    await expect(bus.emit("agent/pre-step", { messages: [] }, async () => ({ kind: "enter", messages: [] }))).resolves.toEqual([{ kind: "enter", messages: [] }]);
    await expect(bus.emit("agent/pre-step", { agent: { id: "unknown" } }, async () => ({ kind: "enter", messages: [] }))).resolves.toEqual([{ kind: "enter", messages: [] }]);
    expect(instance.getFunctionObservations(["unknown"])).toEqual({ primary: { active: [], states: {} }, sessionsWithActive: 0 });
    await instance.dispose();
  });
});

describe("DSH turn runtime tool hooks", () => {
  it("runs before/after tool hooks and always delegates to next exactly once", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "hook.mjs"), HOOK_MODULE);
    const coordinator = role("coordinator", {
      custom: [{ name: "h", events: ["tool.execute.before", "tool.execute.after"], module: "hook.mjs", phase: "before" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    let beforeNext = 0;
    const allow = await bus.emit("tools/pre-execute", { name: "edit", arguments: { path: "a" }, agent: { session: { id: "session-a" } } }, async () => {
      beforeNext++;
      return { kind: "allow" };
    });
    expect(allow).toEqual([{ kind: "allow" }]);
    expect(beforeNext).toBe(1);
    let afterNext = 0;
    await bus.emit("tools/post-execute", { name: "edit", arguments: { path: "a" }, agent: { session: { id: "session-a" } } }, {
      isError: false, content: [{ type: "text", text: "done" }],
    }, async () => {
      afterNext++;
      return { kind: "accept" };
    });
    expect(afterNext).toBe(1);
    expect((globalThis as Record<string, unknown>).__turnTool).toBe(1);
    await instance.dispose();
  });

  it("keeps tool decisions unchanged when a hook throws and tolerates a missing waterfall next", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "throw.mjs"), "export function onToolBefore(){ throw new Error('hook boom') }");
    const coordinator = role("coordinator", {
      custom: [{ name: "throw", events: ["tool.execute.before"], module: "throw.mjs", phase: "before" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    const decision = { kind: "deny", reason: "host policy" };
    const result = await bus.emit("tools/pre-execute", { name: "edit", agent: { session: { id: "session-a" } } }, async () => decision);
    expect(result).toEqual([decision]);
    // Structural buses may invoke the listener without a waterfall next.
    await expect(bus.emit("tools/pre-execute", { name: "edit", agent: { session: { id: "session-a" } } })).resolves.toEqual([undefined]);
    await expect(bus.emit("tools/post-execute", {}, undefined)).resolves.toEqual([undefined]);
    // Both structural pre-execute invocations reached the throwing hook.
    expect(instance.getHookObservations().roles[0]!.hooks[0]!.failures).toBe(2);
    await instance.dispose();
  });

  it("forwards a tool-correction to the next model request through a tool-result pre-step", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "hook.mjs"), HOOK_MODULE);
    const coordinator = role("coordinator", {
      custom: [{ name: "h", events: ["tool.execute.after"], module: "hook.mjs", phase: "before" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    // A normal pre-step creates the kernel session before any tool runs.
    await bus.emit("agent/pre-step", preStepPayload("session-a", "hello"), async () => ({ kind: "enter", messages: [] }));
    await bus.emit("tools/post-execute", { name: "read", agent: { session: { id: "session-a" } } }, { content: [] });
    expect(instance.renderFunctionsContext("session-a")).not.toContain("TOOL_HOOK_NOTE");
    await bus.emit("agent/pre-step", { agent: { id: "session-a" }, messages: [{ role: "assistant", content: [] }] }, async () => ({ kind: "enter", messages: [] }));
    expect(instance.renderFunctionsContext("session-a")).toContain("TOOL_HOOK_NOTE read");
    await instance.dispose();
  });
});

describe("DSH turn runtime session events and settlement", () => {
  it("captures assistant text, evaluates the turn-end gate, and drains via whenSettled", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "hook.mjs"), [
      "export async function onEvent(){",
      "  await new Promise(resolve => setTimeout(resolve, 20));",
      "  globalThis.__turnSettled = (globalThis.__turnSettled ?? 0) + 1;",
      "}",
    ].join("\n"));
    const review = fn("review", {
      gate: "user_approval()",
      transitions: [{ when: "gate", deactivate: ["review"], activate: ["finish"] }],
    });
    const coordinator = role("coordinator", {
      functions: [review, fn("finish")],
      auto: ["review"],
      custom: [{ name: "settle", events: ["event"], module: "hook.mjs" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    const session = { id: "session-a" };
    await bus.emit("agent/pre-step", preStepPayload("session-a", "please review"), async () => ({ kind: "enter", messages: [] }));
    bus.emit("session/event", session, { type: "turn/start", data: { turn: 1 } });
    bus.emit("session/event", session, { type: "assistant/message", data: { message: { content: [{ type: "text", text: "review done" }] } } });
    bus.emit("session/event", session, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    expect((globalThis as Record<string, unknown>).__turnSettled).toBeUndefined();
    await instance.whenSettled();
    expect((globalThis as Record<string, unknown>).__turnSettled).toBeGreaterThan(0);
    expect(instance.getFunctionObservations(["session-a"]).primary.active).toEqual(["finish"]);
    await instance.dispose();
  });

  it("passes canonical event properties with the sessionID and turn-end reason", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "event-capture.mjs"), "export function onEvent(ctx, input){ globalThis.__turnEvent = input }");
    const coordinator = role("coordinator", {
      custom: [{ name: "capture", events: ["event"], module: "event-capture.mjs" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    const session = { id: "session-a" };
    bus.emit("session/event", session, { type: "turn/start", data: { turn: 1 } });
    await instance.whenSettled();
    expect((globalThis as Record<string, unknown>).__turnEvent).toEqual({
      type: "session.status",
      properties: { sessionID: "session-a", rawType: "turn/start", status: { type: "busy" } },
    });
    bus.emit("session/event", session, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    await instance.whenSettled();
    expect((globalThis as Record<string, unknown>).__turnEvent).toEqual({
      type: "session.idle",
      properties: { sessionID: "session-a", rawType: "turn/end", reason: { kind: "completed" } },
    });
    await instance.dispose();
  });

  it("runs chat.message after hooks only for completed turns", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "chat-after.mjs"), [
      "export function onChatMessage(){ globalThis.__turnChat = (globalThis.__turnChat ?? 0) + 1 }",
    ].join("\n"));
    const coordinator = role("coordinator", {
      custom: [{ name: "chat-after", events: ["chat.message"], module: "chat-after.mjs", phase: "after" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    const next = async () => ({ kind: "enter" as const, messages: [] });
    await bus.emit("agent/pre-step", preStepPayload("session-a", "first"), next);
    bus.emit("session/event", { id: "session-a" }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    await instance.whenSettled();
    expect((globalThis as Record<string, unknown>).__turnChat).toBe(1);
    await bus.emit("agent/pre-step", preStepPayload("session-a", "second"), next);
    bus.emit("session/event", { id: "session-a" }, { type: "turn/end", data: { turn: 2, reason: { kind: "max-tokens" } } });
    await instance.whenSettled();
    // The failed turn still settles its event work, but must not run the
    // chat.message after hook (the admitted text was not completed).
    expect((globalThis as Record<string, unknown>).__turnChat).toBe(1);
    await instance.dispose();
  });

  it("clears a session on session/disposed and clears only runtime-owned sessions on dispose", async () => {
    const dir = tempDir();
    const bus = createBus();
    const checkpoint = fn("checkpoint");
    const coordinator = role("coordinator", { functions: [checkpoint], auto: ["checkpoint"] });
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator", "external": "coordinator" } });
    await instance.ready();
    await bus.emit("agent/pre-step", preStepPayload("session-a", "hello"), async () => ({ kind: "enter", messages: [] }));
    expect(instance.getFunctionObservations(["session-a"]).primary.active).toEqual(["checkpoint"]);

    // A state created outside the runtime is not owned and must survive dispose.
    functionSessionState.activate("external", ["checkpoint"]);
    functionRuntime.init("external", "checkpoint", 1);

    bus.emit("session/event", { id: "session-a" }, { type: "session/disposed" });
    await instance.whenSettled();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(instance.getFunctionObservations(["session-a"]).primary.active).toEqual([]);

    await instance.dispose();
    expect(instance.getFunctionObservations(["external"]).primary.active).toEqual(["checkpoint"]);
  });

  it("ignores malformed session events and never throws into the bus", async () => {
    const dir = tempDir();
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [role("coordinator")], acting: { "session-a": "coordinator" } });
    await instance.ready();
    for (const args of [
      [undefined, undefined], [{}, {}], [{ id: "session-a" }, {}], [{ id: "session-a" }, { type: "turn/end" }],
      [{ id: "session-a" }, { type: "assistant/message" }],
      [{ id: "unknown" }, { type: "turn/end", data: {} }],
    ]) {
      await expect(bus.emit("session/event", ...args)).resolves.toEqual([undefined]);
    }
    await instance.whenSettled();
    await instance.dispose();
  });

  it("continues turn-end processing after a hook failure and reports the failure", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "throw.mjs"), "export function onEvent(){ throw new Error('event boom') }");
    const coordinator = role("coordinator", {
      custom: [{ name: "throw", events: ["event"], module: "throw.mjs" }],
    });
    coordinator.directory = dir;
    const bus = createBus();
    const instance = runtime({ dir, bus, roles: [coordinator], acting: { "session-a": "coordinator" } });
    await instance.ready();
    bus.emit("session/event", { id: "session-a" }, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
    await expect(instance.whenSettled()).resolves.toBeUndefined();
    // The default-phase hook runs once for the turn-end event.
    expect(instance.getHookObservations().roles[0]!.hooks[0]!.failures).toBe(1);
    await instance.dispose();
  });
});
