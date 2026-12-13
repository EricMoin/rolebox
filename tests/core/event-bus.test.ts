import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  EventBus,
  type CanonicalBusEventPayload,
  type HookChatMessagePayload,
  type ServicePermanentlyDegradedPayload,
} from "../../src/core/event-bus.ts";

describe("EventBus", () => {
  it("runs handlers sequentially in subscription order and awaits async handlers", async () => {
    const bus = new EventBus();
    const order: string[] = [];
    bus.on("e", async () => {
      order.push("first:start");
      await Promise.resolve();
      order.push("first:end");
    });
    bus.on("e", () => {
      order.push("second");
    });

    await bus.emit("e", { id: 1 });

    expect(order).toEqual(["first:start", "first:end", "second"]);
  });

  it("isolates handler failures and continues to later handlers", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("e", () => {
      throw new Error("boom");
    });
    bus.on("e", () => {
      seen.push("after");
    });

    await expect(bus.emit("e")).resolves.toBeUndefined();
    expect(seen).toEqual(["after"]);
  });

  it("snapshots subscribers so changes during an emit only affect later emits", async () => {
    const bus = new EventBus();
    const calls: string[] = [];
    const removed = vi.fn(() => {
      calls.push("removed");
    });
    const added = vi.fn(() => {
      calls.push("added");
    });
    const first = async () => {
      calls.push("first");
      bus.off("e", removed);
      bus.on("e", added);
    };

    bus.on("e", first);
    bus.on("e", removed);

    await bus.emit("e");
    expect(calls).toEqual(["first", "removed"]);
    expect(added).not.toHaveBeenCalled();

    calls.length = 0;
    await bus.emit("e");
    expect(calls).toEqual(["first", "added"]);
  });

  it("delivers the emitted payload by reference, or undefined when omitted", async () => {
    const bus = new EventBus();
    const payload = { sessionID: "session-1", properties: { sessionID: "session-1" } };
    const received: unknown[] = [];
    bus.on("event:session.idle", (value) => { received.push(value); });
    bus.on("event:session.idle", async (value) => { received.push(value); });
    bus.on("other", (value) => { received.push(value); });

    await bus.emit("event:session.idle", payload);
    await bus.emit("other");

    expect(received).toEqual([payload, payload, undefined]);
    expect(received[0]).toBe(payload);
    expect(received[1]).toBe(payload);
  });

  it("types known channels while preserving arbitrary host event channels", async () => {
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.on("hook:chat.message", (payload) => {
      expectTypeOf(payload).toEqualTypeOf<HookChatMessagePayload>();
      seen.push(payload.sessionID);
    });
    bus.on("event:session.status", (payload) => {
      expectTypeOf(payload).toEqualTypeOf<CanonicalBusEventPayload>();
      seen.push(payload.sessionID);
    });
    bus.on("service.permanently_degraded", (payload) => {
      expectTypeOf(payload).toEqualTypeOf<ServicePermanentlyDegradedPayload>();
      seen.push(payload.name);
    });
    bus.on("host:custom", (payload) => {
      expectTypeOf(payload).toEqualTypeOf<unknown>();
      seen.push(payload);
    });

    await bus.emit("hook:chat.message", { sessionID: "s1", agent: "a" });
    await bus.emit("event:session.status", { sessionID: "s2", properties: { status: "busy" } });
    await bus.emit("service.permanently_degraded", { name: "svc", diagnostics: "budget" });
    await bus.emit("host:custom", { custom: true });

    expect(seen).toEqual(["s1", "s2", "svc", { custom: true }]);
  });

  it("rejects known-channel emits and subscriptions with the wrong payload type", () => {
    const bus = new EventBus();
    const invalidEmit = async () => {
      // @ts-expect-error "hook:chat.message" requires a sessionID payload
      await bus.emit("hook:chat.message", { agent: "a" });
      // @ts-expect-error known payload fields are type checked
      await bus.emit("service.permanently_degraded", { name: 42 });
    };
    const invalidSubscribe = () => {
      // @ts-expect-error a handler for a known channel receives its typed payload
      bus.on("hook:chat.message", (payload: string) => { void payload; });
    };
    void invalidEmit;
    void invalidSubscribe;
  });
});
