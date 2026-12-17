/**
 * Closing the effects of an attempt a trusted stop abandoned.
 *
 * TWO HONEST ENDINGS, ONE ATOMIC TRANSACTION EACH:
 *
 * - `confirmCancelledAttemptEffects` — the platform CONFIRMED the cancellation.
 *   The cancel effect becomes `done` (the ONE way a cancel becomes `done`) and
 *   the attempt's dispatch effect is closed `failed`: the external execution is
 *   over, and it produced no accepted outcome. The budget reservation is
 *   released as UNKNOWN usage (no usage was ever reported).
 * - `closeStoppedAttemptEffects` — the host observed the execution ENDED
 *   (`failed` or `completed`) without a platform-confirmed cancel. The dispatch
 *   effect is closed `failed`; a cancel effect still `pending`/`started` is
 *   closed `failed` too — a terminal fact that is NOT a confirmation, so a
 *   later reader never mistakes it for one. A `done` cancel (or a missing
 *   cancel row) is left exactly as it stands.
 *
 * NEITHER FUNCTION WRITES AN ACCEPTED EVENT, A RECEIPT, AN ACCEPTED RESULT OR A
 * NODE TRANSITION. `failed` is the terminal "this execution is over without an
 * accepted result" status; a successful outcome is only ever written by the
 * acceptance core. Both are idempotent: a terminal effect is refused, never
 * rewound.
 */
import type {
  AcceptanceLedgerTx,
  BudgetReleaseResult,
  EffectTransition,
} from "../ledger/types.ts";
import { cancelEffectIdOf, confirmCancelIntent } from "./cancel.ts";
import { dispatchEffectIdOf } from "./dispatch-effects.ts";

export interface AbandonedAttemptEffectsInput {
  readonly graphId: string;
  readonly runId: string;
  readonly nodeId: string;
  readonly attemptId: string;
  readonly at: number;
}

export interface AbandonedAttemptEffectsResult {
  readonly cancel: EffectTransition;
  readonly dispatch: EffectTransition;
  readonly reservation: BudgetReleaseResult | undefined;
}

function releaseAbandonedReservation(
  tx: AcceptanceLedgerTx,
  input: AbandonedAttemptEffectsInput,
): BudgetReleaseResult | undefined {
  return tx.budget?.releaseReservation({
    graphId: input.graphId,
    runId: input.runId,
    nodeId: input.nodeId,
    attemptId: input.attemptId,
    at: input.at,
  });
}

/**
 * The platform CONFIRMED the cancellation: cancel -> `done`, dispatch ->
 * `failed`, reservation released. Called only with a `confirmed` answer (or a
 * replay of an already-`done` cancel), never for `requested`/`unsupported`.
 */
export function confirmCancelledAttemptEffects(
  tx: AcceptanceLedgerTx,
  input: AbandonedAttemptEffectsInput,
): AbandonedAttemptEffectsResult {
  const cancel = confirmCancelIntent(tx, input.graphId, input.attemptId);
  const dispatch = tx.markEffectFailed(input.graphId, dispatchEffectIdOf(input.attemptId));
  const reservation = releaseAbandonedReservation(tx, input);
  return Object.freeze({ cancel, dispatch, reservation });
}

/**
 * A terminal execution observation (failed or completed) or a cancel fact the
 * store already confirms: close the dispatch effect (and an unconfirmed cancel
 * effect) as `failed`, release the reservation. Never fabricates confirmation.
 */
export function closeStoppedAttemptEffects(
  tx: AcceptanceLedgerTx,
  input: AbandonedAttemptEffectsInput,
): AbandonedAttemptEffectsResult {
  const dispatch = tx.markEffectFailed(input.graphId, dispatchEffectIdOf(input.attemptId));
  const cancel = tx.markEffectFailed(input.graphId, cancelEffectIdOf(input.attemptId));
  const reservation = releaseAbandonedReservation(tx, input);
  return Object.freeze({ cancel, dispatch, reservation });
}
