/**
 * Structural dsh session types consumed by the rolebox session adapters.
 *
 * These are duck-typed subsets of the pinned host surfaces verified in
 * `docs/dsh-plugin-contract.md` §4.1; the adapter modules never import
 * `@deepseek-ai/*`.
 */

import type { DshContentBlock } from "../roles/agent-registrar.ts";

/**
 * Structural `SessionEvent` from `@deepseek-ai/dsh-session` (§4.1).
 *
 * rc.6 models `time` as a REQUIRED top-level Unix-epoch-millisecond `number`
 * on the event envelope (`dsh-session/lib/types/types.d.ts:426`), stamped by
 * `append()` (`lib/index.js:1456`) — not a nested `{ created }` object and not
 * an optional `timestamp`/`at`. `seq` is required in rc.6 too, but stays
 * optional here because rolebox only reads it after a safe-integer guard.
 */
export interface DshSessionEventLike {
  readonly type: string;
  readonly seq?: number;
  readonly id?: string;
  readonly sessionID?: string;
  readonly data?: unknown;
  readonly time: number;
  readonly [key: string]: unknown;
}

/** Structural `Message` from `@deepseek-ai/dsh-llm` (§4.1). */
export interface DshMessageLike {
  readonly id: string;
  readonly role: string;
  readonly content: DshContentBlock[];
  readonly source?: unknown;
  /** Present on the pinned host's tool-role result message (`role === "tool"`). */
  readonly toolCallId?: string;
  /** Whether a tool-role result message is an error. */
  readonly isError?: boolean;
  readonly [key: string]: unknown;
}

/** Normalized tool result paired to a tool-call, from either host surface shape. */
export interface DshToolOutcome {
  readonly content: unknown;
  readonly isError: boolean;
}

/** Structural `Session` from `@deepseek-ai/dsh-session` (§4.1). */
export interface DshSessionLike {
  readonly id: string;
  readonly seq: number;
  /**
   * Legacy/structural fixture fallback only — the pinned host's `Session`
   * has no public `events` property. Read the log through
   * {@link sessionEvents} instead of touching this directly.
   */
  readonly events?: readonly DshSessionEventLike[];
  snapshotEvents?(): readonly DshSessionEventLike[];
  readonly header?: {
    readonly cwd?: string;
    /** On-disk format version (rc.6 `SessionHeader.version`, types.d.ts:46). */
    readonly version?: number;
    readonly [key: string]: unknown;
  };
  append(
    type: string,
    data: unknown,
    opts?: Record<string, unknown>,
  ): DshSessionEventLike;
  deriveMessages(): DshMessageLike[];
  readonlyView?(): DshSessionDataViewLike;
  readonly [key: string]: unknown;
}

/** Structural `SessionStore` from `@deepseek-ai/dsh-session` (§4.1). */
export interface DshSessionStoreLike {
  create?(
    id?: string,
    options?: Record<string, unknown>,
  ): DshSessionLike;
  get(id: string): DshSessionLike | undefined;
  list(): DshSessionLike[];
  fork?(
    source: DshSessionLike,
    boundary?: number,
    childSessionId?: string,
  ): DshSessionLike;
  prepare?(data: unknown, options: { mode: "create" | "restore" }): DshSessionLike;
  enter?(session: DshSessionLike): () => void;
  announce?(session: DshSessionLike): void;
  flush?(session: DshSessionLike): Promise<boolean>;
}

/** Writable Session data handle created by the dsh 0.3 `ctx.sessionData` service. */
export interface DshSessionDataHandleLike {
  flush?(): Promise<void>;
  close?(): Promise<void>;
}

export interface DshSessionDataViewLike {
  fork(
    childId: string,
    options: { at: number; meta?: Record<string, unknown> },
  ): Promise<DshSessionDataHandleLike>;
}

/** Structural `SessionDataService` (`ctx.sessionData`) from dsh 0.3. */
export interface DshSessionDataLike {
  create(
    id: string,
    meta?: Record<string, unknown>,
  ): Promise<DshSessionDataHandleLike>;
}

