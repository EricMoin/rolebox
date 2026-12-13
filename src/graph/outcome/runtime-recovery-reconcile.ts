/**
 * RESTART RECONCILIATION STRATEGIES for unsettled dispatch effects.
 *
 * One effect is decided by asking the host whether its execution exists and
 * acting on that answer as a named strategy:
 *
 * - a locally `started` row is never re-created (a contradicting `absent` host
 *   answer is reported as a divergence);
 * - `host reported created` marks the row started and reports the local lag;
 * - `host unknown` reports unreconciled work after credential redaction;
 * - a stopped attempt is refused before any credential is resolved or
 *   re-issued;
 * - `host proved absent` is the only path that may resolve or conditionally
 *   re-issue a credential and create the execution once.
 *
 * The orchestrator keeps the original per-effect ordering: payload decoding,
 * state arm agreement, compiled-node checks, credential-free dispositions, the
 * stopped-attempt gate, credential resolution/re-issue, then the one create.
 */
import type { CompiledNode } from "../compiler/plan.ts";
import type { AcceptanceLedger, PendingEffectRecord } from "../ledger/types.ts";
import {
  dispatchEffectKeyOf,
  type NormalizedOutcomeDispatch,
  type OutcomeDispatchEffectKey,
  type OutcomeDispatchRequest,
  type OutcomeDispatchTarget,
  type OutcomeExecutionLookup,
} from "./dispatch-effects.ts";
import type { OutcomeGraphState } from "./graph-state.ts";
import {
  dispatchedNodeOf,
  readDispatchRequest,
  stateNodeOf,
} from "./runtime-readings.ts";
import type { ResolvedInput } from "./inputs.ts";
import type {
  OutcomeEffectDivergence,
  OutcomeReconciledEffect,
  OutcomeReconciledReason,
  OutcomeRuntimeRefusal,
} from "./runtime-contract.ts";
import {
  ledgerReadRefusal,
  refusalForStoppingDecision,
  runControl,
  stoppingDecisionOf,
} from "./runtime-refusals.ts";
import { errorText } from "../../utils/error-text.ts";

export interface ReconcileReport {
  readonly launched: readonly OutcomeDispatchRequest[];
  readonly reconciled: readonly OutcomeReconciledEffect[];
  readonly divergences: readonly OutcomeEffectDivergence[];
  readonly refusals: readonly OutcomeRuntimeRefusal[];
  /**
   * Whether this pass REWROTE the persisted state by re-issuing a lost attempt
   * credential. The caller re-reads the state it reports when it did, so the
   * reported state is the one that is stored.
   */
  readonly reissued: boolean;
}

export type ReconcileResult =
  | ReconcileReport
  | { readonly refusal: OutcomeRuntimeRefusal };

export type StoredCredentialReading =
  | { readonly kind: "resolved"; readonly credential: string }
  | { readonly kind: "unavailable"; readonly reason: string };

/** Input for the conditional credential re-issue strategy. */
export interface ReconcileReissueInput {
  readonly effect: PendingEffectRecord;
  readonly target: OutcomeDispatchTarget;
  readonly lookup: OutcomeExecutionLookup;
  readonly at: number;
  readonly reason: string;
  /**
   * The verifier recovery observed for this attempt. The replacement is
   * conditional on the recorded one still being this value.
   */
  readonly observedDigest: string;
}

/**
 * The operations the reconciliation strategies delegate to the recovery
 * collaborator. Passed as closures so the strategies never depend on the
 * collaborator's method visibility.
 */
