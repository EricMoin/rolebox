import { errorText } from "../../utils/error-text.ts";
import { cancelEffectIdOf } from "../outcome/cancel.ts";
import type { OutcomeCancelRequestStep } from "../outcome/cancel.ts";
import type { OutcomeCancelDeliveryEntry } from "./cancel-types.ts";
import type { HostCompletionReport } from "./completion-bridge.ts";
import type { HostExecutionIdentity } from "./execution-index.ts";
import type { ControlDecisionRecord } from "../ledger/types.ts";
import type { OutcomeRuntimeRefusal } from "../outcome/runtime.ts";
import type { OutcomeDispatchTarget } from "../outcome/dispatch-effects.ts";
import type {
  HostDerivedOutcome,
  HostDerivedOutcomePort,
  HostExecutionObservation,
  HostFinishedAttemptReport,
  OutcomeHostAwaitingCompletion,
} from "./outcome-host-types.ts";

/**
 * One cancel delivery entry, shaped so no field is ever invented (P3 cancel).
 *
 * The execution id is the platform's own, present exactly when the host could name one; the reason
 * never quotes a credential (no cancel probe carries one).
 */
export function cancelDeliveryEntry(
  graphId: string,
  decision: ControlDecisionRecord,
  execution: HostExecutionIdentity | undefined,
  state: OutcomeCancelDeliveryEntry["state"],
  reason: string,
): OutcomeCancelDeliveryEntry {
  return Object.freeze({
    graphId,
    nodeId: decision.nodeId,
    attemptId: decision.attemptId,
    effectId: cancelEffectIdOf(decision.attemptId),
    state,
    ...(execution === undefined ? {} : { executionId: execution.executionId }),
    ...(execution?.taskId === undefined ? {} : { taskId: execution.taskId }),
    reason,
  });
}

/**
 * The node one unsettled DISPATCH effect names, taken from the READ dispatch
 * TARGET the caller decoded with the runtime's own reader (P3 item 1, F-05).
 *
 * The parameter is the target, not the effect: a payload is read ONCE, by
 * `readDispatchRequest`, and everything downstream answers from that reading —
 * so no second, laxer parse of the same row can disagree with it. The sweep
 * only needs the node a controlled run's unconfirmed execution belongs to, and
 * a payload the reader refused contributes no node id — the attempt and the
 * effect still name the external work, so nothing is hidden by the absence. The
 * node is never inferred from an attempt id.
 */
export function effectNodeIdOf(target: OutcomeDispatchTarget): string {
  return target.nodeId;
}

/**
 * Why one awaited execution could not be watched (F4), in the platform's own
 * words when it has any: a running execution has nothing more to say, a failed
 * one says how it ended, and an unanswerable one carries its reason.
 */
export function describeUnwatched(
  entry: OutcomeHostAwaitingCompletion,
  observation: HostExecutionObservation,
): string {
  if (observation.kind === "failed") {
    return (
      "the platform reports this execution ENDED without reaching its authorized outcome (" +
      observation.reason +
      "), so there is nothing left to watch and the durable failure decision belongs to the " +
      "control path"
    );
  }
  if (observation.kind === "running") {
    return (
      "the platform reports this execution still running and offers no watch to re-establish " +
      "for it in this process, so it stays in the sweep's awaiting inventory"
    );
  }
  if (observation.kind === "completed") {
    // Unreachable through retainAwaitingCompletions (a completed read settles),
    // kept total so the wording never falls through to the unknown branch.
    return "the platform reports this execution COMPLETE";
  }
  return (
    "the platform cannot say whether this execution has ended (" +
    observation.reason +
    "), so no observation is established and the attempt stays unsettled"
  );
}

/**
 * A NEGATIVE finished-attempt report, shaped so no field is ever invented: the
 * attempt is named, the reason says what stands in the way, and the refusals
 * are the runtime's own words when a channel refused BY NAME (never a
 * synthesized code).
 */
