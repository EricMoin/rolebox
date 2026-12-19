import { errorText } from "../../utils/error-text.ts";
import type { PendingEffectRecord } from "../ledger/types.ts";
import type {
  OutcomeEffectDivergence,
  OutcomeResumeResult,
} from "../outcome/runtime-contract.ts";
import { dispatchEffectKeyOf } from "../outcome/dispatch-effects.ts";
import { readDispatchRequest } from "../outcome/runtime-readings.ts";
import type { StoreEffectKey } from "../store/records.ts";
import type { GraphControlResult } from "../control/application.ts";
import type { HostDispatchExecution, HostExecutionIdentity } from "./execution-index.ts";
import type {
  HostExecutionObservation,
  HostFinishedAttemptReport,
  OutcomeHostAwaitingCompletion,
  OutcomeHostEffectRefusal,
  OutcomeHostExpiredApproval,
  OutcomeHostRecoveryReport,
  OutcomeHostUnconfirmedExecution,
} from "./outcome-host-types.ts";
import { GraphStore, APPROVAL_DEADLINE_REASON } from "../store/graph-store.ts";
import { readStoreDirectory } from "../store/format.ts";
import { createLogger } from "../../log/index.ts";
import type {
  OutcomeCancelDeliveryEntry,
  OutcomeCancelDeliveryReport,
} from "./cancel-types.ts";
import { describeFinishedAttempt } from "./outcome-host-diagnostics.ts";

const sweepLog = createLogger("graph:host");

/** Maximum entries logged per string-array field in the boot sweep log. */
const SWEEP_LOG_ARRAY_LIMIT = 20;

/**
 * Cap a logged sweep array with an explicit remainder marker while leaving the
 * full recovery report untouched. Arrays within the cap keep their identity.
 */
function capSweepLogArray(values: readonly string[]): readonly string[] {
  if (values.length <= SWEEP_LOG_ARRAY_LIMIT) return values;
  const remaining = values.length - SWEEP_LOG_ARRAY_LIMIT;
  return [...values.slice(0, SWEEP_LOG_ARRAY_LIMIT), `... (${remaining} more)`];
}

/** The event and fields the boot sweep logs once its per-graph loop finished. */
export interface RecoverySweepLog {
  readonly event: "sweep.attention" | "sweep.summary";
  readonly fields: {
    readonly started: readonly string[];
    readonly resumed: readonly string[];
    readonly reexecuted: readonly string[];
    readonly refused: readonly string[];
    readonly effectRefusals: readonly string[];
    readonly divergences: readonly string[];
    readonly completed: readonly string[];
    readonly awaiting: readonly string[];
    readonly controlled: readonly string[];
    readonly stopped: readonly string[];
    readonly failedAttempts: readonly string[];
    readonly cancellations: readonly string[];
    readonly cancelBlocked: readonly string[];
    readonly unconfirmed: readonly string[];
  };
}

export interface RecoveryReportAccumulator {
  recordGraphResult(graphId: string, result: OutcomeResumeResult): boolean;
  recordGraphFailure(graphId: string, error: unknown): void;
  recordControlDeliveries(graphId: string, report: OutcomeCancelDeliveryReport): void;
  recordUnconfirmed(entries: readonly OutcomeHostUnconfirmedExecution[]): void;
  recordSettledRecoveryStop(graphId: string, reason: string): void;
  recordCompleted(graphId: string, attemptId: string, verdict: string): void;
  recordFailedAttempt(graphId: string, nodeId: string, attemptId: string, command: string): void;
  recordControlled(graphId: string, command: string): void;
  recordAwaiting(entry: OutcomeHostAwaitingCompletion): void;
  recordEffectRefusal(entry: OutcomeHostEffectRefusal): void;
  sweepLog(): RecoverySweepLog | undefined;
  report(expiredApprovals: readonly string[], inventoryBlocked?: string): OutcomeHostRecoveryReport;
}

