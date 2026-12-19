/**
 * Interactive Pi session seam.
 *
 * The top-level Pi extension process also hosts the user's interactive session.
 * Durable teams and external notification prompts need a narrow, host-agnostic
 * view of that session: its current identity/file, busy/idle state, active
 * rolebox role, transcript messages and prompt injection. The entry tracks
 * these values from host contexts/events; the session adapters consume only
 * this callbacks seam.
 *
 * Child, team-member and graph-worker processes never construct a tracker, so
 * they keep their own managed session behavior.
 */

import type { Logger, ILogObj } from "../../../../logger.ts";
import type { Message } from "../../../types.ts";
import {
  extensionContext,
  extensionEventSessionId,
  extensionField,
  extensionSessionFile,
  extensionSessionId,
  isExtensionRecord,
  type PiExtensionContext,
  type PiExtensionNotificationHost,
  type PiExtensionSessionManager,
} from "../extension-api.ts";
import {
  messagesFromPiSessionEntries,
  readPiNativeSessionFile,
} from "./native-session.ts";

/** Prompt injection request into the tracked interactive session. */
export interface PiInteractivePromptRequest {
  readonly sessionId: string;
  readonly text: string;
  readonly noReply?: boolean;
}

/**
 * Narrow callbacks seam consumed by {@link PiTeamSessionAdapter} and
 * {@link PiNotificationSessionClient}. Every method is implemented by the
 * entry's tracker or by a host double in focused tests.
 */
export interface PiInteractiveSessionSeam {
  /** Current interactive Pi session id, or undefined before one is known. */
  currentSessionId(): string | undefined;
  /** Current interactive session file path, when the host exposes one. */
  filePath(): string | undefined;
  /** True while the current session's agent turn is running; undefined when unknown/mismatched. */
  isBusy(sessionId?: string): boolean | undefined;
  /** Active rolebox role for the current session (string id, null base, undefined unknown). */
  activeAgent(): string | null | undefined;
  /** Canonical messages of the current interactive session. */
  messages(): Promise<Message[]>;
  /** Inject text into the current interactive session, honoring noReply. */
  prompt(input: PiInteractivePromptRequest): Promise<{ id: string } | null>;
}

/** Minimal host surface used by {@link PiInteractiveSessionTracker}. */
export interface PiInteractiveSessionHost extends PiExtensionNotificationHost {
  ctx?: PiExtensionContext;
}

export interface PiInteractiveSessionTrackerOptions {
  readonly log?: Logger<ILogObj>;
  readonly activeAgent?: (sessionId?: string) => string | null | undefined;
  /** Bound on waiting for the host to confirm an injected prompt (default 5000 ms). */
  readonly confirmTimeoutMs?: number;
  /** Poll interval for checking host session entries while confirming (default 25 ms). */
  readonly confirmPollMs?: number;
}

/** Custom message type used for team delivery markers injected into the interactive session. */
const TEAM_DELIVERY_CUSTOM_TYPE = "rolebox-team-delivery";
const DEFAULT_CONFIRM_TIMEOUT_MS = 5_000;
const DEFAULT_CONFIRM_POLL_MS = 25;

interface PendingInteractivePrompt {
  readonly sessionId: string;
  readonly text: string;
  readonly triggerTurn: boolean;
  readonly viaSendMessage: boolean;
  readonly baselineEntries: number;
  readonly resolve: (confirmed: boolean) => void;
  timer?: ReturnType<typeof setTimeout>;
  poll?: ReturnType<typeof setInterval>;
}

const ACTIVITY_EVENTS = new Set<string>([
  "before_agent_start",
  "message_start",
  "message_update",
  "message_end",
  "tool_call",
  "tool_result",
]);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Flatten a Pi message content string/blocks value to plain text. */
function contentText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const block of value) {
    if (!isExtensionRecord(block) || block.type !== "text") continue;
    if (typeof block.text !== "string") continue;
    parts.push(block.text);
  }
  return parts.join("\n");
}

/**
 * Track the top-level interactive Pi session from host contexts/events and
 * expose it through {@link PiInteractiveSessionSeam}.
 */
export class PiInteractiveSessionTracker implements PiInteractiveSessionSeam {
  private sessionId: string | undefined;
  private sessionFile: string | undefined;
  private sessionManager: PiExtensionSessionManager | undefined;
  private busy = false;
  private readonly log?: Logger<ILogObj>;
  private readonly resolveActiveAgent?: (sessionId?: string) => string | null | undefined;
  private readonly pendingPrompts = new Set<PendingInteractivePrompt>();
  private readonly confirmTimeoutMs: number;
  private readonly confirmPollMs: number;

