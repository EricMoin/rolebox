import type { PluginCoreLike } from "../service.ts";
import { SERVICE_NAMES } from "../service-names.ts";
import type { DispatchService } from "./dispatch-service.ts";
import type { LoopService } from "./loop-service.ts";
import type { DispatchManager } from "../../dispatch/core/manager.ts";
import type { LoopCoordinator } from "../../loop/coordinator.ts";
import { createSubLogger } from "../../logger.ts";

const log = createSubLogger("core-deps");

/**
 * Resolve the dispatch manager only when the dispatch service is usable.
 * A platform without session creation exposes a deliberately degraded
 * DispatchService whose getter throws; callers degrade their own optional
 * dispatch-dependent surface instead of failing service init.
 */
export function optionalDispatchManager(core: PluginCoreLike): DispatchManager | undefined {
  const service = core.getService<DispatchService>(SERVICE_NAMES.dispatch);
  if (!service) return undefined;
  try {
    if (typeof service.isDegraded === "function" && service.isDegraded()) return undefined;
    return service.getDispatchManager();
  } catch (err) {
    log.debug("DispatchManager unavailable", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

/** Resolve the loop coordinator only when the loop service is usable. */
export function optionalLoopManager(core: PluginCoreLike): LoopCoordinator | undefined {
  const service = core.getService<LoopService>(SERVICE_NAMES.loop);
  if (!service) return undefined;
  try {
    if (typeof service.isDegraded === "function" && service.isDegraded()) return undefined;
    return service.getLoopManager();
  } catch (err) {
    log.debug("LoopCoordinator unavailable", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}
