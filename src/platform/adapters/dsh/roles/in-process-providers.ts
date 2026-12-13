import { createSubLogger, formatError } from "../../../../logger.ts";
import type { DshWorkerExecutorContext } from "../execution/worker-executor.ts";
import type { DshSubagentProvider } from "./agent-registrar.ts";

const log = createSubLogger("dsh-in-process-providers");

type DshLoaderImport = (name: string) => Promise<unknown>;
type DshProviderPlugin = {
  apply?(context: unknown, config: { providerName: string }): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the host loader structurally before calling its import seam. */
function asLoaderImport(value: unknown): DshLoaderImport | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const importPlugin = (value as { import?: unknown }).import;
  if (typeof importPlugin !== "function") return undefined;
  return name => Promise.resolve(importPlugin.call(value, name) as Promise<unknown>);
}

function asProviderPlugin(value: unknown): DshProviderPlugin | undefined {
  if (!isRecord(value)) return undefined;
  const apply = value.apply;
  if (apply !== undefined && typeof apply !== "function") return undefined;
  return value as DshProviderPlugin;
}

/** The host registers instances but does not export the in-process provider classes. */
export async function loadDshInProcessProviders(ctx: DshWorkerExecutorContext) {
  const prototypes = new Set<object>();
  if (ctx.get("loader") && ctx.inject) {
    await ctx.inject(["loader"], async owner => {
      const importPlugin = asLoaderImport(owner.get("loader"));
      if (!importPlugin) {
        log.debug("In-process provider capture skipped: loader.import unavailable");
        return;
      }
      const sink = { subagents: { registerProvider(provider: DshSubagentProvider) {
        const prototype = Object.getPrototypeOf(provider);
        if (
          prototype && prototype !== Object.prototype &&
          (typeof prototype.prepareContinuable === "function" ||
            (provider.continuable === true && typeof provider.start !== "function"))
        ) {
          prototypes.add(prototype);
        }
      } } };
      await Promise.all(["spawn", "fork"].map(async kind => {
        const specifier = `@deepseek-ai/dsh-subagent-${kind}-in-process`;
        let loaded: unknown;
        try {
          loaded = await importPlugin(specifier);
        } catch (err) {
          // This profile may not include both local delegation plugins.
          log.debug("In-process provider plugin unavailable", { kind, error: formatError(err) });
          return;
        }
        const plugin = asProviderPlugin(loaded);
        if (!plugin) {
          log.debug("In-process provider plugin has no valid apply() member", { kind });
          return;
        }
        if (!plugin.apply) return;
        try {
          // Capture the provider in isolation, without registering a live provider.
          plugin.apply.call(plugin, sink, { providerName: kind });
        } catch (err) {
          log.debug("In-process provider plugin apply failed", { kind, error: formatError(err) });
        }
      }));
    });
  }
  return (provider?: DshSubagentProvider) => {
    if (!provider) return false;
    const prototype = Object.getPrototypeOf(provider);
    if (!prototypes.has(prototype)) return false;
    if (typeof prototype.prepareContinuable === "function") {
      return provider.prepareContinuable === prototype.prepareContinuable;
    }
    return provider.continuable === true && typeof provider.start !== "function";
  };
}