  constructor(
    private readonly host: PiInteractiveSessionHost,
    options: PiInteractiveSessionTrackerOptions = {},
  ) {
    this.log = options.log;
    this.resolveActiveAgent = options.activeAgent;
    const timeout = options.confirmTimeoutMs;
    this.confirmTimeoutMs =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0
        ? timeout
        : DEFAULT_CONFIRM_TIMEOUT_MS;
    const poll = options.confirmPollMs;
    this.confirmPollMs =
      typeof poll === "number" && Number.isFinite(poll) && poll > 0
        ? poll
        : DEFAULT_CONFIRM_POLL_MS;
    this.adoptContext(extensionContext(host.ctx));
  }

  private probeContextIdle(
    context: PiExtensionContext | undefined,
    eventName: string,
  ): boolean | undefined {
    const isIdle = context?.isIdle;
    if (typeof isIdle !== "function") return undefined;
    try {
      const idle = isIdle.call(context);
      return typeof idle === "boolean" ? idle : undefined;
    } catch (error) {
      this.log?.debug("Pi interactive idle probe failed", {
        event: eventName,
        error: errorText(error),
      });
      return undefined;
    }
  }

  private adoptContext(
    context: PiExtensionContext | undefined,
    eventSessionId?: string,
  ): void {
    const contextId = extensionSessionId(context);
    const id = eventSessionId ?? contextId;
    const contextMatches =
      id === undefined || contextId === undefined || id === contextId;
    const manager = contextMatches ? context?.sessionManager : undefined;
    const file = contextMatches ? extensionSessionFile(context) : undefined;
    const hasFileAccessor =
      manager !== undefined &&
      typeof (manager as { getSessionFile?: unknown }).getSessionFile === "function";

    if (id !== undefined && id !== this.sessionId) {
      this.sessionId = id;
      this.busy = false;
      this.sessionFile = file;
      this.sessionManager = manager;
    } else if (id !== undefined) {
      this.sessionId = id;
      if (file !== undefined) this.sessionFile = file;
      else if (hasFileAccessor) this.sessionFile = undefined;
      if (manager !== undefined) this.sessionManager = manager;
    } else if (manager !== undefined) {
      this.sessionManager = manager;
    }
  }

  /**
   * Observe a host event and context. Session switches/replacements update the
   * tracked identity/file; agent lifecycle and message/tool activity update
   * busy/idle state.
   */
  observe(eventName: string, event: unknown, ctx: unknown): void {
    const eventRecord = isExtensionRecord(event) ? event : {};
    const eventContext = extensionContext(ctx);
    const hostContext = extensionContext(this.host.ctx);
    const context =
      eventContext?.sessionManager !== undefined
        ? eventContext
        : hostContext?.sessionManager !== undefined
          ? hostContext
          : eventContext ?? hostContext;
    const nextId =
      extensionEventSessionId(eventRecord, ctx) ??
      extensionEventSessionId(eventRecord, this.host.ctx);
    this.adoptContext(context, nextId);
    if (this.sessionId !== undefined) {
      for (const pending of [...this.pendingPrompts]) {
        if (pending.sessionId !== this.sessionId) this.finishPending(pending, false);
      }
    }
    this.confirmPendingFromEvent(eventName, eventRecord);

    if (eventName === "session_start") {
      this.busy = false;
      return;
    }
    if (eventName === "session_shutdown") {
      this.busy = false;
      for (const pending of [...this.pendingPrompts]) this.finishPending(pending, false);
      return;
    }
    if (eventName === "agent_start") {
      this.busy = true;
      return;
    }
    if (eventName === "agent_settled") {
      this.busy = false;
      return;
    }
    if (eventName === "agent_end") {
      // Pi's extension AgentEndEvent carries no willRetry and fires before
      // auto-retry backoff, post-run compaction and agent_settled. Only a host
      // that reports idle can be treated as terminal; otherwise keep the run
      // busy until agent_settled/session_shutdown.
      const idle = this.probeContextIdle(context, eventName);
      if (idle === true) this.busy = false;
      else if (extensionField(eventRecord, "willRetry") === true) this.busy = true;
      return;
    }
    if (ACTIVITY_EVENTS.has(eventName)) {
      const message = isExtensionRecord(eventRecord.message)
        ? eventRecord.message
        : undefined;
      const isCustomMessage =
        (eventName === "message_start" ||
          eventName === "message_update" ||
          eventName === "message_end") &&
        message?.role === "custom";
      const idle = this.probeContextIdle(context, eventName);
      if (idle !== undefined) {
        this.busy = !idle;
        return;
      }
      // Silent extension custom messages (noReply) append while idle without
      // starting a turn; only conversation messages/tool activity imply busy.
      if (!isCustomMessage) this.busy = true;
    }
  }

