import { join, dirname, isAbsolute } from "node:path";
import type { FunctionContext } from "./context.ts";
import { createSubLogger } from "../logger.ts";
import { ReloadableModuleCache } from "../utils/dynamic-module-cache.ts";

const log = createSubLogger("function:handlers");

type HandlerModule = {
  onToolAfter?: (ctx: FunctionContext, ev: { tool: string; args: unknown }) => void | Promise<void>;
  onIdle?: (ctx: FunctionContext) => void | Promise<void>;
  shouldContinue?: (ctx: FunctionContext) => boolean;
};

const cache = new ReloadableModuleCache<HandlerModule>();

export async function loadHandlers(fnFilePath: string, handlersField?: string): Promise<HandlerModule | null> {
  if (!handlersField) return null;
  const abs = isAbsolute(handlersField) ? handlersField : join(dirname(fnFilePath), handlersField);
  return cache.load(abs, (err) => {
    log.warn("Failed to load Tier-2 handlers", { abs, err });
  });
}

/** Clear the handler module cache so hot reload imports fresh code. */
export function clearHandlersCache(): void {
  cache.clear();
}

export async function safeCall<T>(fn: (() => T | Promise<T>) | undefined): Promise<T | undefined> {
  if (!fn) return undefined;
  try {
    return await fn();
  } catch (err) {
    log.warn("Tier-2 handler threw", err);
    return undefined;
  }
}
