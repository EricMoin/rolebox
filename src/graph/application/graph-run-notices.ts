/**
 * PURE NOTICE DERIVATION for one committed graph run.
 *
 * Shared by durable push delivery and bounded waits so both report the same
 * committed condition; no store, timer or transport is touched here.
 */
import { createHash } from "node:crypto";
import { STOPPING_CONTROL_COMMANDS } from "../ledger/types.ts";
import type { GraphView } from "../query/graph-query.ts";
import type { TerminalExecutionObservation } from "../store/graph-store.ts";
import { describeOutcomeStop } from "../outcome/state-codec.ts";
import type { OutcomeGraphState } from "../outcome/state-model.ts";
import type { GraphNotification } from "./graph-notification-types.ts";

type Run = GraphView["runs"][number];
export type GraphRunNotice = Omit<
  GraphNotification,
  "id" | "graphId" | "runId" | "sessionId" | "agent"
> & { key: string };

/** Whether one attempt is still the CURRENT attempt of a DISPATCHED node. */
function currentDispatchedAttempt(run: Run, attemptId: string | undefined): boolean {
  return attemptId !== undefined &&
    run.nodes.some(node => node.status === "dispatched" && node.attemptId === attemptId);
}

/**
 * The PENDING nodes of a run: the work still standing, named even when the stop
 * record itself is not the thing being read.
 *
 * A terminal stop notice says only WHY the run ended, and the reason is the one
 * thing an operator needs to act on — an abandoned node the report does not
 * name is an abandoned node nobody can find. The nodes are read from the
 * current state, so the notice agrees with `graph_status`. The same reader names
 * them for a body that says `complete` over work it never finished: a
 * `complete` claim is honest only when this returns nothing.
 */
function strandedNodeNames(run: Run): readonly string[] {
  const names: string[] = [];
  for (const node of run.nodes) {
    if (node.status === "pending") names.push(node.nodeId);
  }
  return names;
}

function terminalStopReason(run: Run): string {
  const stop = run.stop;
  if (stop === undefined) return "stopped";
  if (stop.reason === "control-stopped") {
    return `${stop.reason}: ${describeOutcomeStop(stop)}`;
  }
  if (stop.reason !== "unreachable-pending-node") return stop.reason;
  const pending = strandedNodeNames(run);
  const detail = pending.length === 0
    ? "no node is pending in the current state"
    : `pending and unreachable: ${pending.join(", ")}`;
  return `${stop.reason}: ${describeOutcomeStop(stop)} — ${detail}`;
}

function approvalNotices(run: Run): GraphRunNotice[] {
  const notices: GraphRunNotice[] = [];
  for (const approval of run.approvals) {
    if (approval.status === "approved") continue;
    if (!run.nodes.some(node => node.status === "dispatched" && node.attemptId === approval.attemptId)) continue;
    notices.push({
      key: `approval:${approval.attemptId}:${approval.status}`,
      kind: "attention", nodeId: approval.nodeId, attemptId: approval.attemptId,
      approvalStatus: approval.status,
      reason: `Approval ${approval.status}: ${approval.decisionReason ?? approval.reason}`,
    });
  }
  return notices;
}

function inputRefusalNotices(run: Run): GraphRunNotice[] {
  const notices: GraphRunNotice[] = [];
  for (const node of run.nodes) {
    if (!node.inputRefusals?.length) continue;
    const reason = JSON.stringify(node.inputRefusals);
    notices.push({
      key: `inputs:${node.nodeId}:${createHash("sha256").update(reason).digest("hex")}`,
      kind: "attention", nodeId: node.nodeId,
      reason: `Required inputs are unavailable: ${reason}`,
    });
  }
  return notices;
}

function dispatchFailureNotices(run: Run): GraphRunNotice[] {
  const notices: GraphRunNotice[] = [];
  for (const attempt of run.attempts) {
    if (!currentDispatchedAttempt(run, attempt.attemptId)) continue;
    const execution = attempt.execution;
    if (execution === undefined) continue;
    const failed = execution.state === "creating" && execution.refused?.kind === "unproven-failure";
    const released = execution.state === "pending" && execution.releasedAt !== undefined;
    if (!failed && !released) continue;
    notices.push({
      key: `dispatch:${attempt.attemptId}:${execution.generation}`,
      kind: "attention", nodeId: attempt.nodeId, attemptId: attempt.attemptId,
      reason: failed ? "Worker launch failed without proof that no execution exists; recovery needs attention." : "Worker launch was refused; the dispatch remains pending.",
    });
  }
  return notices;
}

/**
 * ── AN ATTEMPT-SCOPED STOP IS NOT A SILENT ONE ──────────────────────────
 *
 * The terminal `stopped` notice above is keyed on the RUN's own control fact,
 * and a node-scoped stop deliberately claims none: `failure` and `timeout`
 * end ONE attempt while the run keeps executing and its siblings still
 * settle. Without the notice below a node-scoped stop would surface nowhere:
 * the run reads as merely `executing`, the stopped attempt is still the
 * node's current one, it accepted nothing, and the node's dependents stay
 * unreleased until a `retry` mints a successor or a run-wide stop closes the
 * run. ONE notice per stopping decision, keyed by the attempt and the
 * command, so reflushing and reopening cannot duplicate it.
 */
