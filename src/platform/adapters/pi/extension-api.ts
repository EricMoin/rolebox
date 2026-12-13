/**
 * Minimal surface of the optional Pi ExtensionAPI consumed by the rolebox
 * entry: only the host methods/properties this integration actually touches,
 * sourced from the host's own typed API so the signatures cannot drift.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface PiExtensionModelRegistry {
  find?(provider: string, id: string): unknown;
}

export interface PiExtensionSessionManager {
  getSessionId?(): string | undefined;
  /** Session entries used to restore persisted extension state. */
  getEntries?(): readonly unknown[];
}

export interface PiExtensionUi {
  setStatus?(key: string, value: string | undefined): void;
  notify?(message: string, type?: "info" | "warning" | "error"): void;
  select?(title: string, options: string[]): Promise<string | undefined>;
}

export interface PiExtensionContext {
  sessionDir?: string;
  modelRegistry?: PiExtensionModelRegistry;
  model?: string | { id?: string; modelID?: string; provider?: string };
  sessionManager?: PiExtensionSessionManager;
  hasUI?: boolean;
  ui?: PiExtensionUi;
}

/** Minimal event-subscription surface shared by the Pi hook adapters. */
export interface PiExtensionEventHost {
  /** Attached extension context some hosts expose as a fallback when a handler ctx is absent. */
  ctx?: unknown;
  on?(
    event: string,
    handler: (event: unknown, ctx: unknown) => unknown,
  ): (() => void) | void;
}

/** Structural surface of the optional Pi host used to send parent notifications. */
export interface PiExtensionNotificationHost {
  sendMessage?(
    message: {
      customType: string;
      content: string;
      display: boolean;
      details?: Record<string, unknown>;
    },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): void;
  sendUserMessage?(
    content: string,
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): void;
}

/** Structural surface of the optional Pi host used by the role switcher. */
export interface PiExtensionRoleSwitcherHost extends PiExtensionEventHost {
  registerCommand?(
    name: string,
    options: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> },
  ): void;
  registerShortcut?(
    shortcut: string,
    options: { description?: string; handler: (ctx: unknown) => Promise<void> | void },
  ): void;
  appendEntry?(customType: string, data?: unknown): void;
  setModel?(model: unknown): Promise<boolean> | boolean;
  ctx?: unknown;
}

export type PiExtensionApi = Pick<
  ExtensionAPI,
  | "on"
  | "registerTool"
  | "registerCommand"
  | "registerShortcut"
  | "appendEntry"
  | "sendMessage"
  | "sendUserMessage"
  | "getAllTools"
  | "setActiveTools"
  | "setModel"
> & {
  ctx?: PiExtensionContext;
  sessionDir?: string;
};

/** True only for a non-null, non-array object bag. */
export function isExtensionRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a nullable object property without trusting its shape. */
export function extensionField(value: unknown, key: string): unknown {
  if (!isExtensionRecord(value)) return undefined;
  return value[key];
}

export function extensionString(value: unknown, key: string): string | undefined {
  const field = extensionField(value, key);
  return typeof field === "string" ? field : undefined;
}

/** Read a string property only when it is non-empty (ids/names). */
export function extensionNonEmptyString(value: unknown, key: string): string | undefined {
  const field = extensionString(value, key);
  return field !== undefined && field.length > 0 ? field : undefined;
}

export function extensionSessionId(ctx: unknown): string | undefined {
  const sessionManager = extensionField(ctx, "sessionManager");
  if (!isExtensionRecord(sessionManager)) return undefined;
  const getSessionId = sessionManager.getSessionId;
  if (typeof getSessionId !== "function") return undefined;
  try {
    const id = (getSessionId as () => unknown).call(sessionManager);
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Narrow a context bag to the typed structural context when it is an object. */
export function extensionContext(ctx: unknown): PiExtensionContext | undefined {
  return isExtensionRecord(ctx) ? ctx as PiExtensionContext : undefined;
}

/**
 * Extract a session id from a Pi event/context fallback chain:
 * direct non-empty event fields and `info` fields, then the extension
 * context's `sessionManager.getSessionId()` through {@link extensionSessionId}.
 */
export function extensionEventSessionId(
  event: Record<string, unknown>,
  ctx?: unknown,
): string | undefined {
  const info = extensionField(event, "info");
  return (
    extensionNonEmptyString(event, "sessionID") ??
    extensionNonEmptyString(event, "sessionId") ??
    extensionNonEmptyString(info, "sessionID") ??
    extensionNonEmptyString(info, "sessionId") ??
    extensionNonEmptyString(info, "id") ??
    extensionSessionId(ctx)
  );
}

/**
 * Extract the acting rolebox agent from an event, extension context, or the
 * Pi active-agent ref. Empty/mistyped fields are skipped; a throwing
 * active-agent ref reports through `onActiveAgentError` and degrades to
 * `undefined`.
 */
export function extensionEventAgent(
  event: Record<string, unknown>,
  activeAgent?: { get(): string | null } | undefined,
  ctx?: Record<string, unknown> | undefined,
  onActiveAgentError?: (error: unknown) => void,
): string | undefined {
  const info = extensionField(event, "info");
  const fromEvent =
    extensionNonEmptyString(event, "agent") ??
    extensionNonEmptyString(event, "agentID") ??
    extensionNonEmptyString(event, "agentId") ??
    extensionNonEmptyString(info, "agent") ??
    extensionNonEmptyString(ctx, "agent");
  if (fromEvent !== undefined) return fromEvent;
  if (activeAgent === undefined) return undefined;
  try {
    const value = activeAgent.get();
    return typeof value === "string" && value.length > 0 ? value : undefined;
  } catch (err) {
    onActiveAgentError?.(err);
    return undefined;
  }
}

/**
 * Result of a guarded host event subscription. `ok: false` carries the throw
 * so the caller can log it in its own module scope.
 */
export type PiExtensionSubscribeResult =
  | { readonly ok: true; readonly unsubscribe?: () => void }
  | { readonly ok: false; readonly error: unknown };

/**
 * Invoke a host event subscription through the structural optional-peer host:
 * checks `.on`, calls it with the host as receiver, and normalizes its return
 * value (an unsubscribe function or nothing). Host throws are captured rather
 * than propagated so callers keep their degraded-host behavior.
 */
export function subscribeExtensionEvent(
  host: PiExtensionEventHost,
  event: string,
  handler: (event: unknown, ctx: unknown) => unknown,
): PiExtensionSubscribeResult {
  const on = host.on;
  if (typeof on !== "function") {
    return { ok: false, error: new TypeError("Pi extension host has no .on() method") };
  }
  try {
    const unsubscribe = on.call(host, event, handler);
    return typeof unsubscribe === "function" ? { ok: true, unsubscribe } : { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}
