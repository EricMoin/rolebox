/**
 * Pi Chat-Message Activation Adapter — `src/platform/adapters/pi/hooks/chat-activation.ts`
 * (subtask S8)
 *
 * Detects user messages on the Pi platform and runs the shared opencode
 * `handleChatMessage` pipeline (`src/hooks/chat-message.ts`) against them, so
 * function activation works on Pi exactly like the opencode `chat.message`
 * hook (hook-service.ts:207-213) without an opencode hook host:
 *
 *   - `|fn|` parsing / activation (`parseFunctionActivation` +
 *     `functionSessionState.activate`)
 *   - auto-activation on the first user message
 *     (`roleAutoActivateMap` / `roleLockedMap` → `activateDefaults`)
 *   - wake-event unblocking for gated functions (dispatch notifications and
 *     `[HITL APPROVAL REQUIRED]` messages clear `phase: "gated"`)
 *   - `sessionAgentRegistry` recording
 *
 * User-message detection has two paths:
 *
 *   1. **Primary (live events):** `pi.on("message_start")` events whose
 *      host `message.role === "user"`. The user text is read from
 *      `message.content` (a plain string for UserMessage, or a content
 *      array of text entries) and the fingerprint uses the host message
 *      timestamp plus a content hash.
 *   2. **Fallback (session restore):** on host `session_start` events with a
 *      restore reason (`startup`/`reload`/`resume`/`fork`), or for legacy
 *      events without a message role / with an explicit resume signal, the
 *      LAST user message of the invoking session is read from the canonical
 *      transcript through `deps.session.messages(sessionID)` and replayed
 *      through the pipeline — restoring function activation state after an
 *      extension reload or `/resume`. Ordinary live assistant `message_start`
 *      events skip the fallback entirely (no O(transcript) read).
 *
 * Synthetic injections are skipped **exactly as chat-message.ts:26-29**:
 *
 *   - On the live event path the shared pipeline applies that predicate
 *     internally (the same behavior as opencode, where synthetic re-entries
 *     DO pass through the `chat.message` hook so wake-event unblocking for
 *     dispatch notifications still fires).
 *   - On the JSONL fallback path the same predicate is applied here, so a
 *     historical synthetic injection (e.g. a persisted loop-progress marker
 *     or dispatch notification) is never replayed as a genuine user message.
 *
 * A per-session dedup map keyed by a shared short content-hash fingerprint
 * (message timestamp + text when available) prevents a message from being fed
 * through the pipeline twice — whether re-emitted by Pi or re-read from the
 * transcript fallback — without retaining the full prompt as the cached key.
 *
 * @module
 */

import { createHash } from "node:crypto";
import { handleChatMessage } from "../../../../hooks/chat-message.ts";
import type { HookDeps } from "../../../../hooks/deps.ts";
import type { HookState } from "../../../../hooks/state.ts";
import { isDispatchNotification } from "../../../../dispatch/notification.ts";
import { LOOP_PROGRESS_MARKER } from "../../../../loop/constants.ts";
import { COPILOT_MARKER } from "../../../../copilot/constants.ts";
import { createSubLogger } from "../../../../logger.ts";
import type { PiEventType } from "./event-bridge.ts";
import { setBoundedMap } from "../../../collections.ts";
import {
  extensionEventAgent,
  extensionEventSessionId,
  extensionField,
  isExtensionRecord,
  type PiActiveAgentLookup,
  subscribeExtensionEvent,
  type PiExtensionEventHost,
} from "../extension-api.ts";

/** Upper bound on dedup fingerprints remembered per pipeline instance. */
export const PI_CHAT_ACTIVATION_DEDUP_LIMIT = 512;

const log = createSubLogger("pi-chat-activation");

// ── Per-session dedup ────────────────────────────────────────────────────────

/**
 * Per-pipeline fallback dedup maps for direct `runPiChatActivation` callers
 * that do not pass an explicit map. Keyed by the HookDeps instance (one per
 * wired pipeline), never module-global, and bounded by
 * {@link PI_CHAT_ACTIVATION_DEDUP_LIMIT}.
 */
let fallbackDedup = new WeakMap<object, Map<string, string>>();

function dedupFor(
  explicit: Map<string, string> | undefined,
  options: PiChatActivationRunOptions,
): Map<string, string> {
  if (explicit !== undefined) return explicit;
  const key: object = options.deps;
  let map = fallbackDedup.get(key);
  if (map === undefined) {
    map = new Map<string, string>();
    fallbackDedup.set(key, map);
  }
  return map;
}

function rememberFingerprint(dedup: Map<string, string>, sessionID: string, fingerprint: string): void {
  setBoundedMap(dedup, sessionID, fingerprint, PI_CHAT_ACTIVATION_DEDUP_LIMIT);
}

