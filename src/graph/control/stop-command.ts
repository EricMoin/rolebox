/**
 * The STOP commands of the trusted control entry.
 *
 * TWO SCOPES, ONE PREDICATE (P3 item 1). `RUN_WIDE_COMMANDS` is the scope rule:
 * `cancel` and `budget-stop` end the RUN — they claim its control fact, so no
 * submission settles anywhere in it — while `failure` and `timeout` end ONE
 * ATTEMPT. A node-scoped stop records its decision on the attempt it names and
 * claims nothing else: the run keeps executing, its siblings stay in flight,
 * their results still settle and the successors they arm are still dispatched.
 * Only a run-wide command ends the run; a node-scoped stop ends one attempt,
 * and that attempt is carried forward by a node-scoped `retry` (which mints a
 * successor) or closed by a run-wide `cancel`/`budget-stop`.
 */
import type { ControlCommandName, RunControlRecord } from "../ledger/types.ts";
import { stopRunForControl } from "../outcome/control-stop.ts";
import { dispatchEffectIdOf } from "../outcome/dispatch-effects.ts";
import { stateRecordOf } from "../outcome/state-codec.ts";
import { principalOf, refuse, resolveNodeTarget, runWideCommandNamedNodeRefusal, type ControlCommandContext } from "./command-context.ts";
import type { GraphControlAttemptDecision, GraphControlResult, GraphControlSkippedAttempt } from "./contracts.ts";
import { budgetReportField, unconfirmedExecutionsOf } from "./reports.ts";

export type StopCommandName = "cancel" | "budget-stop" | "failure" | "timeout";
const RUN_WIDE_COMMANDS: ReadonlySet<ControlCommandName> = new Set(["cancel", "budget-stop"]);

