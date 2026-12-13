import { describe, expect, it, vi } from "vitest";

import type { ISessionClient } from "../../src/platform/ports/session-client.ts";
import type { ILogObj, Logger } from "../../src/logger.ts";
import { createMockInner, createMockLogger, createMockPi } from "./pi-mocks.ts";

describe("shared Pi mock fixtures", () => {
  it("records Pi event handlers, supports unsubscribing, and invokes them", async () => {
    const fixture = createMockPi({ sessionDir: "/work/sessions" });
    const first = vi.fn((event: unknown) => `first:${String((event as { type?: string }).type)}`);
    const second = vi.fn(async () => "second");

    const unsubscribeFirst = fixture.pi.on("resources_discover", first);
    const unsubscribeSecond = fixture.pi.on("resources_discover", second);

    expect(fixture.handlers.get("resources_discover")).toBe(second);
    expect(fixture.allHandlers.get("resources_discover")).toEqual([first, second]);
    expect(fixture.pi.ctx.sessionDir).toBe("/work/sessions");
    expect(fixture.pi.sessionDir).toBe("/work/sessions");

    await expect(fixture.invoke("resources_discover", {}, {})).resolves.toBe("second");
    await expect(fixture.emit("resources_discover", { type: "x" }, {})).resolves.toEqual([
      "first:x",
      "second",
    ]);
    expect(first).toHaveBeenCalledWith({ type: "x" }, {});
    expect(second).toHaveBeenCalledWith({ type: "x" }, {});
    expect(() => fixture.invoke("missing_event")).toThrow('No Pi extension handler registered for "missing_event"');

    unsubscribeFirst();
    expect(fixture.handlers.get("resources_discover")).toBe(second);
    expect(fixture.allHandlers.get("resources_discover")).toEqual([second]);
    unsubscribeSecond();
    unsubscribeSecond();
    expect(fixture.handlers.has("resources_discover")).toBe(false);
    expect(fixture.allHandlers.has("resources_discover")).toBe(false);
  });

  it("exposes the Pi host registration and messaging surfaces", async () => {
    const fixture = createMockPi({ ctx: { hasUI: true }, tools: ["read"] });
    expect(fixture.pi.ctx).toMatchObject({ hasUI: true });
    expect(fixture.pi.getAllTools()).toEqual(["read"]);
    fixture.pi.setActiveTools(["bash"]);
    expect(fixture.pi.getAllTools()).toEqual(["bash"]);

    fixture.pi.registerTool({ name: "role_tool", description: "desc" });
    fixture.pi.registerTool({ name: "other_tool", title: "Other" });
    expect(fixture.registeredTools).toEqual(["role_tool", "other_tool"]);
    expect(fixture.registeredToolDefs[0]).toEqual({ name: "role_tool", description: "desc" });

    fixture.pi.registerCommand("rolebox", { description: "cmd", handler: () => {} });
    fixture.pi.registerShortcut("ctrl+r", { description: "shortcut" });
    fixture.pi.appendEntry("role", { name: "tester" });
    expect(fixture.registeredCommands[0]?.name).toBe("rolebox");
    expect(fixture.registeredShortcuts[0]?.shortcut).toBe("ctrl+r");
    expect(fixture.appendedEntries).toEqual([{ customType: "role", data: { name: "tester" } }]);

    fixture.pi.sendMessage({ customType: "x", content: "hello" }, { deliverAs: "followUp" });
    fixture.pi.sendUserMessage("hi");
    expect(fixture.pi.sendMessage).toHaveBeenCalledWith(
      { customType: "x", content: "hello" },
      { deliverAs: "followUp" },
    );
    expect(fixture.pi.sendUserMessage).toHaveBeenCalledWith("hi");
    await expect(fixture.pi.setModel({ id: "model" })).resolves.toBe(true);

    const falseModel = createMockPi({ setModelResult: false });
    await expect(falseModel.pi.setModel({ id: "model" })).resolves.toBe(false);

    const stringOption = createMockPi("/session-dir");
    expect(stringOption.pi.ctx.sessionDir).toBe("/session-dir");
    expect(stringOption.pi.sessionDir).toBe("/session-dir");
  });

  it("provides a typed inner session client with managed processes", async () => {
    const inner = createMockInner(["managed-1", "managed-2"]);
    const port: ISessionClient = inner;
    expect(inner.processes.size).toBe(2);
    expect(inner.hasSession("managed-1")).toBe(true);
    expect(inner.hasSession("other")).toBe(false);
    expect(await port.list("/dir")).toEqual([]);
    expect(await port.get("id")).toBeNull();
    expect(await port.messages("id", { limit: 2 })).toEqual([]);
    expect(await port.children("id")).toEqual([]);
    expect(await port.todo("id")).toEqual([]);
    expect(await port.diff("id")).toEqual([]);
    expect(await port.fork("id")).toBeNull();
    expect(await port.status("id")).toBeNull();
    expect(await port.prompt("session-1", { parts: [{ type: "text", text: "go" }] })).toEqual({ id: "session-1" });
    expect(await port.promptSync("id", { parts: [] })).toEqual({ parts: [{ type: "text", text: "response" }] });
    expect(await port.create({ directory: "/dir", agent: "helper" })).toBeNull();
    expect(await port.abort("id")).toBe(true);

    expect(inner.prompt).toHaveBeenCalledWith("session-1", { parts: [{ type: "text", text: "go" }] });
    expect(inner.list).toHaveBeenCalledWith("/dir");
  });

  it("provides a complete mock logger whose methods are spies", () => {
    const logger = createMockLogger();
    const port: Logger<ILogObj> = logger;
    port.debug("debug");
    port.info("info");
    port.warn("warn");
    port.error("error");
    port.fatal("fatal");
    port.silly("silly");
    port.trace("trace");
    expect(logger.debug).toHaveBeenCalledWith("debug");
    expect(logger.warn).toHaveBeenCalledWith("warn");
    expect(logger.fatal).toHaveBeenCalledWith("fatal");
    expect(port.getSubLogger({ name: "child" })).toBe(logger);
    const detach = port.attachTransport(() => {});
    expect(typeof detach).toBe("function");
    detach();
  });
});
