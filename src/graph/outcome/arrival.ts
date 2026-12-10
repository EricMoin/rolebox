// ── One upstream arrival, shared by the state and input vocabularies ────────

export interface OutcomeArrival {

  readonly from: string;

  readonly outcome: string;

  readonly attemptId: string;
}
