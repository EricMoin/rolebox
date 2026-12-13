/**
 * ISessionClient — port interface for session operations.
 *
 * Abstracts the platform-specific session API so that dispatch,
 * notifications, and other services can operate without knowing
 * whether they're running on opencode, Claude Code, MCP, or standalone.
 *
 * Must NOT import from @opencode-ai/plugin or @opencode-ai/sdk.
 */

import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../types.ts";

export type SessionActivity = "running" | "idle" | "interrupted" | "unknown";

/**
 * One content part accepted by {@link ISessionClient.prompt} and
 * {@link ISessionClient.promptSync}.
 *
 * Shared structure rather than a closed discriminated union: adapters keep
 * their existing acceptance of host-specific part types (coercing or joining
 * them as each host requires), while callers and adapters now name the same
 * shape instead of repeating `{ type: string; text: string }` inline.
 */
export interface SessionPromptPart {
  type: string;
  text: string;
}

/**
 * One content part returned by {@link ISessionClient.promptSync}.
 *
 * `text` is optional because a host response can carry parts whose payload is
 * not text (tool calls, reasoning markers, file references).
 */
export interface SessionPromptResultPart {
  type: string;
  text?: string;
}

export interface ISessionClient {
  /** List sessions, optionally filtered by directory. */
  list(directory?: string): Promise<SessionInfo[]>;

  /** Get a single session by ID. */
  get(id: string, directory?: string): Promise<SessionInfo | null>;

  /**
   * Get messages for a session.
   *
   * `limit` is a **tail window**: when omitted or non-positive, return the
   * whole transcript oldest-to-newest; otherwise return at most the most
   * recent `limit` messages, still ordered oldest-to-newest inside that
   * window. Callers that need the beginning of a conversation must read the
   * full transcript or require a separate paging API rather than relying on a
   * host-specific head window.
   */
  messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]>;

  /** Get child sessions spawned from a parent session. */
  children(id: string, directory?: string): Promise<SessionInfo[]>;

  /** Get todo items for a session. */
  todo(id: string, directory?: string): Promise<Todo[]>;

  /** Get file diffs for a session. */
  diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]>;

  /** Fork a session at a specific message. */
  fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null>;

  /** Get session status (idle, busy, retry). */
  status(id: string, directory?: string): Promise<SessionStatus | null>;

  /** Observe live execution separately from an unfinished persisted turn, without restoring a session. */
  observeActivity?(id: string, directory?: string): Promise<SessionActivity>;

  /** Restore a managed peer's existing session for an explicit team resume, without prompting it. */
  prepareResume?(id: string, options: { agent: string }): Promise<boolean>;

  /**
   * Prompt a session asynchronously (fire-and-forget).
   * Used for injecting notes and triggering sub-agent work.
   */
  prompt(
    id: string,
    options: {
      parts: Array<SessionPromptPart>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      /** Optional model override for this prompt. Ignored if the platform does not support per-prompt model selection. */
      model?: { providerID: string; modelID: string };
      /**
       * Set by the loop coordinator to distinguish loop progress markers
       * from general dispatch notifications. When `true`, `triggerTurn` is
       * derived from `noReply`: progress markers are silent (`triggerTurn:
       * false`), final completion messages trigger a turn (`triggerTurn:
       * true`).
       */
      fromLoop?: boolean;
    },
  ): Promise<{ id: string } | null>;

  /**
   * Prompt a session synchronously — waits for the LLM response.
   * Used by sync dispatch executor. Returns response parts or null on failure.
   * Accepts an optional AbortSignal for cancellation.
   */
  promptSync(
    id: string,
    options: {
      parts: Array<SessionPromptPart>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<SessionPromptResultPart> } | null>;

  /**
   * Create a new session.
   * Returns the session info if the platform supports session creation.
   */
  create(options: {
    directory: string;
    agent?: string;
    /** Host agent preset to mount on a new team peer, when available. */
    agentPreset?: string;
    parentID?: string;
  }): Promise<SessionInfo | null>;

  /**
   * Abort a running session.
   * Returns true if the abort was acknowledged.
   */
  abort(id: string): Promise<boolean>;

  /**
   * Compact (summarize/compress) a session's conversation context.
   * Returns true if compaction succeeded. Platforms that do not
   * support context compaction return false.
   */
  compact?(id: string): Promise<boolean>;

  /**
   * Release the durable identity a removed or deleted team member used, so the
   * same role can be added to a team again. Implemented only by platforms that
   * keep their own member-session records; a user session is never forgotten.
   * May defer while another host owns the session; the runtime retries cleanup
   * for removed members and deleted teams on subsequent ticks.
   */
  forget?(id: string): Promise<void>;

  /**
   * Attach a session rolebox created to the host's workspace/grouping
   * accounting, so it is listed with the workspace whose directory it runs in.
   * Implemented only by platforms that keep such an accounting (DSH
   * Workspaces); a host without one omits the method and leaves its sessions
   * where it put them. Best effort: a host that cannot attach rejects, and the
   * peer keeps running.
   */
  attachWorkspace?(id: string): Promise<void>;
}
