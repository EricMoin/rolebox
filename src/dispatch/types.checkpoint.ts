/**
 * Snapshot of a task's execution state, enabling mid-execution resume.
 *
 * NOTE: rolebox does not currently write checkpoints automatically from the
 * dispatch lifecycle. This file format is used by the exported programmatic
 * API and the `rolebox checkpoint list|clean` / monitor surfaces; consumers
 * that write checkpoints do so explicitly.
 */
export interface CheckpointData {
  /** Task ID this checkpoint belongs to */
  task_id: string;
  /** Unique identifier for this checkpoint instance */
  checkpoint_id: string;
  /** Current phase label (e.g., "research", "implementation", "verification") */
  phase: string;
  /** Items that have been successfully completed so far */
  completed_items: string[];
  /** Items remaining to be processed */
  remaining_items: string[];
  /** Optional arbitrary metadata for extensibility */
  metadata?: Record<string, unknown>;
  /** ISO 8601 timestamp when this checkpoint was created */
  created_at: string;
  /** Per-checkpoint time-to-live in milliseconds recorded with the entry.
   *  Note: `cleanupExpired(ttlMs)` applies its caller-supplied TTL to the whole
   *  scan and does not consult this per-entry field. */
  ttl_ms: number;
}

/**
 * Persistence contract for checkpoint operations.
 * Implementations may use an in-memory Map, SQLite, or any other backend.
 * All methods are async to support persistent backends without API changes.
 */
export interface CheckpointStore {
  /** Persist a checkpoint snapshot for the given task */
  saveCheckpoint(taskId: string, data: CheckpointData): Promise<void>;

  /** Retrieve the most recent checkpoint for a task, or null if none exist */
  getLatestCheckpoint(taskId: string): Promise<CheckpointData | null>;

  /** List all checkpoints for a task, newest first */
  listCheckpoints(taskId: string): Promise<CheckpointData[]>;

  /** Delete all checkpoints for a given task */
  deleteCheckpoint(taskId: string): Promise<void>;

  /**
   * Remove checkpoints whose `created_at` is older than `ttlMs` relative to
   * now. When `ttlMs <= 0`, all entries are treated as expired. The
   * per-entry `ttl_ms` field is not consulted.
   */
  cleanupExpired(ttlMs: number): Promise<void>;

  /**
   * Build a human-readable retry context string from the latest checkpoint.
   * Returns null when no checkpoint exists.
   */
  buildRetryContext(taskId: string): Promise<string | null>;

  /** Check if at least one checkpoint exists for the given task.
   *  Cheaper than calling getLatestCheckpoint when only existence matters. */
  hasCheckpoint(taskId: string): Promise<boolean>;
}
