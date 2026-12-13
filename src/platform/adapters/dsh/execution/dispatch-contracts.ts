/**
 * Structural dsh dispatch contracts (the loop coordinator path).
 *
 * The dsh surface is consumed structurally (duck-typed) against
 * `docs/dsh-plugin-contract.md` §4.3; this module holds the runtime/options
 * shapes and the fail-loud parent error, while `dispatch.ts` keeps the
 * `IDispatchAdapter` implementation. Every exported symbol is re-exported from
 * `dispatch.ts` so existing importers are unchanged.
 *
 * @module
 */

import type {
  DshSubagentActivation,
  DshSubagentActivationSpec,
  DshSubagentRuntime,
  DshSubagentStartRequest,
} from "../roles/agent-registrar.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";

/** Fire-once termination listener signature (the loop coordinator's contract). */
export type TaskTerminatedCallback = (taskId: string, status: string) => void;

/**
 * The dsh `SubagentRuntime` surface the dispatch path consumes. A superset of
 * {@link DshSubagentRuntime} (the registrar's catalog seam) — adds
 * `startActivation`, the ONLY child-establishment entry on the 0.2.x line
 * (`SubagentRuntime.start(name, request)` no longer exists). Consumed
 * structurally so the real `ctx.subagents` service and a test double both
 * satisfy it.
 */
export interface DshSubagentDispatchRuntime extends DshSubagentRuntime {
  /**
   * Establish a managed child through the named provider (§4.3
   * `startActivation`). `provider` names a registered provider; rolebox passes
   * the agent id, whose provider takes the LOCAL path (it declares
   * `prepareContinuable`) and receives the rolebox-composed request.
   */
  startActivation(spec: DshSubagentActivationSpec): Promise<DshSubagentActivation>;
}

/**
 * Compose the request ONE spawn is started with, at the CALL SITE.
 *
 * On the 0.2.x line a provider with `prepareContinuable` never sees its own
 * `start()` — the service composes the child — so the role prompt, context and
 * model must be resolved before `startActivation`. The dsh entry wires this to
 * `DshAgentRegistrar.composeSpawnRequest`. `workerExecutionPrompt`, when supplied,
 * carries graph execution guidance and suppresses role injection into the
 * dispatch message; the worker's role is registered in its scoped system section.
 *
 * Absent → the request is started exactly as composed by the adapter (a host
 * without the registrar still dispatches, just without role materialization).
 */
export type DshSpawnRequestComposer = (
  agent: string,
  request: DshSubagentStartRequest,
  workerExecutionPrompt?: string,
) => DshSubagentStartRequest;

/**
 * Thrown when a dsh dispatch cannot resolve a live parent `Agent` for the
 * spawn's parent session.
 *
 * dsh declares `SubagentStartRequest.parent` REQUIRED (`readonly parent:
 * Agent` — `dsh-subagent/lib/types/types.d.ts:101`) and the in-process driver
 * dereferences it (`parent.ctx` / `parent.session` / `parent.options`) while
 * composing the child. Rolebox therefore fails loud here instead of forwarding
 * `parent: undefined` and letting a real provider raise an opaque `TypeError`
 * at spawn.
 */
export class DshParentUnresolvedError extends Error {
  /** The parent/origin session id that did not resolve to a live agent. */
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `dsh dispatch: no live parent agent resolved for session "${sessionId}" ` +
        `(SubagentStartRequest.parent requires an Agent; wire a parentResolver ` +
        `over the live-agent registry ctx.agents)`,
    );
    this.name = "DshParentUnresolvedError";
    this.sessionId = sessionId;
  }
}

/** Options for constructing a `DshDispatchAdapter`. */
export interface DshDispatchAdapterOptions {
  /**
   * The dsh subagent seam (`ctx.subagents`, a `SubagentRuntime`). Injected so
   * the adapter stays SDK-free; tests inject a fake double.
   */
  subagents: DshSubagentDispatchRuntime;
  /**
   * Optional dsh session client (`DshSessionAdapter` over `ctx.sessions`).
   * Used to read origin-session summaries for loop rounds
   * (`readOriginSummary` / `getLastMessageId`). Absent → those methods return
   * empty/undefined (documented degradation).
   */
  sessionClient?: ISessionClient;
  /**
   * Resolve the live parent `Agent` for a spawn from the session it runs under
   * (`parentSessionId`). dsh declares `SubagentStartRequest.parent` REQUIRED
   * (`readonly parent: Agent` — `dsh-subagent/lib/types/types.d.ts:101`) and
   * the in-process driver dereferences it (`parent.ctx` / `parent.session` /
   * `parent.options`) while composing the child, so a parent-less start is a
   * hard failure — never a graceful degradation.
   *
   * The adapter resolves the parent BEFORE building the start request and
   * fails loud with {@link DshParentUnresolvedError} when this returns
   * `undefined`/`null` (or when no resolver is wired at all). Wire it from the
   * probed live-agent registry: `(sid) => registry?.get(sid)`.
   */
  parentResolver?: (sessionId: string) => unknown;
  /**
   * Optional call-site spawn composer ({@link DshSpawnRequestComposer}): builds
   * the request `startActivation` is called with, applying the target role's
   * system prompt, spawn-time context and model override. The dsh entry wires
   * it to `DshAgentRegistrar.composeSpawnRequest`. Absent → the request is
   * started as composed by this adapter.
   */
  composeRequest?: DshSpawnRequestComposer;
  /**
   * Optional workspace directory for result sidecars
   * (`{directory}/.rolebox/state/results/`). Defaults to `process.cwd()`.
   */
  directory?: string;
  /** Optional logger name override. */
  loggerName?: string;
  /** Cap on retained terminal task records (default 500). */
  maxRetainedTasks?: number;
  /** Cap on retained child-session → parent-session edges (default 2000). */
  maxChildParentEntries?: number;
}
