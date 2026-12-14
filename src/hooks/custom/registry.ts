import type {
  HookEvent,
  CustomHookConfig,
  HookContext,
  HookModule,
} from "./types.ts";
import { loadHookModule } from "./loader.ts";
import { createSubLogger } from "../../logger.ts";
import { logEvent, withLogScope } from "../../log/index.ts";
import type { DispatchTaskStatus } from "../../dispatch/types.ts";
import { blockTag } from "../../prompt/builder.ts";
import {
  HookEventIndex,
  dispatchHookHandler,
  hookFilterMatches,
} from "../hook-dispatch.ts";

const log = createSubLogger("hook:custom-registry");

interface RegisteredHook {
  config: CustomHookConfig;
  module: HookModule | null;
  roleDir: string;
}

export type CustomHookObserver = (
  hook: CustomHookConfig,
  event: HookEvent,
  outcome: "invoke" | "failure",
) => void;

export class CustomHookRegistry {
  private hooks = new HookEventIndex<RegisteredHook>();
  private observer?: CustomHookObserver;
  private registrations: RegisteredHook[] = [];
  private sortedCache = new Map<string, RegisteredHook[]>();
  private deps?: {
    pendingCorrections: Map<string, string>;
    functionRuntime: { get: (sid: string, fn: string) => unknown };
    dispatchManager: { getTasksByParent?: (sid: string) => Array<{ id: string; status: DispatchTaskStatus; agent: string }> };
  };

  setDeps(deps: NonNullable<CustomHookRegistry["deps"]>): void {
    this.deps = deps;
  }

  /**
   * Optional evidence observer used by the benchmark host. It has no effect
   * on dispatch behavior and never throws into a hook call.
   */
  setObserver(observer: CustomHookObserver | undefined): void {
    this.observer = observer;
  }

  async register(hook: CustomHookConfig, roleDir: string): Promise<boolean> {
    if (!Array.isArray(hook.events)) {
      throw new Error(`Custom hook "${hook.name}" must declare an events array`);
    }
    const mod = await loadHookModule(hook.module, roleDir);
    if (mod === null) {
      log.debug("Skipping custom hook that failed to load", { hook: hook.name, module: hook.module });
      return false;
    }

    const entry: RegisteredHook = { config: hook, module: mod, roleDir };

    // Fire onLoad lifecycle hook after successful registration. Lifecycle
    // contexts have no session, so inject is intentionally a no-op.
    if (mod?.onLoad) {
      const ctx: HookContext = {
        hookName: hook.name,
        config: hook.config,
        inject: () => {},
        log: createSubLogger(`hook:${hook.name}`),
      };
      try {
        await mod.onLoad(ctx);
      } catch (err) {
        logEvent("custom-registry.on-load-failed", {
          hook: hook.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.registrations.push(entry);
    for (const event of new Set(hook.events)) {
      this.hooks.add(event, entry);
    }
    this.sortedCache.clear();

    log.debug("Registered custom hook", { name: hook.name, events: hook.events });
    return true;
  }

  getHooks(event: HookEvent, phase: "before" | "after"): readonly RegisteredHook[] {
    const key = `${event}:${phase}`;
    const cached = this.sortedCache.get(key);
    if (cached) return [...cached];
    const sorted = this.hooks.get(event)
      .filter((h) => (h.config.phase ?? "after") === phase)
      .sort((a, b) => (a.config.priority ?? 50) - (b.config.priority ?? 50));
    this.sortedCache.set(key, sorted);
    return [...sorted];
  }

  async runHooks(
    event: HookEvent,
    phase: "before" | "after",
    ctxFactory: () => HookContext,
    input: unknown,
  ): Promise<void> {
    const hooks = this.getHooks(event, phase);
    if (hooks.length === 0) return;

    for (const hook of hooks) {
      if (!hook.module) continue;
      let ctx: HookContext | undefined;
      try {
        if (!hookFilterMatches(hook.config.filter, event, input)) continue;
        ctx = ctxFactory();
        const deps = this.deps;
        if (deps) this.enrichContext(ctx, event, input, deps);
        this.notify(hook.config, event, "invoke");
        await dispatchHookHandler(hook.module, event, ctx, input);
      } catch (err) {
        this.notify(hook.config, event, "failure");
        const fields = {
          hook: hook.config.name,
          event,
          error: err instanceof Error ? err.message : String(err),
        };
        if (ctx?.sessionID) {
          withLogScope({ sessionId: ctx.sessionID }, () =>
            logEvent("custom-registry.hook-failed", fields));
        } else {
          logEvent("custom-registry.hook-failed", fields);
        }
      }
    }
  }

  private notify(hook: CustomHookConfig, event: HookEvent, outcome: "invoke" | "failure"): void {
    try { this.observer?.(hook, event, outcome); }
    catch { /* evidence observers never disrupt dispatch */ }
  }

  private enrichContext(
    ctx: HookContext,
    event: HookEvent,
    input: unknown,
    deps: NonNullable<CustomHookRegistry["deps"]>,
  ): void {

    ctx.getFunctionState = (fnName: string) =>
      deps.functionRuntime.get(ctx.sessionID ?? "", fnName);

    ctx.getDispatchState = () => {
      const tasks = deps.dispatchManager.getTasksByParent?.(ctx.sessionID ?? "") ?? [];
      return {
        activeTaskCount: tasks.filter((t) => t.status === "running").length,
        tasks: tasks.map(t => ({ id: t.id, status: t.status, subagent: t.agent })),
      };
    };

    ctx.getBlocks = () => {
      if (event !== "system.transform") return [];
      const sysInput = input as { system?: string[] };
      // Block identity comes from the shared normalizer so markdown blocks and
      // legacy `<tag>` blocks resolve to the same stable tag.
      return (sysInput.system ?? []).map((s) => ({ tag: blockTag(s), content: s }));
    };

    ctx.replaceBlock = (tag: string, newContent: string) => {
      if (event !== "system.transform") return;
      const sysInput = input as { system?: string[] };
      if (!sysInput.system) return;
      const idx = sysInput.system.findIndex((s) => blockTag(s) === tag);
      if (idx >= 0) sysInput.system[idx] = newContent;
    };

    ctx.removeBlock = (tag: string) => {
      if (event !== "system.transform") return;
      const sysInput = input as { system?: string[] };
      if (!sysInput.system) return;
      const idx = sysInput.system.findIndex((s) => blockTag(s) === tag);
      if (idx >= 0) sysInput.system.splice(idx, 1);
    };
  }

  async dispose(): Promise<void> {
    const entries = this.registrations;
    this.registrations = [];
    this.hooks.clear();
    this.sortedCache.clear();

    for (const hook of entries) {
      if (!hook.module?.onDispose) continue;
      // Lifecycle contexts have no session, so inject is intentionally a no-op.
      const ctx: HookContext = {
        hookName: hook.config.name,
        config: hook.config.config,
        inject: () => {},
        log: createSubLogger(`hook:${hook.config.name}`),
      };
      try {
        await hook.module.onDispose(ctx);
      } catch (err) {
        logEvent("custom-registry.on-dispose-failed", {
          hook: hook.config.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
