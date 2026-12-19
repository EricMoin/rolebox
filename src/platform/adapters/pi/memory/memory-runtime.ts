/**
 * Pi memory awareness runtime: session focus, per-turn relevant-memory recall
 * and an optional bounded LLM query scout.
 *
 * Semantics mirror the DSH memory adapters while using Pi's host seams:
 *   - the current user prompt is captured from Pi `message_start` /
 *     `before_agent_start` session state (never a stale previous-turn
 *     transcript read);
 *   - session focus reads the ONE agent-curated focus memory entry and Pi
 *     compaction timestamps (from host session entries or `session_compact`
 *     markers) without ever copying compaction summary text;
 *   - turn recall searches the shared memory store deterministically with the
 *     same prompt-tuned query extraction DSH uses, caches per
 *     session/prompt/role, and excludes focus-owned entries;
 *   - when the Pi extension context exposes a bounded model-call seam
 *     (`ctx.modelRegistry.streamSimple` or `complete` and `ctx.model`), the
 *     one-shot query scout runs under the same gates, hard deadline and
 *     content-free logging contract as DSH; without it, recall stays
 *     deterministic.
 *
 * Every entry point is fail-soft: failures log at debug level and return
 * empty blocks / no offers instead of throwing into Pi's prompt transform.
 *
 * @module
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { MemoryStore } from "../../../../memory/store.ts";
import type { MemoryEntry } from "../../../../memory/types.ts";
import {
  memoryPromptQuery,
  memoryPromptQueryText,
  memoryPromptTerms,
} from "../../../../memory/normalize.ts";
import { memoryToolEnabled } from "../../../../memory/tool-policy.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { findRoleAgent } from "../../../../utils/role-visibility.ts";
import { isDispatchNotification } from "../../../../dispatch/notification.ts";
import { LOOP_PROGRESS_MARKER } from "../../../../loop/constants.ts";
import { COPILOT_MARKER } from "../../../../copilot/constants.ts";
import { setBoundedMap } from "../../../collections.ts";
import { isExtensionRecord } from "../extension-api.ts";
import type { ResolvedRole, ResolvedSubAgent } from "../../../../types.ts";
import { isSessionFocusEntry } from "./focus-entry.ts";
import { sanitizeRecallQueries } from "./query-sanitize.ts";
import {
  contentBudget,
  lastCompactionTimeFromEntries,
  parseCompactionTimestamp,
  readFocusEntryFromStore,
  renderCreateBlock,
  renderEntryBlock,
} from "./session-focus.ts";

const log = createSubLogger("pi-memory");

/** Default cap on retrieved entries. */
const DEFAULT_MAX_ENTRIES = 3;

/** Default cap on the rendered recall block, in code points. */
const DEFAULT_MAX_CHARS = 3000;

/** Upper bound on cached recall renders (oldest entry evicted). */
const CACHE_LIMIT = 128;

/** Upper bound on remembered per-session prompts (oldest entry evicted). */
const PROMPT_LIMIT = 256;

/** Upper bound on remembered scout query offers (oldest entry evicted). */
const OFFER_LIMIT = 128;

/** Upper bound on remembered compaction markers (oldest entry evicted). */
const COMPACTION_LIMIT = 256;

/** Upper bound on remembered scouted prompts (oldest entry evicted). */
const SCOUTED_LIMIT = 128;

/** Minimum number of search terms a prompt must yield before recall runs. */
const MIN_PROMPT_TERMS = 2;

/** Max scout queries folded into one render. */
const MAX_SCOUT_QUERIES = 3;

/** Smallest useful content excerpt; below this an entry is dropped. */
const MIN_EXCERPT = 20;

/** Default bound on the scout call, in milliseconds. */
const DEFAULT_SCOUT_TIMEOUT_MS = 3000;

/** Default minimum number of stored entries before `auto` scouts. */
const DEFAULT_SCOUT_MIN_ENTRIES = 20;

/** Default cap on offered queries. */
const DEFAULT_SCOUT_MAX_QUERIES = 5;

/** Deterministic hits at or above this count make the search strong enough. */
const AUTO_WEAK_HITS = 2;

/** Hits inspected when grading the deterministic search. */
const AUTO_HIT_PROBE_LIMIT = 5;

/** Output cap for the one-shot scout call. */
const SCOUT_MAX_TOKENS = 600;

/** Characters of the extracted question sent to the scout model. */
const MAX_PROMPT_CHARS = 4000;

/** Response characters collected from the scout stream. */
const MAX_RESPONSE_CHARS = 2000;

/** Instruction sent as the scout request's system prompt. */
const SCOUT_INSTRUCTION =
  "Return ONLY one JSON object of the form {\"queries\": [\"...\"]} with 3 to 6 short terms or " +
  "phrases naming the project concepts (modules, files, technologies, decisions, constraints) " +
  "that are likely relevant to the user's request. Use the user's language. No prose, no markdown.";

/** Heading and standing copy of the recall block. */
const HEADING = "## Relevant memory";
const INTRO = "Retrieved from workspace memory for this request.";
const CITATION =
  "When a retrieved memory changes what you do or say, name it (title or id) so the user can see what you remembered.";

const RELEVANCE_RANK: Readonly<Record<string, number>> = { high: 0, medium: 1, low: 2 };

/** One turn's prompt-transform input. */
export interface PiMemoryTurn {
  sessionId: string;
  agentId?: string | undefined;
  /** Pi extension context (`sessionManager`, `modelRegistry`, `model`, `signal`). */
  ctx?: Record<string, unknown> | undefined;
  /** The triggering Pi event (`message_start` / `before_agent_start`). */
  event?: Record<string, unknown> | undefined;
}

