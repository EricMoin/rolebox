import type { ChildProcess } from "node:child_process";
import type { CanonicalEventType } from "../../../ports/event-bridge.ts";
import type { PiJsonEventType } from "../hooks/event-bridge.ts";
import type { MemoryConfig } from "../../../../memory/types.ts";
import type { Message } from "../../../types.ts";

/**
 * Agent configuration for a spawned Pi process session.
 * Holds the model identifier, tool list, and system prompt text
 * that are passed as CLI arguments to the Pi binary.
 */
export interface PiProcessAgentConfig {
  /** Model identifier string (e.g., "claude-sonnet-4-20250514"). */
  model: string;
  /** Tool names available to this agent session. */
  tools: string[];
  /** System prompt text written to a temp file for --append-system-prompt. */
  systemPrompt: string;
  /** Prepared role context for graph attempts; ordinary child sessions keep systemPrompt. */
  graphWorkerSystemPrompt?: string;
  memory?: MemoryConfig;
  toolPolicy?: Record<string, boolean>;
  /**
   * True when this process runs a durable-team peer session. The spawned Pi
   * child then enables its member-only team tools against the shared workspace
   * team store and records its workspace for that store.
   */
  teamMember?: boolean;
  /** Absolute workspace that owns the team store and team session history. */
  teamWorkspace?: string;
}

/**
 * Internal record tracking a spawned Pi process session.
 * Each entry in the processes Map corresponds to one session.
 */
export interface ProcessRecord {
  /** Session ID — mirrored onto the record so event handlers can emit. */
  id: string;
  /**
   * Monotonic generation of the current child run. Incremented synchronously
   * when a new spawn begins; async handlers/finalizers from an older run must
   * verify both this id and their captured ChildProcess before touching the
   * record.
   */
  runId: number;
  /**
   * The spawned child process, or null before the first spawn / after a
   * failed spawn or continuation reset. Finalization leaves the reference so
   * stale events stay attributable by `runId` + process identity; liveness is
   * `proc !== null && exitCode === null && exited !== true`.
   */
  proc: ChildProcess | null;
  /** Messages accumulated from parsed JSON events. */
  messages: Message[];
  /**
   * Exit code from the completed process. Null while running, and also when
   * the process ended without an exit code (e.g. killed by a signal); consult
   * `exited` rather than `exitCode === null` to test whether the run finished.
   */
  exitCode: number | null;
  /** Terminating signal when the process was signalled, else null/undefined. */
  signal?: NodeJS.Signals | null;
  /**
   * Structured failure diagnostics captured by the runner before any failure
   * text was appended to `stderr` (used by graph-worker observations).
   */
  failure?: PiProcessFailureInfo;
  /** True once the terminal exit/error path has finalized the run. Omitted on recovered records. */
  exited?: boolean;
  /** Bounded stderr output from the child process. */
  stderr: string;
  /** Agent configuration used for the spawn CLI arguments. */
  agentConfig: PiProcessAgentConfig;
  /** Resolver for the pending prompt/process completion. */
  resolve: ((value: { parts: Array<{ type: string; text?: string }> } | null) => void) | null;
  /** Rejecter for process errors. */
  reject: ((err: Error) => void) | null;
  /**
   * True once a synthetic session.idle has been emitted for this record
   * (either by turn_end early completion or by the process exit handler).
   * Guards against double-emission now that completion can be driven by
   * the event stream instead of process exit.
   */
  idleEmitted: boolean;
  /**
   * Epoch-ms timestamp of the last liveness activity heartbeat relayed to
   * the event bridge for this session. 0 until the first activity event.
   * Used to throttle heartbeats (one per record per
   * {@link ACTIVITY_HEARTBEAT_INTERVAL_MS}) so a streaming child cannot
   * flood the bridge with an event per token delta.
   */
  lastActivityEmittedAt: number;
  /** Sidecar file path for appending JSON events (null if not available). */
  sidecarPath: string | null;
  /**
   * True when the caller requested cancellation for the current run. The
   * process runner classifies any resulting exit as an abort failure rather
   * than a successful completion. Kept optional so recovered records retain
   * their persisted shape.
   */
  abortRequested?: boolean;
}

/** Structured terminal-failure facts retained on a process record. */
export interface PiProcessFailureInfo {
  readonly message: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  /** Bounded, sanitized tail of the child's raw stderr (without failure text). */
  readonly stderr: string;
}

