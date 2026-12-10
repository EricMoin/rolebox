import type { SubmissionRefusalCode } from "./acceptance.ts";

// ── Refusals ────────────────────────────────────────────────────────────────

/**
 * Why the runtime refused to act. Stable identifiers; wording is not API.
 *
 * The acceptance core's own repair codes ({@link SubmissionRefusalCode}) are
 * part of this vocabulary: a submission the core refuses is reported through
 * exactly the code the core chose, so a caller never has to translate it.
 */
export type OutcomeRuntimeRefusalCode =
  | SubmissionRefusalCode
  /** The registered handler does not own this protocol's semantics. */
  | "protocol-unavailable"
  /** The clock is not epoch milliseconds. */
  | "invalid-timestamp"
  /** The plan declares no node a run could start from. */
  | "no-entry-node"
  /**
   * A dispatch was NOT created because the node's declared inputs could not be
   * resolved from the durable facts (D6). The attempt is not started with a hole
   * where its input should be: at a start the refusal names every offending
   * input and nothing is written, and at an arming the refusals are recorded on
   * the node's own state entry.
   */
  | "dispatch-input-unbound"
  /** The graph has never written a state snapshot. */
  | "graph-not-started"
  /** A persisted state exists but is not this build's state for this plan. */
  | "unreadable-state"
  /**
   * The persisted state declares a state-body version this build has no reader
   * for. Reported separately from `unreadable-state`: the body is a legal,
   * well-formed snapshot of a LAYOUT this build does not know, so recovery is
   * blocked and the body is left exactly as it is.
   */
  | "unsupported-state-version"
  /** The proposal names a node the plan does not declare. */
  | "unknown-node"
  /** The node has no attempt in flight, so no outcome can settle one. */
  | "node-not-dispatched"
  /**
   * The submission carries no attempt credential. The runtime never derives
   * one: without the credential there is no attempt this submission may settle.
   */
  | "credential-missing"
  /**
   * The credential names no attempt the persisted state records — it was never
   * issued here (a guess or a tampered value), or the attempt it was issued for
   * has since been superseded and its entry replaced. Refused WITHOUT falling
   * back to the node's current attempt.
   */
  | "credential-unknown"
  /**
   * The credential was issued for another node's recorded attempt. A credential
   * is bound to one node, so this is never re-aimed at the node it names.
   */
  | "credential-node-mismatch"
  /** The accepted outcome belongs to a different attempt than the state's. */
  | "attempt-mismatch"
  /** No edge routes a non-terminal outcome. */
  | "no-route"
  /** The route re-enters a settled node outside its declared loop group. */
  | "reentry-outside-loop"
  /**
   * The run is already STOPPED by a declared hard limit (body version 4), so
   * a submission for a node that is still recorded in flight is refused and
   * no settlement is fabricated for it. The stop itself is reported by
   * resume() and by the persisted state; it is never cleared.
   */
  | "graph-stopped"
  /** The state says an attempt settled and the ledger holds no such event. */
  | "state-ledger-disagreement"
  /**
   * The persisted record is bound to the outcome protocol but carries no
   * compiled plan (or no plan binding), so the run had nothing to resume FROM.
   * Recovery never guesses a plan: an absent one is reported, not recompiled.
   */
  | "missing-persisted-plan"
  /** A dispatch seam threw while launching an unsettled effect (C3c resume). */
  | "dispatch-failed"
  /**
   * No dispatch adapter is installed, so a node cannot be started at all
   * (D8). Production entry points refuse with this BEFORE opening a ledger
   * rather than running the graph against a no-op that would record an
   * execution nobody started. The runtime itself refuses with it too, for a
   * caller that bypasses the typed option.
   */
  | "dispatch-unavailable"
  /**
   * The creation of a dispatch effect could not be established from host facts
   * (D8). The effect stays unsettled and is reported for host/manual
   * reconciliation: a process may have started the execution and died inside
   * the window, and this runtime has no query capability (or its host answered
   * `unknown`) — so it neither re-issues the create (which could duplicate a
   * started execution) nor reports success.
   */
  | "dispatch-unreconciled"
  /**
   * The advance reached a loop group whose plan declares a progress policy, but
   * the projection bound to this submission was missing or belonged to another
   * proposal, attempt or plan revision. A declared comparison is never skipped,
   * so the acceptance is refused and nothing is written.
   */
  | "progress-unbound"
  /**
   * A declared progress policy governs this outcome and the submission did not
   * carry the declared comparison object. The field is REQUIRED, so the
   * submission is refused for repair (nothing is written) rather than measured
   * as "unknown": a missing field is the worker's to fix, while an incomparable
   * value is the data's own answer.
   */
  | "progress-subject-missing"
  /**
   * The plan declares a comparison semantics this build does not implement.
   * Refused by name instead of running the comparison under different semantics.
   */
  | "progress-evaluator-unavailable"
  /**
   * The plan pins at least one natural-completion authorization (D6), but this
   * runtime was given no completion-policy capability at all, so it cannot
   * corroborate an authorization the plan depends on. Nothing is started,
   * resumed or settled, and no state is written.
   */
  | "completion-policy-unavailable"
  /**
   * The policy id a plan's authorization pins is not installed in this
   * process. Reported by name instead of running under another policy: the
   * authorization the plan was compiled with is part of its semantics.
   */
  | "completion-policy-unknown"
  /** The pinned policy id is installed, but not at the pinned exact revision. */
  | "completion-policy-unknown-revision"
  /**
   * The pinned revision is installed with DIFFERENT content than the plan
   * authorized — a republished declaration, or a host that authorized
   * something else. The plan's pinned digest is the authority, so this is
   * refused rather than re-bound to the installed body.
   */
  | "completion-policy-digest-mismatch"
  /**
   * This process was given no readable HOST credential-isolation capability
   * (D7), so the credential itself has no store that can hold it and no
   * channel that can deliver it per attempt. The durable record now carries
   * only a digest, but a digest cannot be handed to a recovered worker, so the
   * outcome run path REFUSES to start, resume or settle anything without the
   * capability; nothing is written and no fallback is taken.
   */
  | "credential-isolation-unavailable"
  /**
   * The host identity capability this process holds is unreadable (D9): a value
   * was injected that is not a version-1 `{ version, id, current }` capability.
   * A declared identity constraint is never downgraded to an unconstrained run,
   * so the operation is refused rather than performed without the check.
   */
  | "host-identity-unavailable"
  /**
   * The host reports an invocation identity for this submission that differs
   * from the identity recorded when the attempt was dispatched (D9). The
   * attempt's own record is the reference, so nothing is written and no
   * rebinding to the current invocation is attempted.
   */
  | "host-identity-mismatch"
  /**
   * The attempt recorded a dispatch identity and the host reports NO identity
   * for this submission (D9), so the binding cannot be checked. Distinct from a
   * mismatch: there is nothing to compare, and settling anyway would drop the
   * constraint the host declared at dispatch.
   */
  | "host-identity-absent"
  /**
   * A natural-completion delivery is not the closed record this protocol
   * defines: it is missing `nodeId` or `attemptId`, names a credential that is
   * not a non-empty string, or carries a field the envelope does not define.
   * The last case is the NO-DATA-CHANNEL rule: an `outcomeId`, a payload or an
   * evidence list offered alongside a completion fact is refused by name, never
   * dropped, because a completion fact that could carry a result would be a
   * second submission channel.
   */
  | "malformed-natural-delivery"
  /**
   * The plan pins NO natural-completion authorization for the delivered node
   * (D6): either the node is not in the plan, or it is not declared with a
   * `natural` completion policy, or the mapping the plan pinned does not agree
   * with the node's own declared mapping. The delivery is refused — a completion
   * is NEVER re-interpreted as an explicit submission and the policy is never
   * ignored, because the outcome a natural completion settles is exactly the
   * mapping the plan was authorized for.
   */
  | "natural-completion-unauthorized"
  /**
   * A HOST-COMPLETION delivery is not the closed record this protocol defines:
   * it is missing `nodeId`, `attemptId` or `executionId`, one of them is not a
   * non-empty string, or it carries a key the envelope does not define. The
   * last case is the same no-data-channel rule the bearer envelope enforces: a
   * completion fact that could carry an outcome or a payload would be a second
   * submission channel.
   */
  | "malformed-host-completion"
  /**
   * A HOST-DERIVED delivery is not the closed record this protocol defines: it
   * is missing `nodeId`, `attemptId`, `executionId` or `outcomeId`, one of them
   * is not a non-empty string, `evidenceRefs` is not an array of non-empty
   * strings, `derivation` is not two non-negative safe integers, or it carries
   * a key the envelope does not define. The last case is the NO-CREDENTIAL rule
   * (and the no-second-channel rule with it): a `credential` — or any future
   * field offering a bearer, an approval or a second outcome — is refused BY
   * NAME rather than dropped, because this channel is authenticated by the
   * host's durable execution record alone.
   */
  | "malformed-host-derived-completion"
  /**
   * A completion fact arrived through the HOST-COMPLETION channel
   * ({@link OutcomeGraphRuntime.settleHostCompletion}) but this runtime holds
   * no HOST COMPLETION AUTHORITY, so it cannot check the fact against the
   * host's own durable execution record. The channel is refused by name rather
   * than settled on the caller's word: "the host says so" is exactly the claim
   * that has to be substantiated (plan §3.3).
   */
  | "host-completion-unavailable"
  /**
   * The host completion authority does not corroborate the delivery: it holds
   * no confirmed execution for the attempt, or it names a DIFFERENT execution
   * than the one the delivery reports. Nothing was written, and the completion
   * is never re-bound to whichever execution happens to exist.
   */
  | "host-completion-unauthenticated"
  /**
   * A HOST-DERIVED delivery
   * ({@link OutcomeGraphRuntime.settleHostDerivedCompletion}) names a node whose
   * compiled plan PINNED a natural completion (`completion.mode === "natural"`
   * with exactly one authorized outcome). The plan already decided which outcome
   * that node completes into, so this channel — which carries the outcome the
   * worker's own last turn declared — must not choose another one, and it is
   * refused BY NAME rather than settled under whichever of the two it carried.
   *
   * The channel is otherwise legal for a node whose completion policy is absent
   * or `explicit`: there the plan left the outcome to the attempt, and the
   * declaration is judged by the node's declared outcomes and gates.
   *
   * (a) It is reachable ONLY from the host: no tool binds it, so a worker cannot
   * reach it at all. (b) The outcome it settles comes from the WORKER'S OWN last
   * turn — never from the host's invention, which is why the outcome id has no
   * default and an undeclared one is refused by the acceptance core. (c) A
   * natural-completion node is never settled through it.
   */
  | "derived-completion-natural-node"
  /**
   * A recovered attempt's credential is gone and the runtime refuses to
   * re-issue one, because the restart-authorization conditions of plan §3.3 are
   * not met: the effect is not an UNSTARTED one, or the host did not answer
   * `absent` for it (the answer was `unknown` or `created`). Re-issuing and
   * re-delivering under an unknown create outcome is forbidden — a blind retry
   * could run the attempt twice — so the effect stays unsettled and is reported.
   */
  | "credential-reissue-forbidden"
  /**
   * A TRUSTED RUN-WIDE CONTROL COMMAND stopped this run (P3 item 1): a
   * `cancel` or a `budget-stop` claims the run's control fact, so the run takes
   * no further step — it dispatches nothing, arms nothing and settles nothing.
   * The command, its reason and the principal that decided it are the durable
   * record this refusal reports; the attempt entries the stop left in flight
   * are reported, never settled and never dropped. It is deliberately NOT a
   * successful outcome: a stopped run can never be advanced by a submission,
   * and the same code is what a late worker submission and a late completion
   * fact both meet. A NODE-SCOPED `failure`/`timeout` is not this case: it
   * claims no run fact and is answered `attempt-stopped`.
   */
  | "control-stopped"
  /**
   * The ATTEMPT carries a STOPPING trusted control decision — a `failure`, a
   * `timeout`, a `cancel` or a `budget-stop` (P3 item 1) — so it accepts and
   * dispatches nothing more.
   *
   * THE RUN ITSELF CONTINUES. A node-scoped stop names one attempt: its
   * siblings stay in flight, their submissions still settle and the successors
   * they arm are still dispatched, so this is deliberately NOT `control-stopped`
   * — the run holds no control fact and can still make progress. The attempt is
   * resolved only by a node-scoped `retry` of its node, which mints a SUCCESSOR
   * attempt (with a new credential), or is closed for good by a run-wide
   * `cancel`/`budget-stop`, which then answers `control-stopped`.
   *
   * THE CODE IS CLASSIFIED, NOT ASSUMED. The run's control fact and the
   * attempt's stopping decision are two reads, and a run-wide command commits
   * both in one transaction: whichever fact is read LAST decides, so a
   * `cancel`/`budget-stop` that claimed the run after the run fact was read is
   * still answered `control-stopped`, never with this attempt-level code and a
   * claim about a live run.
   */
  | "attempt-stopped"
  /**
   * The attempt was SUPERSEDED by a trusted `retry` (P3 item 2). The retry is a
   * successor command, not a stopping one: the run continues, but the attempt it
   * replaced accepts nothing — its result would belong to an execution the node
   * no longer holds. The successor attempt named in the refusal carries the node
   * forward, and the superseded attempt's own receipts, accepted event and
   * decisions (if it ever had any) stay exactly as they were.
   */
  | "attempt-superseded"
  /**
   * The attempt belongs to a run the graph has SUPERSEDED (P3 item 2). A
   * run-scoped `retry` closed that run and minted a successor, so the closed
   * run's attempts can never settle afterwards: their results would be new
   * terminal facts about a run whose receipts are already the record of what it
   * accepted. Nothing was accepted, and the successor run carries the graph
   * forward — the closed run's own receipts, accepted events, decisions, state
   * and effects stay exactly as they were.
   */
  | "run-superseded"
  /**
   * No trusted order to re-execute this run is recorded, so the runtime refuses
   * to mint a successor run on its own. A new run is a trusted decision (§3.2:
   * "终态图重新运行创建新 Run"), and the order is what makes it durable before
   * anything is minted; a caller that wants one applies the run-scoped `retry`
   * command through the control entry.
   */
  | "reexecution-not-authorized"
  /**
   * The run the order names is not TERMINAL: its state still records work in
   * flight, so re-executing the graph would run nodes the current run has not
   * finished. A node-scoped `retry` is the command for a live run.
   */
  | "reexecution-not-terminal"
  /**
   * The terminal run still owes external work whose fate is UNKNOWN — at least
   * one unsettled dispatch effect whose attempt the run never superseded and
   * which no platform-confirmed cancellation covers. Re-executing the graph
   * could run a side effect that is still live, which is exactly what §4's
   * "不能把已完成外部副作用自动重跑" forbids; the effects stay visible and the
   * caller resolves them (or waits) before re-executing.
   */
  | "reexecution-unsettled-effects"
  /**
   * Another process minted the successor run, or consumed the order, between
   * this call's read and its write. Nothing was written: the caller re-reads the
   * graph and sees the successor that stands.
   */
  | "reexecution-raced"
  /**
   * The attempt is PAUSED on a trusted approval request that is still `pending`
   * (P3 item 3). Approval is CONTROL, not an outcome (§3.4): the worker's
   * submission — including any `approved` field, any claim inside `data`, and
   * every other byte of it — is not read as an approval, and nothing was
   * accepted. The refusal names the request, the session that must decide it and
   * the deadline it expires at; the repair is that session's decision through
   * the trusted control entry.
   */
  | "approval-pending"
  /**
   * The attempt's approval request was REJECTED (P3 item 3): the pause was
   * answered with a no, so the attempt can never settle and nothing was accepted.
   * A rejection is terminal — no later approval rewrites it.
   */
  | "approval-rejected"
  /**
   * The attempt's approval request EXPIRED (P3 item 3): the deadline passed
   * before a decision was recorded, and the expiry is itself the durable
   * outcome. An expired request is never approved afterwards, so this attempt
   * cannot settle; the trusted repair is a retry or a cancellation of the run.
   */
  | "approval-expired"
  /**
   * This runtime was handed no BUDGET surface, and the plan declares at least
   * one per-node ceiling (P3 item 3). A ceiling a substrate cannot record a
   * claim against is a ceiling NOTHING enforces, so the operation is refused by
   * name rather than dispatched ungated. A plan that declares no ceiling needs
   * no claim and is not refused by this code.
   */
  | "budget-unavailable"
  /**
   * The node's declared ceiling leaves no headroom for the dispatch this call
   * would arm (P3 item 3, "超限停止新派发"). The claim is refused by the STORE's
   * conditional write — the refusal names the dimension, the committed amount
   * and the declared ceiling — so the attempt is NOT recorded and no external
   * execution is created for it. An attempt already in flight is not killed by
   * this: its own claim stands and it runs to its settlement.
   */
  | "budget-exhausted"
  /**
   * A node's declared per-node budget carries a key the v3 grammar never
   * authorizes (or a value that is not a finite non-negative number). This build
   * neither enforces the unknown limit nor defaults it away, so the operation is
   * refused before anything is read or written: a run must not execute with a
   * subset of the ceilings its declaration claims.
   */
  | "budget-limit-unauthorized"
  /**
   * A usage report is not the closed record this protocol defines: an attempt
   * reference is missing or empty, or an amount is not a finite non-negative
   * number. Nothing was recorded — a report that cannot be read exactly must not
   * move a recorded usage fact, because the number it would move is the one an
   * overrun is reported from.
   */
  | "budget-usage-malformed";


/** One structured reason the runtime refused. */
export interface OutcomeRuntimeRefusal {
  readonly code: OutcomeRuntimeRefusalCode;
  readonly message: string;
  readonly path?: string;
}
