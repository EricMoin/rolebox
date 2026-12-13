/**
 * The dsh outcome delivery's cancellation port.
 *
 * Extracted from `outcome-dispatch.ts` with identical conservative semantics:
 * a run THIS process started is cancelled through its abort signal + handle
 * dispose and confirmed only when its own `result` promise reports
 * `stopReason === "aborted"` within the configured bound; a run started by
 * another process can only be addressed through `SubagentRuntime.interrupt`,
 * which returns void and therefore never confirms an end.
 *
 * @module
 */

import type {
  OutcomeExecutionCancelAnswer,
  OutcomeExecutionCancelProbe,
  OutcomeExecutionCancellation,
} from "../../../../graph/outcome/cancel.ts";
import type { Logger } from "../../../../logger.ts";
import { errorText } from "../../../../utils/error-text.ts";
import {
  DEFAULT_CANCEL_CONFIRM_TIMEOUT_MS,
  type DshLiveRun,
  type DshOutcomeDeliveryOptions,
} from "./outcome-dispatch-contracts.ts";

export interface DshOutcomeCancelPortDeps {
  readonly opts: Pick<
    DshOutcomeDeliveryOptions,
    "subagents" | "parentResolver" | "cancelConfirmTimeoutMs"
  >;
  readonly liveRuns: ReadonlyMap<string, DshLiveRun>;
  readonly log: Pick<Logger, "warn">;
}

/** Build the frozen cancel port for one dsh delivery instance. */
export function createCancelExecutionPort(
  deps: DshOutcomeCancelPortDeps,
): OutcomeExecutionCancellation {
  /** The configured confirmation bound, in milliseconds. */
  const confirmTimeoutMs = (): number => {
    const configured = deps.opts.cancelConfirmTimeoutMs;
    return configured === undefined || configured < 0
      ? DEFAULT_CANCEL_CONFIRM_TIMEOUT_MS
      : configured;
  };

  /**
   * Wait, for a bounded time, for the run's own result promise to report an
   * ABORT. `true` means the platform confirmed the run ended aborted; the
   * bound expiring is `false` — a request, never a confirmation.
   */
  const awaitRunAbort = async (observed: Promise<{ stopReason?: string; failure?: string }>): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        observed,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), confirmTimeoutMs());
        }),
      ]);
      if (outcome === undefined) return false;
      return outcome.stopReason === "aborted";
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return Object.freeze({
    cancel: async (probe: OutcomeExecutionCancelProbe): Promise<OutcomeExecutionCancelAnswer> => {
      const executionId = probe.execution?.executionId;
      if (executionId === undefined || executionId.length === 0) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "the host holds no confirmed dsh execution for attempt " +
            JSON.stringify(probe.effect.attemptId) +
            " (a create whose confirmation never arrived names no run, and a dsh run is " +
            "addressable only by the id its start() returned), so there is nothing to cancel — " +
            "the execution stays visible and is NOT reported as cancelled",
        });
      }
      const live = deps.liveRuns.get(executionId);
      if (live !== undefined) {
        let disposed = true;
        try {
          live.controller.abort(
            "cancelled by a trusted graph control command",
          );
        } catch (error) {
          disposed = false;
          deps.log.warn("dsh outcome cancel: aborting the start signal failed", {
            executionId,
            error: errorText(error),
          });
        }
        try {
          await live.run.dispose();
        } catch (error) {
          disposed = false;
          deps.log.warn("dsh outcome cancel: disposing the run failed", {
            executionId,
            error: errorText(error),
          });
        }
        const aborted = await awaitRunAbort(live.observed);
        if (aborted) {
          return Object.freeze({
            kind: "confirmed" as const,
            reason:
              "the dsh subagent run " +
              JSON.stringify(executionId) +
              " reported stopReason 'aborted' after its run handle was disposed, which is the " +
              "platform's own confirmation that the execution ended",
          });
        }
        return Object.freeze({
          kind: "requested" as const,
          reason:
            (disposed
              ? "the dsh run handle of execution "
              : "cancelling dsh execution ") +
            JSON.stringify(executionId) +
            (disposed ? " was aborted and disposed" : " failed") +
            ", but the run's result promise has not reported its end within " +
            String(confirmTimeoutMs()) +
            " ms — the request was issued and dsh CONFIRMED NOTHING, so the execution stays " +
            "visible and unsettled",
        });
      }
      const interrupt = deps.opts.subagents.interrupt;
      if (interrupt === undefined) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "execution " +
            JSON.stringify(executionId) +
            " was not started by this process (no live run handle) and this dsh build exposes " +
            "no SubagentRuntime.interrupt, so the run cannot be addressed for cancellation — it " +
            "stays visible and is NOT reported as cancelled",
        });
      }
      try {
        // Recovered workers remain scoped to the live declaring ancestor.
        const parent = probe.invocation?.sessionId === undefined ? undefined : deps.opts.parentResolver?.(probe.invocation.sessionId);
        if (!parent) return { kind: "unsupported", reason: "The owning parent agent is not available to authorize interruption" };
        interrupt.call(deps.opts.subagents, executionId, { kind: "ancestor", agent: parent });
      } catch (error) {
        return Object.freeze({
          kind: "unsupported" as const,
          reason:
            "the dsh interrupt() call for child session " +
            JSON.stringify(executionId) +
            " threw, so the cancellation was NOT issued (" +
            errorText(error) +
            ") — the execution stays visible",
        });
      }
      return Object.freeze({
        kind: "requested" as const,
        reason:
          "the dsh interrupt() was issued for child session " +
          JSON.stringify(executionId) +
          " (the execution the host recorded), but SubagentRuntime.interrupt returns void and " +
          "this process holds no run handle to observe, so the platform substantiated nothing — " +
          "the execution stays visible and unsettled until a later window confirms it",
      });
    },
  });
}
