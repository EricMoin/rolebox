import type { PiJsonEvent, ProcessRecord } from "./process-session-types.ts";
import { DEFAULT_AGENT_CONFIG } from "./process-session-types.ts";
import { getSidecarPath } from "./sidecar-persister.ts";

export type RecoveredProcessRecord = ProcessRecord;

export function createRecoveredProcessRecord(id: string): ProcessRecord {
  return {
    id,
    proc: null,
    messages: [],
    exitCode: 0,
    stderr: "",
    agentConfig: { ...DEFAULT_AGENT_CONFIG },
    resolve: null,
    reject: null,
    idleEmitted: false,
    lastActivityEmittedAt: 0,
    sidecarPath: getSidecarPath(id),
  };
}

export function replayRecoveredSessionEvents(
  record: ProcessRecord,
  events: readonly unknown[],
  options: {
    handleEvent: (event: PiJsonEvent, record: ProcessRecord) => void;
    onEventError: (error: unknown, event: unknown) => void;
  },
): void {
  for (const event of events) {
    try {
      options.handleEvent(event as PiJsonEvent, record);
    } catch (error) {
      options.onEventError(error, event);
    }
  }
}