export interface ReconcileCollaborators {
  dispatchUnavailableRefusal(): OutcomeRuntimeRefusal;
  createExecution(request: OutcomeDispatchRequest): void;
  markDispatchStarted(attemptId: string): OutcomeRuntimeRefusal | undefined;
  withoutCredentials(text: string, credentials: readonly string[]): string;
  lookupExecution(effect: OutcomeDispatchEffectKey): OutcomeExecutionLookup;
  resolveStoredCredential(nodeId: string, attemptId: string): StoredCredentialReading;
  reissueLostCredential(
    input: ReconcileReissueInput,
  ): { readonly credential: string } | { readonly refusal: OutcomeRuntimeRefusal };
  reconciledEffectOf(
    effectId: string,
    attemptId: string,
    reason: OutcomeReconciledReason,
  ): OutcomeReconciledEffect;
  divergenceOf(
    effectId: string,
    attemptId: string,
    local: "pending" | "started",
    host: "created" | "absent",
  ): OutcomeEffectDivergence;
  compiledNodeOf(nodeId: string): CompiledNode | undefined;
  dispatchRequestOf(
    nodeId: string,
    attemptId: string,
    agent: string,
    prompt: string,
    inputs: readonly ResolvedInput[],
    credential: string,
  ): OutcomeDispatchRequest;
}

export interface ReconcileEnvironment {
  readonly graphId: string;
  readonly planRevision: string;
  readonly ledger: AcceptanceLedger;
  readonly dispatch: NormalizedOutcomeDispatch | undefined;
  readonly collaborators: ReconcileCollaborators;
}

interface ReconcileAccumulator {
  readonly launched: OutcomeDispatchRequest[];
  readonly reconciled: OutcomeReconciledEffect[];
  readonly divergences: OutcomeEffectDivergence[];
  readonly refusals: OutcomeRuntimeRefusal[];
  reissued: boolean;
}

interface EffectContext {
  readonly graphId: string;
  readonly planRevision: string;
  readonly ledger: AcceptanceLedger;
  readonly at: number;
  readonly collaborators: ReconcileCollaborators;
  readonly accumulator: ReconcileAccumulator;
}

/**
 * Resolve the unsettled dispatch effects the STATE corroborates (resume).
 *
 * EVERY EFFECT GOES THROUGH THE SAME DECISION — ask the host, then act on its
 * answer — so a restart cannot resolve one crash window two different ways:
 *
 * - the host answers `created` → the execution exists. The row is marked
 *   `started` and reported as RECONCILED; the create is NEVER re-issued (a
 *   second create is exactly what could run one attempt twice);
 * - the host answers `absent` → the execution definitively does not exist
 *   (the crash-after-commit-before-launch window). It is created once, and the
 *   row is marked `started` only AFTER the create returns — the status
 *   records what happened, it is not a substitute for finding out;
 * - the host answers `unknown`, or there is no query capability at all →
 *   the runtime does not know whether the execution exists. NOTHING is
 *   launched and the effect is reported with `dispatch-unreconciled` as work
 *   for the host (or a human) to reconcile: re-issuing the create could
 *   execute an attempt twice, and reporting success would hide an attempt
 *   that never started.
 *
 * A row already `started` is NEVER re-created: a previous process recorded a
 * create that returned, and the report says so. If the host contradicts that
 * record with `absent`, the disagreement is REPORTED rather than acted on —
 * the stored fact and the host fact must be reconciled before either is
 * trusted with a second create.
 *
 * The STATE is the authority on the arm set — an effect the state does not
 * corroborate (wrong node, wrong attempt, node not dispatched) is never
 * launched and is reported as a refusal; it stays unsettled.
 */
export function reconcileDispatchEffects(
  environment: ReconcileEnvironment,
  state: OutcomeGraphState,
  at: number,
): ReconcileResult {
  let effects: readonly PendingEffectRecord[];
  try {
    effects = environment.ledger.pendingEffects(environment.graphId);
  } catch (error) {
    return { refusal: ledgerReadRefusal(environment.graphId, error) };
  }
  if (environment.dispatch === undefined) {
    // Unreachable behind dispatchCapabilityRefusal; kept total so an untyped
    // caller gets the refusal rather than a crash.
    return { refusal: environment.collaborators.dispatchUnavailableRefusal() };
  }
  const accumulator: ReconcileAccumulator = {
    launched: [],
    reconciled: [],
    divergences: [],
    refusals: [],
    reissued: false,
  };
  const context: EffectContext = {
    graphId: environment.graphId,
    planRevision: environment.planRevision,
    ledger: environment.ledger,
    at,
    collaborators: environment.collaborators,
    accumulator,
  };
  for (const effect of effects) {
    if (effect.kind !== "dispatch") continue;
    reconcileOneEffect(context, effect, state);
  }
  return {
    launched: Object.freeze(accumulator.launched),
    reconciled: Object.freeze(accumulator.reconciled),
    divergences: Object.freeze(accumulator.divergences),
    refusals: Object.freeze(accumulator.refusals),
    reissued: accumulator.reissued,
  };
}

