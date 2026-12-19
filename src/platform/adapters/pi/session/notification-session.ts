/**
 * PiNotificationSessionClient — ISessionClient wrapper that adds parent
 * notification support for external sessions on the Pi platform.
 *
 * Wraps a PiProcessSessionAdapter (which manages child process sessions)
 * and adds the ability to send messages to external (parent) sessions via
 * Pi's ExtensionAPI (`pi.sendUserMessage`).
 *
 * Replaces the brittle JS Proxy previously used in `pi-extension.ts`.
 * The class is independently testable and has no dependency on the
 * extension entry point.
 *
 * @module
 */

import type { Logger } from "../../../../logger.ts";
import type { ILogObj } from "../../../../logger.ts";
import type { ISessionClient } from "../../../ports/session-client.ts";
import type { IEventBridge } from "../../../ports/event-bridge.ts";
import type { PiProcessSessionAdapter } from "./process-session.ts";
import type { PiExtensionNotificationHost } from "../extension-api.ts";
import type { PiInteractiveSessionSeam } from "./interactive-session.ts";
import type {
  SessionInfo,
  Message,
  FileDiff,
  Todo,
  SessionStatus,
} from "../../../types.ts";

/**
 * Wraps a PiProcessSessionAdapter to add Pi notification support.
 *
 * All methods delegate to the inner adapter except `prompt` and
 * `promptSync`, which first check whether the inner adapter manages
 * the session (via its `processes` map). If it does, the operation
 * is delegated; otherwise, `prompt` uses `pi.sendUserMessage` and
 * `promptSync` returns `null`.
 */
export class PiNotificationSessionClient implements ISessionClient {
  private readonly inner: PiProcessSessionAdapter;
  private readonly pi: PiExtensionNotificationHost;
  private readonly log: Logger<ILogObj>;
  private readonly eventBridge?: IEventBridge;
  private readonly interactive?: PiInteractiveSessionSeam;

  constructor(
    inner: PiProcessSessionAdapter,
    pi: PiExtensionNotificationHost,
    log: Logger<ILogObj>,
    eventBridge?: IEventBridge,
    interactive?: PiInteractiveSessionSeam,
  ) {
    this.inner = inner;
    this.pi = pi;
    this.log = log;
    this.eventBridge = eventBridge;
    this.interactive = interactive;
  }

  // ── Delegated methods ────────────────────────────────────────────────────

  async list(directory?: string): Promise<SessionInfo[]> {
    return this.inner.list(directory);
  }

  async get(id: string, directory?: string): Promise<SessionInfo | null> {
    return this.inner.get(id, directory);
  }

  async messages(
    id: string,
    options?: { directory?: string; limit?: number },
  ): Promise<Message[]> {
    return this.inner.messages(id, options);
  }

  async children(id: string, directory?: string): Promise<SessionInfo[]> {
    return this.inner.children(id, directory);
  }

  async todo(id: string, directory?: string): Promise<Todo[]> {
    return this.inner.todo(id, directory);
  }

  async diff(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<FileDiff[]> {
    return this.inner.diff(id, options);
  }

  async fork(
    id: string,
    options?: { directory?: string; messageID?: string },
  ): Promise<SessionInfo | null> {
    return this.inner.fork(id, options);
  }

  async status(id: string, directory?: string): Promise<SessionStatus | null> {
    return this.inner.status(id, directory);
  }

  async create(options: {
    directory: string;
    agent?: string;
    parentID?: string;
  }): Promise<SessionInfo | null> {
    return this.inner.create(options);
  }

  async abort(id: string): Promise<boolean> {
    return this.inner.abort(id);
  }

  async compact(id: string): Promise<boolean> {
    return this.inner.compact(id);
  }

  // ── Intercepted methods ──────────────────────────────────────────────────

  /**
   * Prompt a session.
   *
   * For sessions managed by the inner adapter (present in `processes`),
   * delegates to `inner.prompt()`. For external (parent) sessions, sends
   * the message via `pi.sendMessage()` with `triggerTurn` derived from
   * `options.noReply` (`triggerTurn = !noReply`). Falls back to
   * `pi.sendUserMessage()` on legacy Pi versions where `pi.sendMessage`
   * is unavailable.
   *
   * `noReply: true` produces `{ triggerTurn: false, deliverAs: "followUp" }`
   * — the message is delivered silently and immediately without waking
   * the session. `noReply: false` produces `{ triggerTurn: true,
   * deliverAs: "followUp" }` — the message is delivered and the session
   * wakes to process it.
   *
   * When no messaging API is available or the call throws, a warning is
   * logged and a `session.error` canonical event is emitted (when
   * an event bridge is configured) so the dispatch manager can detect
   * the stuck state.
   */
  async prompt(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      noReply?: boolean;
      system?: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      /** Set by the loop coordinator via DispatchAdapter.injectNote(). */
      fromLoop?: boolean;
    },
  ): Promise<{ id: string } | null> {
    if (this._hasProcess(id)) {
      return this.inner.prompt(id, options);
    }

    const refusal = this._interactivePromptRefusal(id, options);
    if (refusal !== undefined) {
      this.log.warn("External prompt refused", {
        sessionId: id,
        reason: refusal,
      });
      void this._emitNotificationError(id, refusal).catch(() => {});
      return null;
    }

    if (
      typeof this.pi.sendMessage !== "function" &&
      typeof this.pi.sendUserMessage !== "function"
    ) {
      this.log.warn("Parent notification unavailable — no messaging API", {
        sessionId: id,
      });
      void this._emitNotificationError(id, "No messaging API available").catch(() => {});
      return null;
    }

    const text = options.parts
      ?.map((p) => p.text)
      .join("\n") ?? "";
    const triggerTurn = !options.noReply;

    try {
      this._sendMessage(text, triggerTurn);
      return { id };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.warn("Parent notification failed", {
        sessionId: id,
        error: message,
      });
      void this._emitNotificationError(id, message).catch(() => {});
      return null;
    }
  }

