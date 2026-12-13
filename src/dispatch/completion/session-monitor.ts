/**
 * Lightweight session existence verifier.
 *
 * Provides secondary existence verification via `client.session.get()`.
 * The legacy `checkSession()` status-map polling and `clearTask()` lifecycle
 * tracking have been removed — those responsibilities moved to the
 * event-driven dispatch pipeline.
 *
 * This module is read-only: it does NOT modify task state,
 * abort sessions, or interact with the manager/poller directly.
 */

import type { ISessionClient } from "../../platform/ports/session-client.ts";

// ── SessionMonitor ─────────────────────────────────────────────────────

export class SessionMonitor {
  /**
   * Secondary existence verification using `client.session.get()`.
   *
   * Called when the event-driven pipeline detects a session may have
   * disappeared. Uses the SDK directly to confirm whether the session
   * truly no longer exists.
   *
   * @param client     The session client (ISessionClient)
   * @param sessionId  The session ID to verify
   * @returns
   *   - `"exists"`:  session.get returned data (session still alive)
   *   - `"missing"`: a definite 404 / not-found error (session deleted)
   *   - `"unknown"`: network error, unexpected response, or a null adapter
   *     result (adapters conflate not-found and transport errors) — callers
   *     must not treat this as confirmed deletion
   */
  async verifyExistence(
    client: ISessionClient,
    sessionId: string,
  ): Promise<"exists" | "missing" | "unknown"> {
    try {
      const result = await client.get(sessionId);

      if (result !== null) {
        return "exists";
      }

      // client.get() returns null for both not-found and errors; this is not
      // proof of deletion. Only an explicit not-found error is conclusive.
      return "unknown";
    } catch (err: unknown) {
      if (_isNotFoundError(err)) {
        return "missing";
      }
      return "unknown";
    }
  }
}

// ── Internal Helpers ───────────────────────────────────────────────────

/**
 * Check whether a thrown error value represents a 404 / not-found response.
 */
function _isNotFoundError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err !== "object") return false;

  const obj = err as Record<string, unknown>;

  if (typeof obj.status === "number" && obj.status === 404) return true;

  const resp = obj.response;
  if (resp !== null && typeof resp === "object" && "status" in resp && resp.status === 404) {
    return true;
  }

  if (typeof obj.name === "string" && /not.?found/i.test(obj.name)) return true;
  if (typeof obj.type === "string" && /not.?found/i.test(obj.type)) return true;

  return false;
}
