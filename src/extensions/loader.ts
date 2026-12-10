import { isAbsolute, join } from "node:path";
import type { ExtensionModule } from "./types.ts";
import { createSubLogger } from "../logger.ts";
import { ReloadableModuleCache } from "../utils/dynamic-module-cache.ts";

const log = createSubLogger("ext:loader");

const cache = new ReloadableModuleCache<ExtensionModule>();

/**
 * Dynamically import an extension module from disk.
 * Returns null (never throws) on failure — logs a warning.
 * Failed loads are not cached, so a later call retries the file.
 * @param modulePath Path to the module file (relative to roleDir or absolute)
 * @param roleDir The role's directory for relative path resolution
 */
export async function loadExtensionModule(
  modulePath: string,
  roleDir: string,
): Promise<ExtensionModule | null> {
  const abs = isAbsolute(modulePath)
    ? modulePath
    : join(roleDir, modulePath);
  return cache.load(abs, (err) => {
    log.warn("Failed to load extension module", { modulePath: abs, err });
  });
}

/** Clear the module cache so the next load imports fresh code. */
export function clearExtensionModuleCache(): void {
  cache.clear();
}
