/**
 * Shared canonical types for the platform abstraction layer.
 * These types are platform-agnostic and must NOT import from any SDK.
 */

import type { z } from "zod";
import type { ToolResult } from "../utils/tool-types.ts";

export type { ToolAttachment, ToolResult } from "../utils/tool-types.ts";

// ── Tool types ───────────────────────────────────────────────────────────────

/**
 * One file observation a tool really performed.
 *
 * The TOOL reports only what happened — the physical path it read or wrote and
 * whether content was present or a read proved the target absent. The HOST owns
 * target identity, version tokens and event emission; nothing about content,
 * arguments or prompts is carried here.
 */
export interface CanonicalFileObservation {
  /** Absolute physical path the tool actually read or wrote. Never persisted or logged. */
  readonly path: string;
  /** present: the tool read/wrote content at this target; absent: a read proved the target missing. */
  readonly kind: "present" | "absent";
}

/** Which role-asset family a loader attempted to load. */
export type CanonicalAssetKind = "skill" | "reference";

/**
 * Structured failure category of an asset load attempt. Never a raw error
 * message: the host and the observation tree only ever see this closed enum.
 */
export type CanonicalAssetLoadError =
  | "not-found" | "unreadable" | "no-roles" | "no-active-role" | "denied"
  | "invalid-name" | "invalid-arguments" | "cancelled" | "unavailable"
  | "invalid-output" | "tool-error" | "unknown";

/**
 * One structured asset-load attempt a tool really performed.
 *
 * Only the requested asset name (an identifier, never content), its kind and
 * whether the real load succeeded with an optional closed-enum error are
 * reported. Never skill/reference content, paths, arguments or error text.
 */
export interface CanonicalAssetLoadObservation {
  readonly kind: CanonicalAssetKind;
  readonly name: string;
  readonly ok: boolean;
  readonly error?: CanonicalAssetLoadError;
}

/**
 * Optional host execution seam for a worker tool broker.
 *
 * A host that can execute another tool through its complete native pipeline
 * (validation, permission checks, before/after hooks and nested-call
 * semantics) installs this on the tool context; the worker capability tools
 * call it for `graph_worker_tools(call)` and `graph_worker_code`. The promise
 * resolves to a normalized, JSON-serializable tool result (hosts must not rely
 * on the callee throwing for an ordinary tool failure). Hosts without a safe
 * broker leave it undefined and the broker refuses with an explicit error.
 */
