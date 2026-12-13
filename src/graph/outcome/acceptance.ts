import { describeValue, isRecord } from "../domain/reading.ts";
import { isEpochMilliseconds } from "./epoch.ts";
import { errorText } from "../../utils/error-text.ts";
import { ACCEPTED_DATA_MAX_BYTES, acceptedDataBytes, type AcceptedData, type JsonValue } from "../domain/accepted.ts";
import type { GraphAcceptanceBatch } from "../ledger/types.ts";
import {
  readPlanExecutability,
  readValidatorVersion,
  type CompiledNode,
  type CompiledOutcome,
  type CompiledPlan,
  type CompiledUnauthorizedCompletion,
  type CompiledUnresolvedRequirement,
} from "../compiler/plan.ts";
import type {
  AcceptanceLedger,
  AcceptanceLedgerTx,
  CommitResult,
  PendingEffectRecord,
  ReceiptRecord
} from "../ledger/types.ts";
import {
  normalizeProposal,
  proposalDigest,
  readOutcomeProposal,
  type NormalizedOutcomeProposal,
  type OutcomeProposal,
} from "./proposal.ts";
import {
  validatorKeyText,
  type ExecutionIdentity,
  type ValidatorImplementation,
  type ValidatorKey,
  type ValidatorRegistry,
  type ValidationOutcome,
  type ArtifactEvidence,
} from "./validators.ts";

// ── Request ─────────────────────────────────────────────────────────────────

/**
 * One pending effect the acceptance produces, as the caller describes it.
 *
 * The caller owns `effectId` — it is the STABLE id a later process uses to
 * look the effect up and reconcile it — and may name the attempt the effect is
 * work for (see {@link PendingEffectInput.attemptId}); `graphId`, `createdAt`
 * and the initial `pending` status come from the trusted context and the clock,
 * never from the caller's payload.
 */
export interface PendingEffectInput {
  /** Stable effect id, unique within the batch. */
  readonly effectId: string;
  /**
   * The attempt this effect is work for. OMITTED means the submitting
   * execution's own attempt, which is what an effect the submitting attempt
   * itself produces always is.
   *
   * AN ARMED SUCCESSOR IS WHY THIS FIELD EXISTS. An acceptance that settles
   * `work#1` and arms `review#2` produces a dispatch effect for `review#2`,
   * and the row must carry THAT attempt — the same one its `effectId` names —
   * so an attempt-scoped reader (the run's unsettled-effect fence, a superseded
   * run's acceptance guard) joins the row to the execution it describes instead
   * of to the settled feeder that decided to arm it.
   *
   * The value is written verbatim; the store's own row gate refuses a malformed
   * identifier. Nothing here checks that the named attempt belongs to this
   * graph, so a producer that names one must name the attempt the effect really
   * belongs to.
   */
  readonly attemptId?: string;
  /** Effect kind, e.g. the dispatch or notification it performs. */
  readonly kind: string;
  /** Opaque payload, stored verbatim; `null` when the effect carries nothing. */
  readonly payload: unknown;
}

/**
 * Everything the acceptance core is given.
 *
 * The `plan` and its revision are TRUSTED: the plan is the committed compiled
 * plan of this graph, and `submittedPlanRevision` is the revision the attempt
 * is bound to — carrying it separately is what makes their disagreement a
 * refusal rather than an implicit assumption. The `identity` is authenticated
 * runtime provenance. The `proposal` is the one untrusted value: it is typed
 * `unknown` on purpose, because the shape gate exists precisely to refuse a
 * value the worker got wrong.
 */
export interface AcceptanceRequest {
  /** The committed compiled plan this submission is judged against. */
  readonly plan: CompiledPlan;
  /** The plan revision the attempt is bound to (the submitted binding). */
  readonly submittedPlanRevision: string;
  /** The trusted execution this submission belongs to. */
  readonly identity: ExecutionIdentity;
  /** The worker-supplied proposal, untrusted. */
  readonly proposal: unknown;
  /** The installed validator implementations the plan's gates resolve against. */
  readonly validators: ValidatorRegistry;
  /** The root every evidence reference must resolve inside. */
  readonly artifactRoot: string;
  /** The pending effects an ACCEPTED decision commits; ignored otherwise. */
  readonly effects?: readonly PendingEffectInput[];
  /** The clock, in epoch milliseconds. Time is an explicit input. */
  readonly now: number;
}

/** The request plus the ledger the decision is committed through. */
export interface SubmissionRequest extends AcceptanceRequest {
  readonly ledger: AcceptanceLedger;
}

// ── Refusals ────────────────────────────────────────────────────────────────

/**
 * The stable code of one refusal — the structured repair vocabulary a
 * submission boundary reports. Wording of a message is not part of the
 * contract; these codes are.
 */
export type SubmissionRefusalCode =
  | "invalid-timestamp"
  | "malformed-effect"
  | "malformed-plan"
  | "non-executable-plan"
  | "plan-revision-mismatch"
  | "graph-mismatch"
  | "malformed-proposal"
  | "unknown-node"
  | "undeclared-outcome"
  | "unrepresentable-proposal"
  | "validator-not-registered"
  /**
   * The data an ACCEPTED decision would retain is larger than the store's
   * accepted-data ceiling. Refused before anything is written — an accepted
   * value is never truncated into a smaller one.
   */
  | "oversized-accepted-data"
  /**
   * Two requirements' passes named the SAME artifact reference with DIFFERENT
   * content identities. The gates did not judge one revision, so there is no
   * single revision an acceptance could honestly retain — refused by name with
   * nothing written, never concatenated into a self-contradicting artifact list.
   */
  | "conflicting-artifact-evidence"
  | "stale-validation";