/** Construction options for {@link createPiMemoryRuntime}. */
export interface PiMemoryRuntimeOptions {
  /** Current resolved roles (searched recursively for subagents). */
  roles: () => readonly (ResolvedRole | ResolvedSubAgent)[];
  /** Absolute workspace directory, or `undefined` when unavailable. */
  workspace: () => string | undefined;
  /** Session-scoped active-role lookup (fallback when `turn.agentId` is absent). */
  activeAgent?: (sessionId: string) => string | null | undefined;
  /** Registered tool names for a session; `undefined` means unknown. */
  availableTools?: (sessionId: string) => readonly string[] | undefined;
  /** Canonical → registered tool-name map, when a host renames tools. */
  names?: () => ReadonlyMap<string, string> | undefined;
  /** True for child/worker sessions (stricter authorization gates). */
  isWorker?: (sessionId: string) => boolean;
  /** Worker tool-grant check (defaults to allowing authorized/registered tools). */
  workerToolAllowed?: (sessionId: string, tool: string) => boolean;
  /** Owned lazy summary store (reused when it is a full `MemoryStore`). */
  memoryStoreProvider?: () => Pick<MemoryStore, "list"> | undefined;
  /** Override the recall entry cap (else role `memory.max_inject`, default 3). */
  maxEntries?: number;
  /** Override the recall block code-point cap (default 3000). */
  maxChars?: number;
  /** Override the session-focus content code-point cap (default 4000). */
  maxFocusChars?: number;
  /** Bound on one scout call, in milliseconds (default 3000). */
  scoutTimeoutMs?: number;
  /** Minimum stored entries before `auto` scouts (default 20). */
  scoutMinEntries?: number;
  /** Cap on offered scout queries (default 5). */
  scoutMaxQueries?: number;
}

/** The Pi memory runtime consumed by the prompt transform and event wiring. */
export interface PiMemoryRuntime {
  /** Remember one prompt explicitly and invalidate the session's cached renders. */
  notePrompt(sessionId: string, promptKey: string, text: string): void;
  /** Forget the session's captured prompt (synthetic/non-user message). */
  clearPrompt(sessionId: string): void;
  /** The session's currently captured prompt, when any. */
  promptOf(sessionId: string): { key: string; text: string } | undefined;
  /**
   * Capture the current prompt from a Pi `message_start` or
   * `before_agent_start` event. Non-user events leave the captured prompt
   * unchanged; synthetic user injections clear it.
   */
  noteEvent(sessionId: string, event: Record<string, unknown>): { key: string; text: string } | undefined;
  /** Persist a Pi compaction timestamp marker without reading its summary. */
  observeCompactionEvent(sessionId: string, event: Record<string, unknown>): void;
  /** Record a known compaction time (epoch ms) for a session. */
  noteCompaction(sessionId: string, time: number | undefined): void;
  /** Latest Pi compaction time from markers and host session entries. */
  compactionTimeOf(sessionId: string, ctx?: Record<string, unknown>): number | undefined;
  /** Offer sanitized scout queries for one exact prompt key. */
  offerQueries(sessionId: string, promptKey: string, queries: readonly string[]): void;
  /** Render the bounded `## Session focus` block (fail-soft). */
  renderFocus(turn: PiMemoryTurn): string;
  /** Render the bounded `## Relevant memory` block deterministically (fail-soft). */
  renderRecall(turn: PiMemoryTurn): string;
  /**
   * Run the gated query scout (when available), then render recall and focus
   * for the turn. Never throws.
   */
  renderTurn(turn: PiMemoryTurn): Promise<{ recall: string; focus: string }>;
}

interface PiPromptState {
  readonly key: string;
  readonly text: string;
}

interface ResolvedTurn {
  readonly sessionId: string;
  readonly roleId: string;
  readonly role: ResolvedRole | ResolvedSubAgent | undefined;
  readonly directory: string | undefined;
  readonly registered: ReadonlySet<string> | undefined;
  readonly names: ReadonlyMap<string, string>;
  readonly isWorker: boolean;
  readonly canUse: (name: string) => boolean;
}

type StoreResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false };

type ScoutNoQueryReason =
  | "timeout"
  | "aborted"
  | "stream-error"
  | "empty-stream"
  | "invalid-json"
  | "empty-queries";

type ScoutExtraction =
  | { readonly ok: true; readonly queries: readonly string[] }
  | { readonly ok: false; readonly reason: ScoutNoQueryReason };

interface PiScoutSeam {
  readonly registry: Record<string, unknown>;
  readonly model: unknown;
  readonly streamSimple?: (model: unknown, context: unknown, options?: unknown) => unknown;
  readonly stream?: (model: unknown, context: unknown, options?: unknown) => unknown;
  readonly complete?: (model: unknown, context: unknown, options?: unknown) => unknown;
}

interface StreamCollection {
  readonly text?: string;
  readonly failed?: boolean;
  readonly aborted?: boolean;
}

/**
 * Create one Pi memory runtime for a plugin instance. All state (captured
 * prompts, recall cache, scout offers, compaction markers) is per runtime, so
 * independent sessions/plugin instances never share prompt or role state.
 */
