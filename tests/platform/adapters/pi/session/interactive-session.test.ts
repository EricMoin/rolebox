import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PiInteractiveSessionTracker } from "../../../../../src/platform/adapters/pi/session/interactive-session.ts";
import type { PiExtensionContext, PiExtensionSessionManager } from "../../../../../src/platform/adapters/pi/extension-api.ts";
import { createMockLogger } from "../../../../helpers/pi-mocks.ts";

function sessionManager(
  id: string | undefined,
  file?: string,
  entries: () => readonly unknown[] = () => [],
): PiExtensionSessionManager {
  return {
    ...(id === undefined ? {} : { getSessionId: () => id }),
    ...(file === undefined ? {} : { getSessionFile: () => file }),
    getEntries: entries,
  };
}

function ctx(manager: PiExtensionSessionManager, isIdle?: () => boolean): PiExtensionContext {
  return {
    sessionManager: manager,
    ...(isIdle === undefined ? {} : { isIdle }),
    hasUI: false,
  };
}

let workspace: string;

beforeEach(() => {
  workspace = realpathSync(mkdtempSync(join(tmpdir(), "pi-interactive-session-")));
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("PiInteractiveSessionTracker", () => {
  it("tracks session identity/file across start, resume and fork and busy/idle lifecycle", () => {
    const initial = sessionManager("owner-a", join(workspace, "a.jsonl"), () => []);
    const tracker = new PiInteractiveSessionTracker(
      { ctx: ctx(initial) },
      { activeAgent: () => "developer" },
    );
    expect(tracker.currentSessionId()).toBe("owner-a");
    expect(tracker.filePath()).toBe(join(workspace, "a.jsonl"));
    expect(tracker.activeAgent()).toBe("developer");
    expect(tracker.isBusy("owner-a")).toBe(false);
    expect(tracker.isBusy("other")).toBeUndefined();

    tracker.observe("agent_start", { type: "agent_start" }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(true);
    tracker.observe("agent_settled", { type: "agent_settled", aborted: false }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(false);

    // Real Pi extension agent_end has no willRetry and fires before retry
    // backoff, post-run compaction and agent_settled; the host context still
    // reports non-idle while the run is active.
    tracker.observe("agent_start", { type: "agent_start" }, ctx(initial, () => false));
    tracker.observe("agent_end", { type: "agent_end", messages: [] }, ctx(initial, () => false));
    expect(tracker.isBusy("owner-a")).toBe(true);
    // Without a host idle probe, agent_end is not terminal until agent_settled.
    tracker.observe("agent_end", { type: "agent_end", messages: [] }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(true);
    tracker.observe("agent_settled", { type: "agent_settled", aborted: false }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(false);

    tracker.observe("message_start", { type: "message_start" }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(true);
    tracker.observe("message_start", { type: "message_start" }, ctx(initial, () => true));
    expect(tracker.isBusy("owner-a")).toBe(false);
    tracker.observe("tool_call", { type: "tool_call", toolName: "bash" }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(true);

    tracker.observe("agent_settled", { type: "agent_settled", aborted: false }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(false);
    tracker.observe("message_start", {
      type: "message_start",
      message: { role: "custom", customType: "rolebox-inject", content: "silent" },
    }, ctx(initial));
    expect(tracker.isBusy("owner-a")).toBe(false);

    const resumed = sessionManager("owner-b", join(workspace, "b.jsonl"), () => []);
    tracker.observe("session_start", { type: "session_start", reason: "resume" }, ctx(resumed));
    expect(tracker.currentSessionId()).toBe("owner-b");
    expect(tracker.filePath()).toBe(join(workspace, "b.jsonl"));
    expect(tracker.isBusy("owner-b")).toBe(false);
    expect(tracker.isBusy("owner-a")).toBeUndefined();

    tracker.observe("agent_start", { type: "agent_start" }, ctx(resumed));
    expect(tracker.isBusy("owner-b")).toBe(true);
    const forked = sessionManager("owner-c", join(workspace, "c.jsonl"), () => []);
    tracker.observe("session_start", {
      type: "session_start",
      reason: "fork",
      previousSessionFile: join(workspace, "b.jsonl"),
    }, ctx(forked));
    expect(tracker.currentSessionId()).toBe("owner-c");
    expect(tracker.filePath()).toBe(join(workspace, "c.jsonl"));
    expect(tracker.isBusy("owner-c")).toBe(false);

    tracker.observe("agent_start", { type: "agent_start" }, ctx(forked));
    tracker.observe("session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx(forked));
    expect(tracker.isBusy("owner-c")).toBe(false);
  });

  it("reads canonical messages from host session entries and falls back to the native file", async () => {
    const base = Date.now();
    const entries = [
      {
        type: "custom_message",
        id: "e1",
        parentId: null,
        timestamp: new Date(base).toISOString(),
        customType: "rolebox-team-delivery",
        content: "[rolebox-team d-1]\nTeam: t",
        display: true,
      },
      {
        type: "message",
        id: "e2",
        parentId: "e1",
        timestamp: new Date(base + 1).toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          stopReason: "stop",
          timestamp: base + 1,
          provider: "test",
          model: "test-model",
        },
      },
    ];
    const withEntries = new PiInteractiveSessionTracker({
      ctx: ctx(sessionManager("entries-session", undefined, () => entries)),
    });
    const projected = await withEntries.messages();
    expect(projected).toHaveLength(2);
    expect(projected[0]!.info.role).toBe("custom");
    expect((projected[0]!.parts[0] as { text?: string }).text?.startsWith("[rolebox-team d-1]")).toBe(true);
    expect(projected[1]!.info.role).toBe("assistant");

    const { SessionManager } = await import("@earendil-works/pi-coding-agent");
    const nativePath = join(workspace, "native.jsonl");
    const manager = SessionManager.open(nativePath);
    manager.appendMessage({ role: "user", content: "from file", timestamp: base } as never);
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "file answer" }],
      stopReason: "stop",
      timestamp: base + 10,
    } as never);
    const withFile = new PiInteractiveSessionTracker({
      ctx: ctx(sessionManager("file-session", nativePath, () => [])),
    });
    const fromFile = await withFile.messages();
    expect(fromFile.length).toBeGreaterThanOrEqual(2);
    expect((fromFile[0]!.parts[0] as { text?: string }).text).toBe("from file");
    expect(fromFile.at(-1)!.info.role).toBe("assistant");
  });

  it("injects prompts with sendMessage honoring noReply and reports host failures", async () => {
    const log = createMockLogger();
    const entries: unknown[] = [];
    const manager = sessionManager("live", undefined, () => entries);
    const recordCustom = (content: string) => {
      entries.push({
        type: "custom_message",
        id: `entry-${entries.length + 1}`,
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "rolebox-team-delivery",
        content,
        display: true,
      });
    };
    const sendMessage = vi.fn((message: { content: string }) => {
      recordCustom(message.content);
    });
    const tracker = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendMessage }, { log });

    const result = await tracker.prompt({
      sessionId: "live",
      text: "[rolebox-team d-1]\nTeam: t",
      noReply: false,
    });
    expect(result).toEqual({ id: "live" });
    expect(sendMessage).toHaveBeenCalledWith(
      {
        customType: "rolebox-team-delivery",
        content: "[rolebox-team d-1]\nTeam: t",
        display: true,
        details: { source: "rolebox-team" },
      },
      { triggerTurn: true, deliverAs: "followUp" },
    );
    expect(tracker.isBusy("live")).toBe(true);

    const silentSend = vi.fn((message: { content: string }) => {
      recordCustom(message.content);
    });
    const silent = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendMessage: silentSend }, { log });
    expect(await silent.prompt({ sessionId: "live", text: "note", noReply: true })).toEqual({ id: "live" });
    expect(silentSend).toHaveBeenCalledWith(
      expect.objectContaining({ content: "note" }),
      { triggerTurn: false, deliverAs: "followUp" },
    );
    expect(silent.isBusy("live")).toBe(false);

    const mismatch = vi.fn();
    const wrong = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendMessage: mismatch }, { log });
    expect(await wrong.prompt({ sessionId: "other", text: "nope" })).toBeNull();
    expect(mismatch).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith("Interactive prompt refused — session mismatch", expect.objectContaining({
      sessionId: "other",
      currentSessionId: "live",
    }));

    const failing = vi.fn(() => Promise.reject(new Error("host rejected")));
    const failed = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendMessage: failing }, { log });
    expect(await failed.prompt({ sessionId: "live", text: "boom" })).toBeNull();
    expect(failed.isBusy("live")).toBe(false);
    expect(log.warn).toHaveBeenCalledWith("Interactive prompt injection failed", expect.objectContaining({
      error: "host rejected",
    }));
  });

  it("confirms trigger-turn prompts from host lifecycle events and stays busy through agent_end", async () => {
    const entries: unknown[] = [];
    const manager = sessionManager("live", undefined, () => entries);
    const sendMessage = vi.fn();
    const tracker = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendMessage }, {
      log: createMockLogger(),
      confirmTimeoutMs: 500,
    });
    const pending = tracker.prompt({
      sessionId: "live",
      text: "[rolebox-team d-2]\nTeam: t",
      noReply: false,
    });
    await Promise.resolve();
    expect(tracker.isBusy("live")).toBe(false);
    tracker.observe("agent_start", { type: "agent_start" }, ctx(manager, () => false));
    expect(await pending).toEqual({ id: "live" });
    expect(tracker.isBusy("live")).toBe(true);
    tracker.observe("agent_end", { type: "agent_end", messages: [] }, ctx(manager, () => false));
    expect(tracker.isBusy("live")).toBe(true);
    tracker.observe("agent_settled", { type: "agent_settled", aborted: false }, ctx(manager, () => true));
    expect(tracker.isBusy("live")).toBe(false);

    // A matching custom message event also confirms an injected delivery.
    const eventSend = vi.fn();
    const viaEvent = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendMessage: eventSend }, {
      log: createMockLogger(),
      confirmTimeoutMs: 500,
    });
    const silent = viaEvent.prompt({ sessionId: "live", text: "event note", noReply: true });
    await Promise.resolve();
    viaEvent.observe("message_end", {
      type: "message_end",
      message: { role: "custom", customType: "rolebox-team-delivery", content: "event note" },
    }, ctx(manager));
    expect(await silent).toEqual({ id: "live" });
    expect(viaEvent.isBusy("live")).toBe(false);
  });

  it("fails closed without optimistically marking busy when void sendMessage is never accepted", async () => {
    const log = createMockLogger();
    const manager = sessionManager("live");
    const sendMessage = vi.fn(() => undefined);
    const tracker = new PiInteractiveSessionTracker(
      { ctx: ctx(manager), sendMessage },
      { log, confirmTimeoutMs: 30, confirmPollMs: 5 },
    );
    expect(await tracker.prompt({
      sessionId: "live",
      text: "[rolebox-team d-3]\nTeam: t",
    })).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(tracker.isBusy("live")).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(
      "Interactive prompt was not accepted by the host",
      expect.objectContaining({ sessionId: "live", timeoutMs: 30 }),
    );
  });

  it("uses sendUserMessage only when a turn can be triggered and refuses unavailable hosts", async () => {
    const entries: unknown[] = [];
    const manager = sessionManager("live", undefined, () => entries);
    let legacy!: PiInteractiveSessionTracker;
    const sendUserMessage = vi.fn(() => {
      legacy.observe("agent_start", { type: "agent_start" }, ctx(manager, () => false));
    });
    legacy = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendUserMessage }, {
      log: createMockLogger(),
      confirmTimeoutMs: 500,
    });
    expect(await legacy.prompt({ sessionId: "live", text: "legacy" })).toEqual({ id: "live" });
    expect(sendUserMessage).toHaveBeenCalledWith("legacy");
    expect(legacy.isBusy("live")).toBe(true);

    const silentLegacy = new PiInteractiveSessionTracker({ ctx: ctx(manager), sendUserMessage }, {
      log: createMockLogger(),
    });
    expect(await silentLegacy.prompt({ sessionId: "live", text: "silent", noReply: true })).toBeNull();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);

    const unavailable = new PiInteractiveSessionTracker({ ctx: ctx(manager) }, { log: createMockLogger() });
    expect(await unavailable.prompt({ sessionId: "live", text: "none" })).toBeNull();

    const unknown = new PiInteractiveSessionTracker({ ctx: {} }, { log: createMockLogger() });
    expect(unknown.currentSessionId()).toBeUndefined();
    expect(await unknown.prompt({ sessionId: "live", text: "none" })).toBeNull();
  });
});
