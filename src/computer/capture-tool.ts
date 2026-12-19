/**
 * Low-level screenshot capture shared by `computer_screenshot` and automatic
 * post-action observation.
 *
 * Callers own queueing and outer timeout wrapping; this module only resolves
 * the target, validates and prepares the capture path, runs the host or
 * virtual capture through the shared delivery state machine, and finalizes the
 * attachment, geometry metadata and screenshot ID registration.
 */

import { getSystem } from "../platform/system/index.ts";
import type { CanonicalToolContext, ToolResult } from "../platform/types.ts";
import type { ComputerDeliveryMode, ComputerRegion } from "../platform/system/types.ts";
import { captureFilePath } from "./capture.ts";
import { isMissingCaptureFileError, prepareCaptureDestination, resolveCapturePath, restrictCaptureFile } from "./capture-path.ts";
import { finalizeComputerScreenshot } from "./describe.ts";
import { parseCaptureGeometry } from "./geometry.ts";
import { permissionRecovery, PERMISSION_REQUEST_GUIDANCE } from "./permissions.ts";
import {
  capturePermission,
  executeWithDelivery,
  metadataFor,
  performPlan,
  type ExecutionTarget,
} from "./tool-runtime.ts";

/** One screenshot target selection: window, region, display or the default screen. */
export interface CaptureTargetSelection {
  readonly windowId?: number;
  readonly region?: ComputerRegion;
  readonly display?: number;
}

export interface CaptureComputerScreenshotOptions {
  readonly target: ExecutionTarget;
  readonly context: CanonicalToolContext;
  readonly selection: CaptureTargetSelection;
  readonly path?: string;
  readonly delivery?: ComputerDeliveryMode;
  readonly dryRun?: boolean;
  readonly timeoutMs: number;
  readonly remember: boolean;
}

/** Capture one screenshot through the shared host or virtual backend path. */
export async function captureComputerScreenshot(
  options: CaptureComputerScreenshotOptions,
): Promise<ToolResult> {
  const { selection } = options;
  if ([selection.windowId, selection.region, selection.display].filter(value => value !== undefined).length > 1) {
    return {
      title: "screenshot refused",
      output: "Error: select one screenshot target: window_id, region or display, not both or multiple targets.",
      metadata: metadataFor("screenshot", "none"),
    };
  }
  if (options.target.kind === "virtual") {
    return await options.target.session.backend.capture(
      options.target.session.id,
      {
        window_id: selection.windowId,
        region: selection.region,
        display: selection.display,
        path: options.path,
        dry_run: options.dryRun,
        timeout_ms: options.timeoutMs,
        remember: options.remember,
      },
      options.context,
    );
  }

  const platform = getSystem().id;
  let targetPath: string;
  try {
    targetPath = resolveCapturePath(
      options.context.worktree,
      options.path === undefined ? captureFilePath(options.context.worktree) : options.path,
    );
  } catch (error) {
    return {
      title: "screenshot refused",
      output: `Error: ${error instanceof Error ? error.message : String(error)}`,
      metadata: { ...metadataFor("screenshot", "none"), error: true },
    };
  }
  return await executeWithDelivery({
    action: "screenshot",
    delivery: options.delivery,
    dryRun: options.dryRun,
    context: options.context,
    build: (facts, delivery) => facts.capturePlan(
      {
        path: targetPath,
        windowId: selection.windowId,
        region: selection.region,
        display: selection.display,
        ...(delivery === undefined ? {} : { delivery }),
      },
      process.env,
    ),
    async beforeRun(plan) {
      const facts = getSystem().computerUse;
      if (facts.supported && facts.capturePermissionProbe !== undefined) {
        const permission = await capturePermission(facts, options.context);
        if (permission.granted !== true) {
          return {
            title: "Screenshot refused",
            output: permission.checked
              ? `Error: Screen Recording permission is not granted. ${PERMISSION_REQUEST_GUIDANCE}`
              : `Error: Screen Recording permission could not be verified. Call computer_permissions({}) to diagnose the probe before retrying.${permission.error ? ` ${permission.error}` : ""}`,
            metadata: {
              ...metadataFor("screenshot", plan.driver),
              screen_capture: permission,
              ...(permission.checked
                ? { ...permissionRecovery(), permission: "screen_capture" }
                : { error: true, error_code: "permission_unverified", next_action: { tool: "computer_permissions", args: {} } }),
            },
          };
        }
      }
      try {
        prepareCaptureDestination(options.context.worktree, targetPath, options.path === undefined);
      } catch (error) {
        return {
          title: "Screenshot refused",
          output: `Error: ${error instanceof Error ? error.message : String(error)}`,
          metadata: { ...metadataFor("screenshot", plan.driver), error: true },
        };
      }
      return undefined;
    },
    async run(plan) {
      const performed = await performPlan("screenshot", plan, options.context, options.timeoutMs);
      if (performed.ok) {
        try {
          restrictCaptureFile(options.context.worktree, targetPath);
        } catch (error) {
          // A missing output is reported by the screenshot finalizer with its existing message.
          if (!isMissingCaptureFileError(error)) throw error;
        }
      } else {
        try { restrictCaptureFile(options.context.worktree, targetPath); } catch { /* Keep the capture failure result. */ }
      }
      return performed;
    },
    formatSuccess(plan, performed, deliveryMeta) {
      const geometry = parseCaptureGeometry(performed.stdout);
      const captureTarget = {
        windowId: selection.windowId,
        region: selection.region === undefined ? undefined : geometry.bounds,
        display: selection.display,
      };
      return finalizeComputerScreenshot({
        path: targetPath,
        platform,
        driver: plan.driver,
        target: captureTarget,
        geometry,
        context: options.context,
        remember: options.remember,
        deliveryMeta,
      });
    },
  });
}