function reconcileOneEffect(
  context: EffectContext,
  effect: PendingEffectRecord,
  state: OutcomeGraphState,
): void {
  const reading = readDispatchRequest(effect.payload, {
    graphId: context.graphId,
    planRevision: context.planRevision,
  });
  if (reading.kind === "malformed") {
    context.accumulator.refusals.push({
      code: "malformed-effect",
      path: "$.payload",
      message: reading.message,
    });
    return;
  }
  const target = reading.target;
  const armed = dispatchedNodeOf(state, target.nodeId);
  if (armed === undefined || armed.attemptId !== target.attemptId) {
    reconcileUnarmedDispatchedEffect(context, effect, target, state);
    return;
  }
  const node = context.collaborators.compiledNodeOf(target.nodeId);
  if (target.agent !== node?.agent) {
    context.accumulator.refusals.push({
      code: "malformed-effect",
      path: "$.payload.agent",
      message: "The dispatch effect's worker role does not match the compiled node.",
    });
    return;
  }
  // THE INPUT VIEW IS DELIVERED FROM THE PERSISTED STATE, NEVER RE-DERIVED.
  // The binding was decided in the transaction that armed this attempt
  // and the state carries it verbatim, so a restarted process hands the
  // worker exactly what the arming process resolved — a loop round, a retry
  // or a re-execution that moved a producing node to a newer attempt cannot
  // rebind a consumer that is already in flight.
  //
  // AN ATTEMPT WITH NO BOUND VIEW FOR A NODE THAT DECLARES INPUTS IS NEVER
  // LAUNCHED: it was armed by a body version that did not bind one, and
  // starting it would give the worker a hole where its input should be. The
  // refusal is reported here, before the credential is re-issued, so nothing
  // is prepared for an execution that must not exist.
  const declaredInputs = node.inputs ?? [];
  if (armed.inputs === undefined && declaredInputs.length > 0) {
    context.accumulator.refusals.push({
      code: "dispatch-input-unbound",
      path: "$.attemptId",
      message:
        "outcome-runtime: dispatch effect " +
        JSON.stringify(effect.effectId) +
        " targets node " +
        JSON.stringify(target.nodeId) +
        " on attempt " +
        JSON.stringify(target.attemptId) +
        ", which DECLARES " +
        String(declaredInputs.length) +
        " input(s), but the persisted state entry for that attempt records no bound " +
        "input view — it was armed before this build bound inputs to the attempt, so " +
        "it is NOT launched with a hole where its input should be: the effect stays " +
        "unsettled and this node must be armed again under this build (a trusted " +
        "retry or a re-execution mints an attempt that carries the binding)",
    });
    return;
  }
  // THE STATE ENTRY IS THE AUTHORITY for the delivered view: it is the record
  // the reader verifies and the one this decision has just been made
  // against. An entry armed by this build always carries a list — empty when
  // the node declares none.
  const boundInputs: readonly ResolvedInput[] = armed.inputs ?? Object.freeze([]);
  // AN ATTEMPT WHOSE STATE ENTRY CARRIES NO DIGEST (a body version that
  // persisted the credential itself, or none at all) is refused BEFORE the
  // host is asked anything: no launch can be settled with it and no fresh
  // credential is minted for an execution from a layout this build cannot
  // verify. (A lost credential for a current-layout attempt is handled on
  // the launch-only path below, after every no-credential disposition.)
  if (armed.attemptCredentialDigest === undefined) {
    context.accumulator.refusals.push({
      code: "credential-missing",
      path: "$.attemptCredentialDigest",
      message:
        "outcome-runtime: dispatch effect " +
        JSON.stringify(effect.effectId) +
        " targets node " +
        JSON.stringify(target.nodeId) +
        " on attempt " +
        JSON.stringify(target.attemptId) +
        ", but the persisted state entry for that attempt carries no attempt-credential " +
        "digest — a body version before this one persisted the credential itself and is " +
        "never re-delivered by this build, so the effect stays unsettled",
    });
    return;
  }
  const observedDigest = armed.attemptCredentialDigest;
  const key = dispatchEffectKeyOf(context.graphId, target.attemptId);
  // DISPOSITIONS THAT NEED NO CREDENTIAL VALUE ARE DECIDED FIRST.
  // The host's answer and the ledger's own started status do not depend on
  // producing the bearer, so a lost credential must not block recording a
  // host-reported execution or reporting an unreconciled one.
  if (effect.status === "started") {
    reconcileRecordedStartedEffect(context, effect, target, key);
    return;
  }

  // THE HOST'S OWN ANSWER IS READ BEFORE ANY CREDENTIAL IS TOUCHED, and
  // both non-launch answers are handled before credential resolution or a
  // re-issue could block them.
  const lookup = context.collaborators.lookupExecution(key);
  if (lookup.kind === "unknown") {
    reconcileUnknownHostAnswer(context, effect, target, lookup);
    return;
  }
  if (lookup.kind === "created") {
    reconcileHostCreated(context, effect, target);
    return;
  }
  reconcileHostProvedAbsent(
    context,
    effect,
    target,
    lookup,
    boundInputs,
    observedDigest,
  );
}