/**
 * One reason a submission was refused. A refusal is NOT a rejection: no
 * receipt, no event and no effect is written, and the attempt stays exactly as
 * it was, so the caller can repair the input and submit again.
 */
export interface SubmissionRefusal {
  /** Stable code naming the rule that refused. */
  readonly code: SubmissionRefusalCode;
  /** Human-readable explanation. Wording is not part of the contract. */
  readonly message: string;
  /** Location of the problem, e.g. `$.evidenceRefs[1]` or `$.plan.executability`. */
  readonly path?: string;
}

// ── Decision ────────────────────────────────────────────────────────────────

/** One acceptance requirement's outcome, for diagnostics. */
export interface RequirementEvaluation {
  /** The exact validator identity the plan pinned. */
  readonly requirement: ValidatorKey;
  /** What that implementation answered. */
  readonly outcome: ValidationOutcome;
}

/**
 * The fields every acceptance decision carries, whichever arm it is.
 *
 * The split exists so the ARM is the only difference between the two
 * decisions: each arm declares its own literal `kind`, which makes the pair a
 * discriminated union the compiler narrows — and makes an accepted decision a
 * type a contract can REQUIRE and a rejected one unable to satisfy.
 */
interface DecisionFields {
  /** The trusted execution the decision belongs to. */
  readonly identity: ExecutionIdentity;
  /** The plan revision the decision was taken under. */
  readonly planRevision: string;
  /** Digest of the canonical proposal the decision is about. */
  readonly proposalDigest: string;
  /** The node the proposal claimed. */
  readonly nodeId: string;
  /** The outcome the proposal claimed. */
  readonly outcomeId: string;
  /** Every required gate, in the plan's declared order. */
  readonly requirements: readonly RequirementEvaluation[];
}

/**
 * The decision EVERY required gate passed — the one decision a graph may
 * advance on. An outcome with no acceptance requirements is accepted: "every
 * required gate passed" is vacuously true when nothing is required.
 */
export interface AcceptedDecision extends DecisionFields {
  readonly kind: "accepted";
}

/**
 * The decision at least one required gate did not pass. It is a RECEIPT and
 * never a settlement: no accepted event, no accepted result, no state advance,
 * and no attempt it could settle.
 */
export interface RejectedDecision extends DecisionFields {
  readonly kind: "rejected";
}

/**
 * The decision taken over one proposal, bound to the exact execution and plan
 * revision it was taken for.
 *
 * `requirements` carries every gate's outcome, so a rejection explains itself
 * without re-running anything. The two arms are DISTINCT types: a caller that
 * needs an accepted decision (an advance, the acceptance join) declares
 * `AcceptedDecision` and the compiler refuses a rejected one, while a caller
 * that carries either narrows on `kind`.
 */
export type AcceptanceDecision = AcceptedDecision | RejectedDecision;

/**
 * The immutable binding a validation result carries: WHICH proposal content,
 * plan revision and execution it is evidence for. The commit rechecks it, and
 * a mismatch is a refusal — that is how "superseded validation cannot settle a
 * newer execution" is enforced rather than assumed.
 */
export interface ValidationBinding {
  readonly graphId: string;
  readonly attemptId: string;
  readonly submissionId: string;
  readonly planRevision: string;
  readonly proposalDigest: string;
}

/** Build the binding for one (identity, plan revision, proposal digest) triple. */
export function bindingOf(
  identity: ExecutionIdentity,
  planRevision: string,
  proposalDigest: string,
): ValidationBinding {
  return Object.freeze({
    graphId: identity.graphId,
    attemptId: identity.attemptId,
    submissionId: identity.submissionId,
    planRevision,
    proposalDigest,
  });
}

/**
 * The binding fields the staleness gate compares, in the order a difference is
 * reported — the ONE list both {@link bindingsEqual} and {@link staleRefusal}
 * read. `satisfies` rejects a name that is not a field, and the assertion below
 * rejects a field that is missing, so a new binding field cannot escape the
 * comparison by being forgotten at one of the two sites.
 */
const VALIDATION_BINDING_FIELDS = [
  "graphId",
  "attemptId",
  "submissionId",
  "planRevision",
  "proposalDigest",
] as const satisfies readonly (keyof ValidationBinding)[];

type AssertNever<T extends never> = T;
type _EveryValidationBindingFieldIsCompared = AssertNever<
  Exclude<keyof ValidationBinding, (typeof VALIDATION_BINDING_FIELDS)[number]>
>;

/** Whether two bindings describe the same proposal, plan revision and execution. */
export function bindingsEqual(a: ValidationBinding, b: ValidationBinding): boolean {
  return VALIDATION_BINDING_FIELDS.every((field) => a[field] === b[field]);
}

/**
 * What one acceptance must RETAIN if it commits: the normalized proposal's
 * payload and the artifact revisions the gates actually read.
 *
 * It is captured at VALIDATION time on purpose. Re-deriving it at commit time
 * would read the paths again, and a path is exactly what may have changed in
 * the window between the two — the "validated A, committed B" defect this record
 * exists to make impossible.
 */
export interface RetainedValidation {
  /**
   * The accepted data, with its PRESENCE made explicit ({@link AcceptedData}):
   * `absent` for a submission that carried no `data` at all, `value` for one
   * that carried `null`, `{}`, `""` or anything else. The store persists exactly
   * this envelope.
   */
  readonly payload: AcceptedData;
  readonly artifacts: readonly ArtifactEvidence[];
}

