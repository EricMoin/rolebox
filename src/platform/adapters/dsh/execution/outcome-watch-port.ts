/**
 * The dsh outcome delivery's completion watch port.
 *
 * Extracted from `outcome-dispatch.ts` with identical semantics: a watch
 * subscribes to the platform's execution events, records the announced end and
 * last-turn reading only after BOTH reads succeed, and stops itself (containing
 * all stop/end callback failures) on the first terminal announcement.
 *
 * @module
 */

import type {
  HostCompletionWatchPort,
  HostDerivedOutcome,
  HostExecutionObservation,
} from "../../../../graph/host/outcome-host.ts";
import {
  dispatchEffectIdOf,
  dispatchIdempotencyKeyOf,
} from "../../../../graph/outcome/dispatch-effects.ts";
import type { Logger } from "../../../../logger.ts";
import { setBoundedMap } from "../../../collections.ts";
import { errorText } from "../../../../utils/error-text.ts";
import {
  observeDshExecutionEvents,
  readDshLastTurnDeclaration,
} from "./graph-observation.ts";
import type { DshSessionEventLike } from "../session/session.ts";
import {
  derivedOutcomeOfReading,
  type DshOutcomeDeliveryOptions,
  type DshRunObservation,
} from "./outcome-dispatch-contracts.ts";

export interface DshOutcomeWatchPortDeps {
  readonly opts: Pick<DshOutcomeDeliveryOptions, "subscribeExecutionEvents" | "readExecutionEvents">;
  readonly log: Pick<Logger, "warn">;
  readonly isClosed: () => boolean;
  readonly terminalRuns: Map<string, DshRunObservation>;
  readonly derivedOutcomes: Map<string, HostDerivedOutcome>;
  readonly watchers: Set<() => void>;
  readonly maxRetainedExecutions: number;
}

/**
 * THE PLATFORM COMPLETION WATCH PORT.
 *
 * A dsh subagent run's terminal announcement is its `result` promise, held by
 * the process that called `start`. There is no durable subscription a
 * restarted process could re-establish — `ctx.subagents` exposes no "tell me
 * when this run ends" for a child this process did not start — so this port
 * says so, and the host REPORTS the executions it cannot keep observing
 * instead of pretending they are covered.
 */
export function createCompletionWatchPort(
  deps: DshOutcomeWatchPortDeps,
): HostCompletionWatchPort {
  return (entry, onEnded) => {
    if (deps.isClosed() || !deps.opts.subscribeExecutionEvents) return "unsupported";
    const label = dispatchIdempotencyKeyOf({ graphId: entry.graphId, attemptId: entry.attemptId, effectId: dispatchEffectIdOf(entry.attemptId) });
    let stop: (() => void) | undefined;
    let ended = false;
    const stopWatching = (): void => {
      const current = stop;
      if (current === undefined) return;
      stop = undefined;
      deps.watchers.delete(current);
      try {
        current();
      } catch (error) {
        deps.log.warn("dsh outcome dispatch: stopping a completion watcher failed", {
          executionId: entry.executionId,
          error: errorText(error),
        });
      }
    };
    const finish = (): void => {
      if (ended) return;
      ended = true;
      try {
        stopWatching();
      } finally {
        try {
          onEnded();
        } catch (error) {
          deps.log.warn("dsh outcome dispatch: completion watch end callback failed", {
            executionId: entry.executionId,
            error: errorText(error),
          });
        }
      }
    };
    const handleEvents = (events: readonly DshSessionEventLike[]): void => {
      if (deps.isClosed() || ended) return;
      // THE WATCH PATH IS FAIL-SAFE, EXACTLY AS THE PRIME PATH IS.
      // An announced end whose events cannot be READ is not an end this adapter
      // may act on: the exception is contained HERE, because a subscription
      // callback is called by the platform and an escaping throw has no catcher
      // on this path. Nothing is recorded — no terminal run, no reading — so the
      // host keeps reporting the execution unsettled, and the subscription stays
      // armed so a later, readable announcement can still be observed.
      let observation: HostExecutionObservation;
      let reading: HostDerivedOutcome | undefined;
      try {
        observation = observeDshExecutionEvents(events, label);
        if (observation.kind !== "completed" && observation.kind !== "failed") return;
        // THE SAME READING, TAKEN FROM THE ANNOUNCED END'S OWN EVENTS:
        // the watch is the other point where this adapter holds the child's
        // session, and a completed end is what makes a declaration readable.
        // BOTH reads happen BEFORE any state changes, so a throw can leave no
        // half-recorded execution behind.
        reading = observation.kind === "completed"
          ? derivedOutcomeOfReading(readDshLastTurnDeclaration(events, label))
          : undefined;
      } catch (error) {
        deps.log.warn("dsh outcome dispatch: announced execution events unreadable", {
          executionId: entry.executionId,
          error: errorText(error),
        });
        return;
      }
      try {
        setBoundedMap(deps.terminalRuns, entry.executionId, observation.kind === "completed" ? { stopReason: "completed" } : { failure: observation.reason }, deps.maxRetainedExecutions);
        if (reading !== undefined) setBoundedMap(deps.derivedOutcomes, entry.executionId, reading, deps.maxRetainedExecutions);
      } catch (error) {
        deps.log.warn("dsh outcome dispatch: recording an announced execution end failed", {
          executionId: entry.executionId,
          error: errorText(error),
        });
        return;
      }
      finish();
    };
    const registered = deps.opts.subscribeExecutionEvents(entry.executionId, handleEvents);
    stop = registered;
    if (ended) {
      // The host delivered synchronously before returning the unsubscribe hook.
      try { registered(); } catch (error) {
        deps.log.warn("dsh outcome dispatch: stopping a completion watcher failed", {
          executionId: entry.executionId,
          error: errorText(error),
        });
      }
      return "watching";
    }
    if (deps.isClosed()) {
      stopWatching();
      return "unsupported";
    }
    deps.watchers.add(registered);
    // The execution may have ended between the sweep's read and this
    // subscription (for example while a host reload was re-arming). Session
    // events are not replayed by the subscription, so read the existing log
    // once and feed a terminal end through the same path.
    const readExecutionEvents = deps.opts.readExecutionEvents;
    if (readExecutionEvents !== undefined) {
      void Promise.resolve()
        .then(() => readExecutionEvents(entry.executionId))
        .then((events) => {
          if (events !== undefined) handleEvents(events);
        })
        .catch((error: unknown) => {
          deps.log.warn("dsh outcome dispatch: reading execution events while arming the watch failed", {
            executionId: entry.executionId,
            error: errorText(error),
          });
        });
    }
    return "watching";
  };
}

/** Stop every armed completion watcher, keeping each stop failure contained. */
export function stopCompletionWatchers(
  watchers: Set<() => void>,
  log: Pick<Logger, "warn">,
): void {
  for (const stop of [...watchers]) {
    try {
      stop();
    } catch (error) {
      log.warn("dsh outcome dispatch: stopping a completion watcher failed", {
        error: errorText(error),
      });
    }
  }
  watchers.clear();
}
