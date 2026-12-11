/**
 * The computer-use tools — rolebox's own screen-driving family.
 *
 * Every tool answers with the canonical structured {@link ToolResult}: a title,
 * model-facing text, `metadata` that always carries `platform`, `driver` and
 * `action`, and — for a screenshot — one PNG attachment. A failure or refusal
 * is never a thrown exception and never a silent no-op: the text starts with
 * `Error:` and names both the cause and what to do about it.
 *
 * Host desktop operations and isolated virtual display sessions (`xvfb` / `vnc`)
 * share a single target-resolution step in `tool-runtime.ts`'s defineComputerTool,
 * a single screenshot finalizer, and a single host delivery state machine
 * (`foreground`, strict `background`, and explicit-fallback `auto`).
 */

import { z } from "zod";
import type { CanonicalToolDef } from "../platform/ports/tool-factory.ts";
import { currentPlatform, getSystem } from "../platform/system/index.ts";
import type { CanonicalToolContext, ToolResult } from "../platform/types.ts";
import type {
  ComputerDeliveryMode,
  ComputerDriverDelivery,
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
  SupportedComputerUse,
} from "../platform/system/types.ts";
import { captureFilePath } from "./capture.ts";
import { isMissingCaptureFileError, prepareCaptureDestination, resolveCapturePath, restrictCaptureFile } from "./capture-path.ts";
import { resolveComputerDelivery } from "./delivery.ts";
import { describeComputerAction, finalizeComputerScreenshot } from "./describe.ts";
import { isComputerPlan, planRefusalOf } from "./drivers/shared.ts";
import { DEFAULT_COMPUTER_TIMEOUT_MS, helperAvailable, runComputerPlan, spawnVectorFor } from "./exec.ts";
import { COMPUTER_DISPLAY_SCHEMA, computerScreenshots, parseCaptureGeometry } from "./geometry.ts";
import { permissionRecovery, permissionVerdict, PERMISSION_REQUEST_GUIDANCE, PERMISSION_USER_GUIDANCE } from "./permissions.ts";
import { computerOperationQueue, type ComputerOperationQueue } from "./queue.ts";
import {
  ComputerVirtualSessionManager,
  computerVirtualSessions,
  DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
  MAX_VIRTUAL_SESSIONS,
  type ManagedVirtualSession,
  type StartVirtualSessionOptions,
} from "./virtual/manager.ts";
import { OperationRecorder } from "../recording/recorder.ts";
import { createRecordingTool, withRecording } from "../recording/tools.ts";
import {
  DELIVERY_ARG,
  DRY_RUN_ARG,
  INPUT_WINDOW_ARG,
  SCREENSHOT_ARG,
  SESSION_ARG,
  TIMEOUT_ARG,
} from "./tool-args.ts";
import {
  capturePermission,
  defineComputerTool,
  dryRunResult,
  executeWithDelivery,
  metadataFor,
  performPlan,
  prepare,
  withCapturePermission,
  type ActionName,
  type ExecutionTarget,
  type ToolOptions,
} from "./tool-runtime.ts";
import { createComputerPermissionsTool } from "./permissions-tool.ts";
import { createComputerVirtualTool } from "./virtual-tools.ts";

export { PROBE_GRANTED_TOKEN, permissionVerdict } from "./permissions.ts";
export { permissionRefusal, type PermissionRefusalDetail } from "./permissions-tool.ts";
export { createComputerVirtualTool } from "./virtual-tools.ts";
export { createComputerPermissionsTool } from "./permissions-tool.ts";

function windowMetadata(windowId: number | undefined): Record<string, unknown> {
  return windowId === undefined ? {} : { window_id: windowId };
}

function pointerRequest<T extends Extract<ComputerInputRequest, { action: "click" | "move" | "scroll" | "drag" }>>(
  request: T, screenshotId: string | undefined, target: ExecutionTarget, context: CanonicalToolContext,
): T {
  const virtualSessionId = target.kind === "virtual" ? target.session.id : undefined;
  return screenshotId === undefined ? request : computerScreenshots.map(screenshotId, request, {
    sessionID: context.sessionID, worktree: context.worktree, platform: getSystem().id, virtualSessionId,
  }) as T;
}

