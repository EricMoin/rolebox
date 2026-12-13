import { createLogger } from "../../log/index.ts";
import { errorText } from "../../utils/error-text.ts";
import { applyGraphControl } from "../control/application.ts";
import type { ControlDecisionRecord } from "../ledger/types.ts";
import type { OutcomeCancelDeliveryReport } from "./cancel-types.ts";
import type { HostDispatchInvocation } from "./dispatch-host.ts";
import type { HostExecutionIdentity } from "./execution-index.ts";
import type { RunningGraphRuntime } from "./graph-runtimes.ts";
import { GraphStore } from "../store/graph-store.ts";
import { CHILD_RECLAIM_CONTROL_COMMANDS, classifyChildGraphLifecycle } from "./attempt-lifecycle.ts";
import {
  blockedCancelDeliveryReport,
  cancelTargetDecisionsOf,
  completedCancelDeliveryReport,
  deliverPreparedCancels,
  prepareCancelDeliveries,
  resolveCancelReclaimAttempts,
  type CancelReclaimAttempt,
} from "./outcome-host-cancel.ts";
import type { HostInvocationOrigins } from "./invocation-origins.ts";
import type { OutcomeCancelDeliveryOptions } from "./outcome-host-types.ts";
import type { OutcomeExecutionCancellation } from "../outcome/cancel.ts";

const log = createLogger("graph:host");

export interface HostCancelCoordinatorOptions {
  readonly storeRoot: string;
  readonly sharedStore: GraphStore | undefined;
  readonly clock: () => number;
  readonly cancelExecution: OutcomeExecutionCancellation | undefined;
  readonly origins: HostInvocationOrigins;
  readonly executionBindingOf: (attempt: {
    readonly graphId: string;
    readonly attemptId: string;
  }) => HostExecutionIdentity | undefined;
  readonly hasWorkerDerivation: () => boolean;
  readonly workerSessionFor: (execution: HostExecutionIdentity) => string | undefined;
  readonly runtimeFor: (graphId: string) => Promise<RunningGraphRuntime>;
  readonly releaseRuntime: (running: RunningGraphRuntime) => void;
  readonly releaseControlTerminatedAttempts: (graphId: string) => Promise<void>;
  readonly originOf: (graphId: string) => HostDispatchInvocation | undefined;
}

/**
 * Cancellation coordinator for {@link OutcomeHost}: turns durable control
 * decisions into platform cancel deliveries and cascades parent-attempt
 * termination into child graphs.
 *
 * Every stage is error-boundaried: failures become structured blocked reports
 * or blocked notes carried alongside established entries, never rejections that
 * discard already-delivered results or abort recovery.
 */
export class HostCancelCoordinator {
  constructor(private readonly options: HostCancelCoordinatorOptions) {}

  async deliverCancelIntents(
    graphId: string,
    options: OutcomeCancelDeliveryOptions = {},
    visited: Set<string> = new Set(),
  ): Promise<OutcomeCancelDeliveryReport> {
    visited.add(graphId);
    const at = options.at ?? this.options.clock();
    let running: RunningGraphRuntime;
    try {
      running = await this.options.runtimeFor(graphId);
    } catch (error) {
      return blockedCancelDeliveryReport(graphId, error);
    }
    const ledger = running.ledger;
    try {
      let decisions;
      try {
        decisions = cancelTargetDecisionsOf(ledger, graphId);
      } catch (error) {
        return blockedCancelDeliveryReport(graphId, error);
      }
      const { runId, targets, childReclaimDecisions } = decisions;
      const blockedNotes: string[] = [];
      if (targets.length === 0) {
        if (childReclaimDecisions.length > 0) {
          await this.cascadeReclaimDecisions(
            graphId,
            childReclaimDecisions,
            options,
            visited,
            blockedNotes,
          );
        }
        return completedCancelDeliveryReport(
          graphId,
          runId,
          [],
          blockedNotes.length === 0 ? undefined : blockedNotes.join("; "),
        );
      }
      let prepared;
      try {
        prepared = prepareCancelDeliveries({
          ledger,
          graphId,
          at,
          port: this.options.cancelExecution,
          targets,
          executionOf: (attemptId) =>
            this.options.executionBindingOf({ graphId, attemptId }),
        });
      } catch (error) {
        return blockedCancelDeliveryReport(graphId, error);
      }
      let entries;
      try {
        entries = await deliverPreparedCancels({
          ledger,
          graphId,
          prepared,
          originOf: (targetGraphId) => this.options.originOf(targetGraphId),
        });
      } catch (error) {
        return completedCancelDeliveryReport(
          graphId,
          runId,
          [],
          "delivering prepared cancel intents failed (" + errorText(error) + ")",
        );
      }
      if (childReclaimDecisions.length > 0) {
        await this.cascadeReclaimDecisions(
          graphId,
          childReclaimDecisions,
          options,
          visited,
          blockedNotes,
        );
      }
      return completedCancelDeliveryReport(
        graphId,
        runId,
        entries,
        blockedNotes.length === 0 ? undefined : blockedNotes.join("; "),
      );
    } finally {
      this.options.releaseRuntime(running);
    }
  }

