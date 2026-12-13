/**
 * ATTEMPT-COMPLETION settlement channels of the outcome-protocol runtime.
 *
 * The natural-completion, host-completion and host-derived channels all settle
 * one attempt through the SAME submission settlement path; this module owns
 * their channel-specific envelopes, authentication preambles, plan-level
 * authorization checks and the one provenance-record wrapper that attaches the
 * channel's completion record to the shared result.
 */
import { errorText } from "../../utils/error-text.ts";
import type {
  HostCompletionExecution,
  OutcomeHostDerivedSettlementResult,
  OutcomeNaturalSettlementResult,
  OutcomeRuntimeRefusal,
  OutcomeSubmissionResult,
} from "./runtime-contract.ts";
import { readHostCompletionFact } from "./runtime-readings.ts";
import { readRuntimeClock, refused } from "./runtime-refusals.ts";
import {
  naturalCompletionAuthorityOf,
  naturalCompletionProposalOf,
  naturalCompletionSettlementOf,
  readNaturalCompletionDelivery,
  type NaturalCompletionSettlement,
} from "./natural-completion.ts";
import {
  hostDerivedProposalOf,
  hostDerivedSettlementOf,
  readHostDerivedCompletionFact,
} from "./host-derived.ts";
import type { HostDerivedSettlement } from "./host-derived.ts";
import type { OutcomeSubmissionChannel } from "./runtime-submission-channel.ts";
import type { OutcomeRuntimeCoordination } from "./runtime-coordination.ts";

/** A settlement result's non-refused variants, before a channel's provenance record. */
type NonRefusedOutcomeSubmissionResult = Exclude<
  OutcomeSubmissionResult,
  { readonly kind: "refused" }
>;

/** Attach one completion channel's provenance record to every non-refused variant. */
type WithCompletion<T, C> = T extends { readonly kind: "refused" }
  ? T
  : T extends object
    ? Omit<T, "completion"> & { readonly completion: C }
    : never;

type CompletionSettlementResult<C> = WithCompletion<OutcomeSubmissionResult, C>;

export class OutcomeCompletionChannels {
  constructor(
    private readonly coordination: OutcomeRuntimeCoordination,
    private readonly submissions: OutcomeSubmissionChannel,
  ) {}

  /**
   * Settle one attempt from its COMPLETION FACT — the natural-completion entry
   * point the host's dispatch completion bridge calls.
   */
  settleNatural(delivery: unknown, now?: number): OutcomeNaturalSettlementResult {
    const coordination = this.coordination;
    // The envelope is read FIRST because a malformed delivery is not a delivery:
    // an unknown key is refused by name before the plan, the capability or the
    // ledger is consulted.
    const reading = readNaturalCompletionDelivery(delivery);
    if (reading.kind === "malformed") {
      return refused(
        reading.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      );
    }
    const at = readRuntimeClock(coordination.clock, now);
    if (typeof at !== "number") return refused([at]);
    // The authorization is a PLAN-LEVEL fact, so the mapping is resolved before
    // any state is touched. An unauthorized node is refused here and can never
    // reach the settlement path at all.
    const authorization = naturalCompletionAuthorityOf(
      coordination.plan,
      coordination.planRevision,
      reading.delivery.nodeId,
    );
    if ("refusal" in authorization) return refused([authorization.refusal]);
    const result = this.submissions.settleSubmission(
      naturalCompletionProposalOf({
        nodeId: reading.delivery.nodeId,
        outcomeId: authorization.outcome,
        credential: reading.delivery.credential,
      }),
      at,
      "natural-completion",
      reading.delivery.attemptId,
    );
    if (result.kind === "refused") return result;
    // The provenance record is derived from the canonical proposal digest the
    // decision was content-addressed by, so it names the very submission key the
    // receipt persists.
    const completion = naturalCompletionSettlementOf({
      nodeId: reading.delivery.nodeId,
      attemptId: reading.delivery.attemptId,
      outcomeId: authorization.outcome,
      proposalDigest: result.decision.proposalDigest,
      policy: authorization.policy,
    });
    return this.withCompletion(result, completion);
  }

