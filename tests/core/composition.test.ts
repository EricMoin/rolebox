import { describe, expect, it, vi } from "vitest";
import { hookState } from "../../src/hooks/state.ts";
import { flushRoleboxStateSync } from "../../src/core/composition.ts";
import { LoopStore } from "../../src/loop/loop-store.ts";
import { normalizeWorkspaceDir } from "../../src/utils/state-paths.ts";
import { fullCapabilities, minimalCapabilities } from "../../src/platform/capabilities.ts";
import { createCompositionFixture } from "./composition-fixture.ts";

interface PluginHandlerMap {
  tool: Record<string, unknown>;
  event: (input: { event: unknown }) => Promise<void>;
  "chat.message": (input: unknown, output: unknown) => Promise<void>;
  "tool.execute.after": (input: unknown, output: unknown) => Promise<void>;
  dispose: () => Promise<void>;
  config?: unknown;
}

describe("createPluginHooks degraded capability composition", () => {
  it("completes with no-op handlers when the host cannot create sessions", async () => {
    const hostConfig = vi.fn();
    const hostDispose = vi.fn();
    const fixture = await createCompositionFixture({
      config: {
        capabilities: minimalCapabilities("minimal-host"),
        extraHandlers: { config: hostConfig, dispose: hostDispose },
      },
    });

    try {
      const hooks = fixture.hooks as unknown as PluginHandlerMap;

      expect(typeof hooks.event).toBe("function");
      expect(typeof hooks["chat.message"]).toBe("function");
      expect(typeof hooks["tool.execute.after"]).toBe("function");
      // P2-7: degraded dispatch/loop no longer aborts tool/extension/hook init.
      // The dispatch-independent tool surface is assembled, dispatch-dependent
      // tools (task_* / context_assemble) are omitted.
      expect(typeof hooks.tool.hashline_read).toBe("object");
      expect(hooks.tool.task_search).toBeUndefined();
      expect(hooks.tool.context_assemble).toBeUndefined();
      expect(hooks.tool.dispatch).toBeUndefined();
      // Host-provided handlers survive the degraded fallback.
      expect(hooks.config).toBe(hostConfig);
      // The degraded LoopService must not publish or crash the composition.
      expect(hookState.activeLoopManager).toBeUndefined();
      expect(hookState.loopManagerMap.has(fixture.dir)).toBe(false);
      expect(hookState.managerMap.has(fixture.dir)).toBe(false);

      // No-op handlers are callable and never throw.
      await expect(hooks.event({ event: {} })).resolves.toBeUndefined();
      await hooks["chat.message"]({ sessionID: "s" }, { parts: [] });
      await hooks["tool.execute.after"]({ sessionID: "s", tool: "bash" }, {});

      await hooks.dispose();
      expect(hostDispose).toHaveBeenCalledTimes(1);
      // A second dispose still resolves and leaves no shared state behind.
      await expect(hooks.dispose()).resolves.toBeUndefined();
      expect(hookState.activeLoopManager).toBeUndefined();
      expect(hookState.loopManagerMap.has(fixture.dir)).toBe(false);
      expect(hookState.managerMap.has(fixture.dir)).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it("completes when capabilities and platformId are omitted (minimal fallback)", async () => {
    const fixture = await createCompositionFixture();
    try {
      const hooks = fixture.hooks as unknown as PluginHandlerMap;

      expect(typeof hooks.dispose).toBe("function");
      expect(typeof hooks.event).toBe("function");
      expect(typeof hooks.tool.hashline_read).toBe("object");
      expect(hooks.tool.task_search).toBeUndefined();
      expect(hookState.activeLoopManager).toBeUndefined();

      await hooks.dispose();
      expect(hookState.activeLoopManager).toBeUndefined();
      expect(hookState.loopManagerMap.has(fixture.dir)).toBe(false);
      expect(hookState.managerMap.has(fixture.dir)).toBe(false);
    } finally {
      await fixture.dispose();
    }
  });

  it("keeps the flushed loop snapshot when the core disposes after the signal flush", async () => {
    const fixture = await createCompositionFixture({
      prefix: "rolebox-composition-loop-flush-",
      config: { capabilities: fullCapabilities("test-host") },
    });
    try {
      const hooks = fixture.hooks as unknown as PluginHandlerMap;
      const manager = hookState.loopManagerMap.get(fixture.dir);
      expect(manager).toBeDefined();
      manager!.restoreState({
        originSessionId: "ses_shutdown_active",
        agent: "lead",
        basePrompt: "keep this active loop",
        mode: "inherit",
        total: 5,
        current: 1,
        phase: "awaiting_worker",
        activeWorkerTaskId: "bg_shutdown_active",
        activeWorkerSessionId: "ses_shutdown_worker",
        cancelRequested: false,
        startedAt: 1000,
        updatedAt: 2000,
        roundStartedAt: 1500,
        schemaVersion: 3,
      });

      // ProcessShutdownCoordinator.shutdown() ordering: flush first, then the
      // registered PluginCore.dispose() -> LoopService.dispose() path.
      flushRoleboxStateSync();
      expect(hookState.loopManagerMap.has(fixture.dir)).toBe(false);
      expect(hookState.loopStoreMap.has(fixture.dir)).toBe(false);
      expect(hookState.activeLoopManager).toBeUndefined();
      await hooks.dispose();

      const loaded = new LoopStore(normalizeWorkspaceDir(fixture.dir)).load();
      expect(loaded).not.toBeNull();
      const preserved = loaded!.get("ses_shutdown_active");
      expect(preserved).toBeDefined();
      expect(preserved!.phase).toBe("awaiting_worker");
      expect(preserved!.activeWorkerTaskId).toBe("bg_shutdown_active");
      expect(preserved!.current).toBe(1);
      expect(preserved!.total).toBe(5);
    } finally {
      await fixture.dispose();
    }
  });
});