export function createRecoveryReportAccumulator(): RecoveryReportAccumulator {
  const started: string[] = [];
  const resumed: string[] = [];
  const refused: string[] = [];
  const effectRefusals: OutcomeHostEffectRefusal[] = [];
  const divergences: (OutcomeEffectDivergence & { graphId: string })[] = [];
  const completed: string[] = [];
  const awaiting: OutcomeHostAwaitingCompletion[] = [];
  const controlled: string[] = [];
  const stoppedReasons = new Set<string>();
  const failedAttempts: string[] = [];
  const unconfirmed: OutcomeHostUnconfirmedExecution[] = [];
  const cancellations: OutcomeCancelDeliveryEntry[] = [];
  const cancelBlocked: string[] = [];
  const reexecuted: string[] = [];
  let stoppedValues: string[] | undefined;
  const stopped = (): string[] => (stoppedValues ??= [...stoppedReasons]);

  const needsAttention = (): boolean =>
    stopped().length > 0 ||
    refused.length > 0 ||
    effectRefusals.some(refusal => refusal.code !== "control-stopped") ||
    divergences.length > 0 ||
    failedAttempts.length > 0 ||
    awaiting.some(entry => entry.status === "unknown") ||
    unconfirmed.length > 0 ||
    cancelBlocked.length > 0 ||
    cancellations.some(entry => entry.state !== "confirmed");

  return {
    recordGraphResult(graphId, result) {
      if (result.kind === "refused") {
        refused.push(
          graphId + ": " + result.refusals.map((r) => r.code).join(","),
        );
        return false;
      }
      if (result.kind === "started") {
        started.push(graphId + ":" + result.state.planRevision);
      } else if (result.reexecuted !== undefined) {
        // A NEW RUN, minted from a durable trusted order: the
        // previous run is untouched and still readable by its own id.
        reexecuted.push(
          graphId +
          ":" +
          result.reexecuted.fromRunId +
          "->" +
          result.reexecuted.runId,
        );
      } else {
        resumed.push(graphId + ":" + result.state.phase);
      }
      const stop = result.kind === "resumed" ? result.stop ?? result.state.stop : result.state.stop;
      // A `control-stopped` stop record is the state projection of the run
      // control fact the SAME resume reported in `controlled`; recording it as
      // a second, declaration-driven stop would double-name the graph and turn
      // a trusted controlled stop into an attention warning. A control-stopped
      // body with NO control fact (a legacy/manual record) still reports here.
      const controlledStop =
        stop?.reason === "control-stopped" &&
        result.kind === "resumed" &&
        result.control !== undefined;
      if (stop !== undefined && !controlledStop) {
        stoppedReasons.add(graphId + ":" + stop.reason);
        stoppedValues = undefined;
      }
      // A VISITED GRAPH STILL OWES ITS PER-EFFECT FACTS. Every effect the
      // resume would not launch and every row that contradicted the host is
      // carried into the report (and the log below), so "resumed" never hides
      // work that is still pending.
      for (const refusal of result.refusals) {
        effectRefusals.push(Object.freeze({ graphId, ...refusal }));
      }
      for (const divergence of result.divergences) {
        divergences.push(Object.freeze({ graphId, ...divergence }));
      }
      return true;
    },
    recordGraphFailure(graphId, error) {
      refused.push(graphId + ": " + errorText(error));
    },
    recordControlDeliveries(graphId, report) {
      for (const entry of report.entries) cancellations.push(entry);
      if (report.blocked !== undefined) {
        cancelBlocked.push(graphId + ":" + report.blocked);
      }
    },
    recordUnconfirmed(entries) {
      for (const entry of entries) unconfirmed.push(entry);
    },
    recordSettledRecoveryStop(graphId, reason) {
      stoppedReasons.add(graphId + ":" + reason);
      stoppedValues = undefined;
    },
    recordCompleted(graphId, attemptId, verdict) {
      completed.push(graphId + ":" + attemptId + ":" + verdict);
    },
    recordFailedAttempt(graphId, nodeId, attemptId, command) {
      failedAttempts.push(
        graphId + ":" + nodeId + ":" + attemptId + ":" + command,
      );
    },
    recordControlled(graphId, command) {
      controlled.push(graphId + ":" + command);
    },
    recordAwaiting(entry) {
      awaiting.push(entry);
    },
    recordEffectRefusal(entry) {
      effectRefusals.push(entry);
    },
    sweepLog() {
      const attention = needsAttention();
      if (
        started.length === 0 &&
        resumed.length === 0 &&
        reexecuted.length === 0 &&
        refused.length === 0 &&
        effectRefusals.length === 0 &&
        divergences.length === 0 &&
        completed.length === 0 &&
        awaiting.length === 0 &&
        controlled.length === 0 &&
        stopped().length === 0 &&
        failedAttempts.length === 0 &&
        cancellations.length === 0 &&
        cancelBlocked.length === 0 &&
        unconfirmed.length === 0
      ) return undefined;
      return {
        event: attention ? "sweep.attention" : "sweep.summary",
        fields: {
          started: capSweepLogArray(started),
          resumed: capSweepLogArray(resumed),
          reexecuted: capSweepLogArray(reexecuted),
          refused: capSweepLogArray(refused),
          effectRefusals: capSweepLogArray(
            effectRefusals.map((refusal) => refusal.graphId + ":" + refusal.code),
          ),
          divergences: capSweepLogArray(divergences.map(
            (divergence) =>
              divergence.graphId +
              ":" +
              divergence.effectId +
              ":" +
              divergence.local +
              "->" +
              divergence.host,
          )),
          completed: capSweepLogArray(completed),
          awaiting: capSweepLogArray(awaiting.map(
            (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.status,
          )),
          controlled: capSweepLogArray(controlled),
          stopped: capSweepLogArray(stopped()),
          failedAttempts: capSweepLogArray(failedAttempts),
          cancellations: capSweepLogArray(cancellations.map(
            (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.state,
          )),
          cancelBlocked: capSweepLogArray(cancelBlocked),
          unconfirmed: capSweepLogArray(unconfirmed.map(
            (entry) => entry.graphId + ":" + entry.attemptId + ":" + entry.state,
          )),
        },
      };
    },
    report(expiredApprovals, inventoryBlocked) {
      return Object.freeze({
        started: Object.freeze(started),
        resumed: Object.freeze(resumed),
        refused: Object.freeze(refused),
        effectRefusals: Object.freeze(effectRefusals),
        divergences: Object.freeze(divergences),
        completed: Object.freeze(completed),
        awaitingCompletion: Object.freeze(awaiting),
        controlled: Object.freeze(controlled),
        stopped: Object.freeze(stopped()),
        failedAttempts: Object.freeze(failedAttempts),
        unconfirmedExecutions: Object.freeze(unconfirmed),
        cancellations: Object.freeze(cancellations),
        cancelBlocked: Object.freeze(cancelBlocked),
        expiredApprovals: Object.freeze(expiredApprovals),
        reexecuted: Object.freeze(reexecuted),
        ...(inventoryBlocked === undefined ? {} : { storeBlocked: inventoryBlocked }),
      });
    },
  };
}

export interface RecoveryArmedAttemptContext {
  readonly bindingOf: (attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }) => HostExecutionIdentity | undefined;
  readonly observe: (execution: HostExecutionIdentity) => HostExecutionObservation;
  readonly fail: (
    graphId: string,
    nodeId: string,
    attemptId: string,
  ) => Promise<GraphControlResult | undefined>;
  readonly settle: (graphId: string, attemptId: string) => Promise<HostFinishedAttemptReport>;
  readonly recorder: RecoveryReportAccumulator;
}

export async function reconcileRecoveredArmedAttempts(
  graphId: string,
  armed: readonly { readonly nodeId: string; readonly attemptId: string }[],
  context: RecoveryArmedAttemptContext,
): Promise<boolean> {
  let settledDuringRecovery = false;
  for (const node of armed) {
    const attemptId = node.attemptId;
    let execution: HostExecutionIdentity | undefined;
    try {
      execution = context.bindingOf({ graphId, attemptId });
    } catch (error) {
      recordAttemptRefusal(context, graphId, "$.attemptId",
        "outcome-host: the host's execution record for node " +
        JSON.stringify(node.nodeId) +
        " attempt " +
        JSON.stringify(attemptId) +
        " could not be read (" +
        errorText(error) +
        "), so whether that execution finished cannot be established — the attempt " +
        "stays in flight and is reported rather than silently stranded",
      );
      continue;
    }
    if (execution === undefined) {
      // NO EXECUTION ANYBODY CAN NAME. `executionBindingOf` already asked
      // the platform's query port for the same stable effect id, so
      // this is the case where the row never got the confirmation AND the
      // platform did not name one either: the resume above already
      // reported the effect (unsettled, credential-missing, divergence …),
      // and an attempt no fact names cannot be observed, settled, or
      // guessed about. The attempt stays in flight and is reported.
      continue;
    }
    // ONE ATTEMPT'S STORE / PORT / SETTLEMENT FAILURE IS ISOLATED: it is
    // reported as a completion-unsettled refusal naming the failed stage, and
    // the loop continues to the remaining armed attempts instead of aborting
    // the whole graph's recovery.
    let stage: "observe" | "fail" | "settle" = "observe";
    try {
      const observation = context.observe(execution);
      if (observation.kind === "failed") {
        // A FAILED END IS NOT A RUN-LEVEL STOP. The
        // durable failure decision is NODE-SCOPED: it ends ONE attempt. What
        // the RUN's control fact says afterwards is the store's own answer —
        // `runControl` is read back inside the write and reports whatever
        // fact STANDS (absent when this command claimed none) — so ONLY a
        // standing run fact may be reported in `controlled`. Pushing
        // `graph:failure` unconditionally told every reader the whole run had
        // stopped, which is the conflation this branch now ends: an
        // attempt-scoped stop is reported in `failedAttempts`, down to the
        // command that ended it.
        stage = "fail";
        const failure = await context.fail(graphId, node.nodeId, attemptId);
        if (failure?.kind === "applied") {
          const runControl = failure.runControl;
          if (runControl === undefined) {
            context.recorder.recordFailedAttempt(
              graphId,
              node.nodeId,
              attemptId,
              failure.command,
            );
          } else {
            context.recorder.recordControlled(graphId, runControl.command);
          }
        } else {
          context.recorder.recordEffectRefusal(
            Object.freeze({
              graphId,
              code: "completion-unsettled" as const,
              path: "$.executionId",
              message: "The failed execution has no confirmed binding for a durable failure decision",
            }),
          );
        }
        continue;
      }
      if (observation.kind === "running") {
        // STILL RUNNING, SO STILL LISTENED FOR. The durable
        // binding above survives the restart, but nothing subscribes to the
        // execution the dead process was watching: naming it here is what
        // lets a host adapter re-subscribe (or keep re-querying) the
        // platform's own execution instead of waiting for an announcement
        // this process can no longer receive.
        context.recorder.recordAwaiting(
          Object.freeze({
            graphId,
            nodeId: node.nodeId,
            attemptId,
            executionId: execution.executionId,
            ...(execution.taskId === undefined ? {} : { taskId: execution.taskId }),
            status: "running" as const,
            reason:
              "the platform reports host execution " +
              JSON.stringify(execution.executionId) +
              " still running, so its completion is awaited rather than settled",
          }),
        );
        continue;
      }
      if (observation.kind === "unknown") {
        // The fate of a CONFIRMED execution is unknown: it is reported as
        // unsettled AND named for the host to re-subscribe to, because
        // "cannot tell now" must not be rounded into "nothing to watch".
        context.recorder.recordAwaiting(
          Object.freeze({
            graphId,
            nodeId: node.nodeId,
            attemptId,
            executionId: execution.executionId,
            ...(execution.taskId === undefined ? {} : { taskId: execution.taskId }),
            status: "unknown" as const,
            reason: observation.reason,
          }),
        );
        context.recorder.recordEffectRefusal(
          Object.freeze({
            graphId,
            code: "completion-unsettled" as const,
            path: "$.executionId",
            message:
              "outcome-host: confirmed host execution " +
              JSON.stringify(execution.executionId) +
              " for node " +
              JSON.stringify(node.nodeId) +
              " attempt " +
              JSON.stringify(attemptId) +
              " could not be observed (" +
              observation.reason +
              ") — whether it already finished is UNKNOWN, so the attempt stays in " +
              "flight and is reported instead of being settled on a guess",
          }),
        );
        continue;
      }
      // THE ONE ENTRY FOR "THE EXECUTION ENDED": the plan's own
      // pinned completion first, then the outcome the WORKER'S OWN LAST TURN
      // declared. A settlement that RAN and was accepted — through either
      // channel — names the attempt here; anything else is reported below
      // with the entry's own reason, which carries BOTH channels' answers (a
      // refusal, a rejection, a missing reader, a negative last-turn
      // reading), so the block is diagnosable without re-running the sweep.
      stage = "settle";
      const settlement = await context.settle(graphId, attemptId);
      if (settlement.kind === "settled") {
        settledDuringRecovery = true;
        context.recorder.recordCompleted(
          graphId,
          attemptId,
          describeFinishedAttempt(settlement),
        );
        continue;
      }
      if (settlement.kind === "already-settled") {
        settledDuringRecovery = true;
        // The ledger already holds an accepted event for this attempt: the
        // attempt IS settled, so this is a settlement the sweep REPLAYED, not
        // a block. It is named as such instead of being reported unsettled.
        context.recorder.recordCompleted(graphId, attemptId, "already-settled");
        continue;
      }
      context.recorder.recordEffectRefusal(
        Object.freeze({
          graphId,
          code: "completion-unsettled" as const,
          path: "$.attemptId",
          message:
            "outcome-host: the platform reports host execution " +
            JSON.stringify(execution.executionId) +
            " of node " +
            JSON.stringify(node.nodeId) +
            " attempt " +
            JSON.stringify(attemptId) +
            " TERMINAL, but this host could not settle it (" +
            settlement.reason +
            (settlement.refusals.length === 0
              ? ""
              : " [refusals: " +
              settlement.refusals.map((refusal) => refusal.code).join(",") +
              "]") +
            ") — the attempt stays unsettled and is reported",
        }),
      );
    } catch (error) {
      recordAttemptRefusal(
        context,
        graphId,
        stage === "settle" ? "$.attemptId" : "$.executionId",
        "outcome-host: the recovery " + stage + " step for node " +
        JSON.stringify(node.nodeId) +
        " attempt " +
        JSON.stringify(attemptId) +
        " threw (" +
        errorText(error) +
        ") — the attempt stays in flight and is reported rather than stranding the remaining attempts",
      );
    }
  }
  return settledDuringRecovery;
}

function recordAttemptRefusal(
  context: RecoveryArmedAttemptContext,
  graphId: string,
  path: string,
  message: string,
): void {
  try {
    context.recorder.recordEffectRefusal(
      Object.freeze({
        graphId,
        code: "completion-unsettled" as const,
        path,
        message,
      }),
    );
  } catch {
    // A broken recorder must not stop reconciliation of the remaining
    // attempts either; the exception cannot be reported through it.
  }
}

export function unconfirmedExecutionsOf(input: {
  graphId: string;
  planRevision: string;
  unsettledEffects: readonly PendingEffectRecord[];
  readExecution: (effect: StoreEffectKey) => HostDispatchExecution | undefined;
}): OutcomeHostUnconfirmedExecution[] {
  const unconfirmed: OutcomeHostUnconfirmedExecution[] = [];
  for (const effect of input.unsettledEffects) {
    if (effect.kind !== "dispatch") continue;
    let row: HostDispatchExecution | undefined;
    try {
      row = input.readExecution(
        dispatchEffectKeyOf(input.graphId, effect.attemptId),
      );
    } catch (error) {
      // The row is not "absent": it could not be read. Keep the omission out of
      // the silent path — the attempt and effect stay named in the log so the
      // unconfirmed execution does not disappear without a trace.
      sweepLog.warn("outcome-host: reading an execution row for an unconfirmed effect failed", {
        graphId: input.graphId,
        effectId: effect.effectId,
        attemptId: effect.attemptId,
        failure: errorText(error),
      });
      row = undefined;
    }
    if (row === undefined || row.state === "created") continue;
    // The payload is read ONCE through the runtime's own reader, and the node
    // comes from that decoded target so no second, laxer parse of the same row
    // can disagree with it. A payload the reader refused contributes no node id
    // — the attempt and effect still name the external work, so nothing is
    // hidden — and the node is never inferred from an attempt id.
    const reading = readDispatchRequest(effect.payload, {
      graphId: input.graphId,
      planRevision: input.planRevision,
    });
    const nodeId = reading.kind === "ok" ? reading.target.nodeId : undefined;
    unconfirmed.push(
      Object.freeze({
        graphId: input.graphId,
        ...(nodeId === undefined ? {} : { nodeId }),
        attemptId: effect.attemptId,
        effectId: effect.effectId,
        state: row.state,
      }),
    );
  }
  return unconfirmed;
}


/**
 * Expire the approval requests whose deadline passed, one graph at a time.
 *
 * TOTAL beyond validation: store open/read failures and per-graph expiry
 * failures are logged and never abort the boot sweep; already-collected
 * expiries from other graphs are preserved.
 */
export function sweepApprovalDeadlinesOf(input: {
  readonly storeRoot: string;
  readonly sharedStore: GraphStore | undefined;
  readonly at: number;
  readonly inventory: () => { readonly graphIds: readonly string[]; readonly blocked?: string };
}): readonly OutcomeHostExpiredApproval[] {
  if (!Number.isSafeInteger(input.at) || input.at < 0) return Object.freeze([]);
  let store: GraphStore | undefined;
  let owned = false;
  try {
    try {
      if (input.sharedStore !== undefined) {
        store = input.sharedStore;
      } else {
        const reading = readStoreDirectory(input.storeRoot);
        if (reading.kind !== "store" || reading.empty) return Object.freeze([]);
        try {
          store = GraphStore.openFile(input.storeRoot);
        } catch {
          // A store this build cannot open is the INVENTORY's refusal to report
          // (it names the problem); this sweep has nothing it may write.
          return Object.freeze([]);
        }
        owned = true;
      }
    } catch (error) {
      sweepLog.warn("outcome-host: the approval sweep could not read the workspace store", {
        failure: errorText(error),
      });
      return Object.freeze([]);
    }
    const inventory = input.inventory();
    if (inventory.blocked !== undefined) return Object.freeze([]);
    const expired: OutcomeHostExpiredApproval[] = [];
    for (const graphId of inventory.graphIds) {
      try {
        for (const row of store.approvals.expireDueApprovals(
          graphId,
          input.at,
          APPROVAL_DEADLINE_REASON,
        )) {
          expired.push(
            Object.freeze({
              graphId,
              nodeId: row.nodeId,
              attemptId: row.attemptId,
              expiresAt: row.expiresAt,
            }),
          );
        }
      } catch (error) {
        // ONE GRAPH'S FAILURE DOES NOT DISCARD THE OTHERS' EXPIRY RESULTS.
        sweepLog.warn("outcome-host: expiring approval deadlines failed for one graph", {
          graphId,
          failure: errorText(error),
        });
      }
    }
    return Object.freeze(expired);
  } catch (error) {
    sweepLog.warn("outcome-host: the approval deadline sweep failed", {
      failure: errorText(error),
    });
    return Object.freeze([]);
  } finally {
    if (owned && store !== undefined) {
      try {
        store.close();
      } catch {
        // Closing is best effort; the sweep must stay total.
      }
    }
  }
}