export function createPiMemoryRuntime(options: PiMemoryRuntimeOptions): PiMemoryRuntime {
  const prompts = new Map<string, PiPromptState>();
  const cache = new Map<string, string>();
  const offers = new Map<string, readonly string[]>();
  const scouted = new Set<string>();
  const compactionTimes = new Map<string, number>();

  // ── Prompt state ────────────────────────────────────────────────────────

  const invalidateSessionCache = (sessionId: string): void => {
    const prefix = `${sessionId}:`;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  };

  const setPrompt = (sessionId: string, key: string, text: string): PiPromptState => {
    prompts.delete(sessionId);
    const state: PiPromptState = { key, text };
    setBoundedMap(prompts, sessionId, state, PROMPT_LIMIT);
    invalidateSessionCache(sessionId);
    return state;
  };

  const notePrompt: PiMemoryRuntime["notePrompt"] = (sessionId, promptKey, text) => {
    if (!sessionId || !promptKey) return;
    setPrompt(sessionId, promptKey, text);
  };

  const clearPrompt = (sessionId: string): void => {
    if (!sessionId) return;
    prompts.delete(sessionId);
    invalidateSessionCache(sessionId);
  };

  const promptOf = (sessionId: string): PiPromptState | undefined => prompts.get(sessionId);

  const noteEvent = (
    sessionId: string,
    event: Record<string, unknown>,
  ): PiPromptState | undefined => {
    try {
      if (!sessionId || !isExtensionRecord(event)) return prompts.get(sessionId);
      const eventType = typeof event.type === "string" ? event.type : "";
      const message = isExtensionRecord(event.message) ? event.message : undefined;
      const isMessageStart = eventType === "message_start" ||
        (message !== undefined && message.role === "user") ||
        event.role === "user";
      if (isMessageStart) {
        const role = message?.role ?? event.role;
        if (role !== "user") return prompts.get(sessionId);
        const text = extractPiUserMessageText(message?.content ?? event.text);
        if (isSyntheticPiPrompt(text)) {
          clearPrompt(sessionId);
          return undefined;
        }
        if (text.trim().length === 0) return prompts.get(sessionId);
        const messageId = message?.id ?? event.messageID;
        const timestamp = message?.timestamp ?? event.timestamp;
        const prefix = promptKeyPrefix(timestamp, messageId);
        const key = `${prefix}:${textHash(text)}`;
        const existing = prompts.get(sessionId);
        if (existing !== undefined && existing.text === text && existing.key === key) {
          return existing;
        }
        return setPrompt(sessionId, key, text);
      }
      if (
        eventType === "before_agent_start" ||
        typeof event.prompt === "string" ||
        typeof event.messageType === "string"
      ) {
        if (event.messageType === "custom") {
          clearPrompt(sessionId);
          return undefined;
        }
        const rawPrompt = typeof event.prompt === "string" ? event.prompt : "";
        if (rawPrompt.trim().length === 0) return prompts.get(sessionId);
        if (isSyntheticPiPrompt(rawPrompt)) {
          clearPrompt(sessionId);
          return undefined;
        }
        const existing = prompts.get(sessionId);
        // message_start may already have captured the turn with a timestamp
        // key; keep that key when the before_agent_start text matches.
        if (existing !== undefined && existing.text === rawPrompt) return existing;
        return setPrompt(sessionId, `pi:${textHash(rawPrompt)}`, rawPrompt);
      }
      return prompts.get(sessionId);
    } catch (error) {
      log.debug("Pi memory prompt capture failed", { error: formatError(error) });
      return prompts.get(sessionId);
    }
  };

  // ── Compaction markers ──────────────────────────────────────────────────

  const noteCompaction = (sessionId: string, time: number | undefined): void => {
    if (!sessionId || time === undefined || !Number.isFinite(time)) return;
    const previous = compactionTimes.get(sessionId);
    const latest = previous === undefined ? time : Math.max(previous, time);
    setBoundedMap(compactionTimes, sessionId, latest, COMPACTION_LIMIT);
  };

  const observeCompactionEvent = (
    sessionId: string,
    event: Record<string, unknown>,
  ): void => {
    try {
      if (!sessionId || !isExtensionRecord(event)) return;
      const entry = event.compactionEntry;
      if (!isExtensionRecord(entry)) return;
      // Only the timestamp is read; the summary field is never touched.
      noteCompaction(sessionId, parseCompactionTimestamp(entry.timestamp));
    } catch (error) {
      log.debug("Pi compaction marker failed", { error: formatError(error) });
    }
  };

  const compactionTimeOf = (
    sessionId: string,
    ctx?: Record<string, unknown>,
  ): number | undefined => {
    let latest = compactionTimes.get(sessionId);
    const entries = readSessionEntries(ctx);
    const fromEntries = lastCompactionTimeFromEntries(entries);
    if (fromEntries !== undefined) {
      latest = latest === undefined ? fromEntries : Math.max(latest, fromEntries);
    }
    return latest;
  };

  // ── Tool / role resolution ──────────────────────────────────────────────

  const resolveTurn = (turn: PiMemoryTurn): ResolvedTurn => {
    const sessionId = typeof turn.sessionId === "string" ? turn.sessionId : "";
    let activeId = turn.agentId;
    if ((activeId === undefined || activeId.length === 0) && sessionId.length > 0) {
      try {
        activeId = options.activeAgent?.(sessionId) ?? undefined;
      } catch (error) {
        log.debug("Pi memory active-role lookup failed", { error: formatError(error) });
        activeId = undefined;
      }
    }
    const roleId = typeof activeId === "string" && activeId.length > 0 ? activeId : "";
    let role: ResolvedRole | ResolvedSubAgent | undefined;
    if (roleId.length > 0) {
      try {
        role = findRoleAgent(options.roles(), roleId);
      } catch (error) {
        log.debug("Pi memory role lookup failed", { error: formatError(error) });
        role = undefined;
      }
    }
    let workspace: string | undefined;
    try {
      workspace = options.workspace();
    } catch (error) {
      log.debug("Pi memory workspace lookup failed", { error: formatError(error) });
      workspace = undefined;
    }
    const directory = typeof workspace === "string" && workspace.length > 0 && isAbsolute(workspace)
      ? workspace
      : undefined;
    let registered: ReadonlySet<string> | undefined;
    try {
      const available = options.availableTools?.(sessionId);
      if (available !== undefined) registered = new Set(available);
    } catch (error) {
      log.debug("Pi memory tool lookup failed", { error: formatError(error) });
      registered = new Set();
    }
    let names: ReadonlyMap<string, string> = new Map();
    try {
      const provided = options.names?.();
      if (provided !== undefined) names = provided;
    } catch {
      names = new Map();
    }
    let isWorker = false;
    try {
      isWorker = options.isWorker?.(sessionId) === true;
    } catch {
      isWorker = false;
    }
    const parentId = role !== undefined && "parentId" in role ? role.parentId : undefined;
    if (typeof parentId === "string" && parentId.length > 0) isWorker = true;
    const canUse = (name: string): boolean => {
      try {
        // A worker/child with no known tool surface has no authorized memory
        // tools; never assume a capability the host did not report.
        if (isWorker && registered === undefined) return false;
        if (!memoryToolEnabled(name, role?.config.tools)) return false;
        const actual = names.get(name) ?? name;
        if (registered !== undefined && !registered.has(actual)) return false;
        if (options.workerToolAllowed && !options.workerToolAllowed(sessionId, name)) return false;
        return true;
      } catch {
        return false;
      }
    };
    return { sessionId, roleId, role, directory, registered, names, isWorker, canUse };
  };

  const actualName = (resolved: ResolvedTurn, name: string): string =>
    resolved.names.get(name) ?? name;

  const withStoreResult = <T>(
    directory: string,
    fn: (store: MemoryStore) => T,
  ): StoreResult<T> => {
    let store: MemoryStore | undefined;
    let owned = false;
    try {
      const provided = options.memoryStoreProvider?.();
      if (isSearchableStore(provided)) {
        store = provided;
      } else {
        store = MemoryStore.open(directory);
        owned = true;
      }
      return { ok: true, value: fn(store) };
    } catch (error) {
      log.debug("Pi memory store unavailable", { error: formatError(error) });
      return { ok: false };
    } finally {
      if (owned) {
        try {
          store?.close();
        } catch {
          // Best-effort close; a close failure must not replace the render.
        }
      }
    }
  };

  // ── Session focus ───────────────────────────────────────────────────────

  const renderFocusResolved = (turn: PiMemoryTurn, resolved: ResolvedTurn): string => {
    try {
      if (!resolved.sessionId) return "";
      const role = resolved.role;
      if (role?.config.memory?.session_focus === false) return "";
      if (resolved.directory === undefined) return "";
      if (
        resolved.isWorker &&
        !["memory_read", "memory_list", "memory_write", "memory_update"].some(name => resolved.canUse(name))
      ) {
        return "";
      }
      // Without a known tool surface a roleless session can still read an
      // existing focus entry, but cannot be assumed to have write capabilities.
      const writeCapabilityKnown = resolved.roleId.length > 0 || resolved.registered !== undefined;
      const canWrite = writeCapabilityKnown && resolved.canUse("memory_write");
      const canUpdate = writeCapabilityKnown && resolved.canUse("memory_update");
      const compactionTime = compactionTimeOf(resolved.sessionId, turn.ctx);
      const lookup = withStoreResult(resolved.directory, store =>
        readFocusEntryFromStore(store, resolved.sessionId, resolved.roleId),
      );
      if (!lookup.ok) return "";
      const entry = lookup.value;
      if (entry === undefined) {
        if (!canWrite) return "";
        return renderCreateBlock({
          writeTool: actualName(resolved, "memory_write"),
          sessionId: resolved.sessionId,
          scope: role !== undefined ? "workspace_role" : "workspace",
          compactionTime,
        });
      }
      return renderEntryBlock({
        entry,
        maxChars: contentBudget(options.maxFocusChars),
        canUpdate,
        updateTool: actualName(resolved, "memory_update"),
        compactionTime,
      });
    } catch (error) {
      log.debug("Pi session focus block unavailable", { error: formatError(error) });
      return "";
    }
  };

  // ── Turn recall ─────────────────────────────────────────────────────────

  const rememberCache = (key: string, block: string): void => {
    setBoundedMap(cache, key, block, CACHE_LIMIT);
  };

  const renderRecallResolved = (_turn: PiMemoryTurn, resolved: ResolvedTurn): string => {
    try {
      if (!resolved.sessionId) return "";
      const role = resolved.role;
      if (role?.config.memory?.recall === false) return "";
      if (resolved.directory === undefined) return "";
      const prompt = prompts.get(resolved.sessionId);
      if (prompt === undefined) return "";
      if (memoryPromptTerms(prompt.text).length < MIN_PROMPT_TERMS) return "";
      if (
        resolved.isWorker &&
        !["memory_read", "memory_recall", "memory_list"].some(name => resolved.canUse(name))
      ) {
        return "";
      }
      const readTool = resolved.canUse("memory_read") ? actualName(resolved, "memory_read") : undefined;
      const recallTool = resolved.canUse("memory_recall") ? actualName(resolved, "memory_recall") : undefined;
      const configuredMax = role?.config.memory?.max_inject;
      let maxEntries: number;
      if (options.maxEntries !== undefined) {
        maxEntries = entriesBudget(options.maxEntries);
      } else if (configuredMax !== undefined) {
        if (!Number.isFinite(configuredMax) || configuredMax <= 0) return "";
        maxEntries = Math.min(Math.floor(configuredMax), 10);
      } else {
        maxEntries = DEFAULT_MAX_ENTRIES;
      }
      const maxChars = charsBudget(options.maxChars);
      const minRelevance = role?.config.memory?.min_relevance ?? "medium";
      const key =
        `${resolved.sessionId}:${prompt.key}:${resolved.roleId}:${readTool ?? ""}:${recallTool ?? ""}:` +
        `${maxEntries}:${maxChars}:${minRelevance}`;
      const cached = cache.get(key);
      if (cached !== undefined) return cached;
      const queries = recallQueries(prompt.text, offers.get(`${resolved.sessionId}:${prompt.key}`));
      if (queries.length === 0) return "";
      const lookup = withStoreResult(resolved.directory, store =>
        recallEntries(store, queries, resolved.roleId, maxEntries, minRelevance),
      );
      if (!lookup.ok || lookup.value.length === 0) return "";
      const block = renderBlock({
        entries: lookup.value,
        maxChars,
        readTool,
        recallTool,
      });
      rememberCache(key, block);
      return block;
    } catch (error) {
      log.debug("Pi relevant-memory block unavailable", { error: formatError(error) });
      return "";
    }
  };

  // ── Scout offers ────────────────────────────────────────────────────────

  const offerQueries: PiMemoryRuntime["offerQueries"] = (sessionId, promptKey, queries) => {
    if (!sessionId || !promptKey) return;
    const sanitized = sanitizeRecallQueries(queries);
    if (sanitized.length === 0) return;
    setBoundedMap(offers, `${sessionId}:${promptKey}`, sanitized, OFFER_LIMIT);
    const prefix = `${sessionId}:${promptKey}:`;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  };

  // ── Query scout ─────────────────────────────────────────────────────────

  const maybeScout = async (turn: PiMemoryTurn, resolved: ResolvedTurn): Promise<void> => {
    try {
      if (!resolved.sessionId) return;
      if (resolved.isWorker) return;
      const role = resolved.role;
      const memory = role?.config.memory;
      if (memory?.recall === false) return;
      const mode = memory?.recall_mode ?? "auto";
      if (mode === "deterministic") return;
      if (resolved.directory === undefined) return;
      const prompt = prompts.get(resolved.sessionId);
      if (prompt === undefined) return;
      if (memoryPromptTerms(prompt.text).length < MIN_PROMPT_TERMS) return;
      const offerKey = `${resolved.sessionId}:${prompt.key}`;
      if (scouted.has(offerKey)) return;
      const seam = resolveScoutSeam(turn.ctx);
      if (seam === undefined) return;
      if (mode === "auto") {
        const minEntries = positiveInteger(options.scoutMinEntries, DEFAULT_SCOUT_MIN_ENTRIES);
        const weak = isSearchWeak(
          resolved.directory,
          prompt.text,
          resolved.roleId,
          minEntries,
          options.memoryStoreProvider,
        );
        if (weak !== true) return;
      }
      rememberScouted(scouted, offerKey);
      const extraction = await extractQueries(seam, {
        prompt: memoryPromptQueryText(prompt.text),
        signal: resolveTurnSignal(turn.ctx),
        sessionId: resolved.sessionId,
        timeoutMs: positiveInteger(options.scoutTimeoutMs, DEFAULT_SCOUT_TIMEOUT_MS),
        maxQueries: positiveInteger(options.scoutMaxQueries, DEFAULT_SCOUT_MAX_QUERIES),
      });
      if (!extraction.ok) {
        // Closed vocabulary only: the prompt, model output and queries never
        // reach the log.
        log.debug("Pi memory scout produced no queries", {
          sessionId: resolved.sessionId,
          promptKey: prompt.key,
          reason: extraction.reason,
        });
        return;
      }
      offerQueries(resolved.sessionId, prompt.key, extraction.queries);
      log.debug("Pi memory scout offered queries", {
        sessionId: resolved.sessionId,
        promptKey: prompt.key,
        queries: extraction.queries.length,
      });
    } catch (error) {
      log.debug("Pi memory scout failed", { error: formatError(error) });
    }
  };

  return {
    notePrompt,
    clearPrompt,
    promptOf,
    noteEvent,
    observeCompactionEvent,
    noteCompaction,
    compactionTimeOf,
    offerQueries,
    renderFocus(turn: PiMemoryTurn): string {
      try {
        return renderFocusResolved(turn, resolveTurn(turn));
      } catch (error) {
        log.debug("Pi session focus block unavailable", { error: formatError(error) });
        return "";
      }
    },
    renderRecall(turn: PiMemoryTurn): string {
      try {
        if (typeof turn.sessionId === "string" && turn.sessionId.length > 0 && turn.event !== undefined) {
          noteEvent(turn.sessionId, turn.event);
        }
        return renderRecallResolved(turn, resolveTurn(turn));
      } catch (error) {
        log.debug("Pi relevant-memory block unavailable", { error: formatError(error) });
        return "";
      }
    },
    async renderTurn(turn: PiMemoryTurn): Promise<{ recall: string; focus: string }> {
      try {
        if (typeof turn.sessionId !== "string" || turn.sessionId.length === 0) {
          return { recall: "", focus: "" };
        }
        if (turn.event !== undefined) noteEvent(turn.sessionId, turn.event);
        const resolved = resolveTurn(turn);
        await maybeScout(turn, resolved);
        return {
          recall: renderRecallResolved(turn, resolved),
          focus: renderFocusResolved(turn, resolved),
        };
      } catch (error) {
        log.debug("Pi memory turn unavailable", { error: formatError(error) });
        return { recall: "", focus: "" };
      }
    },
  };
}