/**
 * What {@link validateSubmission} answered.
 *
 * THE DECISION AND THE RETAINED RECORD ARE ONE ARM. The accepted-arm producer
 * builds the record the moment every gate has passed, so an ACCEPTED validation
 * always carries it; a REJECTED one has nothing to retain, and its arm has no
 * such field at all. `kind` alone cannot tell the two validated arms apart, so
 * the arms are selected by `decision.kind` — and a reader that needs the record
 * states that correlation ONCE through {@link isAcceptedValidation} instead of
 * testing an optional field by hand.
 */
export type SubmissionValidation =
  | {
    readonly kind: "validated";
    readonly decision: AcceptedDecision;
    readonly binding: ValidationBinding;
    readonly retained: RetainedValidation;
  }
  | {
    readonly kind: "validated";
    readonly decision: RejectedDecision;
    readonly binding: ValidationBinding;
  }
  | { readonly kind: "refused"; readonly refusals: readonly SubmissionRefusal[] };

/** The validated arm whose decision was ACCEPTED — the one that retains. */
export type AcceptedValidation = Extract<
  SubmissionValidation,
  { readonly decision: AcceptedDecision }
>;

/**
 * Whether one validation carries an ACCEPTED decision.
 *
 * The union's discriminant is the DECISION's `kind`, nested inside the
 * `validated` arm, so `TypeScript` narrows the decision but not the validation
 * around it. This guard is the ONE place that correlation is read: the commit's
 * retained-record read and the run path's just-accepted input both narrow
 * through it, so neither can drift from the arms' own rule.
 */
export function isAcceptedValidation(
  validation: SubmissionValidation,
): validation is AcceptedValidation {
  return validation.kind === "validated" && validation.decision.kind === "accepted";
}

/** The request {@link commitSubmission} is given: the live inputs, the ledger, the validation. */
export interface CommitSubmissionRequest extends AcceptanceRequest {
  readonly ledger: AcceptanceLedger;
  readonly validation: SubmissionValidation;
}

/**
 * What a submission produced.
 *
 * `refused` wrote nothing at all. `submitted` carries the decision and the
 * ledger's verdict: only `verdict.kind === "committed"` means this decision is
 * the persisted one and its effects may run.
 */
export type SubmissionResult =
  | { readonly kind: "refused"; readonly refusals: readonly SubmissionRefusal[] }
  | {
    readonly kind: "submitted";
    readonly decision: AcceptanceDecision;
    readonly verdict: CommitResult;
  };

// ── Joining the acceptance transaction ──────────────────────────────────────

/**
 * What an accepted decision produces BESIDES the batch itself.
 *
 * Both halves are computed inside the caller's acceptance transaction, against
 * the state and ledger rows that transaction can see, so the graph state joins
 * the acceptance instead of landing in a second write a crash could separate.
 */
export interface AcceptanceJoinResult {
  /**
   * Extra pending effects this acceptance produces (a successor dispatch, for
   * example). They are stamped with the clock and the trusted graph exactly like
   * the request's own effects, and they are written in the SAME transaction as
   * the batch — but through the standalone intent write, NOT inside the batch:
   * the batch's effects must all name the receipt's attempt (one batch describes
   * one submission), while an armed successor's dispatch names the ARMED
   * attempt, which is the whole point of the row. Written only when the batch
   * actually committed, so a replay, conflict or settlement writes none.
   */
  readonly effects?: readonly PendingEffectInput[];
  /**
   * The extra write that commits with the batch — the graph state. It is
   * invoked ONLY when the batch actually committed: a `replayed`,
   * `conflict` or `settled` verdict writes no state, so a repeated submission
   * cannot advance the state twice. A throw here rolls the whole transaction
   * back, including the batch the commit just wrote.
   */
  readonly settle?: (tx: AcceptanceLedgerTx) => void;
}

/**
 * A caller's join into the acceptance transaction.
 *
 * Runs INSIDE the transaction, after the live-binding recheck and BEFORE the
 * batch is written, and ONLY for an ACCEPTED decision — a rejected decision
 * writes its receipt and changes no state. A throw (a rule violation, a state
 * that cannot be stored) propagates out of `runInTransaction` with the whole
 * transaction rolled back, so the caller's refusal and the acceptance can never
 * disagree about what was written.
 */
export type AcceptanceJoin = (
  tx: AcceptanceLedgerTx,
  decision: AcceptedDecision,
) => AcceptanceJoinResult;

// ── Step 1: the refusal gates ───────────────────────────────────────────────

/** What reading a request produced: an evaluable submission, or the refusals. */
type RequestReading =
  | {
    readonly kind: "ok";
    readonly proposal: OutcomeProposal;
    readonly node: CompiledNode;
    readonly outcome: CompiledOutcome;
  }
  | { readonly kind: "refused"; readonly refusals: readonly SubmissionRefusal[] };

/**
 * Apply every "cannot even be evaluated" rule to one request and collect ALL
 * violations, in a fixed order, so a caller repairs in one pass.
 */
