import { join, isAbsolute } from "node:path";
import type { HookModule } from "./types.ts";
import { createSubLogger } from "../../logger.ts";
import { ReloadableModuleCache } from "../../utils/dynamic-module-cache.ts";

const log = createSubLogger("hook:custom-loader");

const cache = new ReloadableModuleCache<HookModule>();

export async function loadHookModule(
  modulePath: string,
  roleDir: string,
): Promise<HookModule | null> {
  const abs = isAbsolute(modulePath)
    ? modulePath
    : join(roleDir, modulePath);
  return cache.load(abs, (err) => {
    log.warn("Failed to load custom hook module", { modulePath: abs, err });
  });
}

/** Clear the module cache so the next load imports fresh code. */
export function clearHookModuleCache(): void {
  cache.clear();
}