/**
 * An effect the persisted state does not corroborate as an in-flight attempt.
 *
 * A SETTLED ATTEMPT IS A COMPLETE DISPATCH. The state records the node settled
 * on exactly this attempt, so its execution demonstrably ran (a settlement is
 * only possible with the credential the create handed out) and the row is
 * closed instead of reported as a disagreement.
 */
function reconcileUnarmedDispatchedEffect(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
  state: OutcomeGraphState,
): void {
  const recorded = stateNodeOf(state, target.nodeId);
  if (
    recorded !== undefined &&
    recorded.status === "settled" &&
    recorded.attemptId === target.attemptId
  ) {
    context.ledger.markEffectDone(context.graphId, effect.effectId);
    context.accumulator.reconciled.push(
      context.collaborators.reconciledEffectOf(
        effect.effectId,
        target.attemptId,
        "attempt-settled",
      ),
    );
    return;
  }
  context.accumulator.refusals.push({
    code: "state-ledger-disagreement",
    path: "$.attemptId",
    message:
      "outcome-runtime: dispatch effect " +
      JSON.stringify(effect.effectId) +
      " names node " +
      JSON.stringify(target.nodeId) +
      " on attempt " +
      JSON.stringify(target.attemptId) +
      ", but the persisted state does not record that attempt as in flight — " +
      "the effect was not launched and stays unsettled",
  });
}

/**
 * A locally `started` row: the create already returned, so nothing is
 * re-created either way; a host that contradicts the record turns into a
 * report, not a launch.
 */
function reconcileRecordedStartedEffect(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
  key: OutcomeDispatchEffectKey,
): void {
  const lookup = context.collaborators.lookupExecution(key);
  if (lookup.kind === "absent") {
    context.accumulator.refusals.push({
      code: "dispatch-unreconciled",
      path: "$.effectId",
      message:
        "outcome-runtime: dispatch effect " +
        JSON.stringify(effect.effectId) +
        " is recorded as started, but the host reports no execution for it — the " +
        "stored fact and the host fact disagree, so the effect is left exactly as it " +
        "is and reported for reconciliation rather than started a second time",
    });
    // THE DIVERGENCE IS ITS OWN REPORT. The refusal above says what was
    // NOT done; this record names the disagreement itself (local record
    // ahead of the host), so a caller reading only divergences still sees
    // the contradiction instead of inferring it from a refusal code.
    context.accumulator.divergences.push(
      context.collaborators.divergenceOf(
        effect.effectId,
        target.attemptId,
        "started",
        "absent",
      ),
    );
    return;
  }
  context.accumulator.reconciled.push(
    context.collaborators.reconciledEffectOf(
      effect.effectId,
      target.attemptId,
      "recorded-started",
    ),
  );
}