function stoppedAttemptNotices(run: Run): {
  readonly notices: GraphRunNotice[];
  readonly stoppedAttempts: ReadonlySet<string>;
} {
  const notices: GraphRunNotice[] = [];
  const stoppedAttempts = new Set<string>();
  for (const decision of run.decisions) {
    if (!STOPPING_CONTROL_COMMANDS.includes(decision.command)) continue;
    if (!currentDispatchedAttempt(run, decision.attemptId)) continue;
    const attempt = run.attempts.find(item => item.attemptId === decision.attemptId);
    if (attempt === undefined || attempt.accepted !== undefined) continue;
    stoppedAttempts.add(decision.attemptId);
    notices.push({
      key: `stopped:${decision.attemptId}:${decision.command}`,
      kind: "attention", nodeId: decision.nodeId, attemptId: decision.attemptId,
      reason: `The trusted command ${decision.command} stopped attempt ${decision.attemptId} of node ${decision.nodeId} (${decision.reason}). The run continues and this node's dependents stay unreleased — retry the node to mint a successor attempt, or cancel the run.`,
    });
  }
  return { notices, stoppedAttempts };
}

/**
 * ── A COMPLETED EXECUTION IS NOT A SETTLED ATTEMPT ──────────────────────
 *
 * The worker's execution is durably OVER (the host's own terminal
 * observation, never an announcement) and yet no outcome was settled for the
 * attempt: no submission arrived and the host derived none, so nothing will
 * settle it by itself. It is reported while it is still the current attempt
 * of a dispatched node and carries no stopping decision — a stopped attempt
 * is reported by the notice above instead.
 */
function unsettledCompletionNotices(
  run: Run,
  stoppedAttempts: ReadonlySet<string>,
  readObservation: (executionId: string) => TerminalExecutionObservation | undefined,
): GraphRunNotice[] {
  const notices: GraphRunNotice[] = [];
  for (const attempt of run.attempts) {
    if (attempt.accepted !== undefined || stoppedAttempts.has(attempt.attemptId)) continue;
    if (!currentDispatchedAttempt(run, attempt.attemptId)) continue;
    const executionId = attempt.execution?.execution?.executionId;
    if (executionId === undefined || readObservation(executionId)?.kind !== "completed") continue;
    notices.push({
      key: `unsettled-completion:${attempt.attemptId}`,
      kind: "attention", nodeId: attempt.nodeId, attemptId: attempt.attemptId,
      reason: "The worker execution ended and reported completion, but no outcome was settled (no submission arrived and the host derived none) — the attempt stays open.",
    });
  }
  return notices;
}

/** Shared by push delivery and bounded waits so both report the same committed condition. */
export function graphRunNotices(
  run: Run,
  phase: OutcomeGraphState["phase"] | undefined,
  readObservation: (executionId: string) => TerminalExecutionObservation | undefined,
): GraphRunNotice[] {
  // Widen to the whole decoded vocabulary, not this build's written set: an
  // older body may say `complete` over pending nodes (decided below), and
  // narrowing here would make that stored case unreachable in the type system.
  const recordedPhase: string | undefined = phase;
  // A retry annotates the previous run as stopped without undoing its terminal outcome.
  if (run.control !== undefined && run.control.command !== "retry") {
    return [{ key: "terminal", kind: "stopped", reason: `${run.control.command}: ${run.control.reason}` }];
  }
  if (run.stop !== undefined) {
    return [{ key: "terminal", kind: "stopped", reason: terminalStopReason(run) }];
  }
  // ── A BODY THAT SAYS COMPLETE OVER PENDING NODES IS NOT A COMPLETION ────
  //
  // The phase read here is the whole vocabulary, not this build's: a body an
  // OLDER build wrote can say `complete` while still holding PENDING nodes —
  // the exact shape that used to be announced as finished work. The condition
  // is therefore decided BEFORE the completion return, and what is announced is
  // a `stopped` notice naming the nodes, because the run did not finish them.
  //
  // Two properties of that notice are load-bearing. Its key is its own
  // (`pending:<nodes>`, not `terminal`), so it is a NEW durable effect that a
  // store which already recorded (and sent) the old build's `terminal`
  // completion still produces. And its kind is deliberately NOT `attention`:
  // `obsolete()` discards an attention notice for a run the view already calls
  // `complete`, and a completion the run never earned must survive exactly that
  // filter. The genuine `complete` notice is returned only when nothing is
  // pending, so a run that really finished is still announced once.
  if (recordedPhase === "complete") {
    const stranded = strandedNodeNames(run);
    if (stranded.length === 0) {
      return [{ key: "terminal", kind: "complete", reason: "All activated graph work completed." }];
    }
    return [{
      key: `pending:${stranded.join(",")}`,
      kind: "stopped",
      reason:
        `This run is recorded as complete, but ${stranded.length} node(s) are still ` +
        `pending: ${stranded.join(", ")} — the run did not finish that work.`,
    }];
  }
  if (run.control?.command === "retry") return [];
  // ── A RUN THAT STILL HOLDS WORK SAYS SO ─────────────────────────────────
  //
  // `complete` is the only terminal state a RUN reaches by itself, and the
  // reducer refuses it while a node is pending — so reaching this line means the
  // run is executing an attempt, and its remaining work is reported by the
  // attempt-scoped notices below. A body that says `complete` over pending nodes
  // never reaches here: it was decided above, as the stopped run it is.
  const pending: GraphRunNotice[] = [
    ...approvalNotices(run),
    ...inputRefusalNotices(run),
    ...dispatchFailureNotices(run),
  ];
  const stopped = stoppedAttemptNotices(run);
  pending.push(...stopped.notices);
  pending.push(...unsettledCompletionNotices(run, stopped.stoppedAttempts, readObservation));
  return pending;
}
