import { describeValue, isRecord, nonEmptyString } from "../domain/reading.ts";
import { errorText } from "../../utils/error-text.ts";
import { readClosedEnvelope } from "./closed-envelope.ts";
import type { OutcomeDispatchTarget } from "./dispatch-effects.ts";
import type {
  DispatchedNodeState,
  OutcomeGraphPhase,
  OutcomeGraphState,
  OutcomeNodeState,
} from "./graph-state.ts";
import { hostDerivedSubmissionId } from "./host-derived.ts";
import { readResolvedInputs, type ResolvedInput } from "./inputs.ts";
import { naturalCompletionSubmissionId } from "./natural-completion.ts";
import { proposalDigest, readOutcomeProposal } from "./proposal.ts";
import type {
  HostCompletionFact,
  OutcomeArmedNode,
  OutcomeRuntimeRefusal,
} from "./runtime-contract.ts";

/**
 * Which trusted channel settles one attempt.
 *
 * A CLOSED, runtime-owned vocabulary. It is never read from a proposal or a
 * delivery: `submit` is the worker's claimed outcome, `settleNatural` is the
 * attempt's completion fact, and `settleHostDerivedCompletion` is the outcome
 * the worker's own LAST TURN declared, read and delivered by the host after the
 * execution ended without one. Each entry point labels its own settlements, and
 * the label reaches the durable record through the submission KEY (the natural
 * channel derives a `natural-completion:` key and the host-derived channel a
 * `host-derived:` key, neither of which the ordinary ingress can mint), so a
 * caller cannot claim another channel's provenance.
 */
export type SettlementSource = "submission" | "natural-completion" | "host-derived";

/**
 * Placeholder identities for a submission that cannot be resolved yet.
 *
 * The shape gate belongs to the acceptance core, so a malformed proposal still
 * reaches it under a stable placeholder; naming the values in one place keeps
 * the identity resolver and the submission key from drifting apart.
 */
export const UNCLAIMED_ATTEMPT_ID = "unclaimed-attempt";
export const UNCLAIMED_SUBMISSION_ID = "unclaimed-submission";
export const UNREPRESENTABLE_SUBMISSION_ID = "unrepresentable-submission";

type AssertNever<T extends never> = T;

function assertNever(value: never): never {
  throw new Error("outcome-runtime: unhandled settlement source " + String(value));
}

/**
 * ONE READ THAT EITHER ANSWERS A VALUE OR REFUSES BY NAME.
 *
 * THE DISCRIMINANT IS DECLARED, not inferred from the shape of the value. A
 * reader that answers a domain object used to be told apart from its refusal by
 * probing the object for a field only the refusal declares (`"code" in value`),
 * so which arm was taken was an accident of the model's field names: the day a
 * state gained a `code`, a valid reading would silently be reported as a
 * refusal. `kind` is the reading's own field, so the compiler proves the arms
 * exhaustive when a caller narrows on it and no value a reader answers can move
 * itself into the refusal arm.
 */
export type OutcomeReading<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "refused"; readonly refusal: OutcomeRuntimeRefusal };

/**
 * Every in-flight attempt a submission can settle, credential-free.
 *
 * A DISPATCHED entry always carries an attempt-credential digest: the state
 * readers require one of every non-pending node (`state-codec.ts`) and
 * `DispatchedNodeState` mirrors that requirement, so an entry this build can
 * produce or read is always one a submission can settle.
 *
 * The credential ITSELF is never part of the report — the armed entry names
 * the node and attempt only, so a recovery report never becomes a second
 * distribution channel for the capability.
 */
export function armedReading(state: OutcomeGraphState): readonly OutcomeArmedNode[] {
  const armed: OutcomeArmedNode[] = [];
  state.nodes.forEach((node) => {
    if (node.status !== "dispatched") return;
    armed.push(Object.freeze({ nodeId: node.nodeId, attemptId: node.attemptId }));
  });
  return Object.freeze(armed);
}

/**
 * The run identity minted for one graph's execution.
 *
 * DERIVED, NOT RANDOM, so the same (graph, decision time) always names the same
 * run and a test can predict it. Uniqueness is per graph — the run row's key —
 * and the graph id is part of the value so an id in a report is readable. A
 * RE-EXECUTION uses {@link reexecutionRunIdentityOf} instead, which adds the
 * run's own sequence so a successor can never collide with the id a first run
 * derived from the same instant.
 */
