import type {
  AcceptanceLedgerTx,
  ControlDecisionRecord,
  RunControlLedger,
} from "../ledger/types.ts";
import { STOPPING_CONTROL_COMMANDS } from "../ledger/types.ts";
import { CHILD_RECLAIM_CONTROL_COMMANDS } from "./attempt-lifecycle.ts";
import { confirmCancelledAttemptEffects } from "../outcome/abandoned-effects.ts";
import {
  markCancelRequested,
  recordCancelIntent,
  type OutcomeCancelIntentInput,
  type OutcomeCancelRequestStep,
  type OutcomeExecutionCancelAnswer,
  type OutcomeExecutionCancelProbe,
  type OutcomeExecutionCancellation,
} from "../outcome/cancel.ts";
import { dispatchEffectKeyOf } from "../outcome/dispatch-effects.ts";
import { errorText } from "../../utils/error-text.ts";
import { cancelDeliveryEntry } from "./outcome-host-diagnostics.ts";
import type { HostExecutionIdentity } from "./execution-index.ts";
import type { HostDispatchInvocation } from "./dispatch-host.ts";
import type {
  OutcomeCancelDeliveryEntry,
  OutcomeCancelDeliveryReport,
} from "./cancel-types.ts";
import type { PreparedCancelDelivery } from "./outcome-host-types.ts";

export interface CancelDeliveryLedger {
  runInTransaction<R>(fn: (tx: AcceptanceLedgerTx) => R, mode?: "immediate"): R;
}

/** Ledger surface needed to classify cancel targets: the run/control reads. */
export interface CancelTargetLedger {
  readonly runs: RunControlLedger;
}

export interface CancelTargetDecisions {
  readonly runId: string | undefined;
  readonly targets: readonly ControlDecisionRecord[];
  readonly childReclaimDecisions: readonly ControlDecisionRecord[];
}

export function cancelTargetDecisionsOf(
  ledger: CancelTargetLedger,
  graphId: string,
): CancelTargetDecisions {
  const runs = ledger.runs;
  const runId = runs.readRun(graphId)?.runId;
  // Platform cancel intents cover run stops and attempt timeouts; child-graph
  // reclamation additionally covers attempt failures and retries that supersede
  // a parent attempt and revoke its worker grant.
  const runDecisions = runs
    .controlDecisions(graphId)
    .filter((decision) => runId === undefined || decision.runId === runId);
  const targets = runDecisions.filter(
    (decision) =>
      STOPPING_CONTROL_COMMANDS.includes(decision.command) &&
      decision.command !== "failure",
  );
  const childReclaimDecisions = runDecisions.filter((decision) =>
    CHILD_RECLAIM_CONTROL_COMMANDS.includes(decision.command),
  );
  return { runId, targets, childReclaimDecisions };
}