/**
 * The host could not decide whether the execution exists: report it as
 * unsettled work after redacting the host text with the stored credential when
 * one happens to be resolvable. The lookup read is only used to sanitize host
 * text when a credential is available; it never blocks this disposition.
 */
function reconcileUnknownHostAnswer(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
  lookup: Extract<OutcomeExecutionLookup, { kind: "unknown" }>,
): void {
  const available = context.collaborators.resolveStoredCredential(
    target.nodeId,
    target.attemptId,
  );
  const redact = available.kind === "resolved" ? [available.credential] : [];
  context.accumulator.refusals.push({
    code: "dispatch-unreconciled",
    path: "$.effectId",
    message:
      "outcome-runtime: dispatch effect " +
      JSON.stringify(effect.effectId) +
      " (attempt " +
      JSON.stringify(target.attemptId) +
      ") was committed but its execution cannot be established: " +
      // The reason is host text and this refusal is a REPORT, so it is
      // sanitized against the attempt's own credential when available.
      context.collaborators.withoutCredentials(lookup.reason, redact) +
      " — it was NOT launched and is reported as unsettled work for the host to " +
      "reconcile; a blind retry could run the attempt twice, and reporting success " +
      "would hide an attempt that never started",
  });
}

/**
 * The host already has the execution while the local row is still `pending`:
 * mark the row started without re-creating, and report the reconciled
 * disagreement.
 */
function reconcileHostCreated(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
): void {
  const marked = context.collaborators.markDispatchStarted(target.attemptId);
  if (marked !== undefined) {
    context.accumulator.refusals.push(marked);
    return;
  }
  context.accumulator.reconciled.push(
    context.collaborators.reconciledEffectOf(
      effect.effectId,
      target.attemptId,
      "host-reported-created",
    ),
  );
  // AND THE DISAGREEMENT THAT WAS RECONCILED IS REPORTED AS ONE: the
  // local row said `pending` while the host already had the execution, so
  // the row is marked and NEVER re-created. Reporting it here — rather than
  // only as a positive reconciliation — is what makes "the host was ahead"
  // observable instead of inferred.
  context.accumulator.divergences.push(
    context.collaborators.divergenceOf(
      effect.effectId,
      target.attemptId,
      "pending",
      "created",
    ),
  );
}

/**
 * THE STOPPED-ATTEMPT GATE for a pending effect the host proved absent.
 *
 * A STOPPED ATTEMPT IS NEVER (RE-)LAUNCHED AND ITS STATE IS NEVER REWRITTEN.
 * The decision is read BEFORE the credential is resolved or re-issued, so a
 * stopped attempt with a lost credential cannot rotate its verifier, claim the
 * create-right fence or write a new state snapshot for an execution that must
 * never exist. An attempt-scoped stop leaves the RUN executing on purpose, so
 * this recovery is reached for a stopped attempt's unsettled effect — and a
 * substrate whose query proves ABSENCE would otherwise CREATE the execution
 * again: an execution for an attempt every acceptance refuses, which no
 * decision could ever settle and which the platform would run for nothing. The
 * same classification that guards acceptance (`STOPPING_CONTROL_COMMANDS`)
 * guards the launch, the effect stays unsettled and VISIBLE, and the attempt
 * is carried forward only by a node-scoped `retry` (which mints a successor
 * attempt with its own effect). The refusal is classified against the run fact
 * as it stands NOW, exactly like the acceptance path
 * (`refusalForStoppingDecision`): the resume that reached this sweep read the
 * run fact earlier, so a run-wide command that claimed the run since then must
 * not be reported as an attempt-scoped stop of a live run.
 */
function stoppedAttemptRefusalOf(
  context: EffectContext,
  target: OutcomeDispatchTarget,
): OutcomeRuntimeRefusal | undefined {
  const stopping = stoppingDecisionOf(
    context.ledger,
    context.graphId,
    target.attemptId,
  );
  if (stopping === undefined) return undefined;
  return refusalForStoppingDecision(
    context.graphId,
    stopping,
    runControl(context.ledger, context.graphId),
  );
}