/**
 * Clear the fallback per-pipeline dedup registry (test/teardown helper).
 * Explicit per-wiring maps are owned and cleared by their wiring.
 */
export function resetPiChatActivationDedup(): void {
  fallbackDedup = new WeakMap<object, Map<string, string>>();
}

// ── Synthetic-injection predicate (chat-message.ts:26-29) ───────────────────

/**
 * Synthetic-injection predicate — mirrors `chat-message.ts:26-29` EXACTLY
 * (same markers, same expression). Used by the JSONL fallback replay path to
 * avoid re-processing a historical auto-continue / loop-progress / dispatch
 * notification as a genuine user message. The live event path delegates to
 * the shared pipeline, which applies this same predicate internally.
 */
function isSyntheticInjection(text: string): boolean {
  return (
    text.includes("[auto-continue") ||
    text.includes(LOOP_PROGRESS_MARKER) ||
    // Retained for history: legacy copilot injections stay synthetic on replay.
    text.includes(COPILOT_MARKER) ||
    isDispatchNotification(text)
  );
}

// ── Text-extraction helpers ─────────────────────────────────────────────────

/**
 * Extract the user text from a Pi `message.content` payload. User messages
 * carry a plain prompt string; content arrays (text / thinking / toolCall /
 * image entries) contribute their text entries joined by newlines.
 */
function extractUserText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const entry of content) {
      if (entry === null || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (e.type === "text" && typeof e.text === "string") parts.push(e.text);
    }
    return parts.join("\n");
  }
  return "";
}

/** Loose canonical shape of a message parsed from the session transcript. */
type TranscriptMessage = {
  info?: { role?: string; id?: string; time?: { created?: number } };
  parts?: Array<{ type?: string; text?: unknown }>;
};

/**
 * Find the LAST user message in a session's transcript and return its text
 * (every text part joined by newlines, matching the live path) plus its
 * timestamp when present. Returns `null` when the session has no user message
 * with text.
 */
function lastUserMessage(
  messages: readonly unknown[],
): { text: string; timestamp?: number } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i] as TranscriptMessage | null | undefined;
    if (!msg || !isExtensionRecord(msg.info) || msg.info.role !== "user") continue;
    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    const texts: string[] = [];
    for (const part of parts) {
      if (
        isExtensionRecord(part) &&
        part.type === "text" &&
        typeof part.text === "string"
      ) {
        texts.push(part.text);
      }
    }
    const text = texts.join("\n");
    if (text.length === 0) continue;
    const created = isExtensionRecord(msg.info.time)
      ? msg.info.time.created
      : undefined;
    const timestamp =
      typeof created === "number" && Number.isFinite(created) && created > 0
        ? created
        : undefined;
    return timestamp === undefined ? { text } : { text, timestamp };
  }
  return null;
}

/** Normalize a host message timestamp (positive finite epoch-ms only). */
function messageTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/**
 * Shared short fingerprint for the live and fallback paths. The prompt text
 * is hashed (never stored raw) and the host message timestamp is included
 * when available so two distinct prompts with identical text are not folded.
 */
function chatFingerprint(text: string, timestamp?: number): string {
  const digest = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
  return timestamp === undefined ? `u:${digest}` : `u:${timestamp}:${digest}`;
}

/**
 * Detect an explicit legacy resume/restore signal on a message_start event.
 * Current hosts signal restores through the `session_start` event's `reason`;
 * this keeps old synthetic events working while ordinary live assistant
 * events never pay O(transcript) I/O.
 */
function isResumeOrRestoreEvent(event: Record<string, unknown>): boolean {
  if (
    event.resume === true ||
    event.restore === true ||
    event.isResume === true ||
    event.isRestore === true
  ) {
    return true;
  }
  for (const key of ["reason", "trigger", "source", "signal"] as const) {
    const value = event[key];
    if (
      typeof value === "string" &&
      /^(?:resume|restore|session[_-]?resume|session[_-]?restore)$/i.test(value.trim())
    ) {
      return true;
    }
  }
  return false;
}

/** Host `session_start` reasons that mean there may be a prior transcript. */
const RESTORE_SESSION_START_REASONS: ReadonlySet<string> = new Set([
  "startup",
  "reload",
  "resume",
  "fork",
]);

// ── Runner ───────────────────────────────────────────────────────────────────