export function prepareCancelDeliveries(input: {
  ledger: CancelDeliveryLedger;
  graphId: string;
  at: number;
  port: OutcomeExecutionCancellation | undefined;
  targets: readonly ControlDecisionRecord[];
  executionOf: (attemptId: string) => HostExecutionIdentity | undefined;
}): readonly PreparedCancelDelivery[] {
  const prepared: PreparedCancelDelivery[] = [];
  for (const decision of input.targets) {
    let execution: HostExecutionIdentity | undefined;
    try {
      execution = input.executionOf(decision.attemptId);
    } catch (error) {
      // ONE ATTEMPT'S EXECUTION READ FAILING IS REPORTED FOR THAT ATTEMPT and
      // must not abort the delivery of the other targets.
      prepared.push(
        Object.freeze({
          kind: "reported" as const,
          entry: cancelDeliveryEntry(
            input.graphId,
            decision,
            undefined,
            "blocked",
            "the host's execution binding for this attempt could not be read, so nothing " +
            "was handed to the platform and no cancellation was substantiated (" +
            errorText(error) +
            ")",
          ),
        }),
      );
      continue;
    }
    // NO PORT, NO EFFECT ROW. A host that cannot hand the cancel to any platform records
    // nothing on the effect ledger: there is no delivery to resume, the trusted INTENT is
    // already durable as the control decision, and the execution stays visible through its
    // dispatch effect. The report says so per attempt.
    if (input.port === undefined) {
      prepared.push(
        Object.freeze({
          kind: "reported" as const,
          entry: cancelDeliveryEntry(
            input.graphId,
            decision,
            execution,
            "unsupported",
            "this host installs no platform cancel port " +
            "(OutcomeHostOptions.cancelExecution), so the cancel intent was NOT handed to " +
            "any platform and NO cancel effect was recorded: the execution stays visible " +
            "and is not reported as cancelled",
          ),
        }),
      );
      continue;
    }
    const intent: OutcomeCancelIntentInput = Object.freeze({
      graphId: input.graphId,
      nodeId: decision.nodeId,
      attemptId: decision.attemptId,
      reason: decision.reason,
      requestedAt: input.at,
      ...(execution === undefined ? {} : { execution }),
    });
    try {
      // STEP 1 — the durable intent, committed before any platform call.
      input.ledger.runInTransaction((tx) => {
        recordCancelIntent(tx, intent);
      });
    } catch (error) {
      prepared.push(
        Object.freeze({
          kind: "reported" as const,
          entry: cancelDeliveryEntry(
            input.graphId,
            decision,
            execution,
            "blocked",
            "the durable cancel intent could NOT be recorded, so nothing was handed to the " +
            "platform for this attempt and no cancellation was substantiated (" +
            errorText(error) +
            ")",
          ),
        }),
      );
      continue;
    }
    let step: OutcomeCancelRequestStep;
    try {
      // STEP 2 — the request transition, and the durable-state probe.
      step = input.ledger.runInTransaction((tx) =>
        markCancelRequested(tx, input.graphId, decision.attemptId),
      );
    } catch (error) {
      prepared.push(
        Object.freeze({
          kind: "reported" as const,
          entry: cancelDeliveryEntry(
            input.graphId,
            decision,
            execution,
            "blocked",
            "the cancel intent could not be moved to its request step, so the platform was " +
            "not asked and nothing was substantiated (" +
            errorText(error) +
            ")",
          ),
        }),
      );
      continue;
    }
    prepared.push(Object.freeze({ kind: "ready" as const, decision, execution, step, port: input.port }));
  }
  return prepared;
}

export function deliverPreparedCancels(input: {
  ledger: CancelDeliveryLedger;
  graphId: string;
  prepared: readonly PreparedCancelDelivery[];
  originOf: (graphId: string) => HostDispatchInvocation | undefined;
  /**
   * Epoch milliseconds this delivery is recorded at, used for the budget
   * release when a confirmation (or its replay) closes the abandoned effects.
   * Defaults to the decision's `decidedAt` for callers without a clock.
   */
  at?: number;
}): Promise<readonly OutcomeCancelDeliveryEntry[]> {
  // STEPS 3/4 — ask the platform for every attempt whose cancel is not already confirmed, and
  // record ONLY a substantiated confirmation. The asks overlap; the entries keep decision order.
  return Promise.all(input.prepared.map((item) => deliverPreparedCancel(input, item)));
}

/** Deliver one prepared item inside its own error boundary so one failure never rejects the batch. */
async function deliverPreparedCancel(
  input: {
    ledger: CancelDeliveryLedger;
    graphId: string;
    originOf: (graphId: string) => HostDispatchInvocation | undefined;
    at?: number;
  },
  item: PreparedCancelDelivery,
): Promise<OutcomeCancelDeliveryEntry> {
  if (item.kind === "reported") return item.entry;
  try {
    return await deliverReadyCancel(input, item);
  } catch (error) {
    // A SINGLE ITEM'S UNEXPECTED FAILURE BECOMES THAT ITEM'S BLOCKED RESULT;
    // it never rejects the batch and discards the other attempts' answers.
    return cancelDeliveryEntry(
      input.graphId,
      item.decision,
      item.execution,
      "blocked",
      "delivering this attempt's cancel failed before a platform confirmation was " +
      "substantiated (" +
      errorText(error) +
      ")",
    );
  }
}

