import { setImmediate } from "node:timers/promises";
import { EventEmitter } from "node:events";
import { Context } from "@deepseek-ai/cordis";
import { describe, expect, it, vi } from "vitest";
import { workbenchPresetPlugin } from "../../../../src/platform/adapters/dsh/workbench-preset.ts";

type PresetContext = Parameters<typeof workbenchPresetPlugin.apply>[0];
type Preset = Parameters<PresetContext["agentPresets"]["register"]>[0];

function declaration(id: string, baseUrl = "file:///profiles/web/", plugin = "./files.mjs") {
  return {
    options: { name: "@deepseek-ai/dsh-agent-preset", config: { id, plugins: [{ name: plugin }] } },
    disabled: false,
    parent: { tree: { ctx: { baseUrl } } },
  };
}

function fixture(...entries: ReturnType<typeof declaration>[]) {
  const events = new EventEmitter();
  const unregister = vi.fn(async () => {});
  const bases: Array<string | undefined> = [];
  const register = vi.fn(async function (this: { ctx: { baseUrl?: string } }, _preset: Preset) {
    bases.push(this.ctx.baseUrl);
    return unregister;
  });
  function context(baseUrl?: string): PresetContext {
    const agentPresets = { register, ctx: { baseUrl } };
    return {
      loader: { entries: () => entries },
      agentPresets,
      extend: properties => context(properties.baseUrl),
      on(event, listener) { events.on(event, listener); },
    };
  }
  return { ctx: context("file:///host/"), entries, register, unregister, bases,
    notify(entry: ReturnType<typeof declaration>) { events.emit("internal/status", { entry }); },
    registryFor(entry: ReturnType<typeof declaration>, registry: PresetContext["agentPresets"]) {
      const [get] = events.listeners("internal/get");
      const service: unknown = get({ fiber: { entry } }, "agentPresets", new Error(), () => registry);
      return service as typeof registry;
    },
  };
}

describe("DSH Workbench preset lifecycle", () => {
  it("leaves a profile's existing Workbench declaration in control", async () => {
    const custom = declaration("rolebox-workbench");
    const host = fixture(declaration("standard"), custom);
    const dispose = await workbenchPresetPlugin.apply(host.ctx);
    host.notify(custom);
    await setImmediate();
    await dispose();
    expect(host.register).not.toHaveBeenCalled();
    expect(host.unregister).not.toHaveBeenCalled();
  });

  it("follows Standard when it appears or changes and resolves plugin paths from its own tree", async () => {
    const host = fixture();
    const dispose = await workbenchPresetPlugin.apply(host.ctx);
    expect(host.register).not.toHaveBeenCalled();

    const standard = declaration("standard");
    host.entries.push(standard);
    host.notify(standard);
    await setImmediate();
    expect(host.register).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ plugins: [{ name: "./files.mjs" }] }),
    );

    standard.options.config.plugins[0].name = "./inspect.mjs";
    host.notify(standard);
    await setImmediate();
    expect(host.register).toHaveBeenLastCalledWith(
      expect.objectContaining({ plugins: [{ name: "./inspect.mjs" }] }),
    );

    const updated = { ...standard, ctx: { baseUrl: "file:///profiles/custom/" } };
    host.entries[0] = updated;
    host.notify(updated);
    host.notify(updated);
    await setImmediate();
    expect(host.unregister).toHaveBeenCalledTimes(2);
    expect(host.register).toHaveBeenCalledTimes(3);
    expect(host.register).toHaveBeenLastCalledWith(
      expect.objectContaining({ plugins: [{ name: "./inspect.mjs" }] }),
    );
    expect(host.bases).toEqual(["file:///profiles/web/", "file:///profiles/web/", "file:///profiles/custom/"]);
    await dispose();
    expect(host.unregister).toHaveBeenCalledTimes(3);
  });

  it("withdraws Workbench with Standard and restores it when Standard returns", async () => {
    const standard = declaration("standard");
    const host = fixture(standard);
    const dispose = await workbenchPresetPlugin.apply(host.ctx);
    standard.disabled = true;
    host.notify(standard);
    await setImmediate();
    expect(host.unregister).toHaveBeenCalledOnce();
    standard.disabled = false;
    host.notify(standard);
    await setImmediate();
    expect(host.register).toHaveBeenCalledTimes(2);
    await dispose();
  });

  it("keeps the caller's resolution base when the declaration provides none", async () => {
    const standard = declaration("standard");
    Reflect.deleteProperty(standard.parent.tree.ctx, "baseUrl");
    const host = fixture(standard);
    const dispose = await workbenchPresetPlugin.apply(host.ctx);
    expect(host.bases).toEqual(["file:///host/"]);
    await dispose();
  });

  it("releases a registration that completes during disposal", async () => {
    const host = fixture();
    const dispose = await workbenchPresetPlugin.apply(host.ctx);
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    host.register.mockImplementationOnce(async () => {
      started.resolve();
      await ready.promise;
      return host.unregister;
    });
    const standard = declaration("standard");
    host.entries.push(standard);
    host.notify(standard);
    await started.promise;
    const stop = dispose();
    ready.resolve();
    await stop;
    expect(host.unregister).toHaveBeenCalledExactlyOnceWith();
  });

  it("hands the preset ID to the override's own registry after the derived registration releases it", async () => {
    const host = fixture(declaration("standard"));
    const started = Promise.withResolvers<void>();
    const childrenReady = Promise.withResolvers<void>();
    host.register.mockImplementationOnce(async () => {
      started.resolve();
      await childrenReady.promise;
      return host.unregister;
    });
    const startup = workbenchPresetPlugin.apply(host.ctx);
    await started.promise;

    const override = declaration("rolebox-workbench", "file:///profiles/custom/");
    host.entries.push(override);
    const unregisterOverride = vi.fn(async () => {});
    const registry = { register: vi.fn(async (_preset: Preset) => unregisterOverride) };
    const registered = host.registryFor(override, registry).register(override.options.config);
    await setImmediate();
    expect(registry.register).not.toHaveBeenCalled();

    childrenReady.resolve();
    const dispose = await startup;
    expect(await registered).toBe(unregisterOverride);
    expect(host.unregister).toHaveBeenCalledBefore(registry.register);
    expect(registry.register).toHaveBeenCalledExactlyOnceWith(override.options.config);
    expect(registry.register.mock.contexts[0]).toBe(registry);
    await dispose();
    expect(unregisterOverride).not.toHaveBeenCalled();
  });

  it("waits for a preset registry on hosts that have only a loader", async () => {
    const ctx = new Context();
    const entries = vi.fn(() => []);
    try {
      ctx.provide("loader", { entries });
      const fiber = ctx.plugin(workbenchPresetPlugin as never, {} as never);
      await setImmediate();
      expect(entries).not.toHaveBeenCalled();
      ctx.provide("agentPresets", { register: vi.fn() });
      await fiber.await();
      expect(entries).toHaveBeenCalledOnce();
    } finally { await ctx.fiber.dispose(); }
  });
});
