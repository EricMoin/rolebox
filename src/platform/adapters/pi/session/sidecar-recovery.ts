import type { ProcessRecord } from "./process-session-types.ts";
import { DEFAULT_AGENT_CONFIG } from "./process-session-types.ts";
import { getSidecarPath } from "./sidecar-persister.ts";

/**
 * Build an inert record for a sidecar-recovered session: no child process,
 * `exitCode: 0`, `exited` omitted, and private copies of the default agent
 * config/tools. Live runtime updates remain the adapter's responsibility.
 */
export function createRecoveredProcessRecord(id: string): ProcessRecord {
  return {
    id,
    runId: 0,
    proc: null,
    messages: [],
    exitCode: 0,
    stderr: "",
    agentConfig: { ...DEFAULT_AGENT_CONFIG, tools: [...DEFAULT_AGENT_CONFIG.tools] },
    resolve: null,
    reject: null,
    idleEmitted: false,
    lastActivityEmittedAt: 0,
    sidecarPath: getSidecarPath(id),
  };
}

/**
 * Replay raw sidecar events in order through `handleEvent`, isolating each
 * handler failure through `onEventError`. Events stay `unknown`: the handler
 * owns runtime shape validation (the Pi adapter checks `isPiJsonEvent`).
 */
export function replayRecoveredSessionEvents(
  record: ProcessRecord,
  events: readonly unknown[],
  options: {
    handleEvent: (event: unknown, record: ProcessRecord) => void;
    onEventError: (error: unknown, event: unknown) => void;
  },
): void {
  for (const event of events) {
    try {
      options.handleEvent(event, record);
    } catch (error) {
      options.onEventError(error, event);
    }
  }
}
