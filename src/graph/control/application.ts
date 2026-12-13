import { errorText } from "../../utils/error-text.ts";
import type { CompiledPlan } from "../compiler/plan.ts";
import type { ApprovalRequestRecord, ControlCommandName } from "../ledger/types.ts";
import { dispatchEffectIdOf } from "../outcome/dispatch-effects.ts";
import { readOutcomeGraphState, type OutcomeGraphState } from "../outcome/graph-state.ts";
import { decodeStoredDefinition } from "../persistence/declared-record.ts";
import { APPROVAL_DEADLINE_REASON, type GraphStore, type GraphStoreTx } from "../store/graph-store.ts";
import type { GraphDefinitionRecord } from "../store/records.ts";
import { isApprovalDecision } from "./approval.ts";
import { applyApprovalCommand } from "./approval-command.ts";
import { refuse, type ControlCommandOutcome, type GraphControlRefused } from "./command-context.ts";
import type { GraphControlPrincipal, GraphControlRequest, GraphControlResult } from "./contracts.ts";
import { applyRetryCommand } from "./retry-command.ts";
import { applyStopCommand } from "./stop-command.ts";

export type {
  GraphControlPrincipal,
  GraphControlRetryCapability,
  GraphControlRequest,
  GraphControlRefusalCode,
  GraphControlRefusal,
  GraphControlAttemptDecision,
  GraphControlSkippedAttempt,
  GraphControlUnconfirmedExecution,
  GraphControlMintedAttempt,
  GraphControlReexecution,
  GraphControlApproval,
  GraphControlAppliedResult,
  GraphControlResult,
} from "./contracts.ts";

class ControlTransactionRefused extends Error {
  constructor(readonly result: GraphControlRefused) {
    super("graph-control: the refused command was rolled back");
    this.name = "ControlTransactionRefused";
  }
}

type ControlPrincipalReading =
  | { readonly kind: "present"; readonly principal: GraphControlPrincipal }
  | { readonly kind: "refused"; readonly result: GraphControlRefused };

/** Validate the trusted principal before any store access or transaction opens. */
function readControlPrincipal(
  graphId: string,
  principal: GraphControlPrincipal | undefined,
): ControlPrincipalReading {
  if (
    typeof principal !== "object" || principal === null ||
    typeof principal.sessionId !== "string" || principal.sessionId.length === 0
  ) {
    return {
      kind: "refused",
      result: refuse(
        graphId,
        "control-principal-absent",
        "$.principal",
        "graph-control refused [control-principal-absent]: the call carries no session " +
        "attribution, so there is no principal to check against the graph's declaring " +
        "invocation — control belongs to the trusted invocation the platform attributed to " +
        "the call, never to a value in the request, and nothing was written",
      ),
    };
  }
  return { kind: "present", principal };
}

function graphUnknownRefusal(graphId: string): GraphControlRefused {
  return refuse(
    graphId,
    "graph-unknown",
    "$.graph_id",
    "graph-control refused [graph-unknown]: the workspace store holds no definition " +
    "for graph " +
    JSON.stringify(graphId) +
    " — a control command is never applied to a graph this store does not know",
  );
}

function definitionUnreadableRefusal(
  graphId: string,
  issues: readonly { readonly code: string; readonly path: string; readonly message: string }[],
): GraphControlRefused {
  return refuse(
    graphId,
    "definition-unreadable",
    "$.graph_id",
    "graph-control refused [definition-unreadable]: the stored definition of graph " +
    JSON.stringify(graphId) +
    " is not one this build can run: " +
    issues
      .map((issue) => "[" + issue.code + "] " + issue.path + ": " + issue.message)
      .join("; "),
  );
}

function declarantUnknownRefusal(graphId: string): GraphControlRefused {
  return refuse(
    graphId,
    "control-declarant-unknown",
    "$.principal",
    "graph-control refused [control-declarant-unknown]: graph " +
    JSON.stringify(graphId) +
    " has no recorded declaring invocation, so there is no principal this store can " +
    "authorize to control it — an unattributed graph is not a graph anyone may stop",
  );
}

