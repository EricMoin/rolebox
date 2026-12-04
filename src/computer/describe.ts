/**
 * Pure presentation and capture-finalization helpers shared between host
 * desktop execution and isolated virtual display backends.
 */

import type {
  ComputerCaptureGeometry,
  ComputerCaptureRequest,
  ComputerDeliveryMode,
  ComputerDriverDelivery,
  ComputerEffectiveDelivery,
} from "../platform/system/types.ts";
import type { CanonicalToolContext, ToolResult } from "../platform/types.ts";
import { captureResult } from "./capture.ts";
import { computerScreenshots } from "./geometry.ts";

/** One-sentence, model-facing description of a completed desktop gesture. */
export function describeComputerAction(
  action: string,
  metadata: Record<string, unknown>,
  delivery?: ComputerEffectiveDelivery,
): string {
  switch (action) {
    case "click":
      return `Clicked ${String(metadata.button)} x${String(metadata.clicks)} at ${String(metadata.x)},${String(metadata.y)}`;
    case "move":
      return `Moved the pointer to ${String(metadata.x)},${String(metadata.y)}`;
    case "type":
      // Never echo typed text: it may be a secret.
      return delivery === "background"
        ? `Typed ${String(metadata.characters)} character(s) into background window ${String(metadata.window_id)}`
        : `Typed ${String(metadata.characters)} character(s) into the focused window`;
    case "key":
      return `Pressed ${(metadata.keys as readonly string[]).join("+")}`;
    case "focus":
      return `Focused window ${String(metadata.window_id)}`;
    case "scroll":
      return `Scrolled ${String(metadata.direction)} by ${String(metadata.amount)} wheel ticks`;
    case "drag":
      return `Dragged from ${String(metadata.from_x)},${String(metadata.from_y)} to ${String(metadata.to_x)},${String(metadata.to_y)}`;
    default:
      return `Ran ${action}`;
  }
}

export interface FinalizeScreenshotOptions {
  readonly path: string;
  readonly platform: string;
  readonly driver: string;
  readonly target: Omit<ComputerCaptureRequest, "path" | "delivery">;
  readonly geometry: ComputerCaptureGeometry;
  readonly context: CanonicalToolContext;
  readonly remember: boolean;
  readonly virtualSessionId?: string;
  readonly deliveryMeta?: {
    readonly delivery: ComputerDeliveryMode;
    readonly effective_delivery: ComputerDriverDelivery;
    readonly fell_back?: boolean;
    readonly fallback_reason?: string;
  };
}

/** Single shared screenshot finalizer used by host, Xvfb, and VNC captures. */
export function finalizeComputerScreenshot(options: FinalizeScreenshotOptions): ToolResult {
  const result = captureResult(options.path, options.platform, options.driver, options.target, options.geometry);
  if (typeof result === "string" || result.attachments === undefined) return result;

  const extraMeta: Record<string, unknown> = {
    ...(options.virtualSessionId === undefined
      ? {}
      : { session_id: options.virtualSessionId, effective_delivery: "virtual" as ComputerEffectiveDelivery }),
    ...(options.deliveryMeta ?? {}),
  };
  const fallbackNote = options.deliveryMeta?.fell_back && options.deliveryMeta.fallback_reason
    ? `\nFell back to foreground capture because background capture was unavailable: ${options.deliveryMeta.fallback_reason}`
    : "";

  if (!options.remember) {
    return Object.keys(extraMeta).length === 0 && fallbackNote.length === 0
      ? result
      : { ...result, output: `${result.output}${fallbackNote}`, metadata: { ...result.metadata, ...extraMeta } };
  }

  const screenshotId = computerScreenshots.remember({
    sessionID: options.context.sessionID,
    worktree: options.context.worktree,
    platform: options.platform,
    ...(options.virtualSessionId === undefined ? {} : { virtualSessionId: options.virtualSessionId }),
    target: options.target,
    geometry: options.geometry,
    width: result.metadata!.width as number,
    height: result.metadata!.height as number,
  });

  const scopeNote = options.virtualSessionId === undefined
    ? `Screenshot ID: ${screenshotId}. Pass screenshot_id with image-pixel coordinates to pointer tools; moved/resized windows or changed displays require a fresh screenshot.`
    : `Screenshot ID: ${screenshotId} (virtual session ${options.virtualSessionId}). Pass screenshot_id with image-pixel coordinates to pointer tools.`;

  return {
    ...result,
    output: `${result.output}${fallbackNote}\n${scopeNote}`,
    metadata: { ...result.metadata, screenshot_id: screenshotId, ...extraMeta },
  };
}
