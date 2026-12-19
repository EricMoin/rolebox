/**
 * Automatic post-action observation: after a successful non-dry-run input
 * action, capture a fresh screenshot of the same target in the same queue slot
 * and fold it into the action result.
 *
 * An observation failure never turns an already-completed action into a failed
 * or timed-out action: the action output and metadata stay successful while the
 * result reports `observed: false`, the failed observation metadata, and a
 * clear note that the action must not be repeated.
 */

import { getSystem } from "../platform/system/index.ts";
import type { CanonicalToolContext, ToolResult } from "../platform/types.ts";
import type { ComputerDeliveryMode } from "../platform/system/types.ts";
import { captureComputerScreenshot, type CaptureTargetSelection } from "./capture-tool.ts";
import { resolveComputerDelivery } from "./delivery.ts";
import { computerScreenshots } from "./geometry.ts";
import { metadataFor, type ExecutionTarget } from "./tool-runtime.ts";

export interface ObserveInputActionOptions {
  readonly actionResult: Exclude<ToolResult, string>;
  readonly target: ExecutionTarget;
  readonly context: CanonicalToolContext;
  readonly explicitWindowId?: number;
  readonly screenshotId?: string;
  readonly delivery?: ComputerDeliveryMode;
  readonly waitMs: number;
  readonly timeoutMs: number;
}

/** True when an input action result represents a completed action, not a refusal/failure/dry run. */
export function isSuccessfulInputResult(result: ToolResult): result is Exclude<ToolResult, string> {
  return typeof result !== "string"
    && result.metadata?.dry_run !== true
    && result.metadata?.error !== true
    && !result.output.startsWith("Error:");
}

function abortableWait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error(`automatic observation was cancelled before the ${ms}ms wait`));
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error(`automatic observation was cancelled during the ${ms}ms wait`));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function deriveSelection(options: ObserveInputActionOptions): CaptureTargetSelection {
  if (options.explicitWindowId !== undefined) return { windowId: options.explicitWindowId };
  if (options.screenshotId !== undefined) {
    const virtualSessionId = options.target.kind === "virtual" ? options.target.session.id : undefined;
    const remembered = computerScreenshots.lookup(options.screenshotId, {
      sessionID: options.context.sessionID,
      worktree: options.context.worktree,
      platform: getSystem().id,
      ...(virtualSessionId === undefined ? {} : { virtualSessionId }),
    });
    return {
      ...(remembered.target.windowId === undefined ? {} : { windowId: remembered.target.windowId }),
      ...(remembered.target.region === undefined
        ? {}
        : { region: { x: remembered.target.region.x, y: remembered.target.region.y, w: remembered.target.region.w, h: remembered.target.region.h } }),
      ...(remembered.target.display === undefined ? {} : { display: remembered.target.display }),
    };
  }
  // A virtual session observes its full display; the host observes its default screen.
  return {};
}

/**
 * Preserve background/auto delivery for host window captures. Non-window
 * captures never receive background delivery, even when the configured or
 * requested action delivery was background/auto.
 */
function deriveDelivery(
  selection: CaptureTargetSelection,
  requested: ComputerDeliveryMode | undefined,
  context: CanonicalToolContext,
): ComputerDeliveryMode | undefined {
  if (selection.windowId !== undefined) return requested;
  if (requested === "background" || requested === "auto") return "foreground";
  if (requested !== undefined) return requested;
  const configured = resolveComputerDelivery({ workspaceDir: context.worktree });
  if (!configured.ok) return "foreground";
  return configured.mode === "foreground" ? undefined : "foreground";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failedObservationMetadata(
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...(base ?? metadataFor("screenshot", "none")),
    error: true,
    ...extra,
  };
}

function observationFailed(result: ToolResult): boolean {
  if (typeof result === "string") return true;
  return result.output.startsWith("Error:") || result.attachments === undefined;
}

function appendSuccess(
  actionResult: Exclude<ToolResult, string>,
  observationResult: Exclude<ToolResult, string>,
): ToolResult {
  const actionAttachments = actionResult.attachments ?? [];
  const observationAttachments = observationResult.attachments ?? [];
  const attachments = [...actionAttachments, ...observationAttachments];
  return {
    ...actionResult,
    title: actionResult.title,
    output: `${actionResult.output}\n${observationResult.output}`,
    metadata: {
      ...(actionResult.metadata ?? {}),
      observed: true,
      observation: observationResult.metadata ?? {},
    },
    ...(attachments.length === 0 ? {} : { attachments }),
  };
}

function appendFailure(
  actionResult: Exclude<ToolResult, string>,
  cause: string,
  observationMetadata: Record<string, unknown>,
): ToolResult {
  const message = cause.replace(/^Error:\s*/i, "").trim();
  return {
    ...actionResult,
    title: actionResult.title,
    output: `${actionResult.output}\nThe action completed, but automatic observation failed (${message}). The action must not be repeated; inspect the current UI with computer_screenshot before continuing.`,
    metadata: {
      ...(actionResult.metadata ?? {}),
      observed: false,
      observation: observationMetadata,
    },
    ...(actionResult.attachments === undefined ? {} : { attachments: actionResult.attachments }),
  };
}

export async function observeInputAction(options: ObserveInputActionOptions): Promise<ToolResult> {
  let observationResult: ToolResult;
  try {
    await abortableWait(options.waitMs, options.context.abort);
    if (options.context.abort.aborted) {
      throw new Error("automatic observation was cancelled before capture");
    }
    const selection = deriveSelection(options);
    const delivery = options.target.kind === "host"
      ? deriveDelivery(selection, options.delivery, options.context)
      : undefined;
    observationResult = await captureComputerScreenshot({
      target: options.target,
      context: options.context,
      selection,
      path: undefined,
      delivery,
      dryRun: false,
      timeoutMs: options.timeoutMs,
      remember: true,
    });
  } catch (error) {
    const extra = options.context.abort.aborted ? { cancelled: true } : {};
    return appendFailure(
      options.actionResult,
      errorMessage(error),
      failedObservationMetadata(undefined, extra),
    );
  }

  if (typeof observationResult === "string") {
    return appendFailure(
      options.actionResult,
      observationResult,
      failedObservationMetadata(undefined, options.context.abort.aborted ? { cancelled: true } : {}),
    );
  }
  if (observationFailed(observationResult)) {
    const cause = observationResult.output;
    const extra = options.context.abort.aborted ? { cancelled: true } : {};
    return appendFailure(
      options.actionResult,
      cause,
      failedObservationMetadata(observationResult.metadata, extra),
    );
  }
  return appendSuccess(options.actionResult, observationResult);
}