  /**
   * Prompt a session synchronously.
   *
   * For sessions managed by the inner adapter (present in `processes`),
   * delegates to `inner.promptSync()`. For external sessions, returns
   * `null` since synchronous prompting is not supported via notification.
   */
  async promptSync(
    id: string,
    options: {
      parts: Array<{ type: string; text: string }>;
      agent?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ parts: Array<{ type: string; text?: string }> } | null> {
    if (this._hasProcess(id)) {
      return this.inner.promptSync(id, options);
    }

    this.log.warn("promptSync unavailable for external session", {
      sessionId: id,
    });
    return null;
  }

  // ── Private helpers ──────────────────────────────────────────────────────

  /**
   * Check whether the inner adapter has a managed process for the
   * given session ID through its public session-registry API.
   */
  private _hasProcess(id: string): boolean {
    return this.inner.hasSession(id);
  }

  /**
   * Validate an external interactive prompt when the entry tracks the current
   * interactive session. Without a tracker the legacy delivery path is kept;
   * with one the target must be the current interactive session, per-message
   * model overrides are refused (unsupported on Pi), and an explicit agent must
   * match the session's active role.
   */
  private _interactivePromptRefusal(
    id: string,
    options: {
      agent?: string;
      model?: { providerID: string; modelID: string };
    },
  ): string | undefined {
    const interactive = this.interactive;
    if (interactive === undefined) return undefined;
    const current = interactive.currentSessionId();
    if (current === undefined) {
      return "External prompt refused: the current interactive Pi session is unknown";
    }
    if (current !== id) {
      return `External prompt target session "${id}" is not the current interactive Pi session ("${current}")`;
    }
    if (options.model !== undefined) {
      return "External per-message model overrides are unsupported on Pi";
    }
    if (options.agent !== undefined) {
      const active = interactive.activeAgent();
      if (active === undefined || active === null || active !== options.agent) {
        const label =
          active === undefined
            ? "unknown"
            : active === null
              ? "base agent"
              : `"${active}"`;
        return `External prompt agent "${options.agent}" is not compatible with the active Pi session role (${label})`;
      }
    }
    return undefined;
  }

  /**
   * Emit a `session.error` canonical event when notification fails.
   *
   * This is a fire-and-forget best-effort emission: any error from the
   * event bridge itself is swallowed (logged at debug level) so the
   * notification failure path always completes without throwing.
   *
   * When no event bridge is configured, this is a no-op.
   */
  private async _emitNotificationError(
    sessionId: string,
    reason: string,
  ): Promise<void> {
    if (!this.eventBridge) return;

    try {
      await this.eventBridge.emit({
        type: "session.error",
        rawType: "notification.error",
        properties: {
          // Canonical fields consumed by the hook event loop
          // (src/hooks/event-handler.ts session.error: sessionID + error).
          sessionID: sessionId,
          error: reason,
          reason,
          source: "PiNotificationSessionClient",
        },
      });
    } catch (_err) {
      this.log.debug("Failed to emit session.error event", {
        sessionId,
        reason,
      });
    }
  }

  /**
   * Send a message to the parent session via Pi's ExtensionAPI.
   *
   * Uses `pi.sendMessage()` with `deliverAs: "followUp"` and the given
   * `triggerTurn` flag. With `triggerTurn: false` the message is appended
   * to the session state and emitted immediately without triggering a
   * model turn (silent immediate delivery); with `triggerTurn: true` the
   * session is woken to process the message. Falls back to
   * `pi.sendUserMessage()` (which always triggers a turn) on legacy Pi
   * versions where `pi.sendMessage` is unavailable.
   *
   * @param text - The message text to send
   * @param triggerTurn - Whether to trigger an agent turn after delivery
   */
  private _sendMessage(text: string, triggerTurn: boolean): void {
    const sendMessage = this.pi.sendMessage;
    if (typeof sendMessage === "function") {
      sendMessage.call(
        this.pi,
        {
          customType: "rolebox-inject",
          content: text,
          display: true,
          details: { source: "rolebox-dispatch" },
        },
        {
          triggerTurn,
          deliverAs: "followUp",
        },
      );
      return;
    }

    this.log.warn(
      "pi.sendMessage unavailable — falling back to pi.sendUserMessage (always triggers turn)",
    );

    const sendUserMessage = this.pi.sendUserMessage;
    if (typeof sendUserMessage === "function") {
      sendUserMessage.call(this.pi, text);
    }
  }
}
