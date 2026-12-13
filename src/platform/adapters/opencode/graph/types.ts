/**
 * Shared types for the opencode-family declared-graph host capability layer.
 */

import type { WorkerToolPresentation } from "../../../../graph/domain/worker-tools.ts";
import type { OutcomeDispatchRequest } from "../../../../graph/outcome/dispatch-effects.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";

// ── The session surface ─────────────────────────────────────────────────────

/**
 * The platform session operations the declared-graph run path needs.
 *
 * DELIBERATELY SMALLER THAN `ISessionClient`: the run path starts one session
 * per attempt, hands it one prompt, and observes when its turn ends. Everything
 * else a host adapter can do (messages, diffs, todos, forks, compaction) is not
 * a graph capability, and exposing it here would invite a second, richer
 * dispatch path.
 */
export interface OpencodeGraphSessionReading {
  /** The platform's activity state, or null when it names none. */
  readonly state: "idle" | "busy" | "retry" | null;
  /** The session's own terminal outcome, when the platform records one. */
  readonly outcome?: "succeeded" | "failed" | "interrupted";
}

export interface OpencodeGraphSessionPort {
  /** Start one session for a worker. `null` means the platform created none. */
  create(input: { directory: string; agent?: string; parentID?: string }): Promise<{ id: string } | null>;
  /** true = the prompt was handed to the session. */
  prompt(input: { sessionID: string; text: string; agent?: string }): Promise<boolean>;
  /** Resolves when the session's current turn finishes. Absent on a host with no such call. */
  wait?(input: { sessionID: string }): Promise<void>;
  /**
   * ONE reading of the session, when the platform has a read at all.
   *
   * The state names the session's ACTIVITY (`idle` / `busy` / `retry`) and the
   * outcome names how a FINISHED session went — the two are different facts, and
   * only the platform's own values are ever reported. `null` means the platform
   * named no reading (an unknown session, or a degraded status surface), which
   * the host reports as `unknown` rather than rounding into an end.
   *
   * TWO SOURCES FEED THIS, and neither is a substitute for the other: the typed
   * `session.status` EVENT the entry feeds to the host's `noteSessionStatus` is
   * the FRESH source for `state`, and this pull read is what carries `outcome`.
   * The session's `time.idle` timestamp is deliberately NOT a state source on
   * any platform: "this session is idle now" would be an inference from a field
   * name, while the typed event and the outcome enum are the platform's own
   * words.
   */
  status?(input: { sessionID: string }): Promise<OpencodeGraphSessionReading | null>;
  /** Stops the session's running turn; the boolean is the platform's own report. */
  interrupt?(input: { sessionID: string }): Promise<boolean>;
}

/** Inputs to `OpencodeGraphHost.open`. */
export interface OpencodeGraphHostOptions {
  readonly workerTools?: {
    prepare(request: OutcomeDispatchRequest): Promise<void>;
    bind(sessionID: string, request: OutcomeDispatchRequest): void;
    release?(sessionID: string): void;
    inheritedTools?(sessionID: string): readonly string[] | undefined;
  };
  /** The workspace whose artifacts an attempt produces and whose agent it runs as. */
  readonly workspaceDir: string;
  /** The HOST-owned root the vault, the execution index and the ledger live under. */
  readonly storeRoot: string;
  /** The platform session surface this host starts and watches workers through. */
  readonly session: OpencodeGraphSessionPort;
  /**
   * Whether the port's own read names the platform's TERMINAL OUTCOME as well as
   * its activity state. v2's `ctx.session.get` does; v1's canonical
   * `SessionStatus` (src/session/types.ts) does not.
   *
   * This is what `platformNotes` reports and what tells the end path whether a
   * terminal-outcome read is worth asking for once a session has ended. It is
   * never a substitute for the reading itself: with no such read installed the
   * host answers `unknown` and says which read is missing.
   */
  readonly sessionOutcomeRead?: boolean;
  /** The declaring session's wake-up channel. Absent → no run notifications, reported in platformNotes. */
  readonly notifyClient?: Pick<ISessionClient, "prompt">;
  /** The authorization surface the capability set reads. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The entry feeds this host every session-end event it receives (session.idle / session.error). */
  readonly sessionEndFeed?: boolean;
  /** Resolves the acting agent for a session, as the entries' own resolver does. */
  readonly getEffectiveAgent?: (sessionID?: string) => string;
  readonly defaultWorkerToolPresentation?: WorkerToolPresentation;
  /** Cap on per-session status/end caches retained by this host (default 512). */
  readonly maxTrackedSessions?: number;
}

/** One session end this host recorded, and the platform's own reason for it. */
export interface RecordedSessionEnd {
  readonly kind: "ended" | "errored";
  readonly reason: string;
}

/** The attempt one prompted session was handed, and the node it belongs to. */
export interface OpenAttemptBinding {
  readonly graphId: string;
  /** The NODE: a failed execution is reported through it (failObservedExecution takes graph/node/attempt). */
  readonly nodeId: string;
  readonly attemptId: string;
}
