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
 *      `message.role === "user"`. The user text is read from
 *      `message.content` (a plain string for UserMessage, or a content
 *      array of text entries).
 *   2. **Fallback (session restore):** when the event does not identify a
 *      user or assistant message (legacy Pi versions without `message.role`)
 *      or carries an explicit resume/restore signal, the LAST user message
 *      of the invoking session is read from the Pi JSONL session file through
 *      `deps.session.messages(sessionID)` and replayed through the pipeline —
 *      this restores function activation state after an extension reload or
 *      `/resume`, when the in-memory hook state was lost. Ordinary live
 *      assistant `message_start` events skip the fallback entirely (no
 *      O(transcript) read).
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
 * A per-session dedup map (keyed by the message id when available) prevents
 * a message from being fed through the pipeline twice — whether re-emitted
 * by Pi or re-read from the JSONL fallback.
 *
 * @module
 */

import { handleChatMessage } from "../../../../hooks/chat-message.ts";
import type { HookDeps } from "../../../../hooks/deps.ts";
import type { HookState } from "../../../../hooks/state.ts";
import { isDispatchNotification } from "../../../../dispatch/notification.ts";
import { LOOP_PROGRESS_MARKER } from "../../../../loop/constants.ts";
import { COPILOT_MARKER } from "../../../../copilot/constants.ts";
import { createSubLogger } from "../../../../logger.ts";
import { extractPiSessionId, extractPiAgent } from "./system-transform.ts";
import type { PiEventType } from "./event-bridge.ts";
import { setBoundedMap } from "../../../collections.ts";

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

/** Loose shape of a message parsed from the Pi JSONL session file. */
type JsonlMessage = {
  info?: { role?: string; id?: string };
  parts?: Array<{ type?: string; text?: string }>;
};

/**
 * Find the LAST user message in a session's parsed JSONL messages and return
 * its text plus its message id (when present). Returns `null` when the
 * session has no user message with text.
 */
function lastUserMessage(
  messages: JsonlMessage[],
): { text: string; id?: string } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.info?.role !== "user") continue;
    const textPart = (msg.parts ?? []).find(
      (p) => p?.type === "text" && typeof p?.text === "string",
    );
    if (textPart?.text) return { text: textPart.text, id: msg.info?.id };
  }
  return null;
}

/**
 * Dedup fingerprint for a live event — prefers the message id so identical
 * follow-up messages are still processed, falling back to a text token only
 * when the event carries no id at all.
 */
function eventFingerprint(event: Record<string, unknown>, text: string): string {
  if (typeof event.messageID === "string" && event.messageID.length > 0) {
    return event.messageID;
  }
  if (typeof event.id === "string" && event.id.length > 0) return event.id;
  return `evt:${text}`;
}

