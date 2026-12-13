import { createSubLogger } from "../../logger.ts";

// Any non-empty value (including "0"/"false") is truthy; this matches the
// documented ROLEBOX_DEBUG semantics in docs/cli.md and the config skill.
const DEBUG = !!process.env.ROLEBOX_DEBUG;
const log = createSubLogger("dispatch", DEBUG ? 2 /* debug */ : undefined);

/**
 * Structured debug log for the dispatch subsystem.
 * ROLEBOX_DEBUG lowers this compatibility logger's own gate to debug (2); the
 * platform/channel level gate still applies, so set ROLEBOX_LOG_LEVEL=debug or
 * ROLEBOX_LOG_LEVEL_DISPATCH=debug to actually emit these debug records.
 */
export function debugLog(tag: string, taskId: string, msg: string): void {
  log.debug(msg, { tag, taskId });
}

/** Info-level lifecycle log — always visible at default ROLEBOX_LOG_LEVEL=info. */
export function infoLog(tag: string, taskId: string, msg: string): void {
  log.info(msg, { tag, taskId });
}