/** Steps 3/4 for one ready cancel: probe the platform and record only confirmed outcomes. */
async function deliverReadyCancel(
  input: {
    ledger: CancelDeliveryLedger;
    graphId: string;
    originOf: (graphId: string) => HostDispatchInvocation | undefined;
    at?: number;
  },
  item: Extract<PreparedCancelDelivery, { kind: "ready" }>,
): Promise<OutcomeCancelDeliveryEntry> {
  const ask = item.port;
  if (item.step.kind === "already-confirmed") {
    // A REPLAYED CONFIRMATION STILL CLOSES THE ABANDONED EFFECTS. A previous
    // delivery (or an older build) may have recorded the confirmed cancel
    // while leaving its dispatch effect unsettled; closing it here is
    // idempotent and never re-asks the platform or rewinds the fact.
    const replayNote = confirmCancelDurabilityNote(input, item.decision, false);
    return cancelDeliveryEntry(
      input.graphId,
      item.decision,
      item.execution,
      "confirmed",
      "the durable cancel effect is done: a previous delivery recorded the platform's " +
      "confirmation for this attempt, so the platform was not asked again and the fact " +
      "was not rewound" + replayNote,
    );
  }
  const foreign =
    item.step.kind === "unexpected-terminal"
      ? " (the durable cancel effect is terminal '" +
      item.step.status +
      "', a terminal non-confirmation: the host closes an unconfirmed cancel " +
      "failed once it observes the execution ended, and a terminal row is " +
      "NEVER read as a confirmation)"
      : "";
  let invocation: HostDispatchInvocation | undefined;
  try {
    invocation = input.originOf(input.graphId);
  } catch (error) {
    return cancelDeliveryEntry(
      input.graphId,
      item.decision,
      item.execution,
      "blocked",
      "the graph's recorded invocation origin could not be read, so the platform was " +
      "NOT asked and no cancellation was substantiated (" +
      errorText(error) +
      ")" +
      foreign,
    );
  }
  const probe: OutcomeExecutionCancelProbe = Object.freeze({
    effect: dispatchEffectKeyOf(input.graphId, item.decision.attemptId),
    nodeId: item.decision.nodeId,
    reason: item.decision.reason,
    ...(invocation === undefined ? {} : { invocation }),
    ...(item.execution === undefined ? {} : { execution: item.execution }),
  });
  let answer: OutcomeExecutionCancelAnswer;
  try {
    answer = await ask.cancel(probe);
  } catch (error) {
    answer = Object.freeze({
      kind: "unsupported" as const,
      reason:
        "the platform cancel port threw, so nothing was substantiated and the execution " +
        "stays visible (" +
        errorText(error) +
        ")",
    });
  }
  if (answer.kind !== "confirmed") {
    return cancelDeliveryEntry(
      input.graphId,
      item.decision,
      item.execution,
      answer.kind,
      unconfirmedCancelReason(answer, foreign),
    );
  }
  const durability = confirmCancelDurabilityNote(input, item.decision, true);
  return cancelDeliveryEntry(
    input.graphId,
    item.decision,
    item.execution,
    "confirmed",
    "the platform substantiated the cancellation: " + answer.reason + durability,
  );
}

/** The reason one non-confirmed cancel answer is reported with. */
function unconfirmedCancelReason(
  answer: Exclude<OutcomeExecutionCancelAnswer, { readonly kind: "confirmed" }>,
  foreign: string,
): string {
  if (answer.kind === "requested") {
    return (
      "the platform was handed the cancel and has NOT confirmed it: " +
      answer.reason +
      foreign +
      "; the execution stays visible and unsettled"
    );
  }
  return (
    "the platform offers no cancellation surface for this execution: " +
    answer.reason +
    foreign
  );
}