function controlNotAuthorizedRefusal(
  graphId: string,
  principalSessionId: string,
  declaringSessionId: string,
): GraphControlRefused {
  return refuse(
    graphId,
    "control-not-authorized",
    "$.principal",
    "graph-control refused [control-not-authorized]: the caller is session " +
    JSON.stringify(principalSessionId) +
    " while graph " +
    JSON.stringify(graphId) +
    " was declared by session " +
    JSON.stringify(declaringSessionId) +
    " — control belongs to the DECLARING principal, never to a dispatched worker and " +
    "never to a caller that merely names the graph",
  );
}

function runNotStartedRefusal(graphId: string): GraphControlRefused {
  return refuse(
    graphId,
    "run-not-started",
    "$.graph_id",
    "graph-control refused [run-not-started]: graph " +
    JSON.stringify(graphId) +
    " holds no run identity — it has never begun an execution, so there is no run to " +
    "control and nothing was written",
  );
}

function runStateMissingRefusal(graphId: string, runId: string): GraphControlRefused {
  return refuse(
    graphId,
    "run-state-unreadable",
    "$.graph_id",
    "graph-control refused [run-state-unreadable]: run " +
    JSON.stringify(runId) +
    " of graph " +
    JSON.stringify(graphId) +
    " has no state snapshot — the run's position cannot be established, so no attempt " +
    "is controlled",
  );
}

function runStateUnreadableRefusal(graphId: string, detail: string): GraphControlRefused {
  return refuse(
    graphId,
    "run-state-unreadable",
    "$.graph_id",
    "graph-control refused [run-state-unreadable]: the run state of graph " +
    JSON.stringify(graphId) +
    " is not this build's state for its plan (" +
    detail +
    ") — nothing was controlled",
  );
}

/**
 * Read-only store-dependent checks used by the tool entry before it answers a
 * call-shape or host-capability refusal (P3-6 / TC-P2-1 follow-up).
 *
 * The entry applies call-shape and capability rules before it can build a
 * `GraphControlRequest` arm, because the union makes those fields required. A
 * refusal for a malformed shape or missing host capability must not bypass the
 * authorization and graph checks that depend on the store, or a caller could
 * probe host capabilities or learn nothing-yet-authorized facts ahead of
 * `control-principal-absent` / `graph-unknown` / `control-declarant-unknown` /
 * `control-not-authorized` / run existence. This function applies the same
 * checks, in the same order and with the same wording, as the transaction path;
 * it writes nothing and never sweeps approvals.
 */
export function preflightGraphControl(
  store: GraphStore,
  graphId: string,
  command: ControlCommandName,
  principalInput: GraphControlPrincipal | undefined,
): GraphControlRefused | undefined {
  const principalReading = readControlPrincipal(graphId, principalInput);
  if (principalReading.kind === "refused") return principalReading.result;
  const principal = principalReading.principal;
  const row: GraphDefinitionRecord | undefined = store.readDefinition(graphId);
  if (row === undefined) return graphUnknownRefusal(graphId);
  const decoded = decodeStoredDefinition(row);
  if (decoded.kind !== "ok") return definitionUnreadableRefusal(graphId, decoded.issues);
  const plan: CompiledPlan = decoded.declared.plan;
  const origin = store.readInvocationOrigin(graphId);
  if (origin === undefined) return declarantUnknownRefusal(graphId);
  if (origin.sessionId !== principal.sessionId && !isApprovalDecision(command)) {
    return controlNotAuthorizedRefusal(graphId, principal.sessionId, origin.sessionId);
  }
  const run = store.runs.readRun(graphId);
  if (run === undefined) return runNotStartedRefusal(graphId);
  const record = store.readGraphState(graphId);
  if (record === undefined) return runStateMissingRefusal(graphId, run.runId);
  try {
    readOutcomeGraphState(record, plan);
  } catch (error) {
    return runStateUnreadableRefusal(graphId, errorText(error));
  }
  return undefined;
}