  private finishPending(pending: PendingInteractivePrompt, confirmed: boolean): void {
    if (!this.pendingPrompts.delete(pending)) return;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    if (pending.poll !== undefined) clearInterval(pending.poll);
    pending.resolve(confirmed);
  }

  private confirmPendingFromEvent(
    eventName: string,
    eventRecord: Record<string, unknown>,
  ): void {
    if (this.pendingPrompts.size === 0) return;
    const sessionId = this.sessionId;
    if (sessionId === undefined) return;
    if (eventName === "agent_start") {
      for (const pending of [...this.pendingPrompts]) {
        if (pending.sessionId === sessionId && pending.triggerTurn) {
          this.finishPending(pending, true);
        }
      }
      return;
    }
    if (eventName !== "message_start" && eventName !== "message_end") return;
    const message = isExtensionRecord(eventRecord.message) ? eventRecord.message : undefined;
    if (message === undefined) return;
    if (message.role === "custom") {
      if (message.customType !== TEAM_DELIVERY_CUSTOM_TYPE) return;
      const text = contentText(message.content);
      if (text === undefined) return;
      for (const pending of [...this.pendingPrompts]) {
        if (pending.sessionId === sessionId && pending.viaSendMessage && pending.text === text) {
          this.finishPending(pending, true);
        }
      }
      return;
    }
    if (message.role === "user") {
      const text = contentText(message.content);
      if (text === undefined) return;
      for (const pending of [...this.pendingPrompts]) {
        if (pending.sessionId === sessionId && !pending.viaSendMessage && pending.text === text) {
          this.finishPending(pending, true);
        }
      }
    }
  }

  private currentEntryCount(): number {
    const manager = this.sessionManager;
    if (manager === undefined || typeof manager.getEntries !== "function") return 0;
    try {
      const entries = manager.getEntries();
      return Array.isArray(entries) ? entries.length : 0;
    } catch {
      return 0;
    }
  }

  private entriesConfirmPending(pending: PendingInteractivePrompt): boolean {
    if (this.sessionId !== pending.sessionId) return false;
    const manager = this.sessionManager;
    if (manager === undefined || typeof manager.getEntries !== "function") return false;
    let entries: readonly unknown[];
    try {
      entries = manager.getEntries();
    } catch (error) {
      this.log?.debug("Pi interactive session entries confirmation failed", {
        sessionId: pending.sessionId,
        error: errorText(error),
      });
      return false;
    }
    if (!Array.isArray(entries)) return false;
    // Only entries appended after the prompt was issued can confirm it.
    for (let index = entries.length - 1; index >= pending.baselineEntries; index--) {
      const entry = entries[index];
      if (!isExtensionRecord(entry)) continue;
      if (entry.type === "custom_message") {
        if (!pending.viaSendMessage) continue;
        if (entry.customType !== TEAM_DELIVERY_CUSTOM_TYPE) continue;
        if (contentText(entry.content) === pending.text) return true;
      } else if (entry.type === "message") {
        const message = isExtensionRecord(entry.message) ? entry.message : undefined;
        if (message?.role === "custom") {
          if (!pending.viaSendMessage) continue;
          if (message.customType !== TEAM_DELIVERY_CUSTOM_TYPE) continue;
          if (contentText(message.content) === pending.text) return true;
        } else if (message?.role === "user" && !pending.viaSendMessage) {
          if (contentText(message.content) === pending.text) return true;
        }
      }
    }
    return false;
  }

  currentSessionId(): string | undefined {
    return this.sessionId;
  }

  filePath(): string | undefined {
    return this.sessionFile;
  }

  isBusy(sessionId?: string): boolean | undefined {
    if (this.sessionId === undefined) return undefined;
    if (sessionId !== undefined && sessionId !== this.sessionId) return undefined;
    return this.busy;
  }

  activeAgent(): string | null | undefined {
    if (this.resolveActiveAgent === undefined) return undefined;
    try {
      return this.resolveActiveAgent(this.sessionId);
    } catch (error) {
      this.log?.debug("Pi interactive active-agent lookup failed", {
        sessionId: this.sessionId,
        error: errorText(error),
      });
      return undefined;
    }
  }

