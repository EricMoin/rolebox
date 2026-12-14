import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { HotReloadService } from "../../src/core/services/hot-reload-service.ts";
import { opencodeCapabilities, opencodeV2Capabilities } from "../../src/platform/capabilities.ts";
import type { IAgentRegistrar } from "../../src/platform/ports/agent-registrar.ts";
import { configureLogging } from "../../src/log/index.ts";
import { createMemorySink } from "../../src/log/sinks/memory.ts";
import { beginLogTest, endLogTest } from "../helpers/log.ts";
import { EventBus } from "../../src/core/event-bus.ts";
import type { PluginContext } from "../../src/core/context.ts";
import type { PluginCoreLike } from "../../src/core/service.ts";
import type { ResolvedRole } from "../../src/types.ts";
import { makeSessionClient } from "./helpers.ts";
import { hookState } from "../../src/hooks/state.ts";
import { roleOpenRegistry } from "../../src/resolver/registry.ts";
import { existsSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const clearExtensionModuleCacheMock = vi.hoisted(() => vi.fn());
vi.mock("../../src/extensions/loader.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/extensions/loader.ts")>();
  return { ...actual, clearExtensionModuleCache: clearExtensionModuleCacheMock };
});

/**
 * Controllable `node:fs.watch` so watcher registration and callback filtering
 * are deterministic: tests drive synthetic filesystem events instead of racing
 * real FSEvents delivery and platform timeout windows.
 */
const fakeFsWatch = vi.hoisted(() => {
  type Listener = (eventType: string, filename: string | null) => void;
  type Entry = {
    path: string;
    options: unknown;
    closed: boolean;
    errorHandlers: Array<(error: Error) => void>;
    emit(eventType: string, filename: string | null): void;
    on(event: string, handler: (error: Error) => void): Entry;
    close(): void;
  };
  const created: Entry[] = [];
  const failPaths = new Set<string>();
  const watch = (path: string, options: unknown, listener: Listener): Entry => {
    if (failPaths.has(path)) throw new Error(`Unable to watch ${path}`);
    const entry: Entry = {
      path,
      options,
      closed: false,
      errorHandlers: [],
      emit(eventType, filename) { listener(eventType, filename); },
      on(event, handler) {
        if (event === "error") entry.errorHandlers.push(handler);
        return entry;
      },
      close() { entry.closed = true; },
    };
    created.push(entry);
    return entry;
  };
  return { created, failPaths, watch };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, watch: fakeFsWatch.watch };
});

beforeEach(() => {
  fakeFsWatch.created.length = 0;
  fakeFsWatch.failPaths.clear();
});

// ── helpers ────────────────────────────────────────────────────────

// Typed as the port it stands in for, so the double cannot drift from
// PluginCoreLike (src/core/service.ts:37-43).
function makeMockCore(): PluginCoreLike {
  return {
    getService: vi.fn(() => undefined),
    getServices: vi.fn(() => new Map()),
    restartService: vi.fn(() => Promise.resolve()),
    isDegraded: vi.fn(() => false),
  };
}

// Annotated with the real contract: without it `resolvedRoles` widened to
// never[] and every `svc.init(makeCtx(...))` failed on the object shape instead
// of on the field that was actually wrong.
function makeCtx(dir: string, core: PluginCoreLike = makeMockCore()): PluginContext {
  return {
    session: makeSessionClient(),
    resolvedRoles: [],
    roleFunctionsMap: new Map(),
    rawDirectory: dir,
    directory: dir,
    core,
    // The declared type is the EventBus class, not a callback bag. HotReload
    // itself never touches it; HookService, which is init'd with this context
    // below, does (src/core/services/hook-service.ts:144).
    bus: new EventBus(),
    // Resolver context fields required for hot reload to proceed
    roleboxDir: dir,
    globalSkillsDir: dir,
    configDir: dir,
    builtinDir: dir,
    // Always present on a real PluginContext; the reload reads it to select
    // the harness's model catalog.
    capabilities: opencodeCapabilities(),
  };
}

// ── tests ──────────────────────────────────────────────────────────