  /**
   * Settle one attempt from a HOST-AUTHENTICATED completion fact.
   */
  settleHostCompletion(delivery: unknown, now?: number): OutcomeNaturalSettlementResult {
    const coordination = this.coordination;
    // The envelope is read first, exactly as the bearer channel reads its own:
    // a malformed completion fact is not a completion.
    const reading = readHostCompletionFact(delivery);
    if (reading.kind === "malformed") return refused(reading.issues);
    const fact = reading.fact;
    const at = readRuntimeClock(coordination.clock, now);
    if (typeof at !== "number") return refused([at]);
    const authentication = this.authenticatedHostExecution(fact, {
      unavailable:
        "outcome-runtime: a host completion fact for attempt " +
        JSON.stringify(fact.attemptId) +
        " of graph " +
        JSON.stringify(coordination.graphId) +
        " arrived through the host-completion channel, but this runtime holds no " +
        "host-completion authority: no durable execution record can corroborate the fact, " +
        "and a completion is never settled on the caller's word. Nothing was " +
        "written; the host must inject the authority it can substantiate",
      threw: "nothing was written",
      missing:
        "this completion has no host fact to authenticate against — a delivery " +
        "observation alone is not a completion and nothing was written",
      delivery: "the delivery",
    });
    if ("refusal" in authentication) return refused([authentication.refusal]);
    const execution = authentication.execution;
    // The authorization is a PLAN-LEVEL fact, resolved before the state is
    // touched, exactly as it is on the bearer channel: the host-completion
    // channel settles the same pinned mapping and never an outcome of its own.
    const authorization = naturalCompletionAuthorityOf(
      coordination.plan,
      coordination.planRevision,
      fact.nodeId,
    );
    if ("refusal" in authorization) return refused([authorization.refusal]);
    const result = this.submissions.settleSubmission(
      naturalCompletionProposalOf({
        nodeId: fact.nodeId,
        outcomeId: authorization.outcome,
        credential: undefined,
      }),
      at,
      "natural-completion",
      fact.attemptId,
      execution,
    );
    if (result.kind === "refused") return result;
    // The provenance record names the very submission key the receipt persists,
    // derived from the canonical proposal digest the decision was addressed by.
    const completion = naturalCompletionSettlementOf({
      nodeId: fact.nodeId,
      attemptId: fact.attemptId,
      outcomeId: authorization.outcome,
      proposalDigest: result.decision.proposalDigest,
      policy: authorization.policy,
    });
    return this.withCompletion(result, completion);
  }