export function runIdentityOf(graphId: string, startedAt: number): string {
  return graphId + "@" + String(startedAt);
}

/**
 * The run identity minted for one RE-EXECUTION of a graph.
 *
 * DERIVED, NOT RANDOM, like {@link runIdentityOf}, and it carries the run's own
 * sequence so two re-executions decided at the same millisecond cannot collide:
 * `run_seq` is unique within a graph by the store's own key, so the id a
 * successor proposes is unique by construction rather than by retry.
 */
export function reexecutionRunIdentityOf(
  graphId: string,
  startedAt: number,
  runSeq: number,
): string {
  return graphId + "@" + String(startedAt) + "+" + String(runSeq);
}

/** The two facts a re-execution needs from a snapshot it may not be able to verify. */
export interface RunPositionReading {
  readonly phase: OutcomeGraphPhase;
  readonly attemptSeq: number;
}

/**
 * The phase vocabulary this raw reader accepts, as closed literals tied to
 * {@link OutcomeGraphPhase}: a phase added to the domain type fails to compile
 * here until it is deliberately added to this reader too.
 */
const RUN_POSITION_PHASE_LITERALS = [
  "ready",
  "executing",
  "complete",
  "stopped",
] as const satisfies readonly OutcomeGraphPhase[];

type _EveryOutcomeGraphPhaseIsReadable = AssertNever<
  Exclude<OutcomeGraphPhase, (typeof RUN_POSITION_PHASE_LITERALS)[number]>
>;

function isOutcomeGraphPhase(value: unknown): value is OutcomeGraphPhase {
  return RUN_POSITION_PHASE_LITERALS.some((phase) => phase === value);
}

/**
 * Read one state body's PHASE and ATTEMPT COUNTER without verifying it against a
 * plan.
 *
 * WHY A DEFENSIVE READ IS REQUIRED HERE. Re-executing a graph is exactly the
 * operation that may run a CHANGED plan revision, and a snapshot of an earlier
 * revision cannot be verified against this plan's contracts or topology — the
 * strict reader would refuse it. These two facts are the exception: the phase
 * says whether the run is over, and the counter says where the graph-wide
 * attempt sequence stands. Both are read as VALUES, with a shape check, and
 * anything else about the body is ignored rather than trusted: nothing here
 * decides what the old run meant, and a body that does not carry them refuses
 * the re-execution instead of guessing a counter (a guessed one could mint an
 * attempt id an earlier run already used).
 */
export function rawRunPositionOf(body: unknown): RunPositionReading | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const phase = record["phase"];
  const attemptSeq = record["attemptSeq"];
  if (!isOutcomeGraphPhase(phase)) return undefined;
  if (
    typeof attemptSeq !== "number" ||
    !Number.isSafeInteger(attemptSeq) ||
    attemptSeq < 0
  ) {
    return undefined;
  }
  return Object.freeze({ phase, attemptSeq });
}

/**
 * Internal: a re-execution whose conditional write did not land.
 *
 * Thrown INSIDE the minting transaction so the whole transaction rolls back —
 * the run row, the order's successor link and every effect it wrote — and caught
 * by {@link OutcomeGraphRuntime.reexecute}, which reports the race as a value.
 * It carries no message a caller sees verbatim: the refusal's own wording is the
 * report.
 */
export class ReexecutionRacedError extends Error {
  constructor(readonly step: string) {
    super(step);
    this.name = "ReexecutionRacedError";
  }
}

/** The state's progress for one node, when that node is currently in flight. */
export function dispatchedNodeOf(
  state: OutcomeGraphState,
  nodeId: string,
): DispatchedNodeState | undefined {
  const node = stateNodeOf(state, nodeId);
  return node?.status === "dispatched" ? node : undefined;
}

/**
 * The state's entry for one node, whatever its status.
 *
 * Recovery needs the settled case too: an effect whose attempt has settled is
 * COMPLETE, and reporting it as "the state does not record that attempt as in
 * flight" would turn a finished dispatch into a disagreement.
 */
export function stateNodeOf(
  state: OutcomeGraphState,
  nodeId: string,
): OutcomeNodeState | undefined {
  for (const node of state.nodes) {
    if (node.nodeId === nodeId) return node;
  }
  return undefined;
}