/** A registrar double typed as the port, so it cannot drift from IAgentRegistrar. */
function makeFakeRegistrar(): {
  registrar: IAgentRegistrar;
  sync: ReturnType<typeof vi.fn>;
} {
  const sync = vi.fn(async () => ({ added: [], removed: [], unchanged: [] }));
  return {
    registrar: {
      sync,
      register: vi.fn(async () => {}),
      unregister: vi.fn(async () => {}),
      list: vi.fn(async () => []),
    },
    sync,
  };
}

describe("HotReloadService", () => {
  let tempDir: string;

  beforeEach(() => {
    // Create a temp directory for each test
    tempDir = mkdtempSync(join(tmpdir(), "hot-reload-test-"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  });

  it("is disabled when ROLEBOX_HOT_RELOAD=false", async () => {
    const original = process.env.ROLEBOX_HOT_RELOAD;
    process.env.ROLEBOX_HOT_RELOAD = "false";

    const svc = new HotReloadService();
    const core = makeMockCore();
    await svc.init(makeCtx(tempDir, core));

    expect(svc.health().status).toBe("healthy");
    expect(svc.health().detail).toContain("disabled");

    // restartService should NOT be callable since we never schedule
    expect(core.restartService).not.toHaveBeenCalled();

    // triggerReload should return the non-error disabled arm
    const result = await svc.triggerReload();
    expect(result).toEqual({ kind: "disabled" });

    process.env.ROLEBOX_HOT_RELOAD = original;
    await svc.dispose();
  });

  it("is disabled when ROLEBOX_HOT_RELOAD=0", async () => {
    const original = process.env.ROLEBOX_HOT_RELOAD;
    process.env.ROLEBOX_HOT_RELOAD = "0";

    const svc = new HotReloadService();
    await svc.init(makeCtx(tempDir));

    expect(svc.health().status).toBe("healthy");
    expect(svc.health().detail).toContain("disabled");

    process.env.ROLEBOX_HOT_RELOAD = original;
    await svc.dispose();
  });

  it("health returns healthy when enabled", async () => {
    const svc = new HotReloadService();
    await svc.init(makeCtx(tempDir));

    expect(svc.health().status).toBe("healthy");
    expect(svc.health().detail).toBeUndefined();

    await svc.dispose();
  });

  it("re-init resets a previously disabled generation and closes old watchers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const original = process.env.ROLEBOX_HOT_RELOAD;
    process.env.ROLEBOX_HOT_RELOAD = "false";
    const svc = new HotReloadService();
    try {
      await svc.init(makeCtx(tempDir));
      expect(svc.health().detail).toContain("disabled");

      delete process.env.ROLEBOX_HOT_RELOAD;
      await svc.init(makeCtx(tempDir));
      expect(svc.health()).toEqual({ status: "healthy" });
      await vi.advanceTimersByTimeAsync(0);
      const firstWatcher = fakeFsWatch.created.find((entry) => entry.path === tempDir);
      expect(firstWatcher).toBeDefined();
      expect((svc as any).watchers).toHaveLength(1);

      await svc.init(makeCtx(tempDir));
      expect(firstWatcher!.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(fakeFsWatch.created.filter((entry) => entry.path === tempDir)).toHaveLength(2);
      expect((svc as any).watchers).toHaveLength(1);
    } finally {
      if (original === undefined) delete process.env.ROLEBOX_HOT_RELOAD;
      else process.env.ROLEBOX_HOT_RELOAD = original;
      await svc.dispose();
      vi.useRealTimers();
    }
  });

  it("re-init cancels a pending watcher start timer", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const svc = new HotReloadService();
    try {
      await svc.init(makeCtx(tempDir));
      await svc.init(makeCtx(tempDir));
      await vi.advanceTimersByTimeAsync(0);
      expect(fakeFsWatch.created.filter((entry) => entry.path === tempDir)).toHaveLength(1);
    } finally {
      await svc.dispose();
      vi.useRealTimers();
    }
  });

  it("reports degraded health when a directory watcher cannot start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const svc = new HotReloadService();
    fakeFsWatch.failPaths.add(tempDir);
    try {
      await svc.init(makeCtx(tempDir));
      await vi.advanceTimersByTimeAsync(0);
      expect(svc.health().status).toBe("degraded");
      expect(svc.health().detail).toContain("watcher");

      fakeFsWatch.failPaths.delete(tempDir);
      await svc.init(makeCtx(tempDir));
      await vi.advanceTimersByTimeAsync(0);
      expect(svc.health()).toEqual({ status: "healthy" });
    } finally {
      fakeFsWatch.failPaths.clear();
      await svc.dispose();
      vi.useRealTimers();
    }
  });

  it("triggerReload forces a full reload and restarts dispatch-service", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    await svc.init(makeCtx(tempDir, core));

    const result = await svc.triggerReload();

    expect(result).toEqual({
      kind: "reloaded",
      scope: "full",
      discovered: 0,
      resolved: 0,
      skipped: 0,
    });
    expect(core.restartService).toHaveBeenCalledTimes(1);
    expect(core.restartService).toHaveBeenCalledWith("dispatch-service");

    await svc.dispose();
  });

  it("debounces rapid file changes into a single reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let resolveRestart!: () => void;
    const restarted = new Promise<void>((resolve) => { resolveRestart = resolve; });
    const core = makeMockCore();
    const restartService = vi.fn(async () => { resolveRestart(); });
    core.restartService = restartService;
    const svc = new HotReloadService();
    try {
      await svc.init(makeCtx(tempDir, core));
      await vi.advanceTimersByTimeAsync(0);
      const onFileChange = (svc as any).onFileChange.bind(svc);

      onFileChange(tempDir, "role/role.yaml");
      onFileChange(tempDir, "role/role.yaml");
      onFileChange(tempDir, "role/role.yaml");

      expect(restartService).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(499);
      expect(restartService).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await restarted;
      expect(restartService).toHaveBeenCalledTimes(1);
    } finally {
      await svc.dispose();
      vi.useRealTimers();
    }
  });

  it("watches supported extensions and ignores non-watched files", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const svc = new HotReloadService();
    const core = makeMockCore();
    try {
      await svc.init(makeCtx(tempDir, core));
      await vi.advanceTimersByTimeAsync(0);
      expect((svc as any).watchers.length).toBeGreaterThan(0);
      const watcher = fakeFsWatch.created.find((entry) => entry.path === tempDir);
      expect(watcher).toBeDefined();
      expect(watcher!.options).toEqual({ recursive: true });

      watcher!.emit("change", "notes.txt");
      expect((svc as any).pendingChanges).toEqual([]);
      expect((svc as any).debounceTimer).toBeUndefined();

      mkdirSync(join(tempDir, "role"), { recursive: true });
      writeFileSync(join(tempDir, "role", "role.yaml"), "name: Role\nprompt: Hello\n", "utf-8");
      watcher!.emit("change", "role/role.yaml");
      expect((svc as any).pendingChanges.some((c: { filename: string }) => c.filename.endsWith("role.yaml"))).toBe(true);
      expect((svc as any).debounceTimer).toBeDefined();
    } finally {
      await svc.dispose();
      vi.useRealTimers();
    }
  });

  it("clears the extension module cache before restarting dispatch-service", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    await svc.init(makeCtx(tempDir, core));
    clearExtensionModuleCacheMock.mockClear();

    await svc.triggerReload();

    const restart = core.restartService as ReturnType<typeof vi.fn>;
    expect(clearExtensionModuleCacheMock).toHaveBeenCalledTimes(1);
    expect(restart).toHaveBeenCalledWith("dispatch-service");
    expect(clearExtensionModuleCacheMock.mock.invocationCallOrder[0])
      .toBeLessThan(restart.mock.invocationCallOrder[0]);

    await svc.dispose();
  });

  it("dispose clears watchers and cancels a pending debounced reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const svc = new HotReloadService();
    const core = makeMockCore();
    try {
      await svc.init(makeCtx(tempDir, core));
      await vi.advanceTimersByTimeAsync(0);
      expect((svc as any).watchers.length).toBeGreaterThan(0);

      (svc as any).onFileChange(tempDir, "role/role.yaml");
      expect((svc as any).debounceTimer).toBeDefined();

      await svc.dispose();
      expect((svc as any).watchers).toEqual([]);
      expect((svc as any).debounceTimer).toBeUndefined();

      (svc as any).onFileChange(tempDir, "role/role.yaml");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(core.restartService).not.toHaveBeenCalled();

      await expect(svc.dispose()).resolves.toBeUndefined();
      expect(svc.health().status).toBe("healthy");
    } finally {
      vi.useRealTimers();
    }
  });

  // ── Subtask 6: Regression tests for 5 hot_reload defects ──────────

  it("cascades restart to dispatch-service only (not hook-service directly)", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    await svc.init(makeCtx(tempDir, core));

    await svc.triggerReload();

    // Must have been called exactly once with dispatch-service
    expect(core.restartService).toHaveBeenCalledTimes(1);
    expect(core.restartService).toHaveBeenCalledWith("dispatch-service");
    // NOT called with hook-service
    expect(core.restartService).not.toHaveBeenCalledWith("hook-service");

    await svc.dispose();
  });

  it("shared maps are rebuilt after reload (stale entries removed)", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    const ctx = makeCtx(tempDir, core);

    // Pre-populate with a stale entry that should be cleared on reload
    ctx.roleFunctionsMap.set("old-role", [{ name: "fn1" }] as any);

    await svc.init(ctx);

    // Trigger reload — empty temp dir means discoverRoles returns empty map
    const result = await svc.triggerReload();

    // Reload should report a full-scope reloaded arm with 0 discovered/resolved
    expect(result).toEqual({
      kind: "reloaded",
      scope: "full",
      discovered: 0,
      resolved: 0,
      skipped: 0,
    });

    // Stale entries should be gone (atomic swap cleared them)
    expect(ctx.roleFunctionsMap.has("old-role")).toBe(false);

    await svc.dispose();
  });

  it("reloads after a change in configDir", async () => {
    const configDir = mkdtempSync(join(tmpdir(), "hot-reload-config-"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let resolveRestart!: () => void;
    const restarted = new Promise<void>((resolve) => { resolveRestart = resolve; });
    const core = makeMockCore();
    const restartService = vi.fn(async () => { resolveRestart(); });
    core.restartService = restartService;
    const svc = new HotReloadService();
    try {
      const ctx = makeCtx(tempDir, core);
      ctx.configDir = configDir;
      await svc.init(ctx);
      await vi.advanceTimersByTimeAsync(0);
      expect((svc as any).watchers.length).toBeGreaterThan(0);
      const configWatcher = fakeFsWatch.created.find((entry) => entry.path === configDir);
      expect(configWatcher).toBeDefined();

      writeFileSync(join(configDir, "config-0.yaml"), "computerUse: true\n", "utf-8");
      configWatcher!.emit("change", "config-0.yaml");
      expect((svc as any).pendingChanges.some((c: { filename: string }) => c.filename.includes("config-0.yaml"))).toBe(true);

      await vi.advanceTimersByTimeAsync(500);
      await restarted;
      expect(restartService).toHaveBeenCalledWith("dispatch-service");
    } finally {
      await svc.dispose();
      vi.useRealTimers();
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("resolver context guard preserves previous state and skips restart", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    const ctx = makeCtx(tempDir, core);

    // Pre-populate with test entries
    ctx.resolvedRoles.push({ id: "existing-role", config: {} } as any);
    ctx.roleFunctionsMap.set("existing-role", [{ name: "keep-me" }] as any);

    // Set builtinDir to empty string — falsy, triggers guard clause at top of performReload
    ctx.builtinDir = "";

    await svc.init(ctx);

    // Trigger reload — guard clause fires, returns early before clearing maps
    const result = await svc.triggerReload();

    // Reload should report the failed arm with the guard's reason
    expect(result).toEqual({
      kind: "failed",
      reason: "resolver context fields not set on PluginContext",
    });

    // Previous state must be preserved
    expect(ctx.roleFunctionsMap.has("existing-role")).toBe(true);
    expect(ctx.resolvedRoles.length).toBe(1);
    expect(ctx.resolvedRoles[0].id).toBe("existing-role");

    // restartService must NOT have been called (guard returned before step 7)
    expect(core.restartService).not.toHaveBeenCalled();

    await svc.dispose();
  });

  it("overlapping triggerReload calls yield one full reloaded result and one busy result", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    await svc.init(makeCtx(tempDir, core));

    // performReload sets the single-flight guard synchronously, before its
    // first await, so the second call observes the guard already held.
    const first = svc.triggerReload();
    const second = svc.triggerReload();

    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toEqual({
      kind: "reloaded",
      scope: "full",
      discovered: 0,
      resolved: 0,
      skipped: 0,
    });
    expect(secondResult).toEqual({ kind: "busy" });
    expect(core.restartService).toHaveBeenCalledTimes(1);

    await svc.dispose();
  });

  // ── PL-03: the host owns agent registration ───────────────────────

  it("syncs agents through the registrar injected by the host", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    const ctx = makeCtx(tempDir, core);
    const { registrar, sync } = makeFakeRegistrar();
    ctx.agentRegistrar = registrar;
    await svc.init(ctx);

    await svc.triggerReload();

    expect(sync).toHaveBeenCalledTimes(1);
    expect(core.restartService).toHaveBeenCalledWith("dispatch-service");

    await svc.dispose();
  });

  it("skips agent file sync with one warning when no registrar was injected", async () => {
    const logState = beginLogTest();
    const memory = createMemorySink({ capacity: 64 });
    configureLogging({ sinks: [memory], level: "debug" });

    const svc = new HotReloadService();
    const core = makeMockCore();
    // opencodeCapabilities() declares hasAgentFileSync: true; no registrar is
    // injected, so the sync must be skipped instead of falling back to a
    // concrete platform registrar.
    await svc.init(makeCtx(tempDir, core));
    try {
      await svc.triggerReload();
      await svc.triggerReload();

      const warnings = memory.records().filter(
        record => record.level === "warn" && record.message.includes("Agent file sync skipped"),
      );
      // Latched: the wiring gap is reported once, not once per reload.
      expect(warnings).toHaveLength(1);
      // The reload itself still completes.
      expect(core.restartService).toHaveBeenCalledTimes(2);
    } finally {
      await svc.dispose();
      endLogTest(logState);
    }
  });

  it("skips agent file sync on a host whose capabilities declare no file sync", async () => {
    const svc = new HotReloadService();
    const core = makeMockCore();
    const ctx = makeCtx(tempDir, core);
    // The real v2 host shape: agents register in-process, so there is no file
    // registrar to drive even when one is injected.
    ctx.capabilities = opencodeV2Capabilities();
    const { registrar, sync } = makeFakeRegistrar();
    ctx.agentRegistrar = registrar;
    await svc.init(ctx);

    await svc.triggerReload();

    expect(sync).not.toHaveBeenCalled();
    expect(core.restartService).toHaveBeenCalledWith("dispatch-service");

    await svc.dispose();
  });
});

