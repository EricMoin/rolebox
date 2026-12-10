import type { BuiltInHookDefinition } from "../types.ts";
import type { HookContext, HookEvent } from "../../hooks/custom/types.ts";
import type { HookHandlerModule } from "../../hooks/hook-dispatch.ts";
import { HookEventIndex, dispatchHookHandler, hookFilterMatches } from "../../hooks/hook-dispatch.ts";
import { createSubLogger } from "../../logger.ts";
import { logEvent } from "../../log/index.ts";

const log = createSubLogger("recovery:builtin-registry");

export class BuiltInHookRegistry {
  private hooks = new HookEventIndex<BuiltInHookDefinition>();

  register(hook: BuiltInHookDefinition): void {
    for (const event of hook.events) {
      this.hooks.add(event, hook);
    }
    log.debug("Registered built-in hook", { name: hook.name, events: hook.events });
  }

  getHooks(
    event: HookEvent,
    phase: "before" | "after",
    builtinConfig: Record<string, boolean>,
  ): BuiltInHookDefinition[] {
    return this.hooks.get(event)
      .filter((h) => h.phase === phase)
      .filter((h) => {
        if (builtinConfig.recovery === false) return false;
        const enabled = builtinConfig[h.configKey];
        return enabled === true;
      })
      .sort((a, b) => a.priority - b.priority);
  }

  async runHooks(
    event: HookEvent,
    phase: "before" | "after",
    ctxFactory: () => HookContext,
    input: unknown,
    builtinConfig: Record<string, boolean>,
  ): Promise<void> {
    const hooks = this.getHooks(event, phase, builtinConfig);
    if (hooks.length === 0) return;

    for (const hook of hooks) {
      if (!hookFilterMatches(hook.filter, event, input)) continue;

      const ctx = ctxFactory();
      try {
        await dispatchHookHandler(hook.module as HookHandlerModule, event, ctx, input);
      } catch (err) {
        logEvent("builtin-registry.hook-failed", {
          hook: hook.name,
          event,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  clear(): void {
    this.hooks.clear();
  }
}