function readRequest(request: AcceptanceRequest): RequestReading {
  const refusals: SubmissionRefusal[] = [];
  if (!isEpochMilliseconds(request.now)) {
    refusals.push({
      code: "invalid-timestamp",
      path: "$.now",
      message: `now is ${describeValue(request.now)}, not epoch milliseconds (a safe integer) — time is an explicit input and the receipt records exactly the value this call was given`,
    });
  }
  refusals.push(...effectRefusals(request.effects));
  refusals.push(...planRefusals(request));

  const reading = readOutcomeProposal(request.proposal);
  if (reading.kind === "malformed") {
    for (const issue of reading.issues) {
      refusals.push({
        code: "malformed-proposal",
        path: issue.path,
        message: issue.message,
      });
    }
    return { kind: "refused", refusals };
  }
  const proposal = reading.proposal;

  const node = nodeOf(request.plan, proposal.nodeId);
  if (node === undefined) {
    refusals.push({
      code: "unknown-node",
      path: "$.nodeId",
      message: `node ${JSON.stringify(proposal.nodeId)} is not declared by plan revision ${request.plan.planRevision} — an outcome can only be claimed on a node the compiled plan declares`,
    });
    return { kind: "refused", refusals };
  }
  const outcome = outcomeOf(node, proposal.outcomeId);
  if (outcome === undefined) {
    refusals.push({
      code: "undeclared-outcome",
      path: "$.outcomeId",
      message: `node ${JSON.stringify(node.id)} does not declare outcome ${JSON.stringify(proposal.outcomeId)}; it declares [${node.outcomes.map((entry) => JSON.stringify(entry.id)).join(", ")}]`,
    });
    return { kind: "refused", refusals };
  }

  // The compiled plan's own pinning rule, re-applied here: an executable plan
  // names an EXACT version for every requirement. A requirement without one has
  // no identity to look up, and "any version" is exactly the silent widening
  // the protocol forbids.
  outcome.acceptance.forEach((requirement, index) => {
    if (readValidatorVersion(requirement.version) === undefined) {
      refusals.push({
        code: "non-executable-plan",
        path: `$.outcome.acceptance[${index}]`,
        message: `acceptance requirement ${index} of outcome ${JSON.stringify(outcome.id)} on node ${JSON.stringify(node.id)} names validator ${JSON.stringify(requirement.validator)} without an exact version — an executable plan pins every requirement, and an unpinned gate is refused rather than widened to "any version"`,
      });
    }
  });

  if (refusals.length > 0) return { kind: "refused", refusals };
  return { kind: "ok", proposal, node, outcome };
}

/** The plan-level gates: executability, submitted revision, graph identity. */
function planRefusals(request: AcceptanceRequest): SubmissionRefusal[] {
  const refusals: SubmissionRefusal[] = [];
  const executability = readPlanExecutability(request.plan.executability);
  if (executability.kind === "draft") {
    // The reading classifies; the BODY carries what is unresolved, so the
    // refusal can name every reason the draft left open — acceptance gates
    // and unauthorized natural-completion mappings alike.
    const draft =
      request.plan.executability.kind === "draft"
        ? request.plan.executability
        : undefined;
    const unresolved = draft?.unresolved ?? [];
    const unauthorized = draft?.unauthorizedCompletions ?? [];
    refusals.push({
      code: "non-executable-plan",
      path: "$.plan.executability",
      message:
        `plan revision ${request.plan.planRevision} is a NON-EXECUTABLE DRAFT: ` +
        `${unresolved.length} acceptance requirement(s) did not resolve to an exact validator version (${describeUnresolved(unresolved)}), and ` +
        `${unauthorized.length} natural-completion mapping(s) are not authorized (${describeUnauthorizedCompletions(unauthorized)}) — a draft is refused outright and nothing was written`,
    });
  } else if (executability.kind === "malformed") {
    refusals.push({
      code: "malformed-plan",
      path: "$.plan.executability",
      message:
        `plan revision ${request.plan.planRevision} does not carry a readable executability marker ` +
        `(neither { kind: "executable" } nor { kind: "draft", unresolved: [...] }) — the plan cannot be shown to be executable, so nothing was written`,
    });
  }
  if (request.submittedPlanRevision !== request.plan.planRevision) {
    refusals.push({
      code: "plan-revision-mismatch",
      path: "$.submittedPlanRevision",
      message:
        `the submitted binding names plan revision ${JSON.stringify(request.submittedPlanRevision)}, but the plan supplied is ${JSON.stringify(request.plan.planRevision)} — ` +
        "a submission is judged against the revision its attempt is bound to, and nothing was written",
    });
  }
  if (request.identity.graphId !== request.plan.graphId) {
    refusals.push({
      code: "graph-mismatch",
      path: "$.identity.graphId",
      message:
        `the trusted execution names graph ${JSON.stringify(request.identity.graphId)}, but the plan supplied is the compiled plan of ${JSON.stringify(request.plan.graphId)} — ` +
        "provenance and plan must name one graph, and nothing was written",
    });
  }
  return refusals;
}

/**
 * The effect-batch gates: each element is a well-formed record, ids and kinds
 * are non-empty, ids are unique and an explicit attemptId is a non-empty id.
 *
 * Payload representability is deliberately NOT judged here: the payload is
 * opaque to the acceptance core, and the store's encoder is the boundary that
 * refuses a value JSON cannot carry (`unrepresentable-payload`) inside the
 * same transaction, rolling every write back. This gate only makes sure an
 * untrusted batch can be read without throwing a TypeError.
 */
