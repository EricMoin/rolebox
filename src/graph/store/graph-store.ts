/**
 * Thin facade for the workspace's authoritative graph store.
 *
 * The implementation is split by responsibility into focused modules under
 * `src/graph/store/` (connection/opening, transaction boundary, ledger surface,
 * definitions, execution bindings, host records, runs/control and approvals),
 * composed by `GraphStore` in `graph-store-class.ts`. This module preserves the
 * historical import path and its public exports for existing consumers.
 */
export { GraphStore } from "./graph-store-class.ts";
export { APPROVAL_DEADLINE_REASON } from "./store-rows.ts";
export { isWorkerChannelSessionId } from "./store-host-records.ts";
export type {
  BorrowedConnection,
  GraphStoreTransactionObserver,
  GraphStoreTx,
  PendingNotificationEffect,
  TerminalExecutionObservation,
  WorkerChannelRecord,
} from "./store-types.ts";
