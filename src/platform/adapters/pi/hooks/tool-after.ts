/**
 * Pi tool-after adapter — `src/platform/adapters/pi/hooks/tool-after.ts`
 *
 * Pi exposes tool completion as a `tool_result` extension event
 * (`type: "tool_result", toolName, toolCallId, input, content, isError,
 * details, ...`; the handler context carries the stable session id through
 * `sessionManager.getSessionId()`). This adapter maps that event into the
 * shared `handleToolAfter` pipeline (`src/hooks/tool-after.ts`) so custom
 * `tool.execute.after` hooks and function `tool_after` observe /
 * `onToolAfter` handlers work on Pi. DSH runs only its own custom hooks and
 * `on: tool_after` observe/evidence from `tools/post-execute` (Tier-2
 * `onToolAfter` handler modules are not loaded there):
 *
 *   - `output` is the shared text projection of the tool result content with
 *     the `[tool error]` marker for failed tools;
 *   - the handler returns `undefined`, so Pi never blocks or rewrites the tool
 *     result;
 *   - every failure is contained and logged, and shutdown/disposal
 *     unsubscribes (or marks the handler inert when the host registers no
 *     disposer).
 *
 * @module
 */

import { handleToolAfter } from "../../../../hooks/tool-after.ts";
import type { HookDeps } from "../../../../hooks/deps.ts";
import type { HookState } from "../../../../hooks/state.ts";
import { createSubLogger, formatError } from "../../../../logger.ts";
import { normalizedToolResultOutput } from "../../shared/tool-result-content.ts";
import {
  extensionEventSessionId,
  extensionNonEmptyString,
  isExtensionRecord,
  subscribeExtensionEvent,
  type PiExtensionEventHost,
} from "../extension-api.ts";
import type { PiEventType } from "./event-bridge.ts";

const log = createSubLogger("pi-tool-after");

export interface PiToolAfterRunOptions {
  state: HookState;
  deps: HookDeps;
  /** Handler context (carries `sessionManager.getSessionId()`). */
  ctx?: unknown;
  /** Optional liveness check — false after unsubscribe/disposal. */
  isActive?: () => boolean;
}

/** Normalize a raw Pi `tool_result` event into the shared hook input/output. */
export function normalizePiToolResultEvent(
  event: unknown,
  ctx?: unknown,
): { sessionID: string; tool: string; args: Record<string, unknown>; output: string } | undefined {
  if (!isExtensionRecord(event)) return undefined;
  const tool = extensionNonEmptyString(event, "toolName");
  if (tool === undefined) return undefined;
  const context = isExtensionRecord(ctx) ? ctx : undefined;
  const sessionID = extensionEventSessionId(event, context);
  if (sessionID === undefined) return undefined;
  const rawInput = event.input;
  const args = isExtensionRecord(rawInput) ? rawInput : {};
  const output = normalizedToolResultOutput(event.content, event.isError === true);
  return { sessionID, tool, args, output };
}

/**
 * Run the shared tool-after pipeline against one Pi `tool_result` event.
 * Reads the event without mutating it; returns `undefined` for Pi.
 */
export async function runPiToolAfter(
  event: unknown,
  options: PiToolAfterRunOptions,
): Promise<undefined> {
  try {
    if (options.isActive?.() === false) return undefined;
    const normalized = normalizePiToolResultEvent(event, options.ctx);
    if (normalized === undefined) return undefined;
    await handleToolAfter(
      { sessionID: normalized.sessionID, tool: normalized.tool, args: normalized.args },
      normalized.output,
      options.state,
      options.deps,
    );
  } catch (err) {
    log.warn("Pi tool-after handler failed — result left unchanged", {
      error: formatError(err),
    });
  }
  return undefined;
}

export interface WirePiToolAfterOptions {
  /** Structural Pi extension host surface (optional peer dependency). */
  pi: PiExtensionEventHost;
  state: HookState;
  deps: HookDeps;
  /** When false, subscribe nothing (default true). */
  enabled?: boolean;
}

export interface PiToolAfterWireResult {
  /** Remove the `tool_result` subscription and make the handler inert. */
  unsubscribe: () => void;
}

/**
 * Subscribe `pi.on("tool_result")` and route every result through
 * `runPiToolAfter`. The returned handler always resolves `undefined`, so Pi
 * applies no result mutation.
 */
export function wirePiToolAfter(options: WirePiToolAfterOptions): PiToolAfterWireResult {
  const { pi, state, deps, enabled = true } = options;
  if (!enabled || typeof pi.on !== "function") {
    return { unsubscribe: () => {} };
  }
  let active = true;
  const unsubscribers: Array<() => void> = [];
  const handler = async (event: unknown, ctx: unknown): Promise<undefined> => {
    if (!active) return undefined;
    await runPiToolAfter(event, {
      state,
      deps,
      ctx: isExtensionRecord(ctx)
        ? ctx
        : isExtensionRecord(pi.ctx)
          ? pi.ctx
          : undefined,
      isActive: () => active,
    });
    return undefined;
  };
  const subscribed = subscribeExtensionEvent(pi, "tool_result" satisfies PiEventType, handler);
  if (!subscribed.ok) {
    log.debug("Pi tool-after subscription failed", {
      error: formatError(subscribed.error),
    });
  } else if (subscribed.unsubscribe !== undefined) {
    unsubscribers.push(subscribed.unsubscribe);
  }
  return {
    unsubscribe: () => {
      if (!active) return;
      active = false;
      for (const unsubscribe of unsubscribers.splice(0)) {
        try {
          unsubscribe();
        } catch (err) {
          log.debug("Pi tool-after unsubscribe failed", {
            error: formatError(err),
          });
        }
      }
    },
  };
}