function effectRefusals(effects: unknown): SubmissionRefusal[] {
  if (effects === undefined) return [];
  const refusals: SubmissionRefusal[] = [];
  if (!Array.isArray(effects)) {
    return [
      {
        code: "malformed-effect",
        path: "$.effects",
        message: `effects is ${describeValue(effects)}, not an array of pending effects`,
      },
    ];
  }
  const seen = new Set<string>();
  effects.forEach((effect: unknown, index) => {
    if (!isRecord(effect)) {
      refusals.push({
        code: "malformed-effect",
        path: `$.effects[${index}]`,
        message: `an effect is ${describeValue(effect)}, not the { effectId, kind, payload, attemptId? } record a pending effect is`,
      });
      return;
    }
    const effectId = effect["effectId"];
    if (typeof effectId !== "string" || effectId.length === 0) {
      refusals.push({
        code: "malformed-effect",
        path: `$.effects[${index}].effectId`,
        message: `effect id is ${describeValue(effectId)}, not a non-empty stable id`,
      });
    } else if (seen.has(effectId)) {
      refusals.push({
        code: "malformed-effect",
        path: `$.effects[${index}].effectId`,
        message: `effect id ${JSON.stringify(effectId)} appears twice in one batch — one stable id names one effect, and a duplicate would be refused by the store's own key anyway`,
      });
    } else {
      seen.add(effectId);
    }
    const kind = effect["kind"];
    if (typeof kind !== "string" || kind.length === 0) {
      refusals.push({
        code: "malformed-effect",
        path: `$.effects[${index}].kind`,
        message: `effect kind is ${describeValue(kind)}, not a non-empty kind`,
      });
    }
    const attemptId = effect["attemptId"];
    if (
      attemptId !== undefined &&
      (typeof attemptId !== "string" || attemptId.length === 0)
    ) {
      refusals.push({
        code: "malformed-effect",
        path: `$.effects[${index}].attemptId`,
        message: `effect attemptId is ${describeValue(attemptId)}, not a non-empty attempt id — omit the field to bind the submitting attempt, or name the attempt this effect is work for`,
      });
    }
  });
  return refusals;
}

// ── Steps 2-4: validate and decide (no ledger) ──────────────────────────────

/**
 * Normalize and digest the proposal, run every pinned acceptance requirement
 * outside any transaction, and decide.
 *
 * Writes nothing: a refusal is returned as structured diagnostics, and a
 * decision is returned as a value bound to the digest, plan revision and
 * execution identity the results were produced under. Nothing here reads a
 * clock or touches a ledger.
 */
