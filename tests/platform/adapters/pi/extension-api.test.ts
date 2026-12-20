import { describe, expect, it } from "vitest";
import {
  extensionContext,
  extensionEventAgent,
  extensionEventSessionId,
  extensionField,
  extensionNonEmptyString,
  extensionSessionDir,
  extensionSessionFile,
  extensionSessionId,
  extensionString,
  subscribeExtensionEvent,
} from "../../../../src/platform/adapters/pi/extension-api.ts";

describe("Pi extension-api safe field helpers", () => {
  it("rejects arrays and primitives instead of treating them as objects", () => {
    expect(extensionField(["a"], "length")).toBeUndefined();
    expect(extensionField(null, "x")).toBeUndefined();
    expect(extensionField("str", "length")).toBeUndefined();
    expect(extensionContext([])).toBeUndefined();
    expect(extensionContext("nope")).toBeUndefined();
    expect(extensionString(["x"], "0")).toBeUndefined();
  });

  it("returns only non-empty strings for id/name lookups", () => {
    expect(extensionNonEmptyString({ id: "" }, "id")).toBeUndefined();
    expect(extensionNonEmptyString({ id: 42 }, "id")).toBeUndefined();
    expect(extensionNonEmptyString({ id: "ok" }, "id")).toBe("ok");
  });

  it("catches host getSessionId throws and rejects non-string returns", () => {
    expect(
      extensionSessionId({
        sessionManager: {
          getSessionId: () => {
            throw new Error("boom");
          },
        },
      }),
    ).toBeUndefined();
    expect(
      extensionSessionId({ sessionManager: { getSessionId: () => 123 } }),
    ).toBeUndefined();
    expect(
      extensionSessionId({ sessionManager: { getSessionId: () => "sid-1" } }),
    ).toBe("sid-1");
    expect(extensionSessionId({ sessionManager: [] })).toBeUndefined();
  });

  it("reads the session file path and degrades safely on throwing hosts", () => {
    expect(extensionSessionFile({ sessionManager: { getSessionFile: () => "/tmp/live.jsonl" } })).toBe(
      "/tmp/live.jsonl",
    );
    expect(
      extensionSessionFile({
        sessionManager: {
          getSessionFile: () => {
            throw new Error("boom");
          },
        },
      }),
    ).toBeUndefined();
    expect(extensionSessionFile({ sessionManager: { getSessionFile: () => 42 } })).toBeUndefined();
    expect(extensionSessionFile({ sessionManager: {} })).toBeUndefined();
    expect(extensionSessionFile(undefined)).toBeUndefined();
  });

  it("reads the session directory from ctx.sessionDir or sessionManager.getSessionDir safely", () => {
    expect(extensionSessionDir({ sessionDir: "/direct/sessions" })).toBe("/direct/sessions");
    expect(
      extensionSessionDir({
        sessionManager: { getSessionDir: () => "/manager/sessions" },
      }),
    ).toBe("/manager/sessions");
    expect(
      extensionSessionDir({
        sessionDir: "/direct/wins",
        sessionManager: { getSessionDir: () => "/manager/loses" },
      }),
    ).toBe("/direct/wins");
    expect(
      extensionSessionDir({
        sessionManager: {
          getSessionDir: () => {
            throw new Error("boom");
          },
        },
      }),
    ).toBeUndefined();
    expect(extensionSessionDir({ sessionManager: { getSessionDir: () => "" } })).toBeUndefined();
    expect(extensionSessionDir({ sessionManager: { getSessionDir: () => 42 } })).toBeUndefined();
    expect(extensionSessionDir({ sessionDir: "" })).toBeUndefined();
    expect(extensionSessionDir(undefined)).toBeUndefined();
  });
});

describe("Pi extension-api event identity and subscription helpers", () => {
  it("resolves session ids through the full fallback chain and skips empty fields", () => {
    expect(extensionEventSessionId({ sessionID: "direct" })).toBe("direct");
    expect(
      extensionEventSessionId({ sessionID: "", info: { sessionId: "from-info" } }),
    ).toBe("from-info");
    expect(extensionEventSessionId({}, { sessionManager: { getSessionId: () => "ctx-id" } })).toBe(
      "ctx-id",
    );
    expect(extensionEventSessionId({ info: { id: "" } })).toBeUndefined();
  });

  it("extracts agents and reports active-agent ref throws without propagating", () => {
    expect(extensionEventAgent({ agent: "evt-agent" })).toBe("evt-agent");
    expect(extensionEventAgent({ agent: "", agentID: "id-agent" })).toBe("id-agent");
    expect(extensionEventAgent({}, { get: () => null }, { agent: "ctx-agent" })).toBe(
      "ctx-agent",
    );
    expect(extensionEventAgent({}, { get: () => "ref-agent" })).toBe("ref-agent");
    const errors: unknown[] = [];
    expect(
      extensionEventAgent(
        {},
        {
          get: () => {
            throw new Error("ref failed");
          },
        },
        undefined,
        (error) => errors.push(error),
      ),
    ).toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it("passes the resolved session id to a session-aware active-agent lookup", () => {
    const seen: Array<string | undefined> = [];
    const lookup = {
      get: (sessionId?: string) => {
        seen.push(sessionId);
        return sessionId === "sess-a" ? "role-a" : sessionId === "sess-b" ? "role-b" : null;
      },
    };
    expect(extensionEventAgent({ sessionID: "sess-a" }, lookup)).toBe("role-a");
    expect(
      extensionEventAgent(
        {},
        lookup,
        { sessionManager: { getSessionId: () => "sess-b" } },
      ),
    ).toBe("role-b");
    // Explicit event/ctx agent overrides still win without consulting the lookup.
    expect(extensionEventAgent({ agent: "explicit" }, lookup)).toBe("explicit");
    expect(extensionEventAgent({}, lookup, { agent: "ctx-explicit" })).toBe("ctx-explicit");
    expect(seen).toEqual(["sess-a", "sess-b"]);
  });

  it("normalizes guarded host event subscriptions", () => {
    const unsubscribe = () => {};
    const host = { on: (_event: string, _handler: (event: unknown, ctx: unknown) => unknown) => unsubscribe };
    const ok = subscribeExtensionEvent(host, "message_start", () => undefined);
    expect(ok).toEqual({ ok: true, unsubscribe });

    const noUnsub = subscribeExtensionEvent(
      { on: () => undefined },
      "message_start",
      () => undefined,
    );
    expect(noUnsub).toEqual({ ok: true });

    const missing = subscribeExtensionEvent({}, "message_start", () => undefined);
    expect(missing.ok).toBe(false);

    const thrown = new Error("host rejected");
    const failed = subscribeExtensionEvent(
      { on: () => { throw thrown; } },
      "message_start",
      () => undefined,
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toBe(thrown);
  });
});