  async messages(): Promise<Message[]> {
    const sessionId = this.sessionId;
    if (sessionId === undefined) return [];
    const manager = this.sessionManager;
    if (manager !== undefined && typeof manager.getEntries === "function") {
      try {
        const entries = manager.getEntries();
        if (Array.isArray(entries) && entries.length > 0) {
          let leafId: string | null | undefined;
          if (typeof manager.getLeafId === "function") {
            try {
              leafId = manager.getLeafId();
            } catch {
              leafId = undefined;
            }
          }
          const projected = await messagesFromPiSessionEntries(
            entries,
            sessionId,
            this.log,
            leafId,
          );
          if (projected !== null) return projected;
        }
      } catch (error) {
        this.log?.debug("Pi interactive session entries read failed", {
          sessionId,
          error: errorText(error),
        });
      }
    }
    if (this.sessionFile !== undefined) {
      try {
        const data = await readPiNativeSessionFile(this.sessionFile, this.log);
        if (data !== null && data.messages.length > 0) return data.messages;
      } catch (error) {
        this.log?.debug("Pi interactive native session read failed", {
          sessionId,
          filePath: this.sessionFile,
          error: errorText(error),
        });
      }
    }
    return [];
  }

  async prompt(
    input: PiInteractivePromptRequest,
  ): Promise<{ id: string } | null> {
    const current = this.sessionId;
    if (current === undefined) {
      this.log?.warn("Interactive prompt refused — no current Pi session", {
        sessionId: input.sessionId,
      });
      return null;
    }
    if (input.sessionId !== current) {
      this.log?.warn("Interactive prompt refused — session mismatch", {
        sessionId: input.sessionId,
        currentSessionId: current,
      });
      return null;
    }
    const triggerTurn = input.noReply !== true;
    const sendMessage = this.host.sendMessage;
    const sendUserMessage = this.host.sendUserMessage;
    if (typeof sendMessage !== "function" && typeof sendUserMessage !== "function") {
      this.log?.warn("Interactive prompt unavailable — no messaging API", {
        sessionId: current,
      });
      return null;
    }
    if (typeof sendMessage !== "function" && !triggerTurn) {
      this.log?.warn(
        "Interactive prompt refused — host lacks sendMessage so noReply cannot be honored",
        { sessionId: current },
      );
      return null;
    }
    const viaSendMessage = typeof sendMessage === "function";

    let resolveConfirm!: (confirmed: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => {
      resolveConfirm = resolve;
    });
    const pending: PendingInteractivePrompt = {
      sessionId: current,
      text: input.text,
      triggerTurn,
      viaSendMessage,
      baselineEntries: this.currentEntryCount(),
      resolve: resolveConfirm,
    };
    this.pendingPrompts.add(pending);
    pending.poll = setInterval(() => {
      if (this.entriesConfirmPending(pending)) this.finishPending(pending, true);
    }, this.confirmPollMs);
    pending.timer = setTimeout(() => {
      this.finishPending(pending, false);
    }, this.confirmTimeoutMs);

    try {
      if (typeof sendMessage === "function") {
        const result = sendMessage.call(
          this.host,
          {
            customType: TEAM_DELIVERY_CUSTOM_TYPE,
            content: input.text,
            display: true,
            details: { source: "rolebox-team" },
          },
          { triggerTurn, deliverAs: "followUp" },
        );
        // Real Pi returns void and swallows async failures; awaiting still
        // captures synchronous throws and promise-returning host doubles.
        await Promise.resolve(result);
      } else if (typeof sendUserMessage === "function") {
        const result = sendUserMessage.call(this.host, input.text);
        await Promise.resolve(result);
      }
    } catch (error) {
      this.finishPending(pending, false);
      this.log?.warn("Interactive prompt injection failed", {
        sessionId: current,
        error: errorText(error),
      });
      return null;
    }

    if (this.entriesConfirmPending(pending)) this.finishPending(pending, true);
    const confirmed = await confirmation;
    if (!confirmed) {
      this.log?.warn("Interactive prompt was not accepted by the host", {
        sessionId: current,
        timeoutMs: this.confirmTimeoutMs,
      });
      return null;
    }
    if (triggerTurn && this.sessionId === current) this.busy = true;
    return { id: current };
  }
}

export function createPiInteractiveSessionTracker(
  host: PiInteractiveSessionHost,
  options: PiInteractiveSessionTrackerOptions = {},
): PiInteractiveSessionTracker {
  return new PiInteractiveSessionTracker(host, options);
}
