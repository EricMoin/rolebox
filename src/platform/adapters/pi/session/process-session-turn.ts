/**
 * Pi process-session turn completion: resolve the pending waiter, stop the
 * child that would otherwise idle until timeout, and emit canonical
 * idle/status events once per run.
 *
 * @module
 */

import type { Logger, ILogObj } from "../../../../logger.ts";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { ProcessRecord } from "./process-session-types.ts";
import { extractLastAssistantText } from "./process-session-helpers.ts";
import {
  isChildProcessAlive,
  terminateChildProcess,
} from "./child-process-control.ts";

export interface CompletePiTurnDeps {
  readonly log: Logger<ILogObj>;
  readonly eventBridge?: IEventBridge;
  readonly sigkillGraceMs: number;
}

/**
 * Complete the session from the JSON event stream (turn_end).
 *
 * A live pi 0.81.1 `--mode json -p` child does not exit after the turn
 * finishes (verified empirically: after turn_end/agent_settled the
 * process idles indefinitely), so completion here mirrors what the
 * process exit handler used to do exclusively:
 *
 *   1. Resolve the pending promptSync wait with the accumulated last
 *      assistant text.
 *   2. SIGTERM the still-running child so the record is not left
 *      "busy" until the 600s timeout.
 *   3. Emit session.idle so completion evaluation runs while the
 *      messages are still on the record (the exit handler's own idle
 *      emission is suppressed via record.idleEmitted).
 *
 * Idempotent per record — safe if both turn_end and process exit fire.
 */
export function completePiTurn(record: ProcessRecord, deps: CompletePiTurnDeps): void {
  if (record.idleEmitted) return;
  record.idleEmitted = true;

  const id = record.id;
  const { log } = deps;

  // 1. Resolve the pending promptSync/prompt wait.
  if (record.resolve) {
    const lastAssistantText = extractLastAssistantText(record.messages);
    log.debug("Completing turn from event stream", {
      id,
      textLength: lastAssistantText.length,
    });
    record.resolve({
      parts: [{ type: "text", text: lastAssistantText }],
    });
    record.resolve = null;
    record.reject = null;
  }

  // 2. Terminate the child that would otherwise idle until the timeout.
  const proc = record.proc;
  if (proc && record.exitCode === null && isChildProcessAlive(proc)) {
    terminateChildProcess(proc, {
      graceMs: deps.sigkillGraceMs,
      onEscalation: () => {
        log.debug("_completeTurn — sent SIGKILL after fallback", { id });
      },
      onKillError: (error) => {
        log.error("_completeTurn — process termination failed", {
          id,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    });
  }

  // The turn is terminal from the adapter's perspective: mark the record
  // non-busy NOW so status() reports idle immediately at idle-event time.
  // The exit handler overwrites this with the child's real exit code once
  // the SIGTERM above lands.
  record.exitCode = 0;

  // 3. Emit session.idle so completion evaluation triggers immediately.
  if (deps.eventBridge) {
    void deps.eventBridge.emit({
      type: "session.idle",
      rawType: "pi.turn_end",
      properties: { sessionID: id },
    }).catch((err: unknown) => {
      log.debug("Failed to emit session.idle for turn_end", {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    // 3b. Emit session.status idle so the dispatch status pipeline
    // (pi-extension.ts bridge → dispatchManager.handleSessionStatus)
    // observes the turn-level idle transition too. Additive — the
    // canonical session.idle emission above is unchanged.
    void deps.eventBridge.emit({
      type: "session.status",
      rawType: "pi.turn_end",
      properties: { sessionID: id, status: "idle" },
    }).catch((err: unknown) => {
      log.debug("Failed to emit session.status for turn_end", {
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}
