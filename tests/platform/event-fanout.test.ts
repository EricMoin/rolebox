import { describe, expect, it, vi } from "vitest";
import { CanonicalEventFanout } from "../../src/platform/event-fanout.ts";
import { PiEventBridge } from "../../src/platform/adapters/pi/hooks/event-bridge.ts";
import { DshEventBridge } from "../../src/platform/adapters/dsh/hooks/event-bridge.ts";

describe("CanonicalEventFanout shared by platform bridges (M-9)", () => {
  it("dispatches general then type handlers, aggregates failures, and unsubscribes cleanly", async () => {
    const fanout = new CanonicalEventFanout("TestBridge");
    const calls: string[] = [];
    const offGeneral = fanout.on(() => { calls.push("general"); });
    const offType = fanout.onType("session.idle", () => { calls.push("typed"); });

    await fanout.emit({ type: "session.idle", rawType: "x", properties: {} });
    expect(calls).toEqual(["general", "typed"]);
    offGeneral();
    offType();
    await fanout.emit({ type: "session.idle", rawType: "x", properties: {} });
    expect(calls).toEqual(["general", "typed"]);

    fanout.on(() => { throw new Error("first"); });
    fanout.onType("session.idle", () => { throw new Error("second"); });
    await expect(fanout.emit({ type: "session.idle", rawType: "x", properties: {} }))
      .rejects.toMatchObject({ errors: [expect.any(Error), expect.any(Error)] });
  });

  it("keeps Pi and DSH bridge error prefixes and fan-out semantics consistent", async () => {
    const pi = new PiEventBridge();
    const listeners: Array<(...args: unknown[]) => void> = [];
    const dsh = new DshEventBridge({
      on: (_event, listener) => { listeners.push(listener); return () => {}; },
      emit: () => {},
    });
    const piHandler = vi.fn(() => { throw new Error("pi-fail"); });
    const dshHandler = vi.fn(() => { throw new Error("dsh-fail"); });
    pi.on(piHandler);
    dsh.on(dshHandler);
    const event = { type: "session.idle" as const, rawType: "test", properties: {} };
    await expect(pi.emit(event)).rejects.toThrow(/PiEventBridge.emit/);
    await expect(dsh.emit(event)).rejects.toThrow(/DshEventBridge.emit/);
    expect(piHandler).toHaveBeenCalledTimes(1);
    expect(dshHandler).toHaveBeenCalledTimes(1);
  });
});
