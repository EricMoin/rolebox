import { errorText } from "../../utils/error-text.ts";
import type { AcceptedEventRecord } from "../ledger/types.ts";
import type { SqliteAcceptanceLedger } from "../ledger/sqlite-ledger.ts";
import type { OutcomeHostDerivedSettlementResult } from "../outcome/runtime.ts";
import { validatorKeyText } from "../outcome/validators.ts";
import type { HostCompletionReport } from "./completion-bridge.ts";
import type { HostExecutionIdentity } from "./execution-index.ts";
import type { RunningGraphRuntime } from "./graph-runtimes.ts";
import {
  boundNodeIdOf,
  describeCompletionMiss,
  readDerivedOutcome,
  unfinishedAttempt,
} from "./outcome-host-diagnostics.ts";
import type {
  HostDerivedOutcomePort,
  HostFinishedAttemptReport,
} from "./outcome-host-types.ts";

export interface HostSettlementDeps {
  readonly runtimeFor: (graphId: string) => Promise<RunningGraphRuntime>;
  readonly releaseRuntime: (running: RunningGraphRuntime) => void;
  /** The plan's own completion channel, invoked under the attempt's attribution. */
  readonly completeOnPlanChannel: (
    graphId: string,
    attemptId: string,
  ) => Promise<HostCompletionReport>;
  readonly executionBindingOf: (attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }) => HostExecutionIdentity | undefined;
  readonly derivedOutcomeOf: HostDerivedOutcomePort | undefined;
  /** The node binding the completion bridge recorded or recovered for the attempt. */
  readonly bindingNodeOf: (attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }) => string | undefined;
  readonly clock: () => number;
  readonly releaseAttemptResources: (
    graphId: string,
    nodeId: string,
    attemptId: string,
  ) => void;
}

/**
 * The three-step finished-attempt settlement used by {@link OutcomeHost}:
 * open the graph runtime, check whether the attempt already settled, ask the
 * plan's own completion channel, then fall back to the worker's last-turn
 * derived channel. Every failure becomes an unsettled report, never a throw.
 */
export async function settleFinishedAttemptThroughChannels(
  graphId: string,
  attemptId: string,
  deps: HostSettlementDeps,
): Promise<HostFinishedAttemptReport> {
  let running: RunningGraphRuntime;
  try {
    running = await deps.runtimeFor(graphId);
  } catch (error) {
    return unfinishedAttempt(attemptId, {
      reason:
        "outcome-host: graph " +
        JSON.stringify(graphId) +
        " could not be opened, so the finished attempt " +
        JSON.stringify(attemptId) +
        " was not settled (" +
        errorText(error) +
        ") — nothing was written and no outcome was fabricated",
    });
  }
  try {
    const already = alreadySettledReport(running.ledger, graphId, attemptId);
    if (already !== undefined) return already;
    return await settleAfterDedup(running, graphId, attemptId, deps);
  } finally {
    deps.releaseRuntime(running);
  }
}

/** Step 2: the ledger's accepted event answers a repeated announcement without writing. */
function alreadySettledReport(
  ledger: SqliteAcceptanceLedger,
  graphId: string,
  attemptId: string,
): HostFinishedAttemptReport | undefined {
  let accepted: AcceptedEventRecord | undefined;
  try {
    accepted = ledger
      .acceptedEvents(graphId)
      .find((event) => event.attemptId === attemptId);
  } catch (error) {
    return unfinishedAttempt(attemptId, {
      reason:
        "outcome-host: the accepted events of graph " +
        JSON.stringify(graphId) +
        " could not be read (" +
        errorText(error) +
        "), so whether attempt " +
        JSON.stringify(attemptId) +
        " already settled could not be established — nothing was written",
    });
  }
  if (accepted === undefined) return undefined;
  return Object.freeze({
    kind: "already-settled" as const,
    attemptId,
    submissionId: accepted.submissionId,
  });
}

/** Steps 3 and 4: ask the plan channel, then try the worker's last-turn channel. */
async function settleAfterDedup(
  running: RunningGraphRuntime,
  graphId: string,
  attemptId: string,
  deps: HostSettlementDeps,
): Promise<HostFinishedAttemptReport> {
  let completion: HostCompletionReport;
  try {
    completion = await deps.completeOnPlanChannel(graphId, attemptId);
  } catch (error) {
    return unfinishedAttempt(attemptId, {
      reason:
        "outcome-host: the plan's own completion channel for attempt " +
        JSON.stringify(attemptId) +
        " of graph " +
        JSON.stringify(graphId) +
        " threw (" +
        errorText(error) +
        ") — nothing was written and the attempt stays unsettled",
    });
  }
  if (completion.kind === "settled" && completion.settlement.kind === "accepted") {
    return Object.freeze({
      kind: "settled" as const,
      attemptId,
      nodeId: completion.nodeId,
      channel: "completion" as const,
      settlement: completion.settlement,
    });
  }
  return settleDerivedChannel(running, graphId, attemptId, completion, deps);
}