export function validateSubmission(
  request: AcceptanceRequest,
): SubmissionValidation {
  const reading = readRequest(request);
  if (reading.kind === "refused") {
    return { kind: "refused", refusals: reading.refusals };
  }
  const { proposal, node, outcome } = reading;

  let normalized: NormalizedOutcomeProposal;
  let digest: string;
  try {
    normalized = normalizeProposal(proposal);
    digest = proposalDigest(normalized);
  } catch (error) {
    return {
      kind: "refused",
      refusals: [
        {
          code: "unrepresentable-proposal",
          path: "$.data",
          message:
            `the proposal cannot be content-addressed, so no receipt could honestly be bound to it: ${errorText(error)}`,
        },
      ],
    };
  }

  const planRevision = request.plan.planRevision;
  const identity = freezeIdentity(request.identity);

  // Resolve EVERY implementation before running ANY of them: a requirement with
  // no registered implementation is a refusal, and running the others first
  // would make a partially checked submission look evaluated.
  const resolved: {
    readonly key: ValidatorKey;
    readonly implementation: ValidatorImplementation;
  }[] = [];
  const missing: SubmissionRefusal[] = [];
  outcome.acceptance.forEach((requirement, index) => {
    // The version is present: readRequest refused an unpinned requirement.
    const version = readValidatorVersion(requirement.version);
    if (version === undefined) return;
    const key: ValidatorKey = Object.freeze({
      id: requirement.validator,
      version,
    });
    const implementation = request.validators.lookup(key);
    if (implementation === undefined) {
      missing.push({
        code: "validator-not-registered",
        path: `$.outcome.acceptance[${index}]`,
        message:
          `acceptance requirement ${index} of outcome ${JSON.stringify(outcome.id)} pins validator ${validatorKeyText(key)}, and this build has no implementation registered at that exact identity — ` +
          `a required gate without an implementation is REFUSED, never skipped. Registered: ${describeKeys(request.validators.keys)}`,
      });
      return;
    }
    resolved.push({ key, implementation });
  });
  if (missing.length > 0) return { kind: "refused", refusals: missing };

  const requirements: RequirementEvaluation[] = resolved.map(
    ({ key, implementation }): RequirementEvaluation => {
      let result: ValidationOutcome;
      try {
        result = implementation({
          key,
          proposal: normalized,
          proposalDigest: digest,
          planRevision,
          identity,
          artifactRoot: request.artifactRoot,
          // THE PLAN'S OWN DATA CONTRACT: the schema identity the
          // outcome declares is trusted plan content, so a payload-shape
          // validator resolves what the PLAN pinned rather than anything the
          // submission carried.
          ...(outcome.data === undefined
            ? {}
            : { dataContract: outcome.data }),
          now: request.now,
        });
      } catch (error) {
        // An implementation that throws is an INDETERMINATE result, not an
        // accident that decides the gate: the protocol's third answer exists
        // exactly for "the check could not be completed".
        result = {
          kind: "indeterminate",
          reason: `validator ${validatorKeyText(key)} threw (${errorText(error)}) — an indeterminate result never satisfies a required gate`,
        };
      }
      return Object.freeze({ requirement: key, outcome: result });
    },
  );

  const accepted = requirements.every(
    (entry) => entry.outcome.kind === "pass",
  );
  // THE ARM IS CONSTRUCTED, NEVER SELECTED BY A UNION-TYPED FIELD. `accepted`
  // names which arm is built and each carries its own literal `kind`, so a
  // rejected decision is a different TYPE from an accepted one: the advance
  // contract and the acceptance join can require the accepted arm, and a caller
  // that carries either holds a value the compiler narrows on `kind`.
  const fields = {
    identity,
    planRevision,
    proposalDigest: digest,
    nodeId: node.id,
    outcomeId: outcome.id,
    requirements: Object.freeze(requirements),
  };
  const decision: AcceptanceDecision = accepted
    ? Object.freeze({ kind: "accepted" as const, ...fields })
    : Object.freeze({ kind: "rejected" as const, ...fields });
  // THE ARM IS SELECTED BY THE DECISION IT RETURNED, so the rejected arm carries
  // a `RejectedDecision` and not the union: the retained record the accepted arm
  // requires cannot be forgotten on this path, and the union's own discriminant
  // is what narrows it.
  if (decision.kind === "rejected") {
    return {
      kind: "validated",
      decision,
      binding: bindingOf(identity, planRevision, digest),
    };
  }

  // EVERY GATE MUST HAVE JUDGED THE SAME REVISION. The evidence below comes
  // from the pass results themselves — never from a second read of the paths —
  // and it is CONFLICT-CHECKED and DEDUPLICATED by reference rather than
  // concatenated: two passes that digested different bytes for one reference
  // describe two revisions, and committing both would retain a result whose own
  // artifact list disagrees with itself. Two passes that agree are ONE retained
  // revision, not two rows for the same object.
  const retainedEvidence: ArtifactEvidence[] = [];
  const byRef = new Map<string, ArtifactEvidence>();
  const conflicts: SubmissionRefusal[] = [];
  requirements.forEach((entry, index) => {
    if (entry.outcome.kind !== "pass") return;
    for (const evidence of entry.outcome.evidence ?? []) {
      const previous = byRef.get(evidence.ref);
      if (previous === undefined) {
        byRef.set(evidence.ref, evidence);
        retainedEvidence.push(evidence);
        continue;
      }
      if (previous.artifactId === evidence.artifactId) continue;
      conflicts.push({
        code: "conflicting-artifact-evidence",
        path: `$.outcome.acceptance[${index}]`,
        message:
          `acceptance requirement ${index} (${validatorKeyText(entry.requirement)}) read reference ${JSON.stringify(evidence.ref)} as ${evidence.artifactId}, while an earlier gate retained the same reference as ${previous.artifactId} — the gates did not judge one revision, so the acceptance is REFUSED rather than committed with evidence that disagrees with itself, and nothing was written`,
      });
    }
  });
  if (conflicts.length > 0) {
    return { kind: "refused", refusals: Object.freeze(conflicts) };
  }

  // WHAT AN ACCEPTANCE WOULD RETAIN IS CAPTURED HERE, at validation time, and
  // its SIZE is judged before the commit is ever attempted: a payload beyond
  // the store's accepted-data ceiling is a STRUCTURED REFUSAL that writes
  // nothing at all, rather than an encoder exception thrown inside the
  // committing transaction. The store's own encoder stays the second gate.
  const payload = acceptedDataOf(normalized.data);
  const payloadBytes = acceptedDataBytes(payload);
  if (
    payloadBytes !== undefined &&
    payloadBytes > ACCEPTED_DATA_MAX_BYTES
  ) {
    return {
      kind: "refused",
      refusals: [
        {
          code: "oversized-accepted-data",
          path: "$.data",
          message:
            `the accepted data of this submission is ${payloadBytes} bytes, beyond the ${ACCEPTED_DATA_MAX_BYTES}-byte ceiling this store keeps — ` +
            "refused by name, and nothing was written: an accepted value is never truncated into a smaller, dishonest one",
        },
      ],
    };
  }
  return {
    kind: "validated",
    decision,
    binding: bindingOf(identity, planRevision, digest),
    retained: Object.freeze({
      payload,
      artifacts: Object.freeze(retainedEvidence),
    }),
  };
}

/**
 * The explicit presence envelope for one submission's data.
 *
 * `undefined` is the ONLY spelling of ABSENT: the proposal gate drops an absent
 * `data` key, so nothing else can mean "carried no data". Every other value —
 * `null`, `{}`, `""`, `0`, `false` — is data the submission carried, and
 * collapsing the two into one stored byte sequence is what made an absent
 * payload indistinguishable from an accepted `null`.
 *
 * The `JsonValue` assertion is discharged by an ENFORCED CHECK already taken on
 * this exact value, not by a convention: `validateSubmission` digests the
 * normalized proposal (`proposalDigest(normalized)`) before it reaches the
 * payload, and that digest REFUSES every reachable value that is not losslessly
 * JSON (no `undefined`, function, symbol, BigInt, non-finite number, cycle or
 * non-plain container) by THROWING out of `contractDigest`. A non-JSON
 * `normalized.data` therefore cannot arrive here.
 *
 * WHY NO SECOND CHECK IS TAKEN HERE. A checked conversion would re-implement
 * `contractDigest`'s representability rules (its own depth bound, its own cycle
 * handling) and would need a failure path this function does not have — the
 * acceptance core's refusal vocabulary is closed, so inventing a refusal for a
 * value the digest already refused would change the codes the runtime emits.
 * The precondition is therefore stated where it is enforced, and the assertion
 * stays the one that names it.
 */
function acceptedDataOf(data: unknown): AcceptedData {
  if (data === undefined) return Object.freeze({ kind: "absent" as const });
  return Object.freeze({ kind: "value" as const, value: data as JsonValue });
}

