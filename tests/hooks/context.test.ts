import { describe, it, expect, vi } from "vitest";
import { configureLogging, createMemorySink } from "../../src/log/index.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import {
  appendCorrection,
  applySelfDeactivation,
  collectRoleFunctions,
  createHookContext,
  fetchLastAssistantText,
} from "../../src/hooks/context.ts";
import { HookState } from "../../src/hooks/state.ts";
import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import type { ResolvedFunction } from "../../src/types.ts";

// ── appendCorrection ─────────────────────────────────────────────────────────

describe("appendCorrection", () => {
  it("creates a new entry for an unknown sessionID", () => {
    const corrections = new Map<string, string>();
    appendCorrection(corrections, "sess-1", "first correction");
    expect(corrections.get("sess-1")).toBe("first correction");
  });

  it("appends to an existing entry with a newline separator", () => {
    const corrections = new Map<string, string>();
    corrections.set("sess-1", "first correction");
    appendCorrection(corrections, "sess-1", "second correction");
    expect(corrections.get("sess-1")).toBe("first correction\nsecond correction");
  });

  it("handles multiple sessions independently", () => {
    const corrections = new Map<string, string>();
    appendCorrection(corrections, "sess-a", "for A");
    appendCorrection(corrections, "sess-b", "for B");
    appendCorrection(corrections, "sess-a", "also for A");
    expect(corrections.get("sess-a")).toBe("for A\nalso for A");
    expect(corrections.get("sess-b")).toBe("for B");
  });

  it("handles empty text gracefully", () => {
    const corrections = new Map<string, string>();
    appendCorrection(corrections, "sess-1", "first");
    expect(corrections.get("sess-1")).toBe("first");
    appendCorrection(corrections, "sess-1", "");
    // Empty string still appends with newline when existing is truthy
    expect(corrections.get("sess-1")).toBe("first\n");
  });
});

// ── createHookContext / applySelfDeactivation ───────────────────────────────

describe("createHookContext", () => {
  it("appends inject() output to the session's pending corrections", () => {
    const state = new HookState();
    const ctx = createHookContext(state, {
      hookName: "[custom.before]",
      logName: "hook:test",
      sessionID: "sess-1",
      agent: "role-a",
      includeAgent: true,
    });
    expect(ctx.hookName).toBe("[custom.before]");
    expect(ctx.config).toBeUndefined();
    expect(ctx.sessionID).toBe("sess-1");
    expect(ctx.agent).toBe("role-a");
    ctx.inject("first");
    ctx.inject("second");
    expect(state.pendingCorrections.get("sess-1")).toBe("first\nsecond");
  });

  it("omits agent unless requested and skips inject when session is required but absent", () => {
    const state = new HookState();
    const ctx = createHookContext(state, {
      hookName: "[builtin.before]",
      logName: "hook:test",
      injectRequiresSession: true,
    });
    expect("agent" in ctx).toBe(false);
    ctx.inject("dropped");
    expect(state.pendingCorrections.size).toBe(0);
  });
});

describe("applySelfDeactivation", () => {
  it("deactivates only the current function from the requested list", () => {
    const deactivate = vi.fn((_sid: string, _name: string) => {});
    applySelfDeactivation({ deactivate }, "sess-1", "fn-a", ["fn-a", "fn-b"]);
    expect(deactivate).toHaveBeenCalledTimes(1);
    expect(deactivate).toHaveBeenCalledWith("sess-1", "fn-a");
  });
});

// ── collectRoleFunctions ─────────────────────────────────────────────────────