/**
 * THE CREDENTIAL-RESOLUTION / LOST-CREDENTIAL-REISSUE strategy for the one
 * path that may launch: the binding is read from the persisted state and the
 * credential from the host's store. An attempt whose credential the host store
 * can no longer produce is refused unless a conditional re-issue is authorized;
 * the observed verifier is handed to the re-issue so it replaces exactly this
 * generation and can never overwrite a newer verifier.
 */
function resolveLaunchCredential(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
  lookup: Extract<OutcomeExecutionLookup, { kind: "absent" }>,
  observedDigest: string,
): { readonly credential: string; readonly reissued: boolean } | { readonly refusal: OutcomeRuntimeRefusal } {
  // THE BINDING IS READ FROM THE PERSISTED STATE, AND THE CREDENTIAL FROM
  // THE HOST'S STORE. The payload is credential-free on purpose and the
  // state records only the DIGEST, so the credential a recovered worker
  // receives is resolved from the capability that adopted it at mint time.
  // An attempt whose credential the host store can no longer produce is
  // refused rather than launched without a credential or granted a fresh one
  // for a new execution.
  const resolvedCredential = context.collaborators.resolveStoredCredential(
    target.nodeId,
    target.attemptId,
  );
  if (resolvedCredential.kind === "resolved") {
    return { credential: resolvedCredential.credential, reissued: false };
  }
  const reissuedCredential = context.collaborators.reissueLostCredential({
    effect,
    target,
    lookup,
    at: context.at,
    reason: resolvedCredential.reason,
    observedDigest,
  });
  if ("refusal" in reissuedCredential) return reissuedCredential;
  return { credential: reissuedCredential.credential, reissued: true };
}

/**
 * ABSENT: the host confirms no execution exists, so this is the
 * commit-then-crash window and the create is the FIRST attempt, not a
 * retry. The row is marked started only after the create returned.
 */
function launchAbsentExecution(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
  boundInputs: readonly ResolvedInput[],
  credential: string,
): void {
  try {
    context.collaborators.createExecution(
      context.collaborators.dispatchRequestOf(
        target.nodeId,
        target.attemptId,
        target.agent,
        target.prompt,
        boundInputs,
        credential,
      ),
    );
  } catch (error) {
    context.accumulator.refusals.push({
      code: "dispatch-failed",
      path: "$.effectId",
      message:
        "outcome-runtime: the host threw while creating effect " +
        JSON.stringify(effect.effectId) +
        " (" +
        context.collaborators.withoutCredentials(errorText(error), [credential]) +
        ") — the effect stays unsettled and is NOT reported as started; the next " +
        "recovery asks the host again before anything is created",
    });
    return;
  }
  const marked = context.collaborators.markDispatchStarted(target.attemptId);
  if (marked !== undefined) {
    context.accumulator.refusals.push(marked);
    return;
  }
  context.accumulator.launched.push(
    context.collaborators.dispatchRequestOf(
      target.nodeId,
      target.attemptId,
      target.agent,
      target.prompt,
      boundInputs,
      credential,
    ),
  );
}

/**
 * The host proved the execution does not exist. This is the only path that can
 * launch a create: first the stopped-attempt gate, then credential resolution
 * or conditional re-issue, then the one create and its started mark.
 */
function reconcileHostProvedAbsent(
  context: EffectContext,
  effect: PendingEffectRecord,
  target: OutcomeDispatchTarget,
  lookup: Extract<OutcomeExecutionLookup, { kind: "absent" }>,
  boundInputs: readonly ResolvedInput[],
  observedDigest: string,
): void {
  const stopped = stoppedAttemptRefusalOf(context, target);
  if (stopped !== undefined) {
    context.accumulator.refusals.push(stopped);
    return;
  }
  const credentialReading = resolveLaunchCredential(
    context,
    effect,
    target,
    lookup,
    observedDigest,
  );
  if ("refusal" in credentialReading) {
    context.accumulator.refusals.push(credentialReading.refusal);
    return;
  }
  if (credentialReading.reissued) context.accumulator.reissued = true;
  launchAbsentExecution(
    context,
    effect,
    target,
    boundInputs,
    credentialReading.credential,
  );
}