// ── Prompt helpers ──────────────────────────────────────────────────────────

/** Extract text from a Pi user-message content field (string or text parts). */
export function extractPiUserMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (!isExtensionRecord(entry)) continue;
    if (entry.type === "text" && typeof entry.text === "string") parts.push(entry.text);
  }
  return parts.join("\n");
}

/** Synthetic Pi user injections never drive recall (same predicate as chat activation). */
export function isSyntheticPiPrompt(text: string): boolean {
  return (
    text.includes("[auto-continue") ||
    text.includes(LOOP_PROGRESS_MARKER) ||
    text.includes(COPILOT_MARKER) ||
    isDispatchNotification(text)
  );
}

function textHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

function promptKeyPrefix(timestamp: unknown, messageId: unknown): string {
  const parts: string[] = [];
  if (typeof messageId === "string" && messageId.length > 0) parts.push(messageId);
  if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
    parts.push(String(timestamp));
  }
  return parts.length > 0 ? `pi:${parts.join(":")}` : "pi";
}

function readSessionEntries(ctx: Record<string, unknown> | undefined): readonly unknown[] {
  try {
    const sessionManager = isExtensionRecord(ctx) ? ctx.sessionManager : undefined;
    if (!isExtensionRecord(sessionManager)) return [];
    const getEntries = sessionManager.getEntries;
    if (typeof getEntries !== "function") return [];
    const entries = (getEntries as () => unknown).call(sessionManager);
    return Array.isArray(entries) ? entries : [];
  } catch {
    return [];
  }
}