describe("collectRoleFunctions", () => {
  it("returns only the acting role's function namespace", () => {
    const roleA = { name: "shared", content: "a" } as ResolvedFunction;
    const roleB = { name: "shared", content: "b" } as ResolvedFunction;
    const map = new Map([
      ["role-a", [roleA]],
      ["role-b", [roleB]],
    ]);
    expect(collectRoleFunctions(map, "role-b")).toEqual([roleB]);
    expect(collectRoleFunctions(map, "unknown")).toEqual([]);
    expect(collectRoleFunctions(map, undefined)).toEqual([]);
    expect(collectRoleFunctions(map, "")).toEqual([]);
    const singleRole = new Map([["role-a", [roleA]]]);
    expect(collectRoleFunctions(singleRole, undefined)).toEqual([roleA]);
    expect(collectRoleFunctions(singleRole, "")).toEqual([roleA]);
    expect(collectRoleFunctions(singleRole, "role-a")).toEqual([roleA]);
  });
});

// ── fetchLastAssistantText ───────────────────────────────────────────────────

describe("fetchLastAssistantText", () => {
  it("returns null when messages returns an empty array", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() => Promise.resolve([])),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBeNull();
  });

  it("returns the text from the last assistant message", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() =>
        Promise.resolve([
          { info: { role: "user" }, parts: [{ type: "text", text: "hello" }] },
          { info: { role: "assistant" }, parts: [{ type: "text", text: "I am an assistant" }] },
        ]),
      ),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBe("I am an assistant");
  });

  it("skips user messages and finds the latest assistant message", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() =>
        Promise.resolve([
          { info: { role: "assistant" }, parts: [{ type: "text", text: "first reply" }] },
          { info: { role: "user" }, parts: [{ type: "text", text: "follow up" }] },
        ]),
      ),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBe("first reply");
  });

  it("merges multiple text parts in the last assistant message", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() =>
        Promise.resolve([
          {
            info: { role: "assistant" },
            parts: [
              { type: "text", text: "Part A " },
              { type: "tool_use", name: "bash" },
              { type: "text", text: "Part B" },
            ],
          },
        ]),
      ),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBe("Part A Part B");
  });

  it("returns null when no assistant messages exist", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() =>
        Promise.resolve([
          { info: { role: "user" }, parts: [{ type: "text", text: "hello" }] },
          { info: { role: "user" }, parts: [{ type: "text", text: "again" }] },
        ]),
      ),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBeNull();
  });

  it("returns null when messages promise rejects", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() => Promise.reject(new Error("network error"))),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBeNull();
  });

  it("skips ignored and synthetic text parts", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() =>
        Promise.resolve([
          {
            info: { role: "assistant" },
            parts: [
              { type: "text", text: "hidden ignored", ignored: true },
              { type: "text", text: "hidden synthetic", synthetic: true },
              { type: "text", text: "visible" },
            ],
          },
        ]),
      ),
    } as unknown as ISessionClient;
    expect(await fetchLastAssistantText(client, "sess-1")).toBe("visible");
  });

  it("returns null when every text part is hidden", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() =>
        Promise.resolve([
          {
            info: { role: "assistant" },
            parts: [
              { type: "text", text: "hidden", ignored: true },
              { type: "text", text: "also hidden", synthetic: true },
            ],
          },
        ]),
      ),
    } as unknown as ISessionClient;
    expect(await fetchLastAssistantText(client, "sess-1")).toBeNull();
  });

  it("logs a warning when the message fetch rejects", async () => {
    const logState = beginLogTest();
    const sink = createMemorySink({ capacity: 8 });
    configureLogging({ sinks: [sink], level: "debug" });
    try {
      const client: ISessionClient = {
        messages: vi.fn(() => Promise.reject(new Error("rpc failed"))),
      } as unknown as ISessionClient;
      expect(await fetchLastAssistantText(client, "sess-log")).toBeNull();
      const record = sink.records().find((item) =>
        item.channel === "hooks-context" && item.level === "warn" && item.fields?.sessionID === "sess-log");
      expect(record).toBeDefined();
      expect(record?.fields?.error).toContain("rpc failed");
    } finally {
      endLogTest(logState);
    }
  });

  it("returns null when messages returns null", async () => {
    const client: ISessionClient = {
      messages: vi.fn(() => Promise.resolve(null)),
    } as unknown as ISessionClient;
    const result = await fetchLastAssistantText(client, "sess-1");
    expect(result).toBeNull();
  });
});
