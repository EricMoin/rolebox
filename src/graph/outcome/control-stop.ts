/**
 * The state transition a trusted RUN-WIDE control command records.
 *
 * ONE PURE FUNCTION, NO STORE, NO PLATFORM. A run-wide `cancel` or
 * `budget-stop` ends the RUN: every node whose attempt was dispatched (and not
 * already settled) becomes `cancelled`, the phase becomes `stopped`, and the
 * state records WHY with the `control-stopped` stop — the state's own
 * legible projection of the run control fact the same transaction writes
 * beside it.
 *
 * It NEVER fabricates an acceptance: a cancelled node carries no outcome, no
 * accepted event, no receipt and no accepted result. A settled node is left
 * exactly as it was, and a run that already stopped or completed is returned
 * as `undefined` so the caller writes nothing rather than rewriting history.
 */
import {
  CURRENT_OUTCOME_STATE_BODY,
  type CancelledNodeState,
  type OutcomeGraphState,
  type OutcomeNodeState,
} from "./state-model.ts";

export interface ControlStopInput {
  readonly state: OutcomeGraphState;
  readonly command: "cancel" | "budget-stop";
  readonly at: number;
}

function cancelledNodeOf(
  node: Extract<OutcomeNodeState, { readonly status: "dispatched" }>,
  at: number,
): CancelledNodeState {
  return Object.freeze({
    nodeId: node.nodeId,
    status: "cancelled" as const,
    attemptId: node.attemptId,
    attemptSeq: node.attemptSeq,
    attemptCredentialDigest: node.attemptCredentialDigest,
    ...(node.dispatchIdentity === undefined ? {} : { dispatchIdentity: node.dispatchIdentity }),
    dispatchedAt: node.dispatchedAt,
    cancelledAt: at,
    arrivals: node.arrivals,
    ...(node.inputs === undefined ? {} : { inputs: node.inputs }),
    ...(node.inputRefusals === undefined ? {} : { inputRefusals: node.inputRefusals }),
  });
}

/**
 * Stop one run for a trusted control command, or return `undefined` when the
 * state must not be rewritten:
 * - a `settled` node is immutable and keeps its outcome;
 * - a run that already carries a stop, or already completed, is left exactly
 *   as it stands (a historical stop is never overwritten, and a completed run
 *   is not relabelled);
 * - an all-settled run is complete, not stopped.
 */
export function stopRunForControl(input: ControlStopInput): OutcomeGraphState | undefined {
  const { state, command, at } = input;
  if (state.stop !== undefined) return undefined;
  if (state.phase === "complete") return undefined;
  if (state.nodes.every((node) => node.status === "settled")) return undefined;
  const nodes = state.nodes.map((node) =>
    node.status === "dispatched" ? cancelledNodeOf(node, at) : node,
  );
  return Object.freeze({
    bodyVersion: CURRENT_OUTCOME_STATE_BODY,
    graphId: state.graphId,
    planRevision: state.planRevision,
    phase: "stopped" as const,
    nodes: Object.freeze(nodes),
    loopTraversals: state.loopTraversals,
    attemptSeq: state.attemptSeq,
    stop: Object.freeze({
      reason: "control-stopped" as const,
      command,
      stoppedAt: at,
    }),
    loopProgress: state.loopProgress,
  });
}
