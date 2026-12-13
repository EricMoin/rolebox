import {
  STOPPING_CONTROL_COMMANDS,
  type AcceptanceLedgerTx,
  type ControlCommandName,
} from "../ledger/types.ts";
import type { OutcomeRuntimeRefusal } from "../outcome/runtime.ts";
import type { OutcomeWorkerPrincipal } from "./tool-binding.ts";

/**
 * Control decisions on a parent attempt that revoke its right to own running
 * child graphs and require cascading child-graph reclamation.
 *
 * Distinct from the platform-stop set (`STOPPING_CONTROL_COMMANDS`): `retry`
 * supersedes an attempt and revokes its worker grant without necessarily
 * issuing a run-wide stop, so its child graphs must be reclaimed alongside
 * `cancel`, `budget-stop`, `timeout`, and `failure`.
 */
export const CHILD_RECLAIM_CONTROL_COMMANDS: readonly ControlCommandName[] = Object.freeze([
  ...STOPPING_CONTROL_COMMANDS,
  "retry",
]);

export type ChildGraphLifecycle =
  | "unstarted"
  | "complete"
  | "stopped"
  | "executing"
  | "unreadable";

interface NarrowStateSummary {
  readonly phase: string;
  readonly hasStop: boolean;
  readonly nodes: readonly { readonly status?: unknown; readonly attemptId?: unknown }[];
}

function readNarrowStateSummary(body: unknown): NarrowStateSummary | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record["phase"] !== "string") return undefined;
  if (!Array.isArray(record["nodes"])) return undefined;
  return {
    phase: record["phase"],
    hasStop: record["stop"] !== undefined,
    nodes: record["nodes"] as readonly { readonly status?: unknown; readonly attemptId?: unknown }[],
  };
}

/**
 * Narrow, constant-depth check of whether a parent worker's attempt is still
 * active and eligible to declare, start, or re-execute child graphs.
 *
 * Reads only the parent graph's current run, run control, current state row,
 * accepted events, and current-run control decisions — never constructs a full
 * `GraphView` across historical runs, budgets, approvals, or executions.
 * Fails closed (`false`) if any required record is absent or unreadable.
 */
export function isAttemptActiveInLedger(
  ledger: AcceptanceLedgerTx,
  principal: Pick<OutcomeWorkerPrincipal, "graphId" | "attemptId">,
): boolean {
  try {
    const runs = ledger.runs;
    if (runs === undefined) return false;
    const run = runs.readRun(principal.graphId);
    if (run === undefined) return false;
    const control = runs.readRunControl(principal.graphId);
    if (control !== undefined && control.command !== "retry") return false;
    const stateRecord = ledger.readGraphState(principal.graphId);
    if (stateRecord === undefined) return false;
    const summary = readNarrowStateSummary(stateRecord.body);
    if (summary === undefined) return false;
    if (summary.phase === "complete" || summary.phase === "stopped" || summary.hasStop) {
      return false;
    }
    const inFlight = summary.nodes.some(
      node => node?.status === "dispatched" && node?.attemptId === principal.attemptId,
    );
    if (!inFlight) return false;
    if (ledger.acceptedEvents(principal.graphId).some(event => event.attemptId === principal.attemptId)) {
      return false;
    }
    if (
      runs.controlDecisions(principal.graphId, run.runId).some(
        decision =>
          decision.attemptId === principal.attemptId &&
          CHILD_RECLAIM_CONTROL_COMMANDS.includes(decision.command),
      )
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Classify a child graph's current lifecycle state from narrow ledger rows so
 * cascade cancellation and restart recovery can distinguish:
 * - `unstarted`: no run and no state yet (never dispatch under an inactive parent)
 * - `complete`: terminal success (preserve; never overwrite with `stopped`)
 * - `stopped`: already stopped (do not rewrite control, DO replay unconfirmed cancels)
 * - `executing`: active run (cancel and deliver cancel intents)
 * - `unreadable`: the rows are absent/malformed in a combination this build did
 *   not write (for example a run with no state row), so nothing is assumed
 */
export function classifyChildGraphLifecycle(
  ledger: AcceptanceLedgerTx,
  graphId: string,
): ChildGraphLifecycle {
  try {
    const runs = ledger.runs;
    if (runs === undefined) return "unreadable";
    const run = runs.readRun(graphId);
    const stateRecord = ledger.readGraphState(graphId);
    if (run === undefined && stateRecord === undefined) return "unstarted";
    if (run !== undefined) {
      const control = runs.readRunControl(graphId);
      if (control !== undefined && control.command !== "retry") return "stopped";
    }
    // A run that exists without its state row is half-initialized or damaged,
    // never "unstarted": treating it as never-started would silently skip the
    // cancellation/recovery every caller owes an executing child graph.
    if (stateRecord === undefined) return "unreadable";
    const summary = readNarrowStateSummary(stateRecord.body);
    if (summary === undefined) return "unreadable";
    if (summary.hasStop || summary.phase === "stopped") return "stopped";
    if (summary.phase === "complete") return "complete";
    return "executing";
  } catch {
    return "unreadable";
  }
}

export function parentAttemptInactiveRefusal(
  parentPrincipal: Pick<OutcomeWorkerPrincipal, "graphId" | "attemptId">,
  childGraphId: string,
): OutcomeRuntimeRefusal {
  return Object.freeze({
    code: "graph-stopped" as const,
    message:
      `parent attempt ${JSON.stringify(parentPrincipal.attemptId)} of graph ` +
      `${JSON.stringify(parentPrincipal.graphId)} is no longer active; child graph ` +
      `${JSON.stringify(childGraphId)} cannot be started`,
  });
}