// ── Steps 5-6: the atomic commit ────────────────────────────────────────────

/** What one transaction attempt produced. */
type CommitAttempt =
  | { readonly kind: "committed"; readonly verdict: CommitResult }
  | { readonly kind: "stale"; readonly live: ValidationBinding | undefined };

/**
 * Commit a validation's decision through the ledger in ONE batch.
 *
 * The request is re-read first, so a commit that is handed inputs the gates
 * would now refuse gets the precise refusal. Then, INSIDE the transaction, the
 * live binding is re-derived from the request as it is at commit time and
 * compared with the binding validation recorded: a superseded proposal, plan
 * revision or execution is refused with nothing written, because validation ran
 * outside this boundary by design and its result is evidence for exactly the
 * inputs it saw.
 *
 * Accepted: receipt + accepted event + the submission's own pending effects in
 * one batch. Rejected: the receipt ONLY — no event, so the attempt stays open.
 *
 * The optional `join` runs inside that same transaction, after the recheck and
 * before the batch is written, and is where a caller's graph state joins the
 * acceptance: its effects (work for an attempt the acceptance ARMED) and its
 * `settle` write both run only after the batch actually committed, in the same
 * transaction. See {@link AcceptanceJoin}.
 */
export function commitSubmission(
  request: CommitSubmissionRequest,
  join?: AcceptanceJoin,
): SubmissionResult {
  const validation = request.validation;
  if (validation.kind === "refused") {
    return { kind: "refused", refusals: validation.refusals };
  }
  const reading = readRequest(request);
  if (reading.kind === "refused") {
    return { kind: "refused", refusals: reading.refusals };
  }

  const decision = validation.decision;
  // The payload and the retained artifact revisions the VALIDATION observed.
  // A REJECTED validation has none — its arm carries no such field — and an
  // accepted one always carries the record, so the coupling is the union's and
  // is read here through its ONE guard. Never synthesized at commit time, where
  // the path may already name different bytes.
  const retained = isAcceptedValidation(validation) ? validation.retained : undefined;
  const now = request.now;
  const identity = request.identity;
  const effects = pendingEffectsOf(request.effects, identity, now);

  const attempt = request.ledger.runInTransaction((tx): CommitAttempt => {
    const live = liveBindingOf(request);
    if (live === undefined || !bindingsEqual(live, validation.binding)) {
      return { kind: "stale", live };
    }
    const receipt: ReceiptRecord = Object.freeze({
      graphId: identity.graphId,
      attemptId: identity.attemptId,
      submissionId: identity.submissionId,
      planRevision: live.planRevision,
      proposalDigest: live.proposalDigest,
      decision: decision.kind,
      committedAt: now,
    });
    // The join is computed INSIDE the transaction, before the batch exists, so
    // the state it reduces is the state the committing transaction sees and a
    // rule violation rolls back before anything is written. It is skipped for a
    // rejected decision: a receipt-only commit changes no graph state.
    const joined =
      decision.kind === "accepted" && join !== undefined
        ? join(tx, decision)
        : undefined;
    const batch: GraphAcceptanceBatch =
      decision.kind === "accepted"
        ? {
          receipt,
          acceptedEvent: Object.freeze({
            graphId: receipt.graphId,
            attemptId: receipt.attemptId,
            submissionId: receipt.submissionId,
            planRevision: receipt.planRevision,
            outcomeId: decision.outcomeId,
            acceptedAt: now,
          }),
          // THE BATCH CARRIES THE SUBMISSION'S OWN EFFECTS, and only those: the
          // store's batch gate refuses an effect whose attempt is not the
          // receipt's, which is the guarantee that one batch describes one
          // submission.
          effects,
          // THE ACCEPTED RESULT RIDES THE SAME BATCH. The payload and the
          // artifact revisions this acceptance RETAINED commit
          // with the receipt, the event and the effects, so a result can never
          // be readable for an attempt whose receipt did not commit — and a
          // consumer resolves the revision THIS RECORD names, never the path
          // the reference once pointed at.
          ...(retained === undefined
            ? {}
            : {
              acceptedResult: {
                graphId: identity.graphId,
                attemptId: identity.attemptId,
                planRevision: receipt.planRevision,
                payload: retained.payload,
                artifacts: retained.artifacts,
                acceptedAt: now,
              },
            }),
        }
        : { receipt };
    const verdict = tx.commitAccepted(batch);
    // The state joins only a batch that actually COMMITTED: a replay, conflict
    // or settlement must not advance the state a second time.
    if (verdict.kind === "committed") {
      // AN ARMED SUCCESSOR'S EFFECT IS WRITTEN WITH THE ADVANCE. It
      // is work for the attempt the acceptance ARMED, not for the submitting
      // attempt whose receipt this batch holds, so it cannot ride the
      // submission's batch without weakening the one-submission rule above. It
      // is written here instead — the SAME transaction, after the batch landed,
      // through the standalone intent write — under its own attempt id, which is
      // the same attempt its effect id names, so an attempt-scoped fence joins
      // the row to the execution it describes. The entry path writes its intents
      // the same way, beside the state they belong to.
      for (const effect of pendingEffectsOf(joined?.effects, identity, now)) {
        tx.writeEffect(effect);
      }
      joined?.settle?.(tx);
    }
    return { kind: "committed", verdict };
  });

  if (attempt.kind === "stale") {
    return {
      kind: "refused",
      refusals: [staleRefusal(validation.binding, attempt.live)],
    };
  }
  return { kind: "submitted", decision, verdict: attempt.verdict };
}