export function applyStopCommand(ctx: ControlCommandContext<StopCommandName>): GraphControlResult {
  const { tx, runs, graphId, plan, run, state, settled, request, principal, expiredApprovals } = ctx;
  const hostFailure = request.hostFailure;
  // THE SCOPE PREDICATE, read once: whether this command ends the RUN (and so
  // claims its control fact) or only the ATTEMPT it names.
  const claimsRun = RUN_WIDE_COMMANDS.has(request.command);
  const targets: { readonly nodeId: string; readonly attemptId: string }[] = [];
  const skipped: GraphControlSkippedAttempt[] = [];

  if (claimsRun) {
    if (request.nodeId !== undefined || request.attemptId !== undefined) {
      return runWideCommandNamedNodeRefusal(graphId, request.command);
    }
    for (const node of state.nodes) {
      // A run-wide command targets every node whose attempt is still the run's
      // in-flight work. A node a PREVIOUS run-wide command already cancelled is
      // included so a repeated command REPLAYS its decision instead of finding
      // no target — the attempt keeps its one control fact either way.
      if (
        (node.status !== "dispatched" && node.status !== "cancelled") ||
        node.attemptId === undefined
      ) {
        continue;
      }
      if (settled.has(node.attemptId)) {
        skipped.push(
          Object.freeze({
            nodeId: node.nodeId,
            attemptId: node.attemptId,
            code: "attempt-already-settled" as const,
            message:
              "node " +
              node.nodeId +
              " attempt " +
              node.attemptId +
              " already settled through the acceptance core, so it is not cancelled — its " +
              "accepted result stands unchanged",
          }),
        );
        continue;
      }
      targets.push({ nodeId: node.nodeId, attemptId: node.attemptId });
    }
  } else {
    const target = resolveNodeTarget({
      graphId,
      state,
      settled,
      nodeId: request.nodeId,
      attemptId: request.attemptId,
      command: request.command,
    });
    if (target.kind === "refused") return target.result;
    targets.push({ nodeId: target.nodeId, attemptId: target.attemptId });
  }

  const decidedBy = principalOf(principal);
  const decided: GraphControlAttemptDecision[] = [];
  let runControl: RunControlRecord | undefined;
  for (const target of targets) {
    const written = runs.writeControlDecision({
      decision: Object.freeze({
        graphId,
        runId: run.runId,
        nodeId: target.nodeId,
        attemptId: target.attemptId,
        command: request.command,
        reason: request.reason,
        decidedAt: request.at,
        decidedBy,
      }),
      // ONLY A RUN-WIDE COMMAND CLAIMS THE RUN. A `failure` or a `timeout` ends
      // the ATTEMPT it names and nothing else, exactly as a node-scoped `retry`
      // supersedes one attempt: claiming the run's control fact here would make
      // every SIBLING attempt unsettleable for a stop nobody issued. The write
      // still records the decision, and its answer reports whatever run fact
      // already stands (an earlier run-wide command, or none).
      ...(claimsRun
        ? {
          runControl: Object.freeze({
            graphId,
            runId: run.runId,
            command: request.command,
            reason: request.reason,
            decidedAt: request.at,
            decidedBy,
          }),
        }
        : {}),
    });
    if (written.kind === "settled") {
      // The entry point rolls back earlier targets and the run fact when any
      // decisive write refuses the command.
      return refuse(
        graphId,
        "attempt-already-settled",
        "$.node_id",
        "graph-control refused [attempt-already-settled]: node " +
        JSON.stringify(target.nodeId) +
        " attempt " +
        JSON.stringify(target.attemptId) +
        " settled through the acceptance core while this command was being applied, so " +
        JSON.stringify(request.command) +
        " is not recorded for it and nothing was written — re-issue the command for the " +
        "attempts still in flight",
      );
    }
    if (written.kind === "conflict") {
      // An existing decision on one attempt must not block cancellation of the
      // rest of a fan-out. Keep that decision and report the attempt as skipped.
      if (claimsRun) {
        skipped.push(
          Object.freeze({
            nodeId: target.nodeId,
            attemptId: target.attemptId,
            code: "control-already-decided" as const,
            message:
              "node " +
              target.nodeId +
              " attempt " +
              target.attemptId +
              " already carries the control command " +
              JSON.stringify(written.existing.command) +
              " (" +
              written.existing.reason +
              "), so " +
              JSON.stringify(request.command) +
              " is not recorded over it — the attempt keeps its own fact and is " +
              "reported as skipped while the command applies to the rest of the run",
          }),
        );
        continue;
      }
      return refuse(
        graphId,
        "control-already-decided",
        "$.attempt_id",
        "graph-control refused [control-already-decided]: node " +
        JSON.stringify(target.nodeId) +
        " attempt " +
        JSON.stringify(target.attemptId) +
        " already carries the control command " +
        JSON.stringify(written.existing.command) +
        " (" +
        written.existing.reason +
        "), so " +
        JSON.stringify(request.command) +
        " is not recorded over it — one attempt carries at most one control fact",
      );
    }
    runControl = written.runControl ?? runControl;
    decided.push(
      Object.freeze({
        nodeId: target.nodeId,
        attemptId: target.attemptId,
        decision: written.decision,
        replayed: written.kind === "replayed",
      }),
    );
  }

  if (claimsRun && runControl === undefined) {
    // A run-wide command with no eligible attempts still needs a durable stop —
    // there is no attempt to carry the decision, so the run fact IS the whole
    // decision (a graph whose every entry dispatch was refused is still
    // stoppable). A NODE-SCOPED stop never reaches this branch: it names one
    // attempt, and an attempt is not a reason to end the run, so the only
    // durable fact it writes is the decision itself.
    const claimed = runs.claimRunControl(
      Object.freeze({
        graphId,
        runId: run.runId,
        command: request.command,
        reason: request.reason,
        decidedAt: request.at,
        decidedBy,
      }),
    );
    if (claimed === undefined) {
      return refuse(
        graphId,
        "run-state-unreadable",
        "$.graph_id",
        "graph-control refused [run-state-unreadable]: run " +
        JSON.stringify(run.runId) +
        " of graph " +
        JSON.stringify(graphId) +
        " disappeared between this call's read and its write, so the control fact was " +
        "not recorded",
      );
    }
    runControl = claimed;
  }

  // A RUN-WIDE STOP IS ALSO A STATE TRANSITION, IN THE SAME TRANSACTION AS
  // THE CONTROL FACT. Every node whose attempt was dispatched (and not
  // settled) becomes `cancelled`, the phase becomes `stopped`, and the state
  // records the `control-stopped` stop. A run that already stopped or
  // completed is left untouched (`stopRunForControl` answers `undefined`), so
  // a historical stop is never overwritten and a settled result stands.
  if (claimsRun && (request.command === "cancel" || request.command === "budget-stop")) {
    const stopped = stopRunForControl({
      state,
      command: request.command,
      at: request.at,
    });
    if (stopped !== undefined) {
      tx.writeGraphState(stateRecordOf(stopped, request.at));
    }
  }

  if (hostFailure !== undefined && request.attemptId && request.nodeId) {
    tx.markEffectFailed(graphId, dispatchEffectIdOf(request.attemptId));
    tx.budget?.releaseReservation({ graphId, runId: run.runId, nodeId: request.nodeId, attemptId: request.attemptId, at: request.at });
  }

  // Approval cannot resume a RUN-WIDE stop; expire its pending requests with the
  // stop. A node-scoped `failure`/`timeout` ends ONE attempt while the run keeps
  // executing, so its siblings' pending approvals must remain answerable.
  const stoppedApprovals =
    !claimsRun || tx.approvals === undefined
      ? Object.freeze([])
      : tx.approvals.expireRunApprovals(
        graphId,
        run.runId,
        request.at,
        "the run was stopped by the trusted control command " +
        JSON.stringify(request.command) +
        " (" +
        request.reason +
        "), so the approval pause it carried can never be answered",
      );

  // THE COMMAND DECIDES THE ARM (contracts.ts): a `budget-stop` is the one stop
  // that reports the run's budget, and only when its plan's ceilings could be
  // read. Each branch builds the arm its command declares instead of spreading
  // a budget onto a shape the other stops must not carry; the fields, their
  // order, and therefore the answer stay the ones this command always produced.
  if (request.command === "budget-stop") {
    return Object.freeze({
      kind: "applied" as const,
      graphId,
      runId: run.runId,
      command: "budget-stop" as const,
      scope: claimsRun ? ("run" as const) : ("attempt" as const),
      minted: Object.freeze([]),
      decided: Object.freeze(decided),
      runControl,
      expiredApprovals: Object.freeze([...expiredApprovals, ...stoppedApprovals]),
      skipped: Object.freeze(skipped),
      unsettledEffects: Object.freeze(tx.pendingEffects(graphId, run.runId)),
      unconfirmedExecutions: unconfirmedExecutionsOf(tx, state),
      ...budgetReportField(tx, plan, graphId, run.runId),
    });
  }
  return Object.freeze({
    kind: "applied" as const,
    graphId,
    runId: run.runId,
    command: request.command,
    scope: claimsRun ? ("run" as const) : ("attempt" as const),
    minted: Object.freeze([]),
    decided: Object.freeze(decided),
    runControl,
    expiredApprovals: Object.freeze([...expiredApprovals, ...stoppedApprovals]),
    skipped: Object.freeze(skipped),
    unsettledEffects: Object.freeze(tx.pendingEffects(graphId, run.runId)),
    unconfirmedExecutions: unconfirmedExecutionsOf(tx, state),
  });
}
