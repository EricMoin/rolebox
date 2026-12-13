import { describe, expect, it, vi } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  errorBody,
  handleRouteError,
  readJsonBody,
  readRequestBody,
  removeListener,
  sendJson,
} from "../../../../../../src/platform/adapters/dsh/web/routes/web-route-http.ts";
import { isRecord } from "../../../../../../src/platform/adapters/dsh/web/routes/web-route-contract.ts";
import { mostRecentSessionId } from "../../../../../../src/platform/adapters/dsh/web/routes/web-session-recency.ts";
import type { DshSessionLike } from "../../../../../../src/platform/adapters/dsh/session/session.ts";

function fakeRes() {
  const state = { status: 0, headers: {} as Record<string, string>, body: "", ended: 0, writeHeadCalls: 0 };
  const res = {
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    writeHead(status: number, headers: Record<string, string>) {
      state.writeHeadCalls++;
      state.status = status;
      state.headers = headers;
      this.headersSent = true;
      return this;
    },
    end(text = "") {
      state.ended++;
      state.body = text;
      this.writableEnded = true;
      return this;
    },
  };
  return { res: res as unknown as ServerResponse, state, raw: res };
}

function fakeReq(options: { complete?: boolean; destroyed?: boolean; readableEnded?: boolean } = {}) {
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const req = {
    complete: options.complete ?? false,
    destroyed: options.destroyed ?? false,
    readableEnded: options.readableEnded ?? false,
    on(event: string, cb: (...args: any[]) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), cb]);
      return this;
    },
    off(event: string, cb: (...args: any[]) => void) {
      listeners.set(
        event,
        (listeners.get(event) ?? []).filter((candidate) => candidate !== cb),
      );
      return this;
    },
  };
  return {
    req: req as unknown as IncomingMessage,
    raw: req,
    listeners,
    emit(event: string, ...args: unknown[]): void {
      for (const cb of [...(listeners.get(event) ?? [])]) cb(...args);
    },
  };
}

describe("shared dsh web route HTTP helpers", () => {
  it("sends JSON with noStore support and skips finished/destroyed responses", () => {
    const first = fakeRes();
    sendJson(first.res, 200, { ok: true }, { noStore: true });
    expect(first.state.status).toBe(200);
    expect(first.state.headers["Content-Type"]).toContain("application/json");
    expect(first.state.headers["Cache-Control"]).toBe("no-store");
    expect(first.state.body).toBe('{"ok":true}');

    const finished = fakeRes();
    finished.raw.writableEnded = true;
    sendJson(finished.res, 500, { ok: false });
    expect(finished.state.writeHeadCalls).toBe(0);

    const destroyed = fakeRes();
    destroyed.raw.destroyed = true;
    sendJson(destroyed.res, 500, { ok: false });
    expect(destroyed.state.writeHeadCalls).toBe(0);
  });

  it("shares errorBody/isRecord and reads bounded request bodies with abort detection", async () => {
    expect(errorBody("boom")).toEqual({ ok: false, error: "boom" });
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);

    const first = fakeReq();
    const pending = readRequestBody(first.req, 4);
    first.emit("data", Buffer.from("12345"));
    first.emit("end");
    await expect(pending).resolves.toEqual({ text: "", tooLarge: true, aborted: false });
    // Every request listener is released once the body settles.
    for (const callbacks of first.listeners.values()) {
      expect(callbacks).toEqual([]);
    }

    const aborted = fakeReq();
    const closePending = readRequestBody(aborted.req, 64);
    aborted.emit("data", Buffer.from("partial"));
    aborted.emit("close");
    await expect(closePending).resolves.toEqual({
      text: "partial",
      tooLarge: false,
      aborted: true,
    });
    for (const callbacks of aborted.listeners.values()) {
      expect(callbacks).toEqual([]);
    }

    expect(mostRecentSessionId([
      { id: "a", snapshotEvents: () => [{ type: "turn/start", seq: 0, time: 10, data: { turn: 1 } }] },
      { id: "b", snapshotEvents: () => [{ type: "turn/start", seq: 0, time: 20, data: { turn: 1 } }] },
    ] as unknown as DshSessionLike[])).toBe("b");
  });

  it("parses JSON bodies into typed outcomes and removes listeners through either emitter API", async () => {
    const okReq = fakeReq();
    const okPending = readJsonBody(okReq.req, 64);
    okReq.emit("data", Buffer.from('{"session":"s1"}'));
    okReq.emit("end");
    await expect(okPending).resolves.toEqual({ ok: true, value: { session: "s1" } });

    const badReq = fakeReq();
    const badPending = readJsonBody(badReq.req, 64);
    badReq.emit("data", Buffer.from("{not json"));
    badReq.emit("end");
    await expect(badPending).resolves.toEqual({
      ok: false,
      aborted: false,
      status: 400,
      error: "Invalid JSON body",
    });

    const legacy = {
      removeListener: vi.fn(),
    };
    const listener = () => {};
    removeListener(legacy, "close", listener);
    expect(legacy.removeListener).toHaveBeenCalledWith("close", listener);

    const failedRes = fakeRes();
    failedRes.raw.headersSent = true;
    const log = { error: vi.fn() };
    handleRouteError(failedRes.res, log, "route failed", new TypeError("boom"));
    expect(log.error).toHaveBeenCalledWith("route failed", {
      error: expect.objectContaining({ message: "boom" }),
    });
    expect(failedRes.state.ended).toBe(1);
  });

  it("fast-returns for already-terminal requests and still reads a buffered complete body", async () => {
    const destroyed = fakeReq({ destroyed: true, complete: false });
    await expect(readRequestBody(destroyed.req, 64)).resolves.toEqual({
      text: "",
      tooLarge: false,
      aborted: true,
    });
    expect(destroyed.listeners.size).toBe(0);

    const ended = fakeReq({ readableEnded: true, complete: true });
    await expect(readRequestBody(ended.req, 64)).resolves.toEqual({
      text: "",
      tooLarge: false,
      aborted: false,
    });
    expect(ended.listeners.size).toBe(0);

    const endedAndClosed = fakeReq({ readableEnded: true, complete: true, destroyed: true });
    await expect(readRequestBody(endedAndClosed.req, 64)).resolves.toEqual({
      text: "",
      tooLarge: false,
      aborted: false,
    });

    // `complete` alone is not terminal while the unread body remains buffered.
    const buffered = fakeReq({ complete: true, readableEnded: false });
    const pending = readRequestBody(buffered.req, 64);
    buffered.emit("data", Buffer.from("body"));
    buffered.emit("end");
    await expect(pending).resolves.toEqual({
      text: "body",
      tooLarge: false,
      aborted: false,
    });
  });
});