function isSearchableStore(value: unknown): value is MemoryStore {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { search?: unknown }).search === "function" &&
    typeof (value as { list?: unknown }).list === "function"
  );
}

// ── Recall retrieval ────────────────────────────────────────────────────────

function recallQueries(promptText: string, offered: readonly string[] | undefined): string[] {
  const queries: string[] = [];
  const deterministic = memoryPromptQuery(promptText);
  if (deterministic.length > 0) queries.push(deterministic);
  let scouts = 0;
  for (const query of offered ?? []) {
    if (scouts >= MAX_SCOUT_QUERIES) break;
    if (queries.length >= MAX_SCOUT_QUERIES + 1) break;
    const normalized = memoryPromptQuery(query);
    if (normalized.length === 0 || queries.includes(normalized)) continue;
    queries.push(normalized);
    scouts += 1;
  }
  return queries;
}

function recallEntries(
  store: MemoryStore,
  queries: readonly string[],
  roleId: string,
  limit: number,
  minRelevance: string,
): MemoryEntry[] {
  const ranked = queries.map(query => store.search({ query, roleId, limit: limit * 3 }));
  const seen = new Set<string>();
  const entries: MemoryEntry[] = [];
  const longest = ranked.reduce((max, hits) => Math.max(max, hits.length), 0);
  for (let rank = 0; rank < longest; rank += 1) {
    for (const hits of ranked) {
      const entry = hits[rank];
      if (entry === undefined) continue;
      if (isSessionFocusEntry(entry)) continue;
      if (!relevanceMeets(entry.relevance, minRelevance)) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      entries.push(entry);
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}

function relevanceMeets(relevance: string, minRelevance: string): boolean {
  const minRank = RELEVANCE_RANK[minRelevance];
  if (minRank === undefined) return true;
  const rank = RELEVANCE_RANK[relevance];
  if (rank === undefined) return true;
  return rank <= minRank;
}

function renderBlock(input: {
  entries: readonly MemoryEntry[];
  maxChars: number;
  readTool: string | undefined;
  recallTool: string | undefined;
}): string {
  const hint = toolHint(input.readTool, input.recallTool);
  const intro = hint ? `${INTRO} ${hint}` : INTRO;
  const footer = ["", CITATION];
  const parts: string[] = [HEADING, "", intro, ""];
  const limit = Math.max(0, input.maxChars - codePointLength(footer.join("\n")) - 1);
  let used = codePointLength(parts.join("\n"));
  for (const entry of input.entries) {
    const headline = `- **${entry.title}** (\`${entry.id}\`, ${entry.scope}, ${entry.relevance})`;
    const fixed = 1 + codePointLength(headline) + 1 + 2 + 1;
    const available = limit - used - fixed;
    if (available < MIN_EXCERPT) break;
    const excerpt = excerptOf(entry.content, available);
    parts.push(headline, `  ${excerpt}`);
    used += fixed - 1 + codePointLength(excerpt);
  }
  parts.push(...footer);
  const block = parts.join("\n");
  if (codePointLength(block) <= input.maxChars) return block;
  return `${sliceCodePoints(block, Math.max(0, input.maxChars - 1)).trimEnd()}…`;
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

function sliceCodePoints(text: string, limit: number): string {
  if (limit <= 0) return "";
  const points = Array.from(text);
  return points.length <= limit ? text : points.slice(0, limit).join("");
}

function toolHint(readTool: string | undefined, recallTool: string | undefined): string {
  const actions: string[] = [];
  if (readTool !== undefined) actions.push(`read a full entry with \`${readTool}\``);
  if (recallTool !== undefined) actions.push(`search for more with \`${recallTool}\``);
  if (actions.length === 0) return "";
  return `You can ${actions.join(" and ")}.`;
}

function excerptOf(content: string, limit: number): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (codePointLength(collapsed) <= limit) return collapsed;
  const cut = Math.max(1, limit - 1);
  return `${sliceCodePoints(collapsed, cut).trimEnd()}…`;
}

function entriesBudget(maxEntries: number | undefined): number {
  return maxEntries !== undefined && Number.isFinite(maxEntries) && maxEntries > 0
    ? Math.min(Math.floor(maxEntries), 10)
    : DEFAULT_MAX_ENTRIES;
}

function charsBudget(maxChars: number | undefined): number {
  return maxChars !== undefined && Number.isFinite(maxChars) && maxChars > 0
    ? Math.floor(maxChars)
    : DEFAULT_MAX_CHARS;
}

// ── Scout gates / call / parse ─────────────────────────────────────────────

function resolveScoutSeam(ctx: Record<string, unknown> | undefined): PiScoutSeam | undefined {
  try {
    if (!isExtensionRecord(ctx)) return undefined;
    const model = ctx.model;
    if (model === undefined || model === null) return undefined;
    const registry = ctx.modelRegistry;
    if (!isExtensionRecord(registry)) return undefined;
    const streamSimple = typeof registry.streamSimple === "function"
      ? (registry.streamSimple as PiScoutSeam["streamSimple"])
      : undefined;
    const stream = typeof registry.stream === "function"
      ? (registry.stream as PiScoutSeam["stream"])
      : undefined;
    const complete = typeof registry.complete === "function"
      ? (registry.complete as PiScoutSeam["complete"])
      : undefined;
    if (streamSimple === undefined && stream === undefined && complete === undefined) return undefined;
    return { registry, model, streamSimple, stream, complete };
  } catch {
    return undefined;
  }
}

function resolveTurnSignal(ctx: Record<string, unknown> | undefined): AbortSignal | undefined {
  try {
    const signal = isExtensionRecord(ctx) ? ctx.signal : undefined;
    return isAbortSignal(signal) ? signal : undefined;
  } catch {
    return undefined;
  }
}

function isSearchWeak(
  directory: string,
  promptText: string,
  roleId: string,
  minEntries: number,
  memoryStoreProvider: (() => Pick<MemoryStore, "list"> | undefined) | undefined,
): boolean | undefined {
  const query = memoryPromptQuery(promptText);
  if (!query) return false;
  let store: MemoryStore | undefined;
  let owned = false;
  try {
    const provided = memoryStoreProvider?.();
    if (isSearchableStore(provided)) {
      store = provided;
    } else {
      store = MemoryStore.open(directory);
      owned = true;
    }
    if (store.list({ roleId, limit: minEntries }).length < minEntries) return false;
    const hits = store.search({ query, roleId, limit: AUTO_HIT_PROBE_LIMIT });
    let strong = 0;
    for (const hit of hits) {
      if (isSessionFocusEntry(hit)) continue;
      strong += 1;
      if (strong >= AUTO_WEAK_HITS) return false;
    }
    return true;
  } catch (error) {
    log.debug("Pi memory scout size probe failed", { error: formatError(error) });
    return undefined;
  } finally {
    if (owned) {
      try {
        store?.close();
      } catch {
        // Best effort.
      }
    }
  }
}

async function extractQueries(
  seam: PiScoutSeam,
  input: {
    prompt: string;
    signal: AbortSignal | undefined;
    sessionId: string;
    timeoutMs: number;
    maxQueries: number;
  },
): Promise<ScoutExtraction> {
  const controller = new AbortController();
  const forwardTurnAbort = (): void => controller.abort();
  if (input.signal?.aborted) return { ok: false, reason: "aborted" };
  input.signal?.addEventListener("abort", forwardTurnAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let iterator: AsyncIterator<unknown> | undefined;
  const iteratorState = { closed: false };
  try {
    const context = {
      systemPrompt: SCOUT_INSTRUCTION,
      messages: [{
        role: "user",
        content: [{ type: "text", text: truncate(input.prompt, MAX_PROMPT_CHARS) }],
        timestamp: Date.now(),
      }],
    };
    const requestOptions = {
      maxTokens: SCOUT_MAX_TOKENS,
      temperature: 0,
      signal: controller.signal,
      sessionId: input.sessionId,
      cacheRetention: "none",
    };
    let collected: Promise<StreamCollection>;
    try {
      if (seam.streamSimple !== undefined || seam.stream !== undefined) {
        const stream = seam.streamSimple !== undefined
          ? seam.streamSimple.call(seam.registry, seam.model, context, requestOptions)
          : seam.stream!.call(seam.registry, seam.model, context, requestOptions);
        if (stream !== null && typeof stream === "object" && typeof (stream as AsyncIterable<unknown>)[Symbol.asyncIterator] === "function") {
          iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          collected = collectStreamText(iterator, controller.signal, iteratorState);
        } else if (stream !== null && typeof stream === "object" && typeof (stream as { result?: unknown }).result === "function") {
          const result = (stream as { result: () => Promise<unknown> }).result();
          collected = Promise.resolve(result).then(extractMessageText, () => ({ failed: true }));
        } else {
          return { ok: false, reason: "stream-error" };
        }
      } else if (seam.complete !== undefined) {
        const result = seam.complete.call(seam.registry, seam.model, context, requestOptions);
        collected = Promise.resolve(result).then(extractMessageText, () => ({ failed: true }));
      } else {
        return { ok: false, reason: "stream-error" };
      }
    } catch {
      return { ok: false, reason: "stream-error" };
    }
    const observed = collected.then(
      value => value,
      () => ({ failed: true } as const),
    );
    const deadline = new Promise<{ readonly timedOut: true }>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve({ timedOut: true });
      }, input.timeoutMs);
    });
    const raced = await Promise.race([observed, deadline]);
    if ("timedOut" in raced || timedOut) return { ok: false, reason: "timeout" };
    if (controller.signal.aborted) return { ok: false, reason: "aborted" };
    if (raced.failed === true) return { ok: false, reason: "stream-error" };
    if (raced.aborted === true) return { ok: false, reason: "aborted" };
    if (raced.text === undefined) return { ok: false, reason: "aborted" };
    if (raced.text.trim().length === 0) return { ok: false, reason: "empty-stream" };
    return parseQueries(raced.text, input.maxQueries);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    input.signal?.removeEventListener("abort", forwardTurnAbort);
    if (iterator !== undefined) closeIterator(iterator, iteratorState);
  }
}

