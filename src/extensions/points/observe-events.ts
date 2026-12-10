import type { ExtensionPoint } from "../extension-point.ts";
import type { ExtensionEntry, ObserveHandlerModule } from "../types.ts";
import { loadExtensionModule } from "../loader.ts";
import { createSubLogger } from "../../logger.ts";

const log = createSubLogger("ext:point:observe-events");

function hasCapabilityFlag(mod: Record<string, unknown>): boolean {
  return mod.capability === true;
}

export class ObserveEventExtensionPoint implements ExtensionPoint {
  readonly name = "observe_events";
  private disposers: Array<() => void> = [];

  async load(entries: ExtensionEntry[], roleDir: string): Promise<void> {
    const { registerObserveHandler } = await import("../../function/observe.ts");

    for (const entry of entries) {
      const mod = await loadExtensionModule(entry.module, roleDir);
      if (!mod) continue;

      const observeMod = mod as Partial<ObserveHandlerModule>;
      if (typeof observeMod.handle === "function") {
        const useCapability = hasCapabilityFlag(mod as Record<string, unknown>);
        this.disposers.push(registerObserveHandler(entry.name, observeMod.handle, useCapability));
        log.debug("Registered custom observe event handler", {
          name: entry.name,
          capability: useCapability,
        });
      } else {
        log.warn("Observe module missing handle function", {
          name: entry.name,
          module: entry.module,
        });
      }
    }
  }

  async dispose(): Promise<void> {
    for (const dispose of this.disposers.splice(0).reverse()) dispose();
  }
}