/**
 * Validate, then commit: the ordinary one-call entry point.
 *
 * The same request object is handed to both phases, so the commit's recheck
 * passes by construction for a caller that changes nothing between them.
 */
export function submitOutcome(
  request: SubmissionRequest,
  join?: AcceptanceJoin,
): SubmissionResult {
  const validation = validateSubmission({
    plan: request.plan,
    submittedPlanRevision: request.submittedPlanRevision,
    identity: request.identity,
    proposal: request.proposal,
    validators: request.validators,
    artifactRoot: request.artifactRoot,
    effects: request.effects,
    now: request.now,
  });
  return commitSubmission({ ...request, validation }, join);
}

// ── Commit helpers ──────────────────────────────────────────────────────────

/**
 * Re-derive the binding from the request's LIVE inputs: the proposal's
 * canonical digest as it is now, the plan's own revision and the trusted
 * identity. `undefined` means the proposal can no longer be digested at all.
 */
function liveBindingOf(request: AcceptanceRequest): ValidationBinding | undefined {
  const reading = readOutcomeProposal(request.proposal);
  if (reading.kind === "malformed") return undefined;
  try {
    return bindingOf(
      request.identity,
      request.plan.planRevision,
      proposalDigest(reading.proposal),
    );
  } catch {
    return undefined;
  }
}

/** Name exactly which recorded binding field no longer matches the live one. */
function staleRefusal(
  recorded: ValidationBinding,
  live: ValidationBinding | undefined,
): SubmissionRefusal {
  if (live === undefined) {
    return {
      code: "stale-validation",
      path: "$",
      message:
        "the proposal this commit was handed no longer has a canonical digest, so the recorded validation does not describe it — " +
        "validation runs outside the transaction, and a result that cannot be re-bound to the live inputs is refused; nothing was written",
    };
  }
  const differences: string[] = [];
  for (const field of VALIDATION_BINDING_FIELDS) {
    if (recorded[field] !== live[field]) {
      differences.push(
        `${field} ${JSON.stringify(recorded[field])} -> ${JSON.stringify(live[field])}`,
      );
    }
  }
  return {
    code: "stale-validation",
    path: "$",
    message:
      `the recorded validation is STALE: ${differences.join(", ")} — ` +
      "validation runs outside the transaction, so the commit rechecks the digest, plan revision and execution identity it recorded and refuses to settle a newer execution with evidence gathered for an older one; nothing was written",
  };
}

/**
 * Stamp the caller's effect descriptions with trusted provenance.
 *
 * `graphId` comes from the execution identity, `createdAt` from the explicit
 * clock, and the status is always the initial `pending`: an acceptance commit
 * records work to be done, never work already started. The attempt is the
 * INPUT's own when it names one — a dispatch armed for a successor is work for
 * the ARMED attempt — and the submitting identity's attempt otherwise.
 */
function pendingEffectsOf(
  inputs: readonly PendingEffectInput[] | undefined,
  identity: ExecutionIdentity,
  now: number,
): readonly PendingEffectRecord[] {
  if (inputs === undefined) return Object.freeze([]);
  return Object.freeze(
    inputs.map((input): PendingEffectRecord =>
      Object.freeze({
        graphId: identity.graphId,
        effectId: input.effectId,
        attemptId: input.attemptId ?? identity.attemptId,
        kind: input.kind,
        payload: input.payload,
        createdAt: now,
        status: "pending" as const,
      }),
    ),
  );
}

/** A frozen copy of the trusted identity, so a later mutation cannot rewrite it. */
function freezeIdentity(identity: ExecutionIdentity): ExecutionIdentity {
  return Object.freeze({
    graphId: identity.graphId,
    attemptId: identity.attemptId,
    submissionId: identity.submissionId,
  });
}

// ── Lookups and descriptions ────────────────────────────────────────────────

/** The declared node with this id, or `undefined`. */
function nodeOf(plan: CompiledPlan, nodeId: string): CompiledNode | undefined {
  for (const node of plan.nodes) {
    if (node.id === nodeId) return node;
  }
  return undefined;
}

/** The declared outcome with this id on this node, or `undefined`. */
function outcomeOf(
  node: CompiledNode,
  outcomeId: string,
): CompiledOutcome | undefined {
  for (const outcome of node.outcomes) {
    if (outcome.id === outcomeId) return outcome;
  }
  return undefined;
}

/** Describe a draft's unresolved requirements without ever throwing. */
function describeUnresolved(
  unresolved: readonly CompiledUnresolvedRequirement[],
): string {
  return unresolved
    .map(
      (entry) =>
        `${entry.nodeId}.${entry.outcomeId}:${entry.validator}` +
        (entry.version === undefined ? "" : `@${entry.version}`),
    )
    .join(", ");
}

/** Describe a draft's unauthorized completions without ever throwing. */
function describeUnauthorizedCompletions(
  unauthorized: readonly CompiledUnauthorizedCompletion[],
): string {
  if (unauthorized.length === 0) return "none";
  return unauthorized
    .map(
      (entry) =>
        `${entry.nodeId}.${entry.outcome}:${entry.code}` +
        (entry.request === undefined
          ? ""
          : `@${entry.request.id}@${entry.request.revision}`),
    )
    .join(", ");
}

/** Describe a registry's installed keys for a refusal diagnostic. */
function describeKeys(keys: readonly ValidatorKey[]): string {
  if (keys.length === 0) return "none";
  return keys.map((key) => validatorKeyText(key)).join(", ");
}