export function unfinishedAttempt(
  attemptId: string,
  input: {
    readonly nodeId?: string;
    readonly reason: string;
    readonly refusals?: readonly OutcomeRuntimeRefusal[];
  },
): HostFinishedAttemptReport {
  return Object.freeze({
    kind: "unsettled" as const,
    attemptId,
    ...(input.nodeId === undefined ? {} : { nodeId: input.nodeId }),
    reason: input.reason,
    refusals: Object.freeze([...(input.refusals ?? [])]),
  });
}

/**
 * The node the PLAN'S OWN channel got far enough to name, or `undefined`.
 *
 * A completion report names the node exactly when it resolved a binding
 * (`settled`) or resolved one and could not authenticate it
 * (`unauthenticated`); `unbound` deliberately names none, because there was no
 * record to read a node from and parsing one out of an attempt id is exactly
 * what that report refuses to do.
 */
export function boundNodeIdOf(report: HostCompletionReport): string | undefined {
  return report.kind === "settled" || report.kind === "unauthenticated"
    ? report.nodeId
    : undefined;
}

/**
 * WHY THE PLAN'S OWN COMPLETION CHANNEL DID NOT SETTLE, in that channel's own
 * words — the reason a derived-channel report carries beside its own answer, so
 * a reader never sees "no outcome" without seeing why the pinned authorization
 * did not apply.
 */
export function describeCompletionMiss(report: HostCompletionReport): string {
  if (report.kind === "unbound") {
    return (
      "the completion channel holds no delivery binding for the attempt: " +
      report.reason
    );
  }
  if (report.kind === "unauthenticated") {
    return "the completion could not be authenticated: " + report.reason;
  }
  switch (report.settlement.kind) {
    case "refused":
      return (
        "the completion was REFUSED before anything was written [" +
        report.settlement.refusals.map((refusal) => refusal.code).join(",") +
        "]"
      );
    case "rejected":
      return (
        "the completion of the pinned outcome " +
        JSON.stringify(report.settlement.completion.outcomeId) +
        " was REJECTED by a declared acceptance gate"
      );
    case "not-committed":
      return (
        "the completion was NOT COMMITTED (" + report.settlement.verdict + ")"
      );
    case "accepted":
      // Unreachable through the entry that asks (an accepted completion IS the
      // report), kept total so the wording never falls through.
      return "the completion was accepted";
  }
}

/**
 * Read the platform's last-turn answer TOTALLY: a port that THROWS has not
 * answered, so it becomes `unavailable` carrying the thrown text — never a
 * settlement, and never a repaired reading.
 */
export function readDerivedOutcome(
  port: HostDerivedOutcomePort,
  execution: HostExecutionIdentity,
): HostDerivedOutcome {
  try {
    return port(execution);
  } catch (error) {
    return Object.freeze({
      kind: "unavailable" as const,
      reason:
        "the platform's last-turn reading port threw for execution " +
        JSON.stringify(execution.executionId) +
        " (" +
        errorText(error) +
        ")",
    });
  }
}

/**
 * WHAT ONE SETTLED "THE EXECUTION ENDED" REPORT ESTABLISHED, as the sweep's own
 * report word: the plan's completion channel keeps the decision word it always
 * had (`accepted`, the only completion outcome reported as settled), and the
 * worker-declared channel is named `derived` so a reader can tell WHICH channel
 * settled the attempt without reading the receipt.
 */
export function describeFinishedAttempt(
  report: Extract<HostFinishedAttemptReport, { kind: "settled" }>,
): string {
  return report.channel === "completion" ? report.settlement.kind : "derived";
}

/**
 * One caught value from the watch channel, described without quoting a platform
 * message wholesale: the watch port is handed an execution id and no
 * credential, and its failure is a diagnostic — not a channel for arbitrary
 * host text.
 */
export function describeWatchFailure(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}
