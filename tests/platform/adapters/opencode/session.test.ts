import { describe, expect, it, vi } from "vitest";
import { OpencodeSessionAdapter } from "../../../../src/platform/adapters/opencode/session.ts";
import {
  SessionCreateRejectedError,
  isSessionCreateRejected,
} from "../../../../src/platform/types.ts";

function makeLogger() {
  const debug = vi.fn();
  return {
    logger: { debug, info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    debug,
  };
}

function adapterWith(session: Record<string, unknown>, logger?: unknown): OpencodeSessionAdapter {
  const { logger: fallback } = makeLogger();
  return new OpencodeSessionAdapter(
    { session } as never,
    logger === undefined ? { logger: fallback } : { logger: logger as never },
  );
}

describe("OpencodeSessionAdapter response-shape validation", () => {
  it("degrades malformed list/get responses instead of leaking non-arrays downstream", async () => {
    const { logger, debug } = makeLogger();
    const adapter = adapterWith({
      list: async () => ({ data: { sessions: [] } }),
      get: async () => ({ data: ["not", "a", "session"] }),
      messages: async () => ({ data: "broken" }),
      children: async () => ({}),
      todo: async () => ({ data: 42 }),
      diff: async () => ({ data: null }),
      fork: async () => ({}),
    }, logger);

    expect(await adapter.list()).toEqual([]);
    expect(await adapter.get("s1")).toBeNull();
    expect(await adapter.messages("s1")).toEqual([]);
    expect(await adapter.children("s1")).toEqual([]);
    expect(await adapter.todo("s1")).toEqual([]);
    expect(await adapter.diff("s1")).toEqual([]);
    expect(await adapter.fork("s1")).toBeNull();
    expect(debug).toHaveBeenCalledWith(
      "opencode session list response had non-array data",
      expect.objectContaining({ error: expect.any(String) }),
    );
  });

  it("returns null on unreadable prompt/promptSync payloads and coerces parts explicitly", async () => {
    const { logger, debug } = makeLogger();
    const bodies: unknown[] = [];
    const adapter = adapterWith({
      promptAsync: async (input: { body: unknown }) => {
        bodies.push(input.body);
        return "not-a-response";
      },
      prompt: async () => ({ data: { parts: "not-an-array" } }),
    }, logger);

    expect(await adapter.prompt("s1", { parts: [{ type: "text", text: "hi" }] })).toBeNull();
    expect(await adapter.promptSync("s1", { parts: [{ type: "text", text: "q" }] })).toBeNull();

    await adapter.prompt("s1", { parts: [{ type: "mention", text: "hi" }] });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual({ parts: [{ type: "text", text: "hi" }] });
    expect(bodies[1]).toEqual({ parts: [{ type: "text", text: "hi" }] });
    expect(debug).toHaveBeenCalledWith(
      "opencode session prompt coerced a non-text part to a text part",
      { type: "mention" },
    );
  });

  it("keeps the async prompt success sentinel when the host returns no body", async () => {
    const adapter = adapterWith({ promptAsync: async () => ({}) });
    expect(await adapter.prompt("ses_1", { parts: [{ type: "text", text: "hi" }] })).toEqual({
      id: "ses_1",
    });
  });
});

describe("OpencodeSessionAdapter.abort", () => {
  it("propagates an SDK error field or false data as a failed abort", async () => {
    const failed = adapterWith({
      abort: async () => ({ data: undefined, error: { message: "denied" } }),
    });
    expect(await failed.abort("s1")).toBe(false);

    const notStopped = adapterWith({ abort: async () => ({ data: false }) });
    expect(await notStopped.abort("s1")).toBe(false);

    const accepted = adapterWith({ abort: async () => ({ data: true }) });
    expect(await accepted.abort("s1")).toBe(true);

    const legacyEmpty = adapterWith({ abort: async () => ({}) });
    expect(await legacyEmpty.abort("s1")).toBe(true);
  });

  it("returns false when the abort call throws", async () => {
    const adapter = adapterWith({ abort: async () => { throw new Error("gone"); } });
    expect(await adapter.abort("s1")).toBe(false);
  });
});

describe("OpencodeSessionAdapter.create", () => {
  it("rejects an empty or malformed success body instead of fabricating a session id", async () => {
    for (const result of [
      {},
      { data: undefined },
      { data: null },
      { data: {} },
      { data: { id: "" } },
      { data: { id: 42 } },
    ]) {
      const { logger, debug } = makeLogger();
      const adapter = adapterWith({ create: async () => result }, logger);
      let caught: unknown;
      try {
        await adapter.create({ directory: "/tmp/project" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(SessionCreateRejectedError);
      expect(isSessionCreateRejected(caught)).toBe(true);
      expect((caught as SessionCreateRejectedError).code).toBe("MissingSessionId");
      // A rejection is not logged as a transport failure.
      expect(debug).not.toHaveBeenCalled();
    }
  });

  it("raises a tagged rejection for an unreadable response object", async () => {
    const adapter = adapterWith({ create: async () => null });
    let caught: unknown;
    try {
      await adapter.create({ directory: "/tmp/project" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SessionCreateRejectedError);
    expect((caught as SessionCreateRejectedError).code).toBe("InvalidResponse");
  });

  it("returns the host session when data carries a real id", async () => {
    const session = {
      id: "ses_real",
      projectID: "p",
      directory: "/tmp/project",
      title: "worker",
      version: "1.0",
      time: { created: 1, updated: 2 },
    };
    const adapter = adapterWith({ create: async () => ({ data: session }) });
    expect(await adapter.create({ directory: "/tmp/project" })).toEqual(session);
  });

  it("re-throws and logs a transport failure", async () => {
    const boom = new Error("transport down");
    const { logger, debug } = makeLogger();
    const adapter = adapterWith({ create: async () => { throw boom; } }, logger);
    await expect(adapter.create({ directory: "/tmp/project" })).rejects.toBe(boom);
    expect(debug).toHaveBeenCalledWith(
      "opencode session create failed",
      expect.objectContaining({ error: "transport down" }),
    );
  });
});
