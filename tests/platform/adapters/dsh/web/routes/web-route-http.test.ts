import { describe, expect, it } from "vitest";
import type { IncomingMessage, ServerResponse } from "node:http";
import { errorBody, isRecord, readRequestBody, sendJson } from "../../../../../../src/platform/adapters/dsh/web/routes/web-route-http.ts";
import { mostRecentSessionId } from "../../../../../../src/platform/adapters/dsh/web/routes/web-session-recency.ts";
import type { DshSessionLike } from "../../../../../../src/platform/adapters/dsh/session/session.ts";

function fakeRes() {
  const state = { status: 0, headers: {} as Record<string, string>, body: "", ended: 0, writeHeadCalls: 0 };
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers: Record<string, string>) {
      state.writeHeadCalls++;
      state.status = status;
      state.headers = headers;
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

describe("shared dsh web route HTTP helpers (M-8)", () => {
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

    const listeners = new Map<string, Array<(...args: any[]) => void>>();
    const req = {
      complete: false,
      on(event: string, cb: (...args: any[]) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), cb]);
        return this;
      },
    } as unknown as IncomingMessage;
    const pending = readRequestBody(req, 4);
    for (const cb of listeners.get("data") ?? []) cb(Buffer.from("12345"));
    for (const cb of listeners.get("end") ?? []) cb();
    await expect(pending).resolves.toEqual({ text: "", tooLarge: true, aborted: false });

    expect(mostRecentSessionId([
      { id: "a", snapshotEvents: () => [{ type: "turn/start", seq: 0, time: 10, data: { turn: 1 } }] },
      { id: "b", snapshotEvents: () => [{ type: "turn/start", seq: 0, time: 20, data: { turn: 1 } }] },
    ] as unknown as DshSessionLike[])).toBe("b");
  });
});