/** What reading a raw host-completion delivery produced. */
type HostCompletionFactReading =
  | { readonly kind: "ok"; readonly fact: HostCompletionFact }
  | { readonly kind: "malformed"; readonly issues: readonly OutcomeRuntimeRefusal[] };

/**
 * Read an untrusted value as a {@link HostCompletionFact}.
 *
 * TOTAL, and CLOSED exactly like the bearer channel's envelope
 * (`natural-completion.ts`): the three fields must be non-empty strings and any
 * other key is refused BY NAME — an `outcomeId`, a payload or an evidence list
 * offered alongside a completion fact is not dropped, because a completion that
 * could carry a result would be a second submission channel. A property read
 * that throws (an accessor, a hostile Proxy) is contained as one more malformed
 * issue rather than escaping.
 */
export function readHostCompletionFact(value: unknown): HostCompletionFactReading {
  const reading = readClosedEnvelope<"malformed-host-completion", HostCompletionFact>(
    value,
    {
      code: "malformed-host-completion",
      keys: ["nodeId", "attemptId", "executionId"],
      rootMessage: (raw) =>
        "a host-completion delivery is a record of { nodeId, attemptId, executionId }, " +
        "received " +
        describeValue(raw),
      unknownKeyMessage: (key) =>
        "unknown key " +
        JSON.stringify(key) +
        " — a host-completion delivery carries only the node, the attempt and the host " +
        "execution that finished, and an unrecognized field is refused rather than " +
        "dropped: a completion fact is not a submission and has no channel for an outcome, " +
        "a payload or evidence",
      catchSubject: "host-completion delivery",
      read: (envelope) => {
        // Read each field EXACTLY ONCE into a local, so an accessor-backed record
        // cannot answer one value to the check and another to the construction (or
        // throw a second time in the diagnostic and lose the field's own message).
        const nodeId = envelope.requiredText(
          "nodeId",
          (raw) =>
            "nodeId is " + describeValue(raw) + ", not a non-empty node id",
        );
        const attemptId = envelope.requiredText(
          "attemptId",
          (raw) =>
            "attemptId is " + describeValue(raw) + ", not a non-empty attempt id",
        );
        const executionId = envelope.requiredText(
          "executionId",
          (raw) =>
            "executionId is " +
            describeValue(raw) +
            ", not the non-empty host execution id the platform named",
        );
        if (envelope.hasIssues) return { ok: false };
        return {
          ok: true,
          value: Object.freeze({ nodeId, attemptId, executionId }),
        };
      },
    },
  );
  if (reading.kind === "malformed") {
    return { kind: "malformed", issues: reading.issues };
  }
  return { kind: "ok", fact: reading.value };
}

/** What reading a persisted dispatch-effect payload produced. */
type DispatchPayloadReading =
  | { readonly kind: "ok"; readonly target: OutcomeDispatchTarget }
  | { readonly kind: "malformed"; readonly message: string };

/**
 * The graph and plan revision one persisted dispatch payload must agree with.
 *
 * ONE OBJECT rather than two adjacent strings: both are plain ids, so a call
 * site that transposed them would compile and would only be caught here, at
 * run time, as a malformed payload. Naming the scope makes the two positions
 * impossible to swap without a type error.
 */
interface DispatchRequestScope {
  readonly graphId: string;
  readonly planRevision: string;
}

/**
 * Read one dispatch effect's persisted payload as a dispatch TARGET.
 *
 * The payload is JSON the ledger stored verbatim, so it is UNTRUSTED here
 * even though this runtime wrote it: the graph and plan revision it names must
 * be this runtime's own, every field must be a non-empty string, and anything
 * else is a malformed effect that is REPORTED rather than launched at a
 * guessed target. The payload is EXTENSIBLE: unknown extra keys are ignored so
 * a later build may add fields without making an older reader refuse its own
 * records. A payload that CARRIES a `credential` key is malformed too — its
 * presence is refused whether the value is undefined, inherited or an
 * accessor (presence checking never invokes the getter): the credential is
 * never persisted on an effect, so one there means the row was written by
 * something that is not this runtime.
 */
