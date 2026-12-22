/**
 * Checkpoint persistence — mid-execution resume support for dispatch tasks.
 *
 * CheckpointData and CheckpointStore interface are defined in
 * `../types.checkpoint.ts`. This module provides the filesystem-based
 * implementation `FileSystemCheckpointStore`.
 *
 * No dispatch lifecycle path writes checkpoints today; this is the explicit
 * programmatic/CLI surface (`checkpoint list|clean`, monitor snapshots).
 *
 * @module
 */

export { FileSystemCheckpointStore } from "./checkpoint-store.ts";
export type {
  CheckpointCleanupOptions,
  CheckpointCleanupResult,
} from "./checkpoint-store.ts";
export type { CheckpointData, CheckpointStore } from "../types.checkpoint.ts";
