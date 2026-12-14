/**
 * Per-role custom hook registries for DSH.
 *
 * Each role gets its own {@link CustomHookRegistry}, so a hook declared by role
 * R only runs when R is the acting role for the session (the turn runtime
 * enforces the scoping). Registration is fail-open: a module that cannot be
 * loaded is logged and skipped, and the remaining hooks still run.
 */

import type { Logger } from "../../../../logger.ts";
import type { ResolvedRole } from "../../../../types.ts";
import type { CustomHookConfig, HookContext, HookEvent } from "../../../../hooks/custom/types.ts";
import { CustomHookRegistry } from "../../../../hooks/custom/registry.ts";

export interface DshHookStats {
  name: string;
  events: string[];
  invocations: number;
  failures: number;
}

export interface RoleCustomHooks {
  readonly roleId: string;
  run(event: HookEvent, phase: "before" | "after", ctxFactory: () => HookContext, input: unknown): Promise<void>;
  observation(): { roleId: string; hooks: DshHookStats[] } | undefined;
  dispose(): Promise<void>;
}

export interface RoleCustomHooksOptions {
  role: ResolvedRole;
  workspace: string;
  log: Logger;
}

export async function createRoleCustomHooks(options: RoleCustomHooksOptions): Promise<RoleCustomHooks> {
  const { role, workspace, log } = options;
  const registry = new CustomHookRegistry();
  const stats = new Map<string, DshHookStats>();
  registry.setObserver((hook, _event, outcome) => {
    const entry = stats.get(hook.name);
    if (!entry) return;
    if (outcome === "invoke") entry.invocations += 1;
    else entry.failures += 1;
  });
  const configs: CustomHookConfig[] = Array.isArray(role.config.hooks?.custom) ? role.config.hooks!.custom! : [];
  const directory = role.directory ?? workspace;
  for (const config of configs) {
    try {
      const registered = await registry.register(config, directory);
      if (!registered) continue;
      stats.set(config.name, { name: config.name, events: [...config.events], invocations: 0, failures: 0 });
    } catch (error) {
      log.warn("Custom hook registration failed — skipping", {
        role: role.id,
        hook: config.name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    roleId: role.id,
    run: (event, phase, ctxFactory, input) => registry.runHooks(event, phase, ctxFactory, input),
    observation: () => stats.size
      ? { roleId: role.id, hooks: [...stats.values()].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0) }
      : undefined,
    dispose: () => registry.dispose(),
  };
}