/**
 * Detect an explicit resume/restore signal on a message_start event. Only
 * these (and legacy events without any role) may trigger the JSONL transcript
 * fallback, so ordinary live assistant events never pay O(transcript) I/O.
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
  /** Pi active-agent ref (role switcher) used as the agent fallback. */
  activeAgent?: { get(): string | null } | undefined;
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

  const sessionID = extractPiSessionId(event, options.ctx);
  if (!sessionID) {
    log.debug("runPiChatActivation: no session id — skipping");
    return { processed: false };
  }
  const agent = extractPiAgent(event, activeAgent, options.ctx);
  const dedup = dedupFor(options.dedup, options);

  // ── Primary: the event itself is a user message ────────────────────────
  // pi 0.81.x message_start carries message.role; legacy events may carry a
  // top-level role instead.
  const rawMessage = event.message as
    | { role?: unknown; content?: unknown }
    | undefined;
  const isEventUserMessage =
    rawMessage?.role === "user" || event.role === "user";

  if (isEventUserMessage) {
    const text = extractUserText(rawMessage?.content ?? event.text);
    const fingerprint = eventFingerprint(event, text);
    if (fingerprint && dedup.get(sessionID) === fingerprint) {
      // Re-emitted message — already handled.
      return { processed: false };
    }
    await handleChatMessage(
      { agent, sessionID },
      { parts: [{ type: "text", text }] },
      state,
      deps,
    );
    if (fingerprint) rememberFingerprint(dedup, sessionID, fingerprint);
    return { processed: true };
  }

  // Current Pi emits an assistant message_start for every assistant turn.
  // Those are live events, not session-restore signals, so do not fall back
  // to reading the whole JSONL transcript for them. The fallback remains for
  // legacy events without a role and for explicit resume/restore signals.
  const isEventAssistantMessage =
    rawMessage?.role === "assistant" || event.role === "assistant";
  if (isEventAssistantMessage && !isResumeOrRestoreEvent(event)) {
    return { processed: false };
  }

  // ── Fallback: replay the last JSONL user message of the invoking session ─
  // Fires for events that do not identify a user message (legacy Pi versions
  // without message.role, or a resumed/restored session). Restores function
  // activation state that was lost when the extension reloaded mid-session.
  let messages: JsonlMessage[];
  try {
    messages = (await deps.session.messages(sessionID)) as unknown as JsonlMessage[];
  } catch (err) {
    log.debug("runPiChatActivation: session read failed", {
      sessionID,
      error: err instanceof Error ? err.message : String(err),
    });
    return { processed: false };
  }

  const last = lastUserMessage(messages);
  if (!last) return { processed: false };

  // Historical synthetic injections are never replayed as genuine user
  // messages (chat-message.ts:26-29 predicate).
  if (isSyntheticInjection(last.text)) return { processed: false };

  const fingerprint = last.id ? last.id : `jsonl:${last.text}`;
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
  /** Pi ExtensionAPI instance (loosely typed optional peer dependency). */
  pi: any;
  /** S6 hook state (the shared pipeline's `state`). */
  state: HookState;
  /** S6 hook deps (the shared pipeline's `deps`). */
  deps: HookDeps;
  /** Pi active-agent ref (role switcher) used as the agent fallback. */
  activeAgent?: { get(): string | null } | undefined;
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
   * Remove the subscription. Pi's `pi.on` has no unsubscribe API, so this is
   * a no-op kept for uniform shutdown — same convention as
   * `wirePiSessionStatusEvents`.
   */
  unsubscribe: () => void;
}

/**
 * Subscribe `pi.on("message_start")` and route every event through
 * `runPiChatActivation` using the shared S6 pipeline state/deps. Degrades
 * gracefully when the Pi API lacks `.on()`.
 */
export function wirePiChatActivation(
  options: WirePiChatActivationOptions,
): PiChatActivationWireResult {
  const { pi, state, deps, activeAgent, enabled = true } = options;

  if (!enabled) {
    log.debug("Pi chat activation disabled (child-process mode) — not wired");
    return { unsubscribe: () => {} };
  }

  if (typeof pi?.on !== "function") {
    log.debug("Pi API lacks .on() — chat activation not wired");
    return { unsubscribe: () => {} };
  }

  // One dedup map per wiring/pipeline instance; bounded per map.
  const dedup = new Map<string, string>();

  // `satisfies PiEventType` keeps the hook name checked against the host's Extension API
  // union even though `pi` itself is loosely typed (optional peer).
  pi.on("message_start" satisfies PiEventType, async (event: unknown, ctx: unknown) => {
    try {
      await runPiChatActivation(
        (event ?? {}) as Record<string, unknown>,
        {
          ctx: (ctx ?? undefined) as Record<string, unknown> | undefined,
          state,
          deps,
          activeAgent,
          dedup,
        },
      );
    } catch (err) {
      // Never throw into the Pi runtime — log and move on.
      log.debug("message_start activation handler error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  log.info("Pi chat activation wired — message_start → handleChatMessage");

  return {
    unsubscribe: () => {
      // No Pi-side unsubscribe API; drop the pipeline's dedup state.
      dedup.clear();
    },
  };
}
