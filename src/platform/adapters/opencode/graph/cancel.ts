/**
 * The platform cancel port for the opencode-family declared-graph host.
 */

import type { OutcomeExecutionCancelProbe, OutcomeExecutionCancelAnswer } from "../../../../graph/outcome/cancel.ts";
import { errorText } from "../../../../utils/error-text.ts";
import type { OpencodeGraphSessionPort } from "./types.ts";

/**
 * THE PLATFORM CANCEL PORT — ALWAYS INSTALLED, and it answers `unsupported`
 * whenever the platform cannot substantiate a stop.
 *
 * AN OPENCODE INTERRUPT REPORTS A TRANSITION, NOT A STATE. `session.abort`
 * (v1) / `session.interrupt` (v2) answers whether the host acknowledged the
 * interrupt, and this host holds no readable session state that would
 * substantiate "cancelled" — the status read distinguishes idle/busy/retry,
 * not "cancelled". An unsubstantiated acknowledgement therefore stays a
 * REQUEST: the execution remains visible and unsettled, and the next window
 * re-delivers the intent. Reporting `confirmed` here would claim a fact the
 * platform never stated.
 */
export async function cancelOpencodeExecution(
  session: OpencodeGraphSessionPort,
  probe: OutcomeExecutionCancelProbe,
): Promise<OutcomeExecutionCancelAnswer> {
  const executionId = probe.execution?.executionId;
  if (executionId === undefined || executionId.length === 0) {
    return Object.freeze({
      kind: "unsupported" as const,
      reason:
        "the host holds no confirmed session for attempt " +
        JSON.stringify(probe.effect.attemptId) +
        " (a create whose confirmation never arrived names no session, and an opencode session is " +
        "addressable only by the id its create returned), so there is nothing to interrupt — the " +
        "execution stays visible and is NOT reported as cancelled",
    });
  }
  const interrupt = session.interrupt;
  if (interrupt === undefined) {
    return Object.freeze({
      kind: "unsupported" as const,
      reason:
        "this opencode host installs no interrupt call, so session " +
        JSON.stringify(executionId) +
        " could not be stopped — the execution stays visible and is NOT reported as cancelled",
    });
  }
  let acknowledged: boolean;
  try {
    acknowledged = await interrupt.call(session, { sessionID: executionId });
  } catch (error) {
    return Object.freeze({
      kind: "unsupported" as const,
      reason:
        "the platform's interrupt threw for session " +
        JSON.stringify(executionId) +
        ", so the cancellation was NOT substantiated (" +
        errorText(error) +
        ") — the execution stays visible",
    });
  }
  if (!acknowledged) {
    return Object.freeze({
      kind: "unsupported" as const,
      reason:
        "the platform's interrupt reported that session " +
        JSON.stringify(executionId) +
        " was NOT stopped, so nothing was cancelled — the execution stays visible and is NOT reported as cancelled",
    });
  }
  return Object.freeze({
    kind: "requested" as const,
    reason:
      "the platform accepted an interrupt for session " +
      JSON.stringify(executionId) +
      ", which reports a transition and not a substantiated state — the execution stays visible and " +
      "unsettled until its own end is observed",
  });
}