function closeIterator(
  iterator: AsyncIterator<unknown>,
  state: { closed: boolean },
): void {
  if (state.closed) return;
  state.closed = true;
  try {
    const pending = iterator.return?.();
    if (pending) void pending.catch(() => {});
  } catch {
    // Cleanup is best effort.
  }
}

async function collectStreamText(
  iterator: AsyncIterator<unknown>,
  signal: AbortSignal,
  state: { closed: boolean },
): Promise<StreamCollection> {
  let deltas = "";
  let blocks = "";
  let ends = "";
  let doneText = "";
  let failed = false;
  let aborted = false;
  for (;;) {
    const step = await iterator.next();
    if (signal.aborted) {
      closeIterator(iterator, state);
      return { aborted: true };
    }
    if (step.done) {
      state.closed = true;
      break;
    }
    const chunk = step.value;
    if (!isExtensionRecord(chunk)) continue;
    const type = chunk.type;
    if (type === "error") {
      const error = chunk.error;
      if (isExtensionRecord(error) && error.stopReason === "aborted") {
        aborted = true;
      } else {
        failed = true;
      }
      break;
    }
    const delta = type === "text_delta" && typeof chunk.delta === "string"
      ? chunk.delta
      : type === "text-delta" && typeof chunk.text === "string"
        ? chunk.text
        : "";
    if (delta.length > 0) {
      deltas += delta;
      if (deltas.length >= MAX_RESPONSE_CHARS) {
        closeIterator(iterator, state);
        return { text: deltas.slice(0, MAX_RESPONSE_CHARS) };
      }
      continue;
    }
    if (type === "block-end" && isExtensionRecord(chunk.block)) {
      const blockText = chunk.block.type === "text" && typeof chunk.block.text === "string"
        ? chunk.block.text
        : "";
      if (blockText.length > 0) {
        blocks += blockText;
        if (blocks.length >= MAX_RESPONSE_CHARS) {
          closeIterator(iterator, state);
          return { text: blocks.slice(0, MAX_RESPONSE_CHARS) };
        }
        continue;
      }
    }
    if (type === "text_end" && typeof chunk.content === "string" && chunk.content.length > 0) {
      ends += chunk.content;
      if (ends.length >= MAX_RESPONSE_CHARS) {
        closeIterator(iterator, state);
        return { text: ends.slice(0, MAX_RESPONSE_CHARS) };
      }
      continue;
    }
    if (type === "done") {
      const text = textOfAssistantMessage(chunk.message);
      if (text.length > 0) doneText = text;
    }
  }
  if (signal.aborted) return { aborted: true };
  if (failed) return { failed: true };
  if (aborted) return { aborted: true };
  const text = deltas.length > 0 ? deltas : blocks.length > 0 ? blocks : ends.length > 0 ? ends : doneText;
  return { text: text.length > MAX_RESPONSE_CHARS ? text.slice(0, MAX_RESPONSE_CHARS) : text };
}

