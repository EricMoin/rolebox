/**
 * PiNotificationSessionClient tests.
 *
 * Verifies that the class:
 *   1. Delegates non-prompt methods to the inner adapter
 *   2. Delegates prompt to inner for managed sessions
 *   3. Calls pi.sendMessage for external sessions on prompt (with triggerTurn)
 *   4. Delegates promptSync to inner for managed sessions
 *   5. Returns null for external sessions on promptSync
 *
 * @module
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import { PiNotificationSessionClient } from "../../../../../src/platform/adapters/pi/session/notification-session.ts";
import type { ISessionClient } from "../../../../../src/platform/ports/session-client.ts";
import type { CanonicalEvent } from "../../../../../src/platform/types.ts";
import { handleEvent } from "../../../../../src/hooks/event-handler.ts";
import { HookState } from "../../../../../src/hooks/state.ts";
import type { HookDeps } from "../../../../../src/hooks/deps.ts";
import {
  createMockInner,
  createMockLogger,
  createMockPi,
  type MockLogger,
  type MockPiApi,
} from "../../../../helpers/pi-mocks.ts";

// ── Delegation fixtures ─────────────────────────────────────────────────────

const DELEGATED_SESSION = {
  id: "session-1",
  directory: "/tmp",
  title: "Delegated session",
  version: "1",
  time: { created: 1, updated: 2 },
};

const DELEGATION_CASES: Array<{
  method: keyof ISessionClient & string;
  args: unknown[];
  invoke: (client: PiNotificationSessionClient) => Promise<unknown>;
  result: unknown;
}> = [
  { method: "list", args: ["/tmp"], invoke: (c) => c.list("/tmp"), result: [DELEGATED_SESSION] },
  { method: "get", args: ["session-1", "/tmp"], invoke: (c) => c.get("session-1", "/tmp"), result: DELEGATED_SESSION },
  {
    method: "messages",
    args: ["session-1", { limit: 10 }],
    invoke: (c) => c.messages("session-1", { limit: 10 }),
    result: [{ info: { id: "m1", sessionID: "session-1", role: "user", time: { created: 1 } }, parts: [] }],
  },
  { method: "children", args: ["session-1", "/tmp"], invoke: (c) => c.children("session-1", "/tmp"), result: [DELEGATED_SESSION] },
  { method: "todo", args: ["session-1", "/tmp"], invoke: (c) => c.todo("session-1", "/tmp"), result: [{ content: "todo", status: "pending", priority: "high", id: "t1" }] },
  {
    method: "diff",
    args: ["session-1", { directory: "/tmp", messageID: "msg-1" }],
    invoke: (c) => c.diff("session-1", { directory: "/tmp", messageID: "msg-1" }),
    result: [{ file: "f.ts", before: "", after: "x", additions: 1, deletions: 0 }],
  },
  {
    method: "fork",
    args: ["session-1", { directory: "/tmp", messageID: "msg-1" }],
    invoke: (c) => c.fork("session-1", { directory: "/tmp", messageID: "msg-1" }),
    result: DELEGATED_SESSION,
  },
  { method: "status", args: ["session-1", "/tmp"], invoke: (c) => c.status("session-1", "/tmp"), result: { type: "idle" } },
  {
    method: "create",
    args: [{ directory: "/tmp", agent: "test-agent" }],
    invoke: (c) => c.create({ directory: "/tmp", agent: "test-agent" }),
    result: DELEGATED_SESSION,
  },
  { method: "abort", args: ["session-1"], invoke: (c) => c.abort("session-1"), result: true },
];

// ── Tests ───────────────────────────────────────────────────────────────────

describe("PiNotificationSessionClient", () => {
  let inner: ReturnType<typeof createMockInner>;
  let pi: MockPiApi;
  let log: MockLogger;
  let client: PiNotificationSessionClient;

  beforeEach(() => {
    inner = createMockInner();
    pi = createMockPi().pi;
    log = createMockLogger();
    client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      log,
    );
  });

  it.each(DELEGATION_CASES)(
    "delegates $method to inner adapter and returns its result",
    async ({ method, args, invoke, result }) => {
      const mock = (inner as unknown as Record<string, ReturnType<typeof vi.fn>>)[method]!;
      mock.mockResolvedValueOnce(result);

      await expect(invoke(client)).resolves.toBe(result);
      expect(mock).toHaveBeenCalledWith(...args);
    },
  );

  it("delegates prompt to inner for managed sessions", async () => {
    const managedInner = createMockInner(["managed-1"]);
    const managedClient = new PiNotificationSessionClient(
      managedInner as any,
      pi as any,
      log,
    );

    const options = { parts: [{ type: "text", text: "hello" }] };
    const result = await managedClient.prompt("managed-1", options);

    expect(managedInner.prompt).toHaveBeenCalledWith("managed-1", options);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual({ id: "managed-1" });
  });

  it("joins multiple text parts and triggers a turn by default for external sessions", async () => {
    const options = {
      parts: [
        { type: "text", text: "hello" },
        { type: "text", text: "world" },
      ],
    };

    const result = await client.prompt("external-1", options);

    expect(inner.prompt).not.toHaveBeenCalled();
    expect(pi.sendMessage).toHaveBeenCalledWith(
      { customType: "rolebox-inject", content: "hello\nworld", display: true, details: { source: "rolebox-dispatch" } },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(result).toEqual({ id: "external-1" });
  });

  it("returns null when neither sendMessage nor sendUserMessage is available", async () => {
    const emptyPi = {} as any;
    const noNotifyClient = new PiNotificationSessionClient(
      inner as any,
      emptyPi,
      log,
    );

    const options = { parts: [{ type: "text", text: "hello" }] };
    const result = await noNotifyClient.prompt("external-1", options);

    expect(inner.prompt).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it("falls back to sendUserMessage when sendMessage is unavailable (legacy Pi)", async () => {
    const legacyPi = {
      sendUserMessage: vi.fn((_text: string) => {}),
    } as any;
    const legacyClient = new PiNotificationSessionClient(
      inner as any,
      legacyPi,
      log,
    );

    const options = {
      parts: [{ type: "text", text: "legacy hello" }],
    };

    const result = await legacyClient.prompt("external-1", options);

    expect(legacyPi.sendUserMessage).toHaveBeenCalledWith("legacy hello");
    expect(result).toEqual({ id: "external-1" });
  });

  it("delegates promptSync to inner for managed sessions", async () => {
    const managedInner = createMockInner(["managed-1"]);
    const managedClient = new PiNotificationSessionClient(
      managedInner as any,
      pi as any,
      log,
    );

    const options = {
      parts: [{ type: "text", text: "hello" }],
      agent: "test-agent",
    };
    const result = await managedClient.promptSync("managed-1", options);

    expect(managedInner.promptSync).toHaveBeenCalledWith("managed-1", options);
    expect(result).toEqual({ parts: [{ type: "text", text: "response" }] });
  });

  it("returns null for external sessions on promptSync", async () => {
    const options = { parts: [{ type: "text", text: "hello" }] };
    const result = await client.promptSync("external-1", options);

    expect(inner.promptSync).not.toHaveBeenCalled();
    expect(result).toBeNull();
  });

  it("recognizes managed sessions through the public hasSession API", async () => {
    const innerPrompt = vi.fn(async (id: string) => ({ id }));
    const publicOnlyInner = {
      hasSession: (id: string) => id === "managed-public",
      prompt: innerPrompt,
    };
    const publicClient = new PiNotificationSessionClient(
      publicOnlyInner as never,
      pi as never,
      log,
    );

    const options = { parts: [{ type: "text", text: "hello" }] };
    const result = await publicClient.prompt("managed-public", options);

    expect(innerPrompt).toHaveBeenCalledWith("managed-public", options);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(result).toEqual({ id: "managed-public" });
  });

  it.each([
    { label: "noReply:false fromLoop:false", text: "sync dispatch result", options: { noReply: false, fromLoop: false }, triggerTurn: true },
    { label: "noReply:true fromLoop:false", text: "dispatch completed", options: { noReply: true, fromLoop: false }, triggerTurn: false },
    { label: "noReply:false fromLoop:true", text: "[loop-progress] loop complete]", options: { noReply: false, fromLoop: true }, triggerTurn: true },
    { label: "noReply:true fromLoop:true", text: "[loop-progress] round 1/3 completed]", options: { noReply: true, fromLoop: true }, triggerTurn: false },
  ])(
    "external prompt ($label) sends triggerTurn=$triggerTurn via followUp delivery",
    async ({ text, options, triggerTurn }) => {
      const result = await client.prompt("external-1", {
        parts: [{ type: "text", text }],
        ...options,
      });

      expect(inner.prompt).not.toHaveBeenCalled();
      expect(pi.sendMessage).toHaveBeenCalledWith(
        { customType: "rolebox-inject", content: text, display: true, details: { source: "rolebox-dispatch" } },
        { triggerTurn, deliverAs: "followUp" },
      );
      expect(result).toEqual({ id: "external-1" });
    },
  );
});

describe("PiNotificationSessionClient — session.error canonical fields (P2-13)", () => {
  it("emits sessionID + error so the hook event loop consumes the failure", async () => {
    const inner = createMockInner();
    const log = createMockLogger();
    const emitted: CanonicalEvent[] = [];
    const eventBridge = {
      emit: vi.fn(async (event: CanonicalEvent) => {
        emitted.push(event);
      }),
    };
    const client = new PiNotificationSessionClient(
      inner as never,
      {} as never,
      log,
      eventBridge as never,
    );

    const result = await client.prompt("external-1", {
      parts: [{ type: "text", text: "hello" }],
    });
    expect(result).toBeNull();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.type).toBe("session.error");
    expect(emitted[0]!.properties).toMatchObject({
      sessionID: "external-1",
      error: "No messaging API available",
    });

    const handleSessionError = vi.fn(async () => {});
    const deps = {
      session: { messages: async () => [] } as never,
      roleFunctionsMap: new Map(),
      roleMap: new Map(),
      dir: process.cwd(),
      dispatchManager: { handleSessionError } as never,
      loopManager: { isLoopSession: () => false } as never,
      customHooks: { runHooks: async () => {} } as never,
    } as HookDeps;
    await handleEvent(emitted[0]!, new HookState(), deps);
    expect(handleSessionError).toHaveBeenCalledWith(
      "external-1",
      "No messaging API available",
    );
  });
});


describe("PiNotificationSessionClient — interactive session targeting and options", () => {
  function makeInteractive(overrides: {
    sessionId?: string | undefined;
    role?: string | null | undefined;
  } = {}) {
    const state = {
      sessionId: "live-session" as string | undefined,
      role: "developer" as string | null | undefined,
      ...overrides,
    };
    return {
      state,
      seam: {
        currentSessionId: () => state.sessionId,
        filePath: () => undefined,
        isBusy: () => false,
        activeAgent: () => state.role,
        messages: async () => [],
        prompt: async () => ({ id: state.sessionId ?? "none" }),
      },
    };
  }

  function emittedErrors() {
    const emitted: CanonicalEvent[] = [];
    const eventBridge = {
      emit: vi.fn(async (event: CanonicalEvent) => { emitted.push(event); }),
    };
    return { emitted, eventBridge };
  }

  it("delivers to the current interactive session when the target and agent match", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const log = createMockLogger();
    const interactive = makeInteractive();
    const client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      log,
      undefined,
      interactive.seam as any,
    );

    const result = await client.prompt("live-session", {
      parts: [{ type: "text", text: "hello live" }],
      agent: "developer",
      noReply: false,
    });

    expect(result).toEqual({ id: "live-session" });
    expect(pi.sendMessage).toHaveBeenCalledWith(
      { customType: "rolebox-inject", content: "hello live", display: true, details: { source: "rolebox-dispatch" } },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("refuses a prompt targeting a different session than the current interactive session", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const log = createMockLogger();
    const interactive = makeInteractive();
    const { emitted, eventBridge } = emittedErrors();
    const client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      log,
      eventBridge as any,
      interactive.seam as any,
    );

    const result = await client.prompt("other-session", {
      parts: [{ type: "text", text: "wrong target" }],
    });

    expect(result).toBeNull();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith("External prompt refused", expect.objectContaining({
      sessionId: "other-session",
      reason: expect.stringContaining("not the current interactive Pi session"),
    }));
    await Promise.resolve();
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.type).toBe("session.error");
    expect(emitted[0]!.properties).toMatchObject({
      sessionID: "other-session",
      error: expect.stringContaining("not the current interactive Pi session"),
    });
  });

  it("refuses strictly when the tracker is present but the current session is unknown", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const log = createMockLogger();
    const interactive = makeInteractive({ sessionId: undefined });
    const { emitted, eventBridge } = emittedErrors();
    const client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      log,
      eventBridge as any,
      interactive.seam as any,
    );

    const result = await client.prompt("external-1", {
      parts: [{ type: "text", text: "hello" }],
    });

    expect(result).toBeNull();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(emitted[0]!.properties).toMatchObject({
      sessionID: "external-1",
      error: expect.stringContaining("current interactive Pi session is unknown"),
    });
  });

  it("keeps the legacy sendUserMessage fallback when no interactive tracker is supplied", async () => {
    const inner = createMockInner();
    const legacyPi = { sendUserMessage: vi.fn(() => {}) } as any;
    const client = new PiNotificationSessionClient(inner as any, legacyPi, createMockLogger());

    const result = await client.prompt("unknown-external-session", {
      parts: [{ type: "text", text: "legacy" }],
    });

    expect(result).toEqual({ id: "unknown-external-session" });
    expect(legacyPi.sendUserMessage).toHaveBeenCalledWith("legacy");
  });

  it("refuses external per-message model overrides instead of silently ignoring them", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const log = createMockLogger();
    const interactive = makeInteractive();
    const { emitted, eventBridge } = emittedErrors();
    const client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      log,
      eventBridge as any,
      interactive.seam as any,
    );

    const result = await client.prompt("live-session", {
      parts: [{ type: "text", text: "run with another model" }],
      model: { providerID: "provider", modelID: "model" },
    });

    expect(result).toBeNull();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(emitted[0]!.properties).toMatchObject({
      sessionID: "live-session",
      error: "External per-message model overrides are unsupported on Pi",
    });
  });

  it("refuses an agent that does not match the active interactive role", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const log = createMockLogger();
    const interactive = makeInteractive({ role: "developer" });
    const { emitted, eventBridge } = emittedErrors();
    const client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      log,
      eventBridge as any,
      interactive.seam as any,
    );

    const result = await client.prompt("live-session", {
      parts: [{ type: "text", text: "notify as wrong role" }],
      agent: "designer",
    });

    expect(result).toBeNull();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(emitted[0]!.properties).toMatchObject({
      sessionID: "live-session",
      error: expect.stringContaining('External prompt agent "designer" is not compatible'),
    });
  });

  it("refuses a role-targeted prompt when the session has no active role", async () => {
    const inner = createMockInner();
    const pi = createMockPi().pi;
    const interactive = makeInteractive({ role: null });
    const client = new PiNotificationSessionClient(
      inner as any,
      pi as any,
      createMockLogger(),
      undefined,
      interactive.seam as any,
    );

    const result = await client.prompt("live-session", {
      parts: [{ type: "text", text: "notify" }],
      agent: "developer",
    });

    expect(result).toBeNull();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("still delegates managed sessions without applying interactive target checks", async () => {
    const managedInner = createMockInner(["managed-1"]);
    const pi = createMockPi().pi;
    const interactive = makeInteractive();
    const client = new PiNotificationSessionClient(
      managedInner as any,
      pi as any,
      createMockLogger(),
      undefined,
      interactive.seam as any,
    );

    const options = { agent: "designer", parts: [{ type: "text", text: "managed" }] };
    const result = await client.prompt("managed-1", options);

    expect(result).toEqual({ id: "managed-1" });
    expect(managedInner.prompt).toHaveBeenCalledWith("managed-1", options);
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });
});