/**
 * Optional per-session agent-delivery seam for {@link DshSessionAdapter.prompt}.
 *
 * dsh (DeepSeek Harness) has NO `prompt` on the SessionStore — prompting is
 * driven by the live agent loop, so rolebox's graph-notify reminders (which
 * are delivered through `ISessionClient.prompt`, the SAME path opencode/Pi
 * use) need a host-way in. On dsh that way is the live `Agent` surface
 * (`ctx.agents` → `AgentRegistry.get(sessionId)` → one of the agent's
 * delivery members), which this seam abstracts so the adapter stays SDK-free
 * (the dsh surface is consumed structurally against the shapes verified in
 * `docs/dsh-plugin-contract.md` §4.2 — the Agent signature is duck-typed).
 *
 * The plugin's injector selects the delivery member from `noReply`, matching
 * opencode/Pi semantics (`triggerTurn = !noReply`): `noReply: true` uses the
 * non-waking `inject` member only (:124-132 — queues model-facing context
 * WITHOUT waking an idle driver); `noReply: false` uses a WAKING member —
 * `steer` (rc.6 runtime-types.d.ts:116-123: an idle driver starts a turn; a
 * running driver consumes it at its next step boundary), then `followup`
 * (:110-115: queues an ordinary follow-up turn and wakes the driver);
 * `undefined` keeps the legacy best-effort preference (waking preferred,
 * `inject` fallback). A member the chosen mode requires but the agent does not
 * expose degrades to `null` rather than silently delivering with the wrong
 * wake behavior.
 *
 * When the plugin provides an injector (wired from an optional `ctx.agents`
 * probe — the service may be absent in minimal/headless profiles), `prompt()`
 * routes the reminder into the target session's live agent. Absent → the
 * adapter keeps its documented no-op (returns `null`), and the graph
 * notification source logs the degraded reminder instead of crashing. This is
 * intentionally BEST-EFFORT: the `GraphNotifySource` config is wired on the
 * dsh path, but a session with no live agent (or a host without `ctx.agents`)
 * degrades to the same silent-drop marker the engine already records for a
 * missing emperor session, never a crash.
 */
export interface DshPromptInjector {
  /**
   * Inject a text reminder into a session's live agent.
   *
   * @param sessionId - The target dsh session id (the emperor/orchestrator
   *   session that owns the graph run this reminder reports on).
   * @param text      - The `<system-reminder>` body (contains the graph
   *   marker + agent). Already carries the resolved agent inline.
   * @param options   - Optional prompt metadata forwarded from
   *   `ISessionClient.prompt` (`agent`, `noReply`). `noReply` SELECTS the
   *   delivery member (see the interface docstring): `true` = non-waking
   *   `inject`, `false` = waking `steer`/`followup`, `undefined` = legacy
   *   best-effort.
   * @returns A message id (unique per injected message), or `null` when the
   *   session has no live agent / the required delivery member is absent, so
   *   the caller can degrade cleanly.
   */
  inject(
    sessionId: string,
    text: string,
    options?: { agent?: string; noReply?: boolean },
  ): Promise<{ id: string } | null>;
}

/** Options for constructing a {@link DshSessionAdapter}. */
export interface DshSessionAdapterOptions {
  /** Optional logger name override. */
  loggerName?: string;
  /**
   * Optional agent-injection seam (see {@link DshPromptInjector}). When
   * present, `prompt()` routes graph-notify reminders into the target session's
   * live agent; absent, `prompt()` keeps its documented no-op.
   */
  promptInjector?: DshPromptInjector;
  /** dsh 0.3 `ctx.sessionData` service used when the Store no longer creates or forks sessions itself. */
  sessionData?: DshSessionDataLike;
  /** Subscribe to host session disposal so created Session data handles can close. */
  onSessionDisposed?: (listener: (sessionId: string) => void) => () => void;
}