/** The sole transaction boundary for authorization, command writes and their reports. */
export function applyGraphControl(store: GraphStore, request: GraphControlRequest): GraphControlResult {
  const graphId = request.graphId;
  const principalReading = readControlPrincipal(graphId, request.principal);
  if (principalReading.kind === "refused") return principalReading.result;
  const principal = principalReading.principal;
  try {
    return store.transaction((tx) => {
      const outcome = applyInTransaction(tx, request, principal);
      if (outcome.kind === "refused") throw new ControlTransactionRefused(outcome);
      return outcome.kind === "committed-refusal" ? outcome.result : outcome;
    });
  } catch (error) {
    if (error instanceof ControlTransactionRefused) return error.result;
    throw error;
  }
}

function sweepApprovals(
  tx: GraphStoreTx,
  graphId: string,
  at: number,
): readonly ApprovalRequestRecord[] {
  return tx.approvals?.expireDueApprovals(graphId, at, APPROVAL_DEADLINE_REASON) ?? Object.freeze([]);
}

function applyInTransaction(
  tx: GraphStoreTx,
  request: GraphControlRequest,
  principal: GraphControlPrincipal,
): ControlCommandOutcome {
  const graphId = request.graphId;
  // Acquire the write lock before reads to avoid a shared-to-reserved lock promotion race.
  tx.runs?.lockControlWrite(graphId);

  const row: GraphDefinitionRecord | undefined = tx.readDefinition(graphId);
  if (row === undefined) return graphUnknownRefusal(graphId);
  const decoded = decodeStoredDefinition(row);
  if (decoded.kind !== "ok") return definitionUnreadableRefusal(graphId, decoded.issues);
  const plan: CompiledPlan = decoded.declared.plan;

  const origin = tx.readInvocationOrigin(graphId);
  if (origin === undefined) return declarantUnknownRefusal(graphId);
  const hostFailure = request.hostFailure;
  if (hostFailure !== undefined) {
    const binding = request.attemptId === undefined ? undefined : tx.readExecution({
      graphId, attemptId: request.attemptId, effectId: dispatchEffectIdOf(request.attemptId),
    });
    if (request.command !== "failure" || !request.nodeId || !request.attemptId ||
      binding?.state !== "created" || binding.execution?.executionId !== hostFailure.executionId ||
      binding.execution?.taskId !== hostFailure.taskId ||
      tx.readExecutionObservation(hostFailure.executionId)?.kind !== "failed") {
      return refuse(graphId, "control-not-authorized", "$.hostFailure", "Host failure does not match a confirmed attempt execution");
    }
  }
  if (hostFailure === undefined && origin.sessionId !== principal.sessionId && !isApprovalDecision(request.command)) {
    return controlNotAuthorizedRefusal(graphId, principal.sessionId, origin.sessionId);
  }

  const runs = tx.runs;
  const run = runs?.readRun(graphId);
  if (runs === undefined || run === undefined) return runNotStartedRefusal(graphId);
  const record = tx.readGraphState(graphId);
  if (record === undefined) return runStateMissingRefusal(graphId, run.runId);
  let state: OutcomeGraphState;
  try {
    state = readOutcomeGraphState(record, plan);
  } catch (error) {
    return runStateUnreadableRefusal(graphId, errorText(error));
  }

  const context = {
    tx, runs, graphId, plan, run, state, principal,
    settled: new Set(tx.acceptedEvents(graphId).map((event) => event.attemptId)),
    expiredApprovals: isApprovalDecision(request.command)
      ? Object.freeze([])
      : sweepApprovals(tx, graphId, request.at),
  };
  // The switch is on the REQUEST's own discriminant: each handler then receives
  // the arm the union declares for its command, so the payload it reads is the
  // one the compiler related to `command` — not a spread whose `command` the
  // compiler could no longer tie to the fields beside it.
  switch (request.command) {
    case "retry":
      return applyRetryCommand({ ...context, request });
    case "approval-request":
    case "approve":
    case "reject":
      return applyApprovalCommand({ ...context, request });
    case "failure":
    case "timeout":
    case "cancel":
    case "budget-stop":
      return applyStopCommand({ ...context, request });
    default: {
      const unsupported: never = request;
      throw new Error("graph-control: unsupported command " + String(unsupported));
    }
  }
}
