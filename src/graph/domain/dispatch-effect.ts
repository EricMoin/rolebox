/**
 * The effect id one attempt's dispatch is recorded under.
 *
 * THE ONE SPELLING: first dispatch, successor, retry and recovery all name the
 * same row with this function.
 */
export function dispatchEffectIdOf(attemptId: string): string {
  return "dispatch:" + attemptId;
}