function pointerMetadata(request: Extract<ComputerInputRequest, { action: "click" | "move" | "scroll" | "drag" }>, screenshotId: string | undefined): Record<string, unknown> {
  return { ...windowMetadata(request.windowId), ...(screenshotId === undefined ? {} : { screenshot_id: screenshotId }) };
}

// ── Tools ────────────────────────────────────────────────────────────────────

/** `computer_screenshot` — capture the screen, one window, one region, or a virtual display. */
export function createComputerScreenshotTool(options: { remember?: boolean; virtualSessions?: ComputerVirtualSessionManager } = {}) {
  const remember = options.remember ?? true;
  return defineComputerTool("screenshot", {
    resolveSessionTarget: true,
    description:
      "Capture the screen, one window, one region, or an isolated virtual display as a PNG and return it as an image attachment. " +
      "The file is written under <worktree>/.rolebox/computer/ unless path is given; a custom path must stay inside the worktree and cannot traverse symbolic links. " +
      "window_id, region and display are mutually exclusive; use computer_windows to find a window id. " +
      'Pass delivery="background" with window_id for strict unoccluded background window capture (refuses without window_id), ' +
      'delivery="auto" for background-first with foreground fallback, or session_id for an isolated virtual display. ' +
      "Returns screenshot_id, screen bounds, origin and per-axis pixel scales. dry_run returns the exact plan without executing it.",
    args: {
      window_id: z.number().int().positive().optional().describe("One window id from computer_windows"),
      region: z
        .object({
          x: z.number().describe("Left edge in absolute screen coordinates"),
          y: z.number().describe("Top edge in absolute screen coordinates"),
          w: z.number().positive().describe("Width in screen coordinates"),
          h: z.number().positive().describe("Height in screen coordinates"),
        })
        .optional()
        .describe("One rectangle of the screen, in absolute screen coordinates"),
      display: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Display id returned by computer_displays on the current desktop; refresh after changing the display layout"),
      path: z
        .string()
        .min(1)
        .optional()
        .describe("PNG path inside the worktree (worktree-relative or absolute within it, no symlink components); defaults to <worktree>/.rolebox/computer/<timestamp>-<seq>.png"),
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      if ([args.window_id, args.region, args.display].filter(value => value !== undefined).length > 1) {
        return {
          title: "screenshot refused",
          output: "Error: select one screenshot target: window_id, region or display, not both or multiple targets.",
          metadata: metadataFor("screenshot", "none"),
        };
      }
      const timeoutMs = args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS;
      if (target.kind === "virtual") {
        return await target.session.backend.capture(
          target.session.id,
          { window_id: args.window_id, region: args.region, display: args.display, path: args.path, dry_run: args.dry_run, timeout_ms: timeoutMs, remember },
          context,
        );
      }
      const platform = getSystem().id;
      let targetPath: string;
      try {
        targetPath = resolveCapturePath(
          context.worktree,
          args.path === undefined ? captureFilePath(context.worktree) : args.path,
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
        delivery: args.delivery,
        dryRun: args.dry_run,
        context,
        build: (facts, delivery) => facts.capturePlan(
          { path: targetPath, windowId: args.window_id, region: args.region, display: args.display, ...(delivery === undefined ? {} : { delivery }) },
          process.env,
        ),
        async beforeRun(plan) {
          const facts = getSystem().computerUse;
          if (facts.supported && facts.capturePermissionProbe !== undefined) {
            const permission = await capturePermission(facts, context);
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
            prepareCaptureDestination(context.worktree, targetPath, args.path === undefined);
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
          const performed = await performPlan("screenshot", plan, context, timeoutMs);
          if (performed.ok) {
            try {
              restrictCaptureFile(context.worktree, targetPath);
            } catch (error) {
              // A missing output is reported by the screenshot finalizer with its existing message.
              if (!isMissingCaptureFileError(error)) throw error;
            }
          } else {
            try { restrictCaptureFile(context.worktree, targetPath); } catch { /* Keep the capture failure result. */ }
          }
          return performed;
        },
        formatSuccess(plan, performed, deliveryMeta) {
          const geometry = parseCaptureGeometry(performed.stdout);
          const captureTarget = {
            windowId: args.window_id,
            region: args.region === undefined ? undefined : geometry.bounds,
            display: args.display,
          };
          return finalizeComputerScreenshot({
            path: targetPath,
            platform,
            driver: plan.driver,
            target: captureTarget,
            geometry,
            context,
            remember,
            deliveryMeta,
          });
        },
      });
    },
  }, options.virtualSessions);
}

/** Run one host or virtual input operation through the unified delivery/target pipeline. */
async function runInput(options: {
  readonly action: Exclude<ComputerInputRequest["action"], "windows" | "displays">;
  readonly request: ComputerInputRequest;
  readonly target: ExecutionTarget;
  readonly context: CanonicalToolContext;
  readonly dryRun: boolean | undefined;
  readonly timeoutMs: number;
  readonly extraMetadata: Record<string, unknown>;
  readonly delivery?: ComputerDeliveryMode;
}): Promise<ToolResult> {
  if (options.target.kind === "virtual") {
    return await options.target.session.backend.input(
      options.target.session.id,
      options.request,
      { extraMetadata: options.extraMetadata, dryRun: options.dryRun, timeoutMs: options.timeoutMs },
      options.context,
    );
  }

  const targetMeta = {
    ...(options.extraMetadata.window_id === undefined ? {} : { window_id: options.extraMetadata.window_id }),
    ...(options.extraMetadata.screenshot_id === undefined ? {} : { screenshot_id: options.extraMetadata.screenshot_id }),
  };

  if (options.action === "focus") {
    const prepared = prepare("focus", facts => facts.inputPlan(options.request, process.env));
    if (!prepared.ok) return { ...prepared.result, metadata: { ...prepared.result.metadata, ...targetMeta } };
    if (options.dryRun === true) {
      const dry = dryRunResult("focus", prepared.plan);
      return { ...dry, metadata: { ...dry.metadata, ...targetMeta } };
    }
    const performed = await performPlan("focus", prepared.plan, options.context);
    if (!performed.ok) return { ...performed.result, metadata: { ...performed.result.metadata, ...targetMeta } };
    const detail = performed.output.length === 0 ? "" : `\n${performed.output}`;
    return {
      title: "focus",
      output: `${describeComputerAction("focus", options.extraMetadata)} (${prepared.plan.driver}).${detail}`,
      metadata: { ...metadataFor("focus", prepared.plan.driver), ...options.extraMetadata },
    };
  }

  return await executeWithDelivery({
    action: options.action,
    delivery: options.delivery,
    dryRun: options.dryRun,
    targetMeta,
    context: options.context,
    build: (facts, delivery) => facts.inputPlan(
      delivery === undefined ? options.request : { ...options.request, delivery } as ComputerInputRequest,
      process.env,
    ),
    run: plan => performPlan(options.action, plan, options.context),
    formatSuccess(plan, performed, deliveryMeta) {
      const detail = performed.output.length === 0 ? "" : `\n${performed.output}`;
      const effective = deliveryMeta?.effective_delivery;
      const suffix = effective === "background" ? `${plan.driver}, background` : plan.driver;
      const fallbackNote = deliveryMeta?.fell_back && deliveryMeta.fallback_reason
        ? `\nFell back to foreground delivery because background delivery was unavailable: ${deliveryMeta.fallback_reason}`
        : "";
      return {
        title: options.action,
        output: `${describeComputerAction(options.action, options.extraMetadata, effective)} (${suffix}).${fallbackNote}${detail}`,
        metadata: { ...metadataFor(options.action, plan.driver), ...options.extraMetadata, ...(deliveryMeta ?? {}) },
      };
    },
  });
}

/** `computer_windows` — list the windows this OS or Xvfb virtual session can address. */
export function createComputerWindowsTool(options: ToolOptions = {}) {
  return defineComputerTool("windows", {
    resolveSessionTarget: true,
    description:
      "List the visible windows with the id this OS uses for window capture and input: " +
      "the macOS window number, an X11 window id, or a Windows top-level window handle (including multiple windows from one process). " +
      "One line per window: on macOS and Windows id, process or owner, title; on X11 the id and the title. " +
      "Pass session_id to list windows inside a Linux Xvfb virtual display. dry_run returns the exact command without executing it.",
    args: {
      app: z.string().min(1).optional().describe("Only windows whose application name matches this text"),
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      if (target.kind === "virtual") {
        return await target.session.backend.windows(
          target.session.id,
          { app: args.app, dryRun: args.dry_run, timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS },
          context,
        );
      }
      const request: ComputerInputRequest = { action: "windows", app: args.app };
      const prepared = prepare("windows", facts => facts.inputPlan(request, process.env));
      if (!prepared.ok) return prepared.result;
      if (args.dry_run === true) return dryRunResult("windows", prepared.plan);
      const performed = await performPlan("windows", prepared.plan, context);
      if (!performed.ok) return performed.result;
      const lines = performed.stdout.split(/\r?\n/).filter(line => line.trim().length > 0);
      return {
        title: "windows",
        output: lines.length === 0 ? "No visible windows were listed." : lines.join("\n"),
        metadata: { ...metadataFor("windows", prepared.plan.driver), count: lines.length },
      };
    },
  }, options.virtualSessions);
}

/** `computer_click` — press a mouse button at screen coordinates, background window, or virtual display. */
export function createComputerClickTool(options: ToolOptions = {}) {
  return defineComputerTool("click", {
    resolveSessionTarget: true,
    description:
      "Click a mouse button at screen coordinates, or image pixels with screenshot_id. " +
      'Supports delivery="background" (no host mouse movement or focus stealing: macOS AXUIElement, Windows PostMessage), ' +
      'delivery="auto" (background first with explicit foreground fallback), delivery="foreground" (default), or session_id for an isolated virtual display. ' +
      "dry_run returns the exact plan without executing it.",
    args: {
      x: z.number().describe("Screen x coordinate, or image pixel x when screenshot_id is supplied"),
      y: z.number().describe("Screen y coordinate, or image pixel y when screenshot_id is supplied"),
      button: z.enum(["left", "right", "middle"]).optional().default("left").describe("Mouse button (default left)"),
      clicks: z.union([z.literal(1), z.literal(2)]).optional().default(1).describe("Click count: 1 or 2 (default 1)"),
      window_id: INPUT_WINDOW_ARG,
      screenshot_id: SCREENSHOT_ARG,
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      const button = args.button ?? "left";
      const clicks = args.clicks ?? 1;
      const request = pointerRequest({
        action: "click", x: args.x, y: args.y, button, clicks, windowId: args.window_id,
      } as const, args.screenshot_id, target, context);
      const extraMetadata = { x: Math.round(request.x), y: Math.round(request.y), button, clicks, ...pointerMetadata(request, args.screenshot_id) };
      return await runInput({
        action: "click",
        request,
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata,
        delivery: args.delivery,
      });
    },
  }, options.virtualSessions);
}

/** `computer_move` — move the pointer without clicking. */
export function createComputerMoveTool(options: ToolOptions = {}) {
  return defineComputerTool("move", {
    resolveSessionTarget: true,
    description:
      "Move the mouse pointer to screen coordinates without clicking. " +
      'Supports delivery="background" (Windows PostMessage), delivery="auto", delivery="foreground", or session_id for an isolated virtual display. ' +
      "dry_run returns the exact plan without executing it.",
    args: {
      x: z.number().describe("Screen x coordinate, or image pixel x when screenshot_id is supplied"),
      y: z.number().describe("Screen y coordinate, or image pixel y when screenshot_id is supplied"),
      window_id: INPUT_WINDOW_ARG,
      screenshot_id: SCREENSHOT_ARG,
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      const request = pointerRequest({ action: "move", x: args.x, y: args.y, windowId: args.window_id }, args.screenshot_id, target, context);
      const extraMetadata = { x: Math.round(request.x), y: Math.round(request.y), ...pointerMetadata(request, args.screenshot_id) };
      return await runInput({
        action: "move",
        request,
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata,
        delivery: args.delivery,
      });
    },
  }, options.virtualSessions);
}

/** `computer_type` — type text into a focused window, background window, or virtual display. */
export function createComputerTypeTool(options: ToolOptions = {}) {
  return defineComputerTool("type", {
    resolveSessionTarget: true,
    description:
      "Type text into a window or virtual display. " +
      'With delivery="background" and window_id, types without stealing focus or moving the host mouse (macOS CGEventPostToPid, Windows PostMessage WM_CHAR, Linux xdotool --window). ' +
      'Pass delivery="auto" for background-first with explicit foreground fallback, or session_id for an isolated virtual display. ' +
      "Execution results omit the text; dry_run includes the exact command and therefore the text. Do not dry-run secrets.",
    args: {
      text: z.string().min(1).describe("Text to type; a newline presses Return"),
      window_id: INPUT_WINDOW_ARG,
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      const request: Extract<ComputerInputRequest, { action: "type" }> = { action: "type", text: args.text, windowId: args.window_id };
      const extraMetadata = { characters: [...args.text].length, ...windowMetadata(args.window_id) };
      return await runInput({
        action: "type",
        request,
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata,
        delivery: args.delivery,
      });
    },
  }, options.virtualSessions);
}

/** `computer_key` — press one key, or one key with modifiers. */
export function createComputerKeyTool(options: ToolOptions = {}) {
  return defineComputerTool("key", {
    resolveSessionTarget: true,
    description:
      "Press one key, or one key held with modifiers: keys is modifiers first and the key last, " +
      'for example ["cmd", "shift", "t"] or ["Return"]. ' +
      'Supports delivery="background" with window_id (macOS CGEventPostToPid, Windows PostMessage, Linux xdotool --window), delivery="auto", or session_id for an isolated virtual display. ' +
      "dry_run returns the exact plan without executing it.",
    args: {
      keys: z.array(z.string().min(1)).min(1).describe('Modifiers then the key, e.g. ["ctrl", "shift", "t"]'),
      window_id: INPUT_WINDOW_ARG,
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      const request: Extract<ComputerInputRequest, { action: "key" }> = { action: "key", keys: args.keys, windowId: args.window_id };
      const extraMetadata = { keys: args.keys, ...windowMetadata(args.window_id) };
      return await runInput({
        action: "key",
        request,
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata,
        delivery: args.delivery,
      });
    },
  }, options.virtualSessions);
}

export function createComputerDisplaysTool(options: ToolOptions = {}) {
  return defineComputerTool("displays", {
    resolveSessionTarget: true,
    description: "List displays as JSON with screenshot display ids, screen-coordinate bounds, scale and primary flag. " +
      "macOS ids start at 1; Windows and X11 monitor ids start at 0. Refresh IDs after a layout change. " +
      "Pass session_id to inspect displays in an off-screen virtual display session.",
    args: { session_id: SESSION_ARG, dry_run: DRY_RUN_ARG, timeout_ms: TIMEOUT_ARG },
    async execute(args, context, target) {
      if (target.kind === "virtual") {
        return await target.session.backend.displays(
          target.session.id,
          { dryRun: args.dry_run, timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS },
          context,
        );
      }
      const prepared = prepare("displays", facts => facts.inputPlan({ action: "displays" }, process.env));
      if (!prepared.ok) return prepared.result;
      if (args.dry_run) return dryRunResult("displays", prepared.plan);
      const performed = await performPlan("displays", prepared.plan, context, args.timeout_ms);
      if (!performed.ok) return performed.result;
      const displays = z.array(COMPUTER_DISPLAY_SCHEMA).min(1).parse(JSON.parse(performed.stdout));
      return {
        title: "displays", output: JSON.stringify(displays),
        metadata: { ...metadataFor("displays", prepared.plan.driver), displays, count: displays.length },
      };
    },
  }, options.virtualSessions);
}

export function createComputerFocusTool(options: ToolOptions = {}) {
  return defineComputerTool("focus", {
    resolveSessionTarget: true,
    description: "Bring one window from computer_windows to the foreground and verify focus. " +
      "Fails when the OS refuses focus or cannot uniquely identify the target. Pass session_id to focus a window inside a Linux Xvfb virtual display.",
    args: {
      window_id: z.number().int().positive(), session_id: SESSION_ARG, dry_run: DRY_RUN_ARG, timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      return await runInput({
        action: "focus",
        request: { action: "focus", windowId: args.window_id },
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata: { window_id: args.window_id },
      });
    },
  }, options.virtualSessions);
}

export function createComputerScrollTool(options: ToolOptions = {}) {
  return defineComputerTool("scroll", {
    resolveSessionTarget: true,
    description: "Scroll up, down, left or right by 1–100 wheel ticks (default 3). " +
      'Supports delivery="background" (no host pointer warp: macOS CGEventPostToPid, Windows PostMessage WM_MOUSEWHEEL, Linux xdotool --window), ' +
      'delivery="auto", delivery="foreground", or session_id for an isolated virtual display.',
    args: {
      direction: z.enum(["up", "down", "left", "right"]),
      amount: z.number().int().min(1).max(100).optional().default(3),
      x: z.number().optional(), y: z.number().optional(),
      window_id: INPUT_WINDOW_ARG,
      screenshot_id: SCREENSHOT_ARG,
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG, timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      const request = pointerRequest(
        { action: "scroll", direction: args.direction, amount: args.amount ?? 3, x: args.x, y: args.y, windowId: args.window_id },
        args.screenshot_id,
        target,
        context,
      );
      const extraMetadata = {
        direction: request.direction, amount: request.amount,
        ...(request.x === undefined ? {} : { x: request.x }), ...(request.y === undefined ? {} : { y: request.y }),
        ...pointerMetadata(request, args.screenshot_id),
      };
      return await runInput({
        action: "scroll",
        request,
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata,
        delivery: args.delivery,
      });
    },
  }, options.virtualSessions);
}

export function createComputerDragTool(options: ToolOptions = {}) {
  return defineComputerTool("drag", {
    resolveSessionTarget: true,
    description: "Drag with the left mouse button between two positions over 100–5000ms (default 500ms). " +
      'Supports delivery="background" (Windows PostMessage), delivery="auto", delivery="foreground", or session_id for full off-screen drag inside a virtual display.',
    args: {
      from_x: z.number(), from_y: z.number(), to_x: z.number(), to_y: z.number(),
      duration_ms: z.number().int().min(100).max(5000).optional().default(500),
      window_id: INPUT_WINDOW_ARG,
      screenshot_id: SCREENSHOT_ARG,
      delivery: DELIVERY_ARG,
      session_id: SESSION_ARG,
      dry_run: DRY_RUN_ARG, timeout_ms: TIMEOUT_ARG,
    },
    async execute(args, context, target) {
      const request = pointerRequest({
        action: "drag", fromX: args.from_x, fromY: args.from_y, toX: args.to_x, toY: args.to_y,
        durationMs: args.duration_ms ?? 500, windowId: args.window_id,
      } as const, args.screenshot_id, target, context);
      const extraMetadata = {
        from_x: request.fromX, from_y: request.fromY, to_x: request.toX, to_y: request.toY,
        duration_ms: request.durationMs, ...pointerMetadata(request, args.screenshot_id),
      };
      return await runInput({
        action: "drag",
        request,
        target,
        context,
        dryRun: args.dry_run,
        timeoutMs: args.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS,
        extraMetadata,
        delivery: args.delivery,
      });
    },
  }, options.virtualSessions);
}

export function createComputerStatusTool(options: ToolOptions = {}) {
  const virtualSessions = options.virtualSessions ?? computerVirtualSessions;
  return defineComputerTool("status", {
    description: "Diagnose desktop CUA without taking screenshots or injecting input. Reports the platform, helper availability, " +
      "operation plans/refusals, host background-delivery capabilities, virtual display backends, and current input permission. A planned operation is not proof it will succeed. " +
      "Screen Recording is probed separately where the OS exposes a probe; a valid screenshot alone does not prove that permission. No permission prompt is opened. " +
      "dry_run inspects plans only, without probing the filesystem or running commands.",
    args: { dry_run: DRY_RUN_ARG, timeout_ms: TIMEOUT_ARG },
    async execute(args, context) {
      const facts = getSystem().computerUse;
      if (!facts.supported) return {
        title: "status", output: `Error: ${facts.refusal}`,
        metadata: { ...metadataFor("status", "unsupported"), supported: false },
      };
      const inputs: ComputerInputRequest[] = [
        { action: "windows" }, { action: "displays" }, { action: "focus", windowId: 1 },
        { action: "click", x: 0, y: 0, button: "left", clicks: 1 }, { action: "move", x: 0, y: 0 },
        { action: "type", text: "example" }, { action: "key", keys: ["Return"] },
        { action: "scroll", direction: "down", amount: 3 },
        { action: "drag", fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: 500 },
      ];
      const plans: Array<[string, ComputerPlanOrRefusal]> = [
        ["screenshot", facts.capturePlan({ path: captureFilePath(context.worktree) }, process.env)],
        ...inputs.map(request => [request.action, facts.inputPlan(request, process.env)] as [string, ComputerPlanOrRefusal]),
      ];
      const operations = Object.fromEntries(plans.map(([action, plan]) => [action, !isComputerPlan(plan)
        ? { planned: false, reason: planRefusalOf(plan)!.refusal }
        : { planned: true, driver: plan.driver, requires: plan.requires }]));
      const helpers = args.dry_run ? undefined : Object.fromEntries(facts.requiredBinaries.map(name => [name, helperAvailable(name)]));
      const probe = facts.permissionProbe();
      let permission: Record<string, unknown> = { checked: false };
      if (!args.dry_run) {
        if (!isComputerPlan(probe)) permission = { checked: false, granted: false, error: planRefusalOf(probe)!.refusal };
        else {
          const result = await runComputerPlan(probe, { signal: context.abort, timeoutMs: args.timeout_ms, installHint: facts.installHint });
          permission = result.ok
            ? { checked: true, granted: facts.readsProbeOutput ? permissionVerdict(result.output) : true }
            : { checked: false, granted: false, error: result.error };
        }
      }
      const platform = getSystem().id;
      const deliveryResolution = args.dry_run ? undefined : resolveComputerDelivery({ workspaceDir: context.worktree });
      const virtualInfo = {
        active_count: virtualSessions.activeCount({ sessionID: context.sessionID, worktree: context.worktree }),
        max_sessions: MAX_VIRTUAL_SESSIONS,
        backends: {
          xvfb: {
            supported_platform: platform === "linux",
            ...(args.dry_run ? {} : { available: platform === "linux" && helperAvailable("Xvfb") }),
          },
          vnc: {
            supported_platform: true,
            available: true,
          },
        },
      };
      const report = {
        platform,
        supported: true,
        operations,
        ...(helpers === undefined ? {} : { helpers }),
        input_permission: permission,
        screen_capture: args.dry_run ? { checked: false } : await capturePermission(facts, context),
        ...(deliveryResolution === undefined
          ? {}
          : deliveryResolution.ok
            ? { default_delivery: deliveryResolution.mode, delivery_source: deliveryResolution.source }
            : { default_delivery_error: deliveryResolution.error }),
        ...(facts.backgroundCapabilities === undefined ? {} : { background_delivery: facts.backgroundCapabilities }),
        virtual_sessions: virtualInfo,
        install_hint: facts.installHint,
        serialization: "Host desktop operations are serialized within this host process; each virtual display session has its own independent queue.",
      };
      return {
        title: "status", output: JSON.stringify(report),
        metadata: { ...metadataFor("status", "diagnostic"), ...report, dry_run: args.dry_run === true },
      };
    },
  }, virtualSessions);
}

// ── Family assembly ──────────────────────────────────────────────────────────

const recordings = new OperationRecorder("computer");

export function createComputerTools(options: {
  recorder?: OperationRecorder;
  virtualSessions?: ComputerVirtualSessionManager;
} = {}): Record<string, CanonicalToolDef> {
  const recorder = options.recorder ?? recordings;
  const virtualSessions = options.virtualSessions ?? computerVirtualSessions;
  const shared = { virtualSessions };
  const sampler = createComputerScreenshotTool({ remember: false, virtualSessions });
  return {
    ...withRecording(recorder, {
      computer_screenshot: createComputerScreenshotTool(shared),
      computer_windows: createComputerWindowsTool(shared),
      computer_click: createComputerClickTool(shared),
      computer_move: createComputerMoveTool(shared),
      computer_type: createComputerTypeTool(shared),
      computer_key: createComputerKeyTool(shared),
      computer_permissions: createComputerPermissionsTool(),
      computer_displays: createComputerDisplaysTool(shared),
      computer_focus: createComputerFocusTool(shared),
      computer_scroll: createComputerScrollTool(shared),
      computer_drag: createComputerDragTool(shared),
      computer_status: createComputerStatusTool(shared),
      computer_virtual: createComputerVirtualTool(shared),
    }),
    computer_record: createRecordingTool({
      recorder,
      targetArgs: {
        window_id: z.number().int().positive().optional().describe("Window to record; use computer_windows to find its ID"),
        display: z.number().int().min(0).optional().describe("Display to record; use computer_displays to find its ID"),
        region: z.object({ x: z.number().finite(), y: z.number().finite(), w: z.number().positive().finite(), h: z.number().positive().finite() }).optional(),
        delivery: DELIVERY_ARG,
        session_id: SESSION_ARG,
      },
      targetDescription: "Select at most one of window_id, region or display; omitted records the default display. Pass delivery=\"background\" with window_id for unoccluded window recording or session_id to record an isolated virtual display.",
      metadata: () => ({ platform: getSystem().id, driver: "ffmpeg", action: "record" }),
      async capture(args, context) {
        if ([args.window_id, args.region, args.display].filter(value => value !== undefined).length > 1) {
          throw new Error("Select only one recording target: window_id, region or display.");
        }
        if (args.session_id !== undefined) {
          const session = virtualSessions.get(args.session_id, { sessionID: context.sessionID, worktree: context.worktree });
          const refusal = session.backend.validateCaptureTarget({ windowId: args.window_id, display: args.display });
          if (refusal !== null) throw new Error(refusal);
        } else if (args.delivery === "background" && args.window_id === undefined) {
          throw new Error('Background recording (delivery="background") requires a target window_id.');
        }
        return async (path, signal) => {
          const result = await sampler.execute(
            { window_id: args.window_id, region: args.region, display: args.display, delivery: args.delivery, session_id: args.session_id, path, timeout_ms: 10_000 },
            { ...context, abort: signal },
          );
          if (typeof result === "string" || result.attachments === undefined) {
            throw new Error(typeof result === "string" ? result : result.output);
          }
          return { width: result.metadata!.width as number, height: result.metadata!.height as number };
        };
      },
    }),
  };
}
