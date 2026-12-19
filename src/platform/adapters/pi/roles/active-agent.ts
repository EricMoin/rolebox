/**
 * ActiveAgentRef — shared per-session holder for the Pi platform's "current
 * active role".
 *
 * Pi is a single-agent harness whose extension API does not populate an
 * `agent` field on tool contexts, and one extension process can observe more
 * than one Pi session over its lifetime (session switches, resume, fork).
 * Several Pi subsystems need to agree on *which* rolebox role is acting for a
 * given Pi session:
 *
 *   1. The **role switcher** (`role-switcher.ts`) — `/role`, the cycle
 *      shortcut, persisted session entries and `before_agent_start` prompt
 *      injection.
 *   2. The **tool surface** — role tool policy, computer/browse grants,
 *      memory/context identity, graph effective-agent attribution, loop tools
 *      and the worker-channel wrapper.
 *   3. **Child processes** (`process-session.ts`) — a spawned Pi subagent is
 *      seeded through `ROLEBOX_ACTIVE_AGENT`, which is the process-wide
 *      fallback for sessions that carry no explicit selection of their own.
 *
 * Selection state is a tri-state per session:
 *
 *   - a non-empty role id — that role is active for the session;
 *   - `null` — the session explicitly selected the base agent (an explicit
 *     clear, which must never fall back to a configured default role);
 *   - `undefined` — nothing has been recorded for the session, so readers
 *     fall back to the process default/seeded role.
 *
 * The legacy `get()` / `set()` calls with no session id remain supported: they
 * read/write one session-less slot before falling back to the process default,
 * which keeps single-session callers and existing tests behavior-compatible.
 *
 * @module
 */

/** Sentinel map key for the legacy session-less bucket. */
const UNBOUND_SESSION_KEY = "\u0000rolebox:unbound-session";

function sessionKey(sessionId?: string): string {
  return sessionId !== undefined && sessionId.length > 0
    ? sessionId
    : UNBOUND_SESSION_KEY;
}

/**
 * A get/set holder for the currently active agent's full id.
 *
 * `get()` without a session id reads the legacy session-less slot and then the
 * process default; `get(sessionId)` reads that session's explicit record
 * (including an explicit `null` base-agent clear) and only falls back to the
 * process default when the session has no record. `null` means "base agent"
 * (no rolebox role active).
 */
export interface ActiveAgentRef {
  /** Return the active agent full id for a session, or `null` for the base agent. */
  get(sessionId?: string): string | null;
  /** Set the active agent full id (or `null` to clear) for a session. */
  set(id: string | null, sessionId?: string): void;
  /**
   * Set the active agent for an explicit session key. Passing `undefined` (or
   * an empty string) targets the legacy session-less slot.
   */
  setForSession(sessionId: string | undefined, id: string | null): void;
  /**
   * Read the raw session record without applying the process default:
   * a role id, `null` for an explicit base-agent clear, or `undefined` when
   * the session has no recorded selection.
   */
  getRecorded(sessionId?: string): string | null | undefined;
  /** True when the session has an explicit record, including an explicit `null` clear. */
  has(sessionId?: string): boolean;
  /** Return the process default/seeded agent id (the child-process env seed). */
  getDefault(): string | null;
  /** Replace the process default/seeded agent id. */
  setDefault(id: string | null): void;
}

/**
 * Create an {@link ActiveAgentRef}.
 *
 * @param initial - Process default/seeded active agent id (e.g. seeded from
 *                  `ROLEBOX_ACTIVE_AGENT` in a spawned child process). Also
 *                  used as the legacy session-less value until `set()` records
 *                  one explicitly. Defaults to `null` (base agent).
 * @returns A fresh, independent session-keyed ref.
 */
export function createActiveAgentRef(initial: string | null = null): ActiveAgentRef {
  let fallback: string | null = initial;
  const bySession = new Map<string, string | null>();

  return {
    get: (sessionId?: string) => {
      const key = sessionKey(sessionId);
      if (bySession.has(key)) return bySession.get(key) ?? null;
      return fallback;
    },
    set: (id: string | null, sessionId?: string) => {
      bySession.set(sessionKey(sessionId), id);
    },
    setForSession: (sessionId: string | undefined, id: string | null) => {
      bySession.set(sessionKey(sessionId), id);
    },
    getRecorded: (sessionId?: string) => {
      const key = sessionKey(sessionId);
      return bySession.has(key) ? bySession.get(key) ?? null : undefined;
    },
    has: (sessionId?: string) => bySession.has(sessionKey(sessionId)),
    getDefault: () => fallback,
    setDefault: (id: string | null) => {
      fallback = id;
    },
  };
}