/**
 * Record the platform's confirmation atomically: cancel -> `done`, dispatch ->
 * `failed`, reservation released — the attempt's abandoned effects close with
 * the confirmed fact, so a confirmed cancellation never leaves an orphan
 * pending dispatch effect behind. Returns the note appended to the entry's
 * reason when the durable write could not record the cancel confirmation.
 */
function confirmCancelDurabilityNote(
  input: {
    readonly ledger: CancelDeliveryLedger;
    readonly graphId: string;
    readonly at?: number;
  },
  decision: ControlDecisionRecord,
  noteCancelRefusal: boolean,
): string {
  try {
    const result = input.ledger.runInTransaction((tx) =>
      confirmCancelledAttemptEffects(tx, {
        graphId: input.graphId,
        runId: decision.runId,
        nodeId: decision.nodeId,
        attemptId: decision.attemptId,
        // The release is stamped at the delivery/confirmation time (the same
        // clock the host's finalize path uses), never at the earlier decision
        // time; direct callers without a clock fall back to decidedAt.
        at: input.at ?? decision.decidedAt,
      }),
    );
    if (
      noteCancelRefusal &&
      (result.cancel.kind === "refused" || result.cancel.kind === "missing")
    ) {
      return " (the durable cancel effect answered '" + result.cancel.kind + "' to the confirmation)";
    }
    return "";
  } catch (error) {
    return (
      " (recording the confirmation on the cancel effect failed: " +
      errorText(error) +
      ")"
    );
  }
}

export function blockedCancelDeliveryReport(
  graphId: string,
  error: unknown,
): OutcomeCancelDeliveryReport {
  return Object.freeze({
    graphId,
    entries: Object.freeze([]),
    blocked: errorText(error),
  });
}

export function emptyCancelDeliveryReport(
  graphId: string,
  runId: string | undefined,
): OutcomeCancelDeliveryReport {
  return Object.freeze({
    graphId,
    ...(runId === undefined ? {} : { runId }),
    entries: Object.freeze([]),
  });
}

/** One decision's child-reclaim target, with the execution binding read in isolation. */
export interface CancelReclaimAttempt {
  readonly execution?: HostExecutionIdentity;
  readonly reason: string;
}

/**
 * Resolve the child-reclaim targets of one graph's control decisions.
 *
 * Each binding read is isolated: an unreadable binding for one decision is
 * reported in `failures` and skipped, so the remaining decisions still cascade.
 */
export function resolveCancelReclaimAttempts(
  decisions: readonly ControlDecisionRecord[],
  executionOf: (attemptId: string) => HostExecutionIdentity | undefined,
): {
  readonly attempts: readonly CancelReclaimAttempt[];
  readonly failures: readonly string[];
} {
  const attempts: CancelReclaimAttempt[] = [];
  const failures: string[] = [];
  for (const decision of decisions) {
    let execution: HostExecutionIdentity | undefined;
    try {
      execution = executionOf(decision.attemptId);
    } catch (error) {
      failures.push(
        "the execution binding of attempt " +
        JSON.stringify(decision.attemptId) +
        " could not be read, so its child-graph cascade was skipped (" +
        errorText(error) +
        ")",
      );
      continue;
    }
    attempts.push(
      Object.freeze({
        ...(execution === undefined ? {} : { execution }),
        reason: decision.reason,
      }),
    );
  }
  return Object.freeze({
    attempts: Object.freeze(attempts),
    failures: Object.freeze(failures),
  });
}

export function completedCancelDeliveryReport(
  graphId: string,
  runId: string | undefined,
  entries: readonly OutcomeCancelDeliveryEntry[],
  blocked?: string,
): OutcomeCancelDeliveryReport {
  return Object.freeze({
    graphId,
    ...(runId === undefined ? {} : { runId }),
    entries: Object.freeze([...entries]),
    ...(blocked === undefined ? {} : { blocked }),
  });
}
