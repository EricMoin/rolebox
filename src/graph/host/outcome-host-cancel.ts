import type {
  AcceptanceLedgerTx,
  ControlDecisionRecord,
  RunControlLedger,
} from "../ledger/types.ts";
import { STOPPING_CONTROL_COMMANDS } from "../ledger/types.ts";
import { CHILD_RECLAIM_CONTROL_COMMANDS } from "./attempt-lifecycle.ts";
import {
  confirmCancelIntent,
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

export interface CancelTargetDecisions {
  readonly runId: string | undefined;
  readonly targets: readonly ControlDecisionRecord[];
  readonly childReclaimDecisions: readonly ControlDecisionRecord[];
}

export function cancelTargetDecisionsOf(
  ledger: CancelDeliveryLedger,
  graphId: string,
): CancelTargetDecisions {
  const runs = (ledger as CancelDeliveryLedger & { readonly runs: RunControlLedger }).runs;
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
    const execution = input.executionOf(decision.attemptId);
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
}): Promise<readonly OutcomeCancelDeliveryEntry[]> {
  // STEPS 3/4 — ask the platform for every attempt whose cancel is not already confirmed, and
  // record ONLY a substantiated confirmation. The asks overlap; the entries keep decision order.
  return Promise.all(
    input.prepared.map(async (item): Promise<OutcomeCancelDeliveryEntry> => {
      if (item.kind === "reported") return item.entry;
      const ask = item.port;
      if (item.step.kind === "already-confirmed") {
        return cancelDeliveryEntry(
          input.graphId,
          item.decision,
          item.execution,
          "confirmed",
          "the durable cancel effect is done: a previous delivery recorded the platform's " +
          "confirmation for this attempt, so the platform was not asked again and the fact " +
          "was not rewound",
        );
      }
      const foreign =
        item.step.kind === "unexpected-terminal"
          ? " (the durable cancel effect is terminal '" +
          item.step.status +
          "', a state this build never writes for a cancel — it is NOT read as a confirmation)"
          : "";
      const invocation = input.originOf(input.graphId);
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
          (answer.kind === "requested"
            ? "the platform was handed the cancel and has NOT confirmed it: "
            : "the platform offers no cancellation surface for this execution: ") +
          answer.reason +
          foreign +
          (answer.kind === "requested"
            ? "; the execution stays visible and unsettled"
            : ""),
        );
      }
      let durability = "";
      try {
        const verdict = input.ledger.runInTransaction((tx) =>
          confirmCancelIntent(tx, input.graphId, item.decision.attemptId),
        );
        if (verdict.kind === "refused" || verdict.kind === "missing") {
          durability =
            " (the durable cancel effect answered '" + verdict.kind + "' to the confirmation)";
        }
      } catch (error) {
        durability =
          " (recording the confirmation on the cancel effect failed: " +
          errorText(error) +
          ")";
      }
      return cancelDeliveryEntry(
        input.graphId,
        item.decision,
        item.execution,
        "confirmed",
        "the platform substantiated the cancellation: " + answer.reason + durability,
      );
    }),
  );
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

export function completedCancelDeliveryReport(
  graphId: string,
  runId: string | undefined,
  entries: readonly OutcomeCancelDeliveryEntry[],
): OutcomeCancelDeliveryReport {
  return Object.freeze({
    graphId,
    ...(runId === undefined ? {} : { runId }),
    entries: Object.freeze(entries),
  });
}