describe("HotReloadService — transactional reload and watcher recovery", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hot-reload-txn-"));
    roleOpenRegistry.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    roleOpenRegistry.clear();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeRole(id: string, description: string): void {
    const roleDir = join(dir, id);
    mkdirSync(roleDir, { recursive: true });
    writeFileSync(
      join(roleDir, "role.yaml"),
      `name: ${id}\ndescription: ${description}\nprompt: ${description}\n`,
      "utf-8",
    );
  }

  function seedOldState(ctx: PluginContext): void {
    ctx.resolvedRoles.push({
      id: "old-role",
      config: { name: "Old", description: "old", prompt: "old-prompt" },
      prompt: "old-prompt",
      skills: [],
      functions: [],
      references: [],
      subagents: [],
    } as never);
    ctx.roleFunctionsMap.set("old-role", [{ name: "old-fn" }] as never);
    roleOpenRegistry.set("old-role", {
      roleId: "old-role",
      name: "Old",
      description: "old",
      exports: [],
    });
  }

  it("rolls back shared state and agent sync when restartService fails", async () => {
    writeRole("new-role", "new-description");
    const core = makeMockCore();
    (core.restartService as any) = vi.fn(async () => { throw new Error("restart boom"); });
    const ctx = makeCtx(dir, core);
    seedOldState(ctx);
    const { registrar, sync } = makeFakeRegistrar();
    ctx.agentRegistrar = registrar;
    const svc = new HotReloadService();
    await svc.init(ctx);
    const result = await svc.triggerReload();
    expect(result.kind).toBe("failed");
    expect(result.kind === "failed" ? result.reason : "").toContain("restart boom");
    expect(ctx.resolvedRoles.map((r) => r.id)).toEqual(["old-role"]);
    expect(ctx.roleFunctionsMap.has("old-role")).toBe(true);
    expect(ctx.roleFunctionsMap.has("new-role")).toBe(false);
    expect(roleOpenRegistry.has("old-role")).toBe(true);
    expect(roleOpenRegistry.has("new-role")).toBe(false);
    expect(sync).toHaveBeenCalledTimes(2);
    const firstIds = (sync.mock.calls[0][0] as Array<{ id: string }>).map((a) => a.id);
    const rollbackIds = (sync.mock.calls[1][0] as Array<{ id: string }>).map((a) => a.id);
    expect(firstIds).toContain("new-role");
    expect(rollbackIds).toContain("old-role");
    expect(rollbackIds).not.toContain("new-role");
    await svc.dispose();
  });

  it("does not swap shared state when strict agent sync fails", async () => {
    writeRole("new-role", "new-description");
    const core = makeMockCore();
    const ctx = makeCtx(dir, core);
    seedOldState(ctx);
    let calls = 0;
    const sync = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("sync boom");
      return { added: [], removed: [], unchanged: [] };
    });
    ctx.agentRegistrar = {
      sync,
      register: vi.fn(async () => {}),
      unregister: vi.fn(async () => {}),
      list: vi.fn(async () => []),
    };
    const svc = new HotReloadService();
    await svc.init(ctx);
    const result = await svc.triggerReload();
    expect(result).toMatchObject({ kind: "failed" });
    expect(result.kind === "failed" ? result.reason : "").toContain("sync boom");
    expect(core.restartService).not.toHaveBeenCalled();
    expect(ctx.resolvedRoles.map((r) => r.id)).toEqual(["old-role"]);
    expect(ctx.roleFunctionsMap.has("old-role")).toBe(true);
    expect(sync).toHaveBeenCalledTimes(2);
    await svc.dispose();
  });

  it("schedules a debounced follow-up reload for a file change after a reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const core = makeMockCore();
    const ctx = makeCtx(dir, core);
    const svc = new HotReloadService();
    let resolveSecond!: () => void;
    const secondReload = new Promise<void>((resolve) => { resolveSecond = resolve; });
    try {
      await svc.init(ctx);
      expect(await svc.triggerReload()).toMatchObject({ kind: "reloaded", scope: "full" });
      expect(core.restartService).toHaveBeenCalledTimes(1);

      const secondRestart = vi.fn(async () => { resolveSecond(); });
      core.restartService = secondRestart;
      (svc as any).onFileChange(dir, "role/role.yaml");
      expect(secondRestart).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      await secondReload;
      expect(secondRestart).toHaveBeenCalledTimes(1);
    } finally {
      await svc.dispose();
      vi.useRealTimers();
    }
  });
});