export function readDispatchRequest(
  payload: unknown,
  scope: DispatchRequestScope,
): DispatchPayloadReading {
  const { graphId, planRevision } = scope;
  try {
    if (!isRecord(payload)) {
      return {
        kind: "malformed",
        message:
          "a dispatch effect payload is " +
          describeValue(payload) +
          ", not a dispatch request record",
      };
    }
    // Read each field ONCE into locals: the payload is untrusted, so a getter
    // or Proxy must not be able to answer one value to the check and another to
    // the diagnostic.
    const rawGraph = payload.graphId;
    const namedGraph = nonEmptyString(rawGraph);
    if (namedGraph !== graphId) {
      return {
        kind: "malformed",
        message:
          "dispatch request names graph " +
          describeValue(rawGraph) +
          ", not " +
          JSON.stringify(graphId),
      };
    }
    const rawRevision = payload.planRevision;
    const namedRevision = nonEmptyString(rawRevision);
    if (namedRevision !== planRevision) {
      return {
        kind: "malformed",
        message:
          "dispatch request names plan revision " +
          describeValue(rawRevision) +
          ", not " +
          JSON.stringify(planRevision),
      };
    }
    // The forbidden key is checked by PRESENCE, not by its value: an own or
    // inherited `credential` (even one answering `undefined` through a getter)
    // still means the row carries a credential key this runtime never writes.
    // Other unknown keys stay permitted (extensible payload).
    if ("credential" in payload) {
      return {
        kind: "malformed",
        message:
          "a dispatch effect payload carries a credential — this runtime never persists one on an " +
          "effect, so the row was not written by this runtime and is not launched",
      };
    }
    const nodeId = nonEmptyString(payload.nodeId);
    const attemptId = nonEmptyString(payload.attemptId);
    const agent = nonEmptyString(payload.agent);
    const prompt = nonEmptyString(payload.prompt);
    if (
      nodeId === undefined ||
      attemptId === undefined ||
      agent === undefined ||
      prompt === undefined
    ) {
      return {
        kind: "malformed",
        message:
          "a dispatch request carries a node, attempt, agent and prompt that are not all " +
          "non-empty strings",
      };
    }
    // THE BOUND INPUT VIEW IS DECODED WITH THE STATE READER'S OWN RULES, so a
    // body the state accepts is exactly a payload this accepts. ABSENT is read as
    // absent — a row written before this build bound inputs — and a row that
    // carries a malformed one is REPORTED rather than launched at a guessed view.
    let inputs: readonly ResolvedInput[] | undefined;
    const rawInputs = payload.inputs;
    if (rawInputs !== undefined) {
      const reading = readResolvedInputs(rawInputs, "$.inputs");
      if (reading.kind === "malformed") {
        return { kind: "malformed", message: reading.message };
      }
      inputs = reading.entries;
    }
    return {
      kind: "ok",
      target: Object.freeze({
        graphId,
        planRevision,
        nodeId,
        attemptId,
        agent,
        prompt,
        ...(inputs === undefined ? {} : { inputs }),
      }),
    };
  } catch (error) {
    return {
      kind: "malformed",
      message:
        "the dispatch effect payload could not be read (" + errorText(error) + ")",
    };
  }
}

/**
 * The submission id of one proposal: its canonical content digest, in the
 * namespace of the channel that settled.
 *
 * CONTENT-ADDRESSED on purpose. One logical submission is one proposal content
 * for one attempt, so a retried submission derives the SAME key and the ledger
 * replays the persisted decision instead of writing a second receipt. The
 * NAMESPACE is the provenance: the ordinary ingress always derives
 * `submission:<digest>`, the natural-completion channel derives
 * `natural-completion:<digest>` (see `natural-completion.ts`) and the
 * host-derived channel derives `host-derived:<digest>` (see `host-derived.ts`),
 * so the persisted receipt and accepted event say which channel committed. The
 * three namespaces cannot collide, and a proposal's content cannot choose one —
 * only the runtime's own `source` can.
 *
 * A proposal that cannot be digested at all gets a placeholder key: the digest
 * failure is the acceptance core's refusal to report, and nothing is written
 * under either key.
 */
export function submissionIdOf(proposal: unknown, source: SettlementSource): string {
  const reading = readOutcomeProposal(proposal);
  if (reading.kind !== "ok") return UNCLAIMED_SUBMISSION_ID;
  let digest: string;
  try {
    digest = proposalDigest(reading.proposal);
  } catch {
    return UNREPRESENTABLE_SUBMISSION_ID;
  }
  switch (source) {
    case "submission":
      return "submission:" + digest;
    case "natural-completion":
      return naturalCompletionSubmissionId(digest);
    case "host-derived":
      return hostDerivedSubmissionId(digest);
    default:
      return assertNever(source);
  }
}