/** Step 4: settle the outcome the worker's own last turn declared. */
function settleDerivedChannel(
  running: RunningGraphRuntime,
  graphId: string,
  attemptId: string,
  completion: HostCompletionReport,
  deps: HostSettlementDeps,
): HostFinishedAttemptReport {
  let execution: HostExecutionIdentity | undefined;
  try {
    execution = deps.executionBindingOf({ graphId, attemptId });
  } catch (error) {
    return unfinishedAttempt(attemptId, {
      nodeId: boundNodeIdOf(completion),
      reason:
        "outcome-host: the plan's own completion channel did not settle attempt " +
        JSON.stringify(attemptId) +
        " (" +
        describeCompletionMiss(completion) +
        "), and the host's execution record for it could not be read (" +
        errorText(error) +
        "), so no confirmed execution could authenticate the worker's own last turn — nothing was written",
    });
  }
  if (execution === undefined) {
    return unfinishedAttempt(attemptId, {
      nodeId: boundNodeIdOf(completion),
      reason:
        "outcome-host: the plan's own completion channel did not settle attempt " +
        JSON.stringify(attemptId) +
        " (" +
        describeCompletionMiss(completion) +
        "), and this host holds no CONFIRMED host execution for it, so the worker's own last turn has no execution source to authenticate against — a delivery observation alone is not an outcome and nothing was written",
    });
  }
  const reader = deps.derivedOutcomeOf;
  if (reader === undefined) {
    return unfinishedAttempt(attemptId, {
      nodeId: boundNodeIdOf(completion),
      reason:
        "outcome-host: the plan's own completion channel did not settle attempt " +
        JSON.stringify(attemptId) +
        " (" +
        describeCompletionMiss(completion) +
        "), and this host installs no last-turn reading port (OutcomeHostOptions.derivedOutcomeOf), so the outcome the worker's own last turn may have declared cannot be read — nothing was written",
    });
  }
  const derived = readDerivedOutcome(reader, execution);
  if (derived.kind !== "declared") {
    return unfinishedAttempt(attemptId, {
      nodeId: boundNodeIdOf(completion),
      reason:
        "outcome-host: the plan's own completion channel did not settle attempt " +
        JSON.stringify(attemptId) +
        " (" +
        describeCompletionMiss(completion) +
        "), and the platform's reading of the own last turn of execution " +
        JSON.stringify(execution.executionId) +
        " is " +
        derived.kind.toUpperCase() +
        ": " +
        derived.reason +
        " — the attempt stays unsettled and is reported rather than settled on a guess",
    });
  }
  const nodeId = deps.bindingNodeOf({ graphId, attemptId });
  if (nodeId === undefined) {
    return unfinishedAttempt(attemptId, {
      reason:
        "outcome-host: the own last turn of execution " +
        JSON.stringify(execution.executionId) +
        " declares outcome " +
        JSON.stringify(derived.outcomeId) +
        ", but neither this process nor the host's durable record names the NODE attempt " +
        JSON.stringify(attemptId) +
        " executes, so the declaration cannot be attributed to a node of the plan — nothing was written",
    });
  }
  let settlement: OutcomeHostDerivedSettlementResult;
  try {
    settlement = running.runtime.settleHostDerivedCompletion(
      Object.freeze({
        nodeId,
        attemptId,
        executionId: execution.executionId,
        outcomeId: derived.outcomeId,
        ...(derived.data === undefined ? {} : { data: derived.data }),
        ...(derived.evidenceRefs === undefined
          ? {}
          : { evidenceRefs: derived.evidenceRefs }),
        derivation: derived.derivation,
      }),
      deps.clock(),
    );
  } catch (error) {
    return unfinishedAttempt(attemptId, {
      nodeId,
      reason:
        "outcome-host: the host-derived settlement of the outcome " +
        JSON.stringify(derived.outcomeId) +
        " the worker's own last turn declared for node " +
        JSON.stringify(nodeId) +
        " attempt " +
        JSON.stringify(attemptId) +
        " threw (" +
        errorText(error) +
        ") — nothing was written and the attempt stays unsettled",
    });
  }
  if (settlement.kind === "accepted") {
    deps.releaseAttemptResources(graphId, nodeId, attemptId);
    return Object.freeze({
      kind: "settled" as const,
      attemptId,
      nodeId,
      channel: "derived" as const,
      settlement: settlement.completion,
    });
  }
  if (settlement.kind === "refused") {
    return unfinishedAttempt(attemptId, {
      nodeId,
      reason:
        "outcome-host: the host-derived settlement of the outcome " +
        JSON.stringify(derived.outcomeId) +
        " the worker's own last turn declared for node " +
        JSON.stringify(nodeId) +
        " attempt " +
        JSON.stringify(attemptId) +
        " was REFUSED by the runtime before anything was written",
      refusals: settlement.refusals,
    });
  }
  return unfinishedAttempt(attemptId, {
    nodeId,
    reason:
      settlement.kind === "rejected"
        ? "outcome-host: the outcome " +
        JSON.stringify(derived.outcomeId) +
        " the worker's own last turn declared for node " +
        JSON.stringify(nodeId) +
        " attempt " +
        JSON.stringify(attemptId) +
        " was REJECTED by the node's declared acceptance gates [" +
        settlement.decision.requirements
          .filter((entry) => entry.outcome.kind !== "pass")
          .map((entry) => validatorKeyText(entry.requirement))
          .join(",") +
        "], so no accepted event was written and the attempt stays open"
        : "outcome-host: the host-derived settlement of the outcome " +
        JSON.stringify(derived.outcomeId) +
        " the worker's own last turn declared for node " +
        JSON.stringify(nodeId) +
        " attempt " +
        JSON.stringify(attemptId) +
        " was NOT COMMITTED (" +
        settlement.verdict +
        "): the settlement that stands is another one and this delivery wrote no accepted event",
  });
}