describe("HotReloadService fast reload references and deferred changes (P2-12/P2-13)", () => {
  let dir: string;
  let globalSkillsDir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hot-reload-p2-"));
    globalSkillsDir = join(dir, "global-skills");
    roleOpenRegistry.clear();
    hookState.roleAutoActivateMap.clear();
    hookState.roleLockedMap.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    roleOpenRegistry.clear();
    rmSync(dir, { recursive: true, force: true });
  });

  function writeSkillFixture(): void {
    const skillDir = join(dir, "consumer", "skills", "demo");
    mkdirSync(join(skillDir, "references"), { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: demo\ndescription: Demo skill\n---\nUse this skill.\n",
      "utf-8",
    );
    writeFileSync(
      join(skillDir, "references", "skill-ref.md"),
      "---\ndescription: Skill Reference Desc\n---\nSkill reference body.\n",
      "utf-8",
    );
    mkdirSync(join(dir, "consumer", "references"), { recursive: true });
    writeFileSync(
      join(dir, "consumer", "references", "role-ref.md"),
      "---\ndescription: Role Reference Desc\n---\nRole reference body.\n",
      "utf-8",
    );
  }

  function makeRole(): ResolvedRole {
    return {
      id: "consumer",
      config: { name: "Consumer", description: "Consumer role", prompt: "Prompt", skills: ["demo"] },
      prompt: "old prompt",
      skills: [],
      functions: [],
      references: [{
        name: "stale",
        filePath: "/stale.md",
        description: "stale",
        scope: "role",
        relativePath: "references/stale.md",
      }],
      subagents: [],
    } as unknown as ResolvedRole;
  }

  function makeReloadCtx(role: ResolvedRole, core: PluginCoreLike): PluginContext {
    const ctx = makeCtx(dir, core);
    ctx.globalSkillsDir = globalSkillsDir;
    ctx.resolvedRoles = [role];
    return ctx;
  }

  it("fast reload re-aggregates role and skill references", async () => {
    writeSkillFixture();
    const core = makeMockCore();
    const role = makeRole();
    const ctx = makeReloadCtx(role, core);
    const svc = new HotReloadService();
    await svc.init(ctx);

    const result = await (svc as any).performFastReload("consumer");
    expect(result).toMatchObject({ kind: "reloaded", scope: "fast", roleId: "consumer", skills: 1 });

    expect(role.skills.map((s) => s.name)).toEqual(["demo"]);
    expect(role.references.map((r) => r.name).sort()).toEqual(["role-ref", "skill-ref"]);
    expect(role.references.some((r) => r.name === "stale")).toBe(false);
    expect(role.references.find((r) => r.name === "skill-ref")?.description).toBe("Skill Reference Desc");
    expect(role.prompt).toContain("Skill Reference Desc");
    await svc.dispose();
  });

  it("fast reload restores disk preview when sync fails before full fallback", async () => {
    writeSkillFixture();
    const core = makeMockCore();
    const role = makeRole();
    const ctx = makeReloadCtx(role, core);
    const { registrar, sync } = makeFakeRegistrar();
    sync.mockRejectedValueOnce(new Error("agent sync boom"));
    ctx.agentRegistrar = registrar;
    const svc = new HotReloadService();
    await svc.init(ctx);
    const fullFallback = vi.spyOn(svc as any, "performFullReload").mockResolvedValue({
      kind: "failed",
      reason: "full fallback failed",
    });

    const result = await (svc as any).performFastReload("consumer");

    expect(result).toEqual({ kind: "failed", reason: "full fallback failed" });
    expect(fullFallback).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(2);
    // The preview had materialized the skill symlink; the rollback removed it.
    expect(existsSync(join(globalSkillsDir, "rolebox--demo"))).toBe(false);
    expect(role.skills).toEqual([]);
    expect(role.references.map((r) => r.name)).toEqual(["stale"]);
    await svc.dispose();
  });

  it("keeps changes arriving during a reload and schedules a follow-up reload", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const core = makeMockCore();
    const ctx = makeReloadCtx(makeRole(), core);
    ctx.resolvedRoles = [];
    const svc = new HotReloadService();
    let injected = false;
    let resolveSecond!: () => void;
    const secondReload = new Promise<void>((resolve) => { resolveSecond = resolve; });
    (core.restartService as any) = vi.fn(async () => {
      if (!injected) {
        injected = true;
        (svc as any).onFileChange(dir, "another/role.yaml");
      } else {
        resolveSecond();
      }
    });
    try {
      await svc.init(ctx);
      const first = await svc.triggerReload();
      expect(first).toMatchObject({ kind: "reloaded", scope: "full" });
      expect(core.restartService).toHaveBeenCalledTimes(1);
      expect((svc as any).debounceTimer).toBeDefined();

      // The change arriving mid-reload survives and fires after the debounce.
      await vi.advanceTimersByTimeAsync(499);
      expect(core.restartService).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await secondReload;
      expect(core.restartService).toHaveBeenCalledTimes(2);
    } finally {
      await svc.dispose();
      vi.useRealTimers();
    }
  });

  it("ignores state writes emitted by the recursive watcher during dispatch restart", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const core = makeMockCore();
    const ctx = makeReloadCtx(makeRole(), core);
    const svc = new HotReloadService();
    try {
      await svc.init(ctx);
      await vi.advanceTimersByTimeAsync(0);
      const workspaceWatcher = fakeFsWatch.created.find(entry => entry.path === dir);
      expect(workspaceWatcher).toBeDefined();
      core.restartService = vi.fn(async () => {
        workspaceWatcher!.emit("rename", join(".rolebox", "state", "metrics-example.json"));
        workspaceWatcher!.emit("change", join(".rolebox", "state", "progress", "task.json"));
      });

      expect(await svc.triggerReload()).toMatchObject({ kind: "reloaded", scope: "full" });

      expect((svc as any).pendingChanges).toEqual([]);
      expect((svc as any).debounceTimer).toBeUndefined();
      expect(core.restartService).toHaveBeenCalledTimes(1);
    } finally {
      await svc.dispose();
      vi.useRealTimers();
    }
  });
});