  async reclaimChildrenForGraph(graphId: string): Promise<void> {
    if (!this.options.hasWorkerDerivation()) return;
    let running: RunningGraphRuntime;
    try {
      running = await this.options.runtimeFor(graphId);
    } catch {
      return;
    }
    const ledger = running.ledger;
    try {
      let decisions: readonly ControlDecisionRecord[];
      try {
        const runId = ledger.runs.readRun(graphId)?.runId;
        decisions = ledger.runs
          .controlDecisions(graphId)
          .filter(
            (decision) =>
              CHILD_RECLAIM_CONTROL_COMMANDS.includes(decision.command) &&
              (runId === undefined || decision.runId === runId),
          );
      } catch {
        return;
      }
      if (decisions.length === 0) return;
      const resolved = resolveCancelReclaimAttempts(
        decisions,
        (attemptId) => this.options.executionBindingOf({ graphId, attemptId }),
      );
      if (resolved.failures.length > 0) {
        log.warn("outcome-host: one or more child-reclaim bindings could not be read", {
          graphId,
          failures: resolved.failures.join("; "),
        });
      }
      if (resolved.attempts.length === 0) return;
      const notes = await this.cascadeCancelForAttempts(
        graphId,
        resolved.attempts,
        {},
        new Set([graphId]),
      );
      if (notes.length > 0) {
        log.warn("outcome-host: child-graph cascade reported blocked steps", {
          graphId,
          notes: notes.join("; "),
        });
      }
    } catch (error) {
      log.warn("outcome-host: reclaiming child graphs failed", {
        graphId,
        failure: errorText(error),
      });
    } finally {
      this.options.releaseRuntime(running);
    }
  }

  private async cascadeReclaimDecisions(
    graphId: string,
    decisions: readonly ControlDecisionRecord[],
    options: OutcomeCancelDeliveryOptions,
    visited: Set<string>,
    notes: string[],
  ): Promise<void> {
    let resolved: ReturnType<typeof resolveCancelReclaimAttempts>;
    try {
      resolved = resolveCancelReclaimAttempts(
        decisions,
        (attemptId) => this.options.executionBindingOf({ graphId, attemptId }),
      );
    } catch (error) {
      notes.push("resolving child-reclaim attempts failed (" + errorText(error) + ")");
      return;
    }
    notes.push(...resolved.failures);
    if (resolved.attempts.length === 0) return;
    try {
      const cascadeNotes = await this.cascadeCancelForAttempts(
        graphId,
        resolved.attempts,
        options,
        visited,
      );
      notes.push(...cascadeNotes);
    } catch (error) {
      notes.push("cascading child-graph cancellation failed (" + errorText(error) + ")");
      log.warn("outcome-host: cascading child-graph cancellation failed", {
        graphId,
        failure: errorText(error),
      });
    }
  }

