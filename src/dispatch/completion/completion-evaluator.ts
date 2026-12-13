/**
 * Completion evaluator public facade.
 *
 * The evaluator was split into focused modules:
 * - `evaluator-runner.ts`: lifecycle guard, bounded snapshot fetch, failure escalation
 * - `evaluator-steps.ts`: fetch/observe/missing-status/status-specific signal steps
 * - `evaluator-liveness.ts`: transient-error liveness re-check
 * - `evaluator-transitions.ts`: terminal transition + HITL helpers
 * - `session-events.ts`: session idle/status/message/error/deleted handlers
 * - `task-outcomes.ts`: external completion/error/timeout + HITL approve/reject
 */
export { evaluateAndComplete } from "./evaluator-runner.ts";
export {
  handleSessionIdle,
  handleSessionStatus,
  handleMessageUpdated,
  handleSessionError,
  handleSessionDeleted,
} from "./session-events.ts";
export {
  handleTaskCompleted,
  handleTaskError,
  handleTaskTimeout,
  approveTask,
  rejectTask,
} from "./task-outcomes.ts";