function extractMessageText(message: unknown): StreamCollection {
  if (!isExtensionRecord(message)) return { failed: true };
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  if (stopReason === "aborted") return { aborted: true };
  if (stopReason === "error") return { failed: true };
  return { text: textOfAssistantMessage(message) };
}

function textOfAssistantMessage(message: unknown): string {
  if (!isExtensionRecord(message)) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isExtensionRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
  }
  return parts.join("");
}

function parseQueries(text: string, maxQueries: number): ScoutExtraction {
  const payload = firstJsonObject(text);
  if (!isExtensionRecord(payload)) return { ok: false, reason: "invalid-json" };
  const raw = payload.queries;
  const list = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : undefined;
  if (list === undefined) return { ok: false, reason: "invalid-json" };
  const queries = sanitizeRecallQueries(
    list.filter((entry): entry is string => typeof entry === "string"),
    { maxQueries },
  );
  return queries.length === 0
    ? { ok: false, reason: "empty-queries" }
    : { ok: true, queries };
}

function firstJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === "\"") inString = false;
      continue;
    }
    if (char === "\"") {
      inString = true;
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char !== "}") continue;
    depth -= 1;
    if (depth !== 0) continue;
    try {
      return JSON.parse(text.slice(start, index + 1));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function rememberScouted(scouted: Set<string>, key: string): void {
  scouted.add(key);
  while (scouted.size > SCOUTED_LIMIT) {
    const oldest = scouted.values().next();
    if (oldest.done) return;
    scouted.delete(oldest.value);
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function truncate(text: string, limit: number): string {
  const points = Array.from(text);
  return points.length <= limit ? text : points.slice(0, limit).join("");
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { aborted?: unknown }).aborted === "boolean" &&
    typeof (value as { addEventListener?: unknown }).addEventListener === "function" &&
    typeof (value as { removeEventListener?: unknown }).removeEventListener === "function"
  );
}
