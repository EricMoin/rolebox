import type { DshWorkerExecutorContext } from "../execution/worker-executor.ts";
import type { DshSubagentProvider } from "./agent-registrar.ts";

/** The host registers instances but does not export the in-process provider classes. */
export async function loadDshInProcessProviders(ctx: DshWorkerExecutorContext) {
  const prototypes = new Set<object>();
  if (ctx.get("loader") && ctx.inject) {
    await ctx.inject(["loader"], async owner => {
      const loader = owner.get("loader") as { import(name: string): Promise<unknown> };
      const sink = { subagents: { registerProvider(provider: DshSubagentProvider) {
        const prototype = Object.getPrototypeOf(provider);
        if (prototype && prototype !== Object.prototype && typeof prototype.prepareContinuable === "function") {
          prototypes.add(prototype);
        }
      } } };
      await Promise.all(["spawn", "fork"].map(async kind => {
        try {
          const plugin = await loader.import(`@deepseek-ai/dsh-subagent-${kind}-in-process`) as {
            apply?(context: typeof sink, config: { providerName: string }): void;
          };
          // Capture the provider in isolation, without registering a live provider.
          plugin.apply?.(sink, { providerName: kind });
        } catch { /* This profile may not include both local delegation plugins. */ }
      }));
    });
  }
  return (provider?: DshSubagentProvider) => {
    if (!provider) return false;
    const prototype = Object.getPrototypeOf(provider);
    return prototypes.has(prototype) && provider.prepareContinuable === prototype.prepareContinuable;
  };
}
