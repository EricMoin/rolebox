import { describe, expect, it } from "vitest";
import {
  extensionContext,
  extensionEventAgent,
  extensionEventSessionId,
  extensionField,
  extensionNonEmptyString,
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