export type CanonicalHostToolCall = (
  name: string,
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

/**
 * Context provided to a tool's execute function.
 * Platform adapters map their native context to this shape.
 */
export type CanonicalToolContext = {
  sessionID: string;
  messageID: string;
  agent: string;
  /** Current project directory for this session. */
  directory: string;
  /** Project worktree root for this session. */
  worktree: string;
  abort: AbortSignal;
  metadata(input: {
    title?: string;
    metadata?: Record<string, unknown>;
  }): void;
  ask(input: {
    permission: string;
    patterns: string[];
    always: string[];
    metadata: Record<string, unknown>;
  }): Promise<void>;
  /**
   * Optional host-provided observation seam. A host that can observe file
   * activity (DSH `fs/observed`) installs it; other hosts leave it undefined.
   * The tool reports ONLY what really happened; the host owns target identity,
   * version tokens and emission. Errors are swallowed by the host adapter and
   * never change the tool result.
   */
  observeFile?(event: CanonicalFileObservation): Promise<void> | void;
  /**
   * Optional host-provided observation seam for real role-asset load attempts
   * (skill/reference loaders). The DSH adapter installs it so the structured
   * outcome can be attached to the tool result; every other host leaves it
   * undefined and the tools behave exactly as before. Errors from the port are
   * swallowed by the tool and never change the tool result.
   */
  observeAssetLoad?(event: CanonicalAssetLoadObservation): Promise<void> | void;
  /**
   * Optional host tool-execution seam used by the worker broker tools. The Pi
   * adapter maps `ctx.executeTool` onto it; other hosts leave it undefined.
   */
  hostToolCall?: CanonicalHostToolCall;
};

/**
 * Optional deprecation info for a tool definition.
 * When set, the tool's description is augmented with a deprecation notice
 * in the LLM-facing system prompt, and invoking the tool logs a warning.
 * - `true` marks the tool as deprecated without additional context.
 * - `{ since, message }` provides version info and a migration hint.
 */
export type DeprecatedInfo = {
  /** Version or date when the deprecation took effect. */
  since: string;
  /** Migration hint or reason for deprecation. */
  message: string;
};

/**
 * A platform-agnostic tool definition.
 * This is the canonical shape that all tools define against.
 * Platform adapters compile this into their native tool format.
 */
export type CanonicalToolDef<Args extends z.ZodRawShape = z.ZodRawShape> = {
  description: string;
  /** Marks this tool as deprecated. The LLM will see a deprecation notice
   * and runtime invocations will emit a warning log.
   */
  deprecated?: boolean | DeprecatedInfo;
  args: Args;
  execute(
    args: z.infer<z.ZodObject<Args>>,
    context: CanonicalToolContext,
  ): Promise<ToolResult>;
};

// ── Event types ──────────────────────────────────────────────────────────────

/**
 * Canonical event types that the platform abstraction recognizes.
 * Platform adapters map their native event types to these.
 */
export type CanonicalEventType =
  | "session.idle"
  | "session.status"
  | "session.updated"
  | "session.error"
  | "session.created"
  | "session.deleted"
  | "message.created"
  | "message.updated"
  | "message.completed"
  | "part.created"
  | "part.updated"
  | "unknown";

/**
 * A platform-agnostic event. All platform events are normalized to this shape
 * before being processed by the core event handler.
 */
export type CanonicalEvent = {
  type: CanonicalEventType;
  /** Raw event type string from the platform (preserved for debugging). */
  rawType: string;
  /** Platform-specific event properties. */
  properties: Record<string, unknown>;
};

// ── Agent types ──────────────────────────────────────────────────────────────

/**
 * A platform-agnostic agent definition.
 * Platform adapters translate this to their native agent config format.
 */
export type AgentDefinition = {
  /** Unique agent identifier (e.g. "emperor--chancellor"). */
  id: string;
  /** Human-readable agent name. */
  name: string;
  /** Agent description. */
  description: string;
  /** System prompt for the agent. */
  systemPrompt: string;
  /** Optional model override. */
  model?: string;
  /** Optional role mode (e.g. "primary", "subagent") for file-based registrars. */
  mode?: string;
  /** Agent-specific tool permissions. */
  tools?: {
    allow?: string[];
    deny?: string[];
  };
  /** Max steps before forced termination. */
  maxSteps?: number;
};

// ── Session types (re-exported from session/types for convenience) ───────────

export type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../session/types.ts";

/**
 * Error thrown when a platform SDK EXPLICITLY REJECTS a session create —
 * i.e. the result-tuple `error` field is present (a real server-side
 * rejection, e.g. HTTP 400 `BadRequestError`), as opposed to a transport /
 * network failure that manifests as a thrown exception.
 *
 * Distinguishing contract for the dispatch launcher's create-retry loop
 * (src/dispatch/core/task-launcher.ts — startBackgroundTask):
 *   - `SessionCreateRejectedError` → REJECTION → NEVER retried. The reason is
 *     surfaced verbatim so a rejection is never masked as "empty response".
 *   - any other thrown `Error`     → TRANSIENT transport failure → RETRIED.
 *   - a bare `null` return         → rejection with no reason available
 *     (still not retried).
 *
 * The `isSessionRejected` marker field makes the guard robust even if the class
 * is duplicated across module instances (isolated module caches).
 */
export class SessionCreateRejectedError extends Error {
  readonly isSessionRejected = true as const;
  /** Structured code from the server, when available (e.g. SDK error `name`). */
  readonly code?: string;

  constructor(reason: string, code?: string) {
    super(reason);
    this.name = "SessionCreateRejectedError";
    this.code = code;
  }
}

/**
 * Type guard for `SessionCreateRejectedError`. Checks the structural marker so
 * a rejection thrown by another copy of the class (module-cache isolation) is
 * still recognized as non-transient.
 */
export function isSessionCreateRejected(
  err: unknown,
): err is SessionCreateRejectedError {
  return (
    err instanceof SessionCreateRejectedError ||
    (typeof err === "object" &&
      err !== null &&
      (err as { isSessionRejected?: unknown }).isSessionRejected === true)
  );
}