  /**
   * Settle one attempt from the outcome the WORKER'S OWN LAST TURN declared —
   * the HOST-DERIVED completion channel.
   *
   * WHY IT EXISTS. An execution can end without ever presenting an outcome: a
   * worker that timed out, a process killed mid-turn, a provider that returned
   * no final submission. The outcome is NOT invented to fill that gap — the
   * worker's own final turn declared it and the HOST reads the declaration from
   * the turn it already holds — and this entry settles it through the SAME
   * acceptance core as every other channel, so the plan still decides whether
   * the named outcome exists (an undeclared one is refused by the core) and
   * whether it passes its declared gates (a failing gate is a REJECTION, and
   * the attempt stays open).
   *
   * CREDENTIAL-FREE BY CONSTRUCTION. The fact's shape has no credential and an
   * unknown key is refused by name, so nothing can present a bearer here; the
   * attempt is instead resolved by the SAME credential-free identity path
   * `settleHostCompletion` uses (persisted state + the delivery's attempt name
   * + the host's durable execution record), which already refuses a proposal
   * that carries a credential. No tool binds this entry: a worker cannot reach
   * it, and the outcome it carries is the worker's own declaration rather than
   * anything the host chooses.
   *
   * THE ORDER OF THE CHECKS IS THE RULE:
   * 1. the ENVELOPE — a malformed fact is not a fact, so an unknown key (a
   *    `credential`, an `approved` flag, a second outcome field) is refused by
   *    name before the plan, the authority or the ledger is consulted;
   * 2. the CLOCK;
   * 3. the HOST COMPLETION AUTHORITY — absent means no durable record can
   *    corroborate the fact, so nothing is settled on the caller's word;
   * 4. the host's OWN record for THIS attempt — an authority that throws, holds
   *    no confirmed execution, or names a DIFFERENT execution refuses by name,
   *    and the fact is never re-bound to whichever execution happens to exist;
   * 5. the PLAN'S COMPLETION POLICY — a node whose plan pinned a natural
   *    completion is refused with `derived-completion-natural-node`: the plan
   *    already chose that node's outcome, and this channel must not choose
   *    another (an absent or `explicit` policy is allowed);
   * 6. the ONE settlement path, with the host's execution as the proof.
   */
  settleHostDerivedCompletion(
    delivery: unknown,
    now?: number,
  ): OutcomeHostDerivedSettlementResult {
    const coordination = this.coordination;
    // (1) The envelope is read FIRST, exactly as the other channels read their
    // own: a malformed completion fact is not a completion.
    const reading = readHostDerivedCompletionFact(delivery);
    if (reading.kind === "malformed") {
      return refused(
        reading.issues.map((issue) => ({
          code: issue.code,
          path: issue.path,
          message: issue.message,
        })),
      );
    }
    const fact = reading.fact;
    // (2) Time is an explicit input.
    const at = readRuntimeClock(coordination.clock, now);
    if (typeof at !== "number") return refused([at]);
    // (3) THE HOST'S DURABLE RECORD, or nothing: this channel has no bearer to
    // check, so the authority IS its authentication and an absent capability is
    // a refusal rather than a downgrade.
    // (4) THE HOST'S OWN FACT FOR THIS ATTEMPT — asked with the attempt identity
    // only, never with a credential, and never re-bound: a throw is an
    // unanswered question, `undefined` is "no confirmed execution", and a
    // different id is a disagreement. In all three cases the delivery is refused.
    const authentication = this.authenticatedHostExecution(fact, {
      unavailable:
        "outcome-runtime: the outcome the worker's own last turn declared for attempt " +
        JSON.stringify(fact.attemptId) +
        " of graph " +
        JSON.stringify(coordination.graphId) +
        " arrived through the host-derived channel, but this runtime holds no " +
        "host-completion authority: no durable execution record can corroborate it, and " +
        "an outcome is never settled on the caller's word. Nothing was " +
        "written; the host must inject the authority it can substantiate",
      threw: "the host-derived completion was not settled and nothing was written",
      missing:
        "the host-derived completion has no host fact to authenticate against — " +
        "the worker's last turn alone is not a completion and nothing was written",
      delivery: "the derived completion",
    });
    if ("refusal" in authentication) return refused([authentication.refusal]);
    const execution = authentication.execution;
    // (5) THE PLAN'S OWN COMPLETION POLICY DECIDES WHETHER THIS CHANNEL MAY
    // CHOOSE. A node whose plan pinned a natural completion has exactly ONE
    // authorized outcome, already decided by the plan: settling it here would let
    // the worker's last turn pick a different one, so the channel refuses BY NAME
    // instead. A plan that left the policy absent, or declared it `explicit`,
    // leaves the outcome to the attempt — which is exactly what this channel
    // carries — and the declared outcomes and gates decide the rest.
    const node = coordination.plan.nodes.find((entry) => entry.id === fact.nodeId);
    if (node?.completion?.mode === "natural") {
      return refused([
        {
          code: "derived-completion-natural-node",
          path: "$.nodeId",
          message:
            "outcome-runtime: node " +
            JSON.stringify(fact.nodeId) +
            " of plan revision " +
            coordination.planRevision +
            " declares a NATURAL completion into outcome " +
            JSON.stringify(node.completion.outcome) +
            ", so the plan has already pinned which outcome settles this node — the " +
            "host-derived channel carries the outcome the worker's own last turn declared " +
            "and must not choose another, so nothing was settled; the attempt is completed " +
            "through the completion fact of the execution the host observed finishing",
        },
      ]);
    }
    // (6) THE ONE SETTLEMENT PATH. The proposal is the fact's own declaration —
    // node, outcome, payload and evidence, never a credential — and the host's
    // execution is the proof its identity resolution accepts.
    const result = this.submissions.settleSubmission(
      hostDerivedProposalOf(fact),
      at,
      "host-derived",
      fact.attemptId,
      execution,
    );
    if (result.kind === "refused") return result;
    // The provenance record names the very submission key the receipt persists,
    // derived from the canonical proposal digest the decision was addressed by.
    const completion = hostDerivedSettlementOf({
      nodeId: fact.nodeId,
      attemptId: fact.attemptId,
      outcomeId: fact.outcomeId,
      proposalDigest: result.decision.proposalDigest,
      ...(fact.derivation === undefined ? {} : { derivation: fact.derivation }),
    });
    return this.withCompletion(result, completion);
  }

