/**
 * Captured Pi host state.
 *
 * Real Pi 1.10 ExtensionAPI has no `pi.ctx` and no `pi.sessionDir`: the live
 * context (session manager, model registry/model, cwd, ui) arrives only as the
 * second argument of event handlers, and `model_select` carries the new model
 * on the event. This capture keeps the latest host context/model so runtime
 * helpers (dynamic session directory, child model resolution, resource
 * ownership, settings fallbacks) have a single safe source while still
 * consulting the legacy `pi.ctx` / `pi.sessionDir` surface for older hosts and
 * mocks.
 *
 * @module
 */

import {
  extensionContext,
  extensionField,
  extensionNonEmptyString,
  extensionSessionDir,
  extensionSessionId,
  isExtensionRecord,
  type PiExtensionContext,
  type PiExtensionModelRegistry,
} from "./extension-api.ts";

/** Structural legacy host bag carrying optional `ctx` / `sessionDir`. */
export interface PiHostStateHost {
  readonly ctx?: unknown;
  readonly sessionDir?: unknown;
}

/** Snapshot-like accessors for the latest captured host context. */
export interface PiHostState {
  /** Capture a real handler context (and event details such as model_select). */
  captureEvent(event: unknown, ctx: unknown): void;
  /** Latest captured typed context, falling back to legacy `pi.ctx`. */
  context(): PiExtensionContext | undefined;
  /** Active session directory (ctx.sessionDir or ctx.sessionManager.getSessionDir), with legacy fallback. */
  sessionDir(): string | undefined;
  /** Current session id from the captured context, with legacy fallback. */
  sessionId(): string | undefined;
  /** Latest host model (model_select override or captured context model). */
  model(): unknown;
  /** Latest host model registry. */
  modelRegistry(): PiExtensionModelRegistry | undefined;
  /** Current working directory reported by the host context. */
  cwd(): string | undefined;
}

/** Create the Pi host-state capture for one extension instance. */
export function createPiHostState(pi: PiHostStateHost): PiHostState {
  let capturedContext: PiExtensionContext | undefined;
  let capturedModel: unknown;
  let hasCapturedModel = false;

  const legacyContext = (): PiExtensionContext | undefined =>
    extensionContext(pi.ctx);

  const captureEvent = (event: unknown, ctx: unknown): void => {
    const eventRecord = isExtensionRecord(event) ? event : undefined;
    if (isExtensionRecord(ctx)) {
      capturedContext = ctx as PiExtensionContext;
    }
    if (eventRecord?.type === "model_select" && eventRecord.model !== undefined) {
      capturedModel = eventRecord.model;
      hasCapturedModel = true;
      return;
    }
    if (eventRecord?.type === "session_start") {
      const contextModel = extensionField(capturedContext, "model");
      capturedModel = contextModel;
      hasCapturedModel = contextModel !== undefined;
    }
  };

  return {
    captureEvent,
    context: () => capturedContext ?? legacyContext(),
    sessionDir: () => {
      const fromCaptured = extensionSessionDir(capturedContext);
      if (fromCaptured !== undefined) return fromCaptured;
      const fromLegacyCtx = extensionSessionDir(pi.ctx);
      if (fromLegacyCtx !== undefined) return fromLegacyCtx;
      return typeof pi.sessionDir === "string" && pi.sessionDir.length > 0
        ? pi.sessionDir
        : undefined;
    },
    sessionId: () =>
      extensionSessionId(capturedContext) ?? extensionSessionId(pi.ctx),
    model: () => {
      if (hasCapturedModel) return capturedModel;
      const fromCaptured = extensionField(capturedContext, "model");
      if (fromCaptured !== undefined) return fromCaptured;
      return extensionField(pi.ctx, "model");
    },
    modelRegistry: () => {
      const fromCaptured = extensionField(capturedContext, "modelRegistry");
      if (isExtensionRecord(fromCaptured)) {
        return fromCaptured as PiExtensionModelRegistry;
      }
      const fromLegacy = extensionField(pi.ctx, "modelRegistry");
      return isExtensionRecord(fromLegacy)
        ? (fromLegacy as PiExtensionModelRegistry)
        : undefined;
    },
    cwd: () =>
      extensionNonEmptyString(capturedContext, "cwd") ??
      extensionNonEmptyString(pi.ctx, "cwd"),
  };
}