  private async cascadeCancelForAttempts(
    parentGraphId: string,
    attempts: readonly CancelReclaimAttempt[],
    options: OutcomeCancelDeliveryOptions,
    visited: Set<string>,
  ): Promise<readonly string[]> {
    const notes: string[] = [];
    if (!this.options.hasWorkerDerivation() || attempts.length === 0) return notes;
    const at = options.at ?? this.options.clock();
    let store: GraphStore | undefined;
    let owned = false;
    try {
      if (this.options.sharedStore !== undefined) {
        store = this.options.sharedStore;
      } else {
        store = GraphStore.openFile(this.options.storeRoot);
        owned = true;
      }
    } catch (error) {
      const note =
        "the child-graph cascade could not open the workspace store (" + errorText(error) + ")";
      notes.push(note);
      log.warn("outcome-host: child-graph cascade could not open the workspace store", {
        parentGraphId,
        failure: errorText(error),
      });
      return Object.freeze(notes);
    }
    if (store === undefined) return Object.freeze(notes);
    const cascadeStore = store;
    try {
      let childGraphIds: readonly string[];
      try {
        childGraphIds = this.options.origins.graphIds();
      } catch (error) {
        const note =
          "the child-graph cascade could not list declared graphs (" + errorText(error) + ")";
        notes.push(note);
        log.warn("outcome-host: child-graph cascade could not list declared graphs", {
          parentGraphId,
          failure: errorText(error),
        });
        return Object.freeze(notes);
      }
      const cascaded: string[] = [];
      for (const { execution, reason } of attempts) {
        if (!execution) continue;
        let workerSessionId: string | undefined;
        try {
          workerSessionId = this.options.workerSessionFor(execution);
        } catch (error) {
          notes.push(
            "the worker session of execution " +
              JSON.stringify(execution.executionId) +
              " could not be derived (" +
              errorText(error) +
              "), so its child-graph cascade was skipped",
          );
          continue;
        }
        if (!workerSessionId) continue;
        for (const childGraphId of childGraphIds) {
          if (visited.has(childGraphId)) continue;
          try {
            if (this.options.origins.get(childGraphId)?.sessionId !== workerSessionId) continue;
          } catch (error) {
            notes.push(
              "the origin of child graph " +
                JSON.stringify(childGraphId) +
                " could not be read (" +
                errorText(error) +
                "), so it was skipped",
            );
            continue;
          }
          visited.add(childGraphId);
          try {
            const lifecycle = classifyChildGraphLifecycle(cascadeStore, childGraphId);
            if (
              lifecycle === "unstarted" ||
              lifecycle === "complete" ||
              lifecycle === "unreadable"
            ) {
              continue;
            }
            if (lifecycle === "stopped") {
              cascaded.push(childGraphId);
              continue;
            }
            const applied = applyGraphControl(cascadeStore, {
              graphId: childGraphId,
              command: "cancel",
              principal: { sessionId: workerSessionId },
              reason: `Parent graph ${parentGraphId} stopped: ${reason}`,
              at,
            });
            if (
              applied.kind === "applied" ||
              classifyChildGraphLifecycle(cascadeStore, childGraphId) === "stopped"
            ) {
              cascaded.push(childGraphId);
            }
          } catch (error) {
            log.warn("outcome-host: cascade cancel of child graph failed", {
              parentGraphId,
              childGraphId,
              error: errorText(error),
            });
          }
        }
      }
      for (const childGraphId of cascaded) {
        try {
          await this.options.releaseControlTerminatedAttempts(childGraphId);
          const childReport = await this.deliverCancelIntents(childGraphId, options, visited);
          if (childReport.blocked !== undefined) {
            notes.push(childGraphId + ": " + childReport.blocked);
          }
        } catch (error) {
          notes.push(
            "cascade cancel delivery for child graph " +
              JSON.stringify(childGraphId) +
              " failed (" +
              errorText(error) +
              ")",
          );
          log.warn("outcome-host: cascade cancel delivery for child graph failed", {
            parentGraphId,
            childGraphId,
            error: errorText(error),
          });
        }
      }
    } finally {
      if (owned) {
        try {
          cascadeStore.close();
        } catch (error) {
          log.warn("outcome-host: closing the cascade store failed", {
            parentGraphId,
            failure: errorText(error),
          });
        }
      }
    }
    return Object.freeze(notes);
  }
}