  /**
   * Attach the channel's provenance record to a non-refused settlement result.
   *
   * THE ONE PLACE the completion-bearing result is built: every settlement
   * channel returns the acceptance core's own variant plus its record, so a new
   * variant or field cannot be threaded into one channel and forgotten in the
   * others.
   */
  private withCompletion(
    result: NonRefusedOutcomeSubmissionResult,
    completion: NaturalCompletionSettlement,
  ): OutcomeNaturalSettlementResult;
  private withCompletion(
    result: NonRefusedOutcomeSubmissionResult,
    completion: HostDerivedSettlement,
  ): OutcomeHostDerivedSettlementResult;
  private withCompletion(
    result: NonRefusedOutcomeSubmissionResult,
    completion: NaturalCompletionSettlement | HostDerivedSettlement,
  ): CompletionSettlementResult<NaturalCompletionSettlement | HostDerivedSettlement> {
    switch (result.kind) {
      case "accepted":
        return { ...result, completion };
      case "rejected":
        return { ...result, completion };
      case "not-committed":
        return { ...result, completion };
    }
  }

  /**
   * THE HOST-AUTHENTICATION PREAMBLE the two host-completion channels share:
   * the authority that must exist, the host's own durable record
   * for THIS attempt, and the three answers that fail to authenticate the fact —
   * a throw, no confirmed execution, and a DIFFERENT execution. Every step
   * refuses by NAME and the fact is never re-bound to whichever execution
   * happens to exist.
   *
   * The caller supplies its OWN wording: the two entry points name the same
   * failures in their own terms — the delivery channel speaks of the completion
   * fact it was handed, the host-derived channel of the outcome the worker's
   * last turn declared — and those sentences are part of each channel's
   * contract, so they stay with the entry point that owns them.
   */
  private authenticatedHostExecution(
    fact: { readonly attemptId: string; readonly executionId: string },
    wording: {
      /** The refusal when this runtime holds no host-completion authority. */
      readonly unavailable: string;
      /** What follows "…an authenticated execution, so " when the authority throws. */
      readonly threw: string;
      /** What follows ", so " when the host holds no confirmed execution. */
      readonly missing: string;
      /** How this channel names the fact in the execution-id disagreement. */
      readonly delivery: string;
    },
  ):
    | { readonly execution: HostCompletionExecution }
    | { readonly refusal: OutcomeRuntimeRefusal } {
    const authority = this.coordination.hostCompletions;
    const graphId = this.coordination.graphId;
    if (authority === undefined) {
      return {
        refusal: {
          code: "host-completion-unavailable",
          path: "$.hostCompletions",
          message: wording.unavailable,
        },
      };
    }
    let execution: HostCompletionExecution | undefined;
    try {
      execution = authority.executionFor(
        Object.freeze({ graphId, attemptId: fact.attemptId }),
      );
    } catch (error) {
      // The authority was handed the attempt identity only — no credential is in
      // scope on this channel — so its own failure text is quotable.
      return {
        refusal: {
          code: "host-completion-unauthenticated",
          path: "$.executionId",
          message:
            "outcome-runtime: the host-completion authority threw while asked for the execution " +
            "of attempt " +
            JSON.stringify(fact.attemptId) +
            " of graph " +
            JSON.stringify(graphId) +
            " (" +
            errorText(error) +
            ") — an unanswered question is not an authenticated execution, so " +
            wording.threw,
        },
      };
    }
    if (execution === undefined) {
      return {
        refusal: {
          code: "host-completion-unauthenticated",
          path: "$.executionId",
          message:
            "outcome-runtime: the host holds no CONFIRMED execution for attempt " +
            JSON.stringify(fact.attemptId) +
            " of graph " +
            JSON.stringify(graphId) +
            ", so " +
            wording.missing,
        },
      };
    }
    if (execution.executionId !== fact.executionId) {
      return {
        refusal: {
          code: "host-completion-unauthenticated",
          path: "$.executionId",
          message:
            "outcome-runtime: " +
            wording.delivery +
            " names execution " +
            JSON.stringify(fact.executionId) +
            " for attempt " +
            JSON.stringify(fact.attemptId) +
            ", but the host's own record names " +
            JSON.stringify(execution.executionId) +
            " — a completion is never re-bound to whichever execution happens to exist",
        },
      };
    }
    return { execution };
  }
}
