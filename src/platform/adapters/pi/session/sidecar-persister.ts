/**
 * Pi Sidecar Persister — stable facade for rolebox's retained child-session
 * sidecar storage.
 *
 * Responsibilities are split by concern:
 *   - `sidecar-paths.ts`       — root layout, confinement, private directory
 *   - `sidecar-atomic.ts`      — 0600 temp+rename atomic writes
 *   - `sidecar-transcripts.ts` — JSONL append/read/scan/prune lifecycle
 *   - `sidecar-system-prompt.ts` — effective system-prompt companion
 *   - `notify-dedup.ts`        — persistent notification dedup set
 *
 * Each parsed JSON event from the Pi CLI is appended to a sidecar file at
 * `.rolebox/pi-sessions/{sessionId}.jsonl`. On recovery, these files are
 * scanned and replayed to reconstruct in-memory session state. The
 * notify-dedup file is stored in the same directory for persistent
 * deduplication of parent notifications across restarts.
 *
 * @module
 */

export {
  getSidecarDir,
  getSidecarPath,
  getNotifyDedupPath,
  getSystemPromptPath,
} from "./sidecar-paths.ts";

export {
  appendEvent,
  readSession,
  cleanup,
  scanOrphanedSessions,
  pruneSidecars,
  MAX_RETAINED_SIDECARS,
} from "./sidecar-transcripts.ts";

export { writeSystemPrompt } from "./sidecar-system-prompt.ts";

export {
  loadNotifyDedup,
  persistNotifyDedup,
  persistNotifyDedupSync,
} from "./notify-dedup.ts";
