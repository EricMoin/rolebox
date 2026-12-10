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
}

export interface PiExtensionUi {
  setStatus?(key: string, value: string): void;
}

export interface PiExtensionContext {
  sessionDir?: string;
  modelRegistry?: PiExtensionModelRegistry;
  model?: string | { id?: string; modelID?: string };
  sessionManager?: PiExtensionSessionManager;
  hasUI?: boolean;
  ui?: PiExtensionUi;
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

/** Read a nullable object property without trusting its shape. */
export function extensionField(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return (value as Record<string, unknown>)[key];
}

export function extensionString(value: unknown, key: string): string | undefined {
  const field = extensionField(value, key);
  return typeof field === "string" ? field : undefined;
}

export function extensionSessionId(ctx: unknown): string | undefined {
  const sessionManager = extensionField(ctx, "sessionManager");
  if (typeof sessionManager !== "object" || sessionManager === null) return undefined;
  const getSessionId = (sessionManager as { getSessionId?: unknown }).getSessionId;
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
  return typeof ctx === "object" && ctx !== null ? ctx as PiExtensionContext : undefined;
}