export interface PiChatActivationRunOptions {
  /**
   * Pi extension context — `sessionManager.getSessionId()` resolves the
   * session id; `ctx.agent` is an agent fallback (same chain as the S7
   * system-transform adapter).
   */
  ctx?: Record<string, unknown> | undefined;
  /** S6 hook state (pendingCorrections, sessionAgentRegistry, …). */
  state: HookState;
  /** S6 hook deps (session client, role maps, custom hooks, …). */
  deps: HookDeps;
  /**
   * Session-aware Pi active-agent lookup (role switcher) used as the agent
   * fallback after an explicit event/ctx agent field. The session id is
   * resolved from the event/context.
   */
  activeAgent?: PiActiveAgentLookup | undefined;
  /**
   * Optional per-pipeline dedup map (`sessionID → fingerprint`). Wiring owns
   * one map per subscription so two pipelines in one process cannot suppress
   * each other's messages.
   */
  dedup?: Map<string, string>;
}

export interface PiChatActivationResult {
  /** True when the message was fed through the chat-message pipeline. */
  processed: boolean;
}

/**
 * Run the shared `handleChatMessage` pipeline against a Pi `message_start`
 * event (or the session's last JSONL user message when the event does not
 * identify one). Resolves session id / agent via the shared Pi helpers,
 * builds the `{ agent, sessionID }` input + `{ parts: [{ type: "text",
 * text }] }` output shape the opencode `chat.message` hook uses, and
 * delegates to the pipeline with the S6 `state` + `deps`.
 *
 * Returns `{ processed: true }` when the pipeline ran, `{ processed: false }`
 * when there was nothing to run (no session id, assistant message with no
 * replayable user message, dedup hit, or synthetic fallback). Errors are
 * swallowed and logged — a detection defect must never break the Pi runtime.
 */
export async function runPiChatActivation(
  event: Record<string, unknown>,
  options: PiChatActivationRunOptions,
): Promise<PiChatActivationResult> {
  const { state, deps, activeAgent } = options;
  const eventRecord: Record<string, unknown> = isExtensionRecord(event) ? event : {};

  const sessionID = extensionEventSessionId(eventRecord, options.ctx);
  if (!sessionID) {
    log.debug("runPiChatActivation: no session id — skipping");
    return { processed: false };
  }
  const agent = extensionEventAgent(eventRecord, activeAgent, options.ctx, (err) => {
    log.debug("extractPiAgent: activeAgent.get() threw", {
      error: err instanceof Error ? err.message : String(err),
    });
  });
  const dedup = dedupFor(options.dedup, options);

  const eventType = extensionField(eventRecord, "type");
  const isSessionStartEvent = eventType === "session_start";

  // ── Primary: the event itself is a user message ────────────────────────
  // Host MessageStartEvent shape: { type, message: AgentMessage }, where a
  // user message carries role "user", content and timestamp. Legacy events
  // may carry a top-level role instead.
  const rawMessageField = extensionField(eventRecord, "message");
  const rawMessage = isExtensionRecord(rawMessageField)
    ? rawMessageField
    : undefined;
  const isEventUserMessage =
    !isSessionStartEvent &&
    (rawMessage?.role === "user" || extensionField(eventRecord, "role") === "user");

  if (isEventUserMessage) {
    const text = extractUserText(
      rawMessage?.content ?? extensionField(eventRecord, "text"),
    );
    const timestamp = messageTimestamp(rawMessage?.timestamp);
    const fingerprint = chatFingerprint(text, timestamp);
    if (dedup.get(sessionID) === fingerprint) {
      // Re-emitted message — already handled.
      return { processed: false };
    }
    await handleChatMessage(
      { agent, sessionID },
      { parts: [{ type: "text", text }] },
      state,
      deps,
    );
    rememberFingerprint(dedup, sessionID, fingerprint);
    return { processed: true };
  }

  // ── Restore gate ────────────────────────────────────────────────────────
  // Host: `session_start` with reason "new" has no history to restore;
  // reasons "startup"/"reload"/"resume"/"fork" may have a prior transcript
  // and restore function activation state. Legacy message_start events with
  // no role or an explicit resume signal keep the old fallback behavior.
  if (isSessionStartEvent) {
    const reason = extensionField(eventRecord, "reason");
    if (typeof reason !== "string" || !RESTORE_SESSION_START_REASONS.has(reason)) {
      return { processed: false };
    }
  } else {
    const isEventAssistantMessage =
      rawMessage?.role === "assistant" ||
      extensionField(eventRecord, "role") === "assistant";
    if (isEventAssistantMessage && !isResumeOrRestoreEvent(eventRecord)) {
      return { processed: false };
    }
  }

  // ── Fallback: replay the last transcript user message ────────────────────
  // Fires on a restoring session_start, legacy events that do not identify a
  // user message, or an explicit resume/restore signal. Restores function
  // activation state lost when the extension reloaded mid-session.
  let messages: unknown[];
  try {
    messages = (await deps.session.messages(sessionID)) as unknown[];
  } catch (err) {
    log.debug("runPiChatActivation: session read failed", {
      sessionID,
      error: err instanceof Error ? err.message : String(err),
    });
    return { processed: false };
  }
  if (!Array.isArray(messages)) return { processed: false };

  const last = lastUserMessage(messages);
  if (!last) return { processed: false };

  // Historical synthetic injections are never replayed as genuine user
  // messages (chat-message.ts:26-29 predicate).
  if (isSyntheticInjection(last.text)) return { processed: false };

  const fingerprint = chatFingerprint(last.text, last.timestamp);
  if (dedup.get(sessionID) === fingerprint) {
    return { processed: false };
  }

  await handleChatMessage(
    { agent, sessionID },
    { parts: [{ type: "text", text: last.text }] },
    state,
    deps,
  );
  rememberFingerprint(dedup, sessionID, fingerprint);
  return { processed: true };
}