/**
 * Finalized agent message carried inside pi 0.81.x message_start / message_end
 * events. Mirrors the AgentMessage shapes in the pi dist:
 * @earendil-works/pi-ai/dist/types.d.ts — UserMessage / AssistantMessage /
 * ToolResultMessage / custom messages. Content is a string (user prompt) or an
 * array of content entries (text / thinking / toolCall / image / ...).
 */
export interface PiAgentMessage {
  role?: string;
  content?: string | Array<Record<string, unknown>>;
  stopReason?: string;
  errorMessage?: string;
  timestamp?: number;
  [key: string]: unknown;
}

/**
 * Streaming sub-event carried inside pi 0.81.x message_update events.
 * Mirrors AssistantMessageEvent from
 * @earendil-works/pi-ai/dist/types.d.ts:344-395 — variants include
 * text_delta { delta }, thinking_delta { delta }, plus start/end markers.
 */
export interface PiAssistantMessageEvent {
  type?: string;
  contentIndex?: number;
  delta?: string;
  [key: string]: unknown;
}

/**
 * Top-level `type` values the `pi --mode json` parser recognizes: the host wire vocabulary
 * plus the rolebox canonical names the stream may echo back (handled as debug no-ops).
 */
export type PiStreamEventType = PiJsonEventType | CanonicalEventType;

/**
 * Shape of a single JSON event line emitted by `pi --mode json` on stdout.
 * Each line is one JSON event object with at minimum a `type` field.
 *
 * The type is declared as the recognized vocabulary so the switch in
 * `_handleJsonEvent` checks every case label; parsing stays structural
 * (`JSON.parse` is unchecked) and unknown values fall through to its `default`.
 */
export interface PiJsonEvent {
  type: PiStreamEventType;
  /** Unique identifier for the event/message element. */
  id?: string;
  /** Session identifier associated with the event. */
  sessionID?: string;
  /** Message identifier this event belongs to. */
  messageID?: string;
  /** Role of the message sender ("user" | "assistant"). */
  role?: string;
  /** Text content for the plain-text stream event. */
  text?: string;
  /** Tool name for tool events. */
  tool?: string;
  /** Tool call identifier for tool events. */
  callID?: string;
  /** Tool state for tool result events. */
  state?: Record<string, unknown>;
  /** Tool input for legacy tool_call events. */
  input?: Record<string, unknown>;
  /** Tool output for legacy tool_result events. */
  output?: string;
  /** Tool result title for legacy tool_result events. */
  title?: string;
  /** Tool result metadata for legacy tool_result events. */
  metadata?: Record<string, unknown>;
  // ── pi 0.81.x agent-run vocabulary (dist/core/extensions/types.d.ts) ──
  /** Finalized agent message (message_start / message_end). */
  message?: PiAgentMessage;
  /** Streaming delta sub-event (message_update). */
  assistantMessageEvent?: PiAssistantMessageEvent;
  /** Tool call id (tool_execution_start / update / end). */
  toolCallId?: string;
  /** Tool name (tool_execution_start / update / end). */
  toolName?: string;
  /** Tool arguments (tool_execution_start / update). */
  args?: Record<string, unknown>;
  /** Partial streaming result (tool_execution_update). */
  partialResult?: unknown;
  /** Final tool result (tool_execution_end). */
  result?: unknown;
  /** Whether the tool failed (tool_execution_end). */
  isError?: boolean;
  /** Turn index (turn_start / turn_end). */
  turnIndex?: number;
  /** Event timestamp (turn_start). */
  timestamp?: number;
  /** Any additional event-specific properties. */
  [key: string]: unknown;
}

/**
 * Runtime guard for one parsed stdout/sidecar JSON value: a plain object with
 * a non-empty string `type`. Keeps `JSON.parse` results from being trusted as
 * {@link PiJsonEvent} through an unchecked assertion.
 */
export function isPiJsonEvent(value: unknown): value is PiJsonEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && type.length > 0;
}

/**
 * Default agent configuration used when no agent config is provided
 * for a session. Uses a reasonable default model and empty tools.
 */
export const DEFAULT_AGENT_CONFIG: Readonly<PiProcessAgentConfig> = Object.freeze({
  model: "default",
  tools: Object.freeze([]) as unknown as string[],
  systemPrompt: "",
});
