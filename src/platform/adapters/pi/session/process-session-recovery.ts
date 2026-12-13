/**
 * Pi orphaned-session recovery: scan retained sidecar ids, reconstruct inert
 * ProcessRecords through pure transcript replay, and prune to the retention
 * cap. Runtime side effects (completion, idle/error/activity events) are
 * never triggered by recovery.
 *
 * @module
 */

import type { Logger, ILogObj } from "../../../../logger.ts";
import { readSession, scanOrphanedSessions } from "./sidecar-persister.ts";
import {
  createRecoveredProcessRecord,
  replayRecoveredSessionEvents,
} from "./sidecar-recovery.ts";
import type { ProcessRecord } from "./process-session-types.ts";

export interface RecoverOrphanedProcessSessionsOptions {
  readonly processes: Map<string, ProcessRecord>;
  readonly recoveringSessions: Set<string>;
  readonly log: Logger<ILogObj>;
  /** Evict oldest completed records once the cap is exceeded. */
  prune(keepId: string): void;
  /** Adapter-owned replay hook (kept on the adapter for white-box instrumentation). */
  replayTranscriptEvent(event: unknown, record: ProcessRecord): void;
}

/**
 * Scan the sidecar directory for orphaned sessions and reconstruct their
 * in-memory ProcessRecords. Skipped ids already present or recovering.
 *
 * @returns The number of orphaned sessions recovered.
 */
export async function recoverOrphanedProcessSessions(
  options: RecoverOrphanedProcessSessionsOptions,
): Promise<number> {
  const orphanedIds = scanOrphanedSessions();
  let recovered = 0;

  for (const id of orphanedIds) {
    // Skip sessions already in memory or being recovered concurrently.
    if (options.processes.has(id) || options.recoveringSessions.has(id)) continue;
    options.recoveringSessions.add(id);
    try {
      const events = await readSession(id);
      if (!events || events.length === 0) continue;
      if (options.processes.has(id)) continue;

      const record = createRecoveredProcessRecord(id);

      // Replay transcript events only to reconstruct messages.
      replayRecoveredSessionEvents(record, events, {
        handleEvent: (event, target) => options.replayTranscriptEvent(event, target),
        onEventError: () => {
          options.log.debug("Recovery — failed to replay event for session", { id });
        },
      });

      options.processes.set(id, record);
      options.prune(id);
      recovered++;
      options.log.debug("Recovered orphaned Pi session", { id, messageCount: record.messages.length });
    } finally {
      options.recoveringSessions.delete(id);
    }
  }

  return recovered;
}