// ── Wiring ───────────────────────────────────────────────────────────────────

export interface WirePiChatActivationOptions {
  /** Structural Pi extension host surface (optional peer dependency). */
  pi: PiExtensionEventHost;
  /** S6 hook state (the shared pipeline's `state`). */
  state: HookState;
  /** S6 hook deps (the shared pipeline's `deps`). */
  deps: HookDeps;
  /**
   * Session-aware Pi active-agent lookup (role switcher) used as the agent
   * fallback after an explicit event/ctx agent field. The session id is
   * resolved from the event/context.
   */
  activeAgent?: PiActiveAgentLookup | undefined;
  /**
   * Opt-out switch (child-process mode, subtask S2). When `false` the
   * wiring is skipped entirely — no `message_start` subscription is
   * created and `handleChatMessage` is never invoked, so a spawned Pi
   * subagent does not re-run the parent-side chat-activation machinery on
   * top of the `--append-system-prompt` it already received. Defaults to
   * `true`.
   */
  enabled?: boolean;
}

export interface PiChatActivationWireResult {
  /**
   * Remove the Pi-side subscriptions (host `pi.on` returns an unsubscribe
   * function) and drop the pipeline's dedup state. Safe to call repeatedly.
   */
  unsubscribe: () => void;
}

/**
 * Subscribe `pi.on("message_start")` and `pi.on("session_start")`, routing
 * every event through `runPiChatActivation` using the shared S6 pipeline
 * state/deps. Degrades gracefully when the Pi API lacks `.on()`.
 */
export function wirePiChatActivation(
  options: WirePiChatActivationOptions,
): PiChatActivationWireResult {
  const { pi, state, deps, activeAgent, enabled = true } = options;

  if (!enabled) {
    log.debug("Pi chat activation disabled (child-process mode) — not wired");
    return { unsubscribe: () => {} };
  }

  if (typeof pi.on !== "function") {
    log.debug("Pi API lacks .on() — chat activation not wired");
    return { unsubscribe: () => {} };
  }

  // One dedup map per wiring/pipeline instance; bounded per map.
  const dedup = new Map<string, string>();
  const unsubscribers: Array<() => void> = [];
  let active = true;

  const makeHandler = (eventName: string) =>
    async (event: unknown, ctx: unknown): Promise<void> => {
      if (!active) return;
      try {
        await runPiChatActivation(
          isExtensionRecord(event) ? event : {},
          {
            ctx: isExtensionRecord(ctx)
              ? ctx
              : isExtensionRecord(pi.ctx)
                ? pi.ctx
                : undefined,
            state,
            deps,
            activeAgent,
            dedup,
          },
        );
      } catch (err) {
        // Never throw into the Pi runtime — log and move on.
        log.debug(`${eventName} activation handler error`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

  const subscribe = (eventName: PiEventType): void => {
    const result = subscribeExtensionEvent(pi, eventName, makeHandler(eventName));
    if (!result.ok) {
      log.debug("Pi chat activation subscription failed", {
        event: eventName,
        error: result.error instanceof Error ? result.error.message : String(result.error),
      });
      return;
    }
    if (result.unsubscribe !== undefined) unsubscribers.push(result.unsubscribe);
  };

  // `satisfies PiEventType` keeps the hook names checked against the host's
  // Extension API union even though `pi` is a structural optional-peer surface.
  subscribe("message_start" satisfies PiEventType);
  subscribe("session_start" satisfies PiEventType);

  log.info("Pi chat activation wired — message_start/session_start → handleChatMessage");

  return {
    unsubscribe: () => {
      if (!active) return;
      active = false;
      dedup.clear();
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch (err) {
          log.debug("Pi chat activation unsubscribe failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    },
  };
}
