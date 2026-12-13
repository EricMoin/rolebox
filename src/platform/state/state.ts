/**
 * State-file readers for the monitor.
 *
 * Reads notification state and recovery metrics from the on-disk
 * state files produced by the dispatch subsystem.
 *
 * @module
 */

import { createSubLogger } from "../../logger.ts";
import type { NotificationState, RecoveryMetrics } from "./types.ts";
import { tryReadJson, listStateFiles } from "./reader-utils.ts";
import { isRecord, parseNotificationState, parseRecoveryMetrics } from "./validation.ts";

const log = createSubLogger("monitor-reader");

/**
 * Scan the state directory for notification sidecar files (notifications-*.json)
 * and return a best-effort NotificationState. Returns null when no notification
 * state file exists (notifications subsystem may be disabled).
 *
 * The notification subsystem does not persist runtime state to disk by default,
 * so this reader returns null gracefully when no data is found.
 */
export function readNotificationState(stateDir: string): NotificationState | null {
  const notifFiles = listStateFiles(stateDir, "notifications-");
  if (notifFiles.length === 0) return null;

  for (const filePath of notifFiles) {
    const raw = tryReadJson(filePath);
    if (!isRecord(raw)) {
      if (raw !== null) log.warn(`${filePath}: malformed notification state; skipped`);
      continue;
    }
    const parsed = parseNotificationState(raw);
    if (parsed !== null) return parsed;
  }

  return null;
}

/**
 * Parse the `recovery` key from the metrics-*.json sidecar file.
 * Returns a validated RecoveryMetrics object when the key is present and
 * complete, or null when absent, malformed, or the metrics file doesn't exist.
 *
 * The `recovery` key is optional in the persisted file — absent when no
 * recovery engine is wired or when ROLEBOX_METRICS is disabled.
 */
export function readRecoveryMetrics(stateDir: string): RecoveryMetrics | null {
  const metricsFiles = listStateFiles(stateDir, "metrics-");
  if (metricsFiles.length === 0) return null;

  for (const filePath of metricsFiles) {
    const raw = tryReadJson(filePath);
    if (!isRecord(raw) || raw.recovery === undefined) continue;
    if (!isRecord(raw.recovery)) {
      log.warn(`${filePath}: malformed recovery metrics; skipped`);
      continue;
    }
    const { metrics, warnings } = parseRecoveryMetrics(raw.recovery, filePath);
    for (const warning of warnings) log.warn(warning);
    if (metrics === null) {
      log.warn(`${filePath}: incomplete recovery metrics; skipped`);
      continue;
    }
    return metrics;
  }

  return null;
}
