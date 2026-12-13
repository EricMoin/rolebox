import { describe, expect, it } from "vitest";
import {
  mapOpencodeEventType,
  normalizeOpencodeEvent,
} from "../../../../src/platform/adapters/opencode/event-bridge.ts";

describe("opencode v1 event normalization", () => {
  it("resolves inherited Object.prototype names to unknown instead of prototype values", () => {
    for (const name of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(mapOpencodeEventType(name)).toBe("unknown");
      const event = normalizeOpencodeEvent({ type: name, properties: { sessionID: "ses_1" } });
      expect(event.type).toBe("unknown");
      expect(event.rawType).toBe(name);
    }
  });

  it("maps declared host events and leaves unmapped ones unknown", () => {
    expect(mapOpencodeEventType("session.idle")).toBe("session.idle");
    expect(mapOpencodeEventType("session.status")).toBe("session.status");
    expect(mapOpencodeEventType("session.error")).toBe("session.error");
    expect(mapOpencodeEventType("session.deleted")).toBe("session.deleted");
    expect(mapOpencodeEventType("message.updated")).toBe("message.updated");
    expect(mapOpencodeEventType("message.part.updated")).toBe("part.updated");
    expect(mapOpencodeEventType("permission.asked")).toBe("unknown");
  });

  it("treats non-record and array properties as empty", () => {
    for (const properties of ["text", 42, ["a", "b"], null]) {
      const event = normalizeOpencodeEvent({ type: "session.idle", properties });
      expect(event.type).toBe("session.idle");
      expect(event.properties).toEqual({});
    }
  });

  it("never throws on malformed raw events and copies their properties", () => {
    for (const raw of [null, undefined, 42, "session.idle", []]) {
      const event = normalizeOpencodeEvent(raw);
      expect(event.type).toBe("unknown");
      expect(event.properties).toEqual({});
    }
    const raw = { type: "session.idle", properties: { sessionID: "ses_1" } };
    const event = normalizeOpencodeEvent(raw);
    expect(event.properties).not.toBe(raw.properties);
    event.properties["sessionID"] = "changed";
    expect(raw.properties["sessionID"]).toBe("ses_1");
  });
});
