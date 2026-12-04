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
 * share a single target-resolution step in {@link defineComputerTool}, a single
 * screenshot finalizer, and a single host delivery state machine (`foreground`,
 * strict `background`, and explicit-fallback `auto`).
 */

import { dirname, resolve } from "node:path";
import { chmodSync, existsSync } from "node:fs";
import { z } from "zod";
import { defineTool, type CanonicalToolDef } from "../platform/ports/tool-factory.ts";
import { currentPlatform, getSystem } from "../platform/system/index.ts";
import type { CanonicalToolContext, ToolResult } from "../platform/types.ts";
import type {
  ComputerDeliveryMode,
  ComputerDriverDelivery,
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
  ComputerPlanRefusal,
  SupportedComputerUse,
} from "../platform/system/types.ts";
import { captureFilePath, ensureCaptureDirectory } from "./capture.ts";
import { resolveComputerDelivery } from "./delivery.ts";
import { describeComputerAction, finalizeComputerScreenshot } from "./describe.ts";
import { isComputerPlan, planRefusalOf } from "./drivers/shared.ts";
import { DEFAULT_COMPUTER_TIMEOUT_MS, helperAvailable, runComputerPlan, spawnVectorFor } from "./exec.ts";
import { COMPUTER_DISPLAY_SCHEMA, computerScreenshots, parseCaptureGeometry } from "./geometry.ts";
import { permissionRecovery, PERMISSION_REQUEST_GUIDANCE, PERMISSION_USER_GUIDANCE } from "./permissions.ts";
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

/** The action names every result reports in `metadata.action`. */
type ActionName = ComputerInputRequest["action"] | "screenshot" | "permissions" | "status" | "virtual";

const DRY_RUN_ARG = z
  .boolean()
  .optional()
  .describe("Return the exact planned operation as JSON and execute nothing (the test seam)");

const TIMEOUT_ARG = z.number().int().min(1).max(120_000).optional()
  .describe("Total time limit including the operation queue (default 15000ms, maximum 120000ms)");

const INPUT_WINDOW_ARG = z.number().int().positive().optional()
  .describe("Window id to target on macOS, Windows or X11. In foreground delivery it is focused and verified; in background delivery input is delivered without stealing focus or moving the host mouse. With screenshot_id the captured window is selected automatically; an explicit ID must match it.");

const SCREENSHOT_ARG = z.string().min(1).optional()
  .describe("ID from a recent screenshot in this session. Coordinates then use image pixels and are mapped automatically. Captures from a virtual session automatically bind to that session_id; changed geometry or display layout refuses input and requires a fresh screenshot.");

const DELIVERY_ARG = z.enum(["foreground", "background", "auto"]).optional()
  .describe('Host desktop delivery mode: "background" delivers to window_id without moving the host mouse or stealing foreground focus (refuses if unsupported); "auto" tries background first and explicitly falls back to foreground when unavailable; "foreground" focuses the target and sends standard desktop events. Defaults to configured computerDelivery or "foreground". Ignored inside virtual display sessions.');

const SESSION_ARG = z.string().min(1).optional()
  .describe("Virtual off-screen display session_id from computer_virtual. Routes the operation entirely to that isolated virtual screen without touching the host mouse, keyboard, or windows.");

const REQUEST_ARG = z
  .boolean()
  .optional()
  .describe(
    "Request currently missing macOS Accessibility and Screen Recording permissions, then probe again. Requests require user approval and may require restarting the host; false/omitted only probes. Other systems expose diagnostics without an OS prompt.",
  );

type ExecutionTarget =
  | { readonly kind: "host"; readonly queue: ComputerOperationQueue }
  | { readonly kind: "virtual"; readonly session: ManagedVirtualSession; readonly queue: ComputerOperationQueue };

interface ToolOptions {
  readonly virtualSessions?: ComputerVirtualSessionManager;
}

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

function resolveTarget(
  explicitSessionId: string | undefined,
  screenshotId: string | undefined,
  context: CanonicalToolContext,
  virtualSessions: ComputerVirtualSessionManager,
): ExecutionTarget {
  const virtualId = explicitSessionId ?? (screenshotId === undefined
    ? undefined
    : computerScreenshots.virtualSessionOf(screenshotId, {
        sessionID: context.sessionID,
        worktree: context.worktree,
        platform: getSystem().id,
      }));
  if (virtualId === undefined) {
    return { kind: "host", queue: computerOperationQueue };
  }
  const session = virtualSessions.get(virtualId, { sessionID: context.sessionID, worktree: context.worktree });
  return { kind: "virtual", session, queue: session.queue };
}

interface ComputerToolSpec<Args extends z.ZodRawShape> {
  readonly description: string;
  readonly args: Args;
  readonly resolveSessionTarget?: boolean;
  readonly useHostQueue?: boolean;
  execute(
    args: z.infer<z.ZodObject<Args>>,
    context: CanonicalToolContext,
    target: ExecutionTarget,
  ): Promise<ToolResult>;
}

function defineComputerTool<Args extends z.ZodRawShape>(
  action: ActionName,
  spec: ComputerToolSpec<Args>,
  virtualSessions: ComputerVirtualSessionManager = computerVirtualSessions,
): CanonicalToolDef<Args> {
  const schema = z.object(spec.args);
  return defineTool({
    description: spec.description,
    args: spec.args,
    async execute(input, context) {
      const parsed = schema.safeParse(input);
      if (!parsed.success) {
        return {
          title: `${action} refused`,
          output: `Error: invalid computer_${action} arguments: ${parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
          metadata: { ...metadataFor(action, "none"), error: true },
        };
      }
      const args = parsed.data;
      const raw = args as Record<string, unknown>;
      const dryRun = raw.dry_run === true;
      const timeoutMs = typeof raw.timeout_ms === "number" ? raw.timeout_ms : DEFAULT_COMPUTER_TIMEOUT_MS;
      const controller = new AbortController();
      let timedOut = false;
      const onAbort = () => controller.abort();
      if (context.abort.aborted) controller.abort();
      else context.abort.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const target = spec.resolveSessionTarget === true
          ? resolveTarget(
              typeof raw.session_id === "string" ? raw.session_id : undefined,
              typeof raw.screenshot_id === "string" ? raw.screenshot_id : undefined,
              context,
              virtualSessions,
            )
          : { kind: "host" as const, queue: computerOperationQueue };
        const operation = () => spec.execute(args, { ...context, abort: controller.signal }, target);
        const shouldQueue = !dryRun && (target.kind === "virtual" || spec.useHostQueue !== false);
        const result = shouldQueue
          ? await target.queue.run(operation, controller.signal)
          : await operation();
        if (timedOut) {
          const detail = typeof result === "string" ? result : result.output;
          return {
            title: `${action} failed`,
            output: `Error: computer_${action} exceeded ${timeoutMs}ms and was stopped.${detail.startsWith("Error:") ? ` ${detail}` : ""}`,
            metadata: { ...(typeof result === "string" ? metadataFor(action, "none") : result.metadata), error: true, timed_out: true },
          };
        }
        return result;
      } catch (error) {
        return {
          title: `${action} failed`,
          output: `Error: ${timedOut ? `computer_${action} exceeded ${timeoutMs}ms and was stopped.` : errorText(error)}`,
          metadata: { ...metadataFor(action, "none"), error: true, cancelled: controller.signal.aborted, timed_out: timedOut },
        };
      } finally {
        clearTimeout(timer);
        context.abort.removeEventListener("abort", onAbort);
      }
    },
  });
}

// ── Result & delivery plumbing ───────────────────────────────────────────────

function metadataFor(action: ActionName, driver: string): Record<string, unknown> {
  return { platform: getSystem().id, driver, action };
}

type Prepared =
  | { readonly ok: true; readonly plan: ComputerPlan }
  | { readonly ok: false; readonly refusal: ComputerPlanRefusal; readonly result: Exclude<ToolResult, string> };

/** Turn a per-OS builder's answer into either a runnable plan or a structured refusal result. */
function prepare(action: ActionName, build: (facts: SupportedComputerUse) => ComputerPlanOrRefusal): Prepared {
  const facts = getSystem().computerUse;
  if (!facts.supported) {
    const host = currentPlatform();
    const extra = host === getSystem().id ? "" : ` This host reports platform "${host}".`;
    const refusal: ComputerPlanRefusal = { refusal: `${facts.refusal}${extra}`, kind: "unsupported_platform" };
    return {
      ok: false,
      refusal,
      result: {
        title: `${action} refused`,
        output: `Error: ${refusal.refusal}`,
        metadata: metadataFor(action, "unsupported"),
      },
    };
  }
  const built = build(facts);
  if (!isComputerPlan(built)) {
    const refusal = planRefusalOf(built)!;
    return {
      ok: false,
      refusal,
      result: {
        title: `${action} refused`,
        output: `Error: ${refusal.refusal}`,
        metadata: {
          ...metadataFor(action, "none"),
          ...(refusal.kind === "background_unsupported" ? { background_unsupported: true } : {}),
        },
      },
    };
  }
  return { ok: true, plan: built };
}

/** Build the plain dry-run report object without round-tripping through JSON.stringify/JSON.parse. */
function dryRunReport(action: ActionName, plan: ComputerPlan): Record<string, unknown> {
  const vector = spawnVectorFor(plan, process.env);
  const report: Record<string, unknown> = {
    argv: vector.argv,
    windowsVerbatimArguments: vector.windowsVerbatimArguments,
  };
  if (plan.script !== undefined) report.script = plan.script;
  if (plan.cleanupPlan !== undefined) {
    const cleanup = spawnVectorFor(plan.cleanupPlan, process.env);
    report.cleanup = { ...cleanup, script: plan.cleanupPlan.script };
  }
  const facts = getSystem().computerUse;
  if ((action === "screenshot" || action === "permissions") && facts.supported && facts.capturePermissionProbe !== undefined) {
    const probe = facts.capturePermissionProbe();
    report.capture_permission_probe = !isComputerPlan(probe)
      ? { refusal: planRefusalOf(probe)!.refusal }
      : { ...spawnVectorFor(probe, process.env), script: probe.script };
  }
  return report;
}

/** The dry-run tool result: the resolved spawn vector, and nothing executed. */
function dryRunResult(action: ActionName, plan: ComputerPlan): Exclude<ToolResult, string> {
  return {
    title: `${action} (dry run)`,
    output: JSON.stringify(dryRunReport(action, plan)),
    metadata: { ...metadataFor(action, plan.driver), dry_run: true },
  };
}

type Performed =
  | { readonly ok: true; readonly output: string; readonly stdout: string }
  | {
      readonly ok: false;
      readonly result: Exclude<ToolResult, string>;
      readonly backgroundUnsupported?: boolean;
      readonly inputNotStarted?: boolean;
      readonly hasPermissionError?: boolean;
    };

async function performPlan(
  action: ActionName,
  plan: ComputerPlan,
  context: CanonicalToolContext,
  timeoutMs: number = 120_000,
): Promise<Performed> {
  const facts = getSystem().computerUse;
  const run = await runComputerPlan(plan, {
    env: process.env,
    timeoutMs,
    signal: context.abort,
    installHint: facts.supported ? facts.installHint : undefined,
  });
  if (!run.ok) {
    return {
      ok: false,
      backgroundUnsupported: run.backgroundUnsupported,
      inputNotStarted: run.inputNotStarted,
      hasPermissionError: run.permission !== undefined,
      result: {
        title: `${action} failed`,
        output: run.error + (run.permission === undefined ? "" : ` ${PERMISSION_REQUEST_GUIDANCE}`),
        metadata: {
          ...metadataFor(action, plan.driver),
          ...(run.permission === undefined ? {} : { ...permissionRecovery(), permission: run.permission }),
          ...(run.backgroundUnsupported ? { background_unsupported: true } : {}),
        },
      },
    };
  }
  return { ok: true, output: run.output, stdout: run.stdout };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface DeliveryMeta {
  readonly delivery: ComputerDeliveryMode;
  readonly effective_delivery: ComputerDriverDelivery;
  readonly fell_back?: boolean;
  readonly fallback_reason?: string;
}

function deliveryMetadataOf(
  requested: ComputerDeliveryMode,
  effective: ComputerDriverDelivery,
  explicit: boolean,
  fellBack: boolean,
  fallbackReason?: string,
): DeliveryMeta | undefined {
  if (!explicit) return undefined;
  return {
    delivery: requested,
    effective_delivery: effective,
    ...(requested === "auto" ? { fell_back: fellBack, ...(fallbackReason === undefined ? {} : { fallback_reason: fallbackReason }) } : {}),
  };
}

/**
 * Single unified host delivery state machine shared by `computer_screenshot`
 * and all 6 input tools:
 * - Resolves delivery mode fail-closed via `resolveComputerDelivery`.
 * - Produces identical `dry_run` JSON schemas for `foreground`, `background`,
 *   and `auto`.
 * - Guarantees `delivery: "background"` never falls back to foreground.
 * - Guarantees `delivery: "auto"` falls back ONLY on `background_unsupported`
 *   (never on invalid arguments, permission denials, or stale screenshot guards).
 */
async function executeWithDelivery(options: {
  readonly action: ActionName;
  readonly build: (facts: SupportedComputerUse, delivery?: ComputerDriverDelivery) => ComputerPlanOrRefusal;
  readonly delivery: ComputerDeliveryMode | undefined;
  readonly dryRun: boolean | undefined;
  readonly targetMeta?: Record<string, unknown>;
  readonly context: CanonicalToolContext;
  readonly beforeRun?: (plan: ComputerPlan) => Promise<Exclude<ToolResult, string> | undefined>;
  readonly run: (plan: ComputerPlan) => Promise<Performed>;
  readonly formatSuccess: (
    plan: ComputerPlan,
    performed: Extract<Performed, { ok: true }>,
    deliveryMeta: DeliveryMeta | undefined,
  ) => ToolResult;
}): Promise<ToolResult> {
  const targetMeta = options.targetMeta ?? {};
  const resolution = resolveComputerDelivery({ override: options.delivery, workspaceDir: options.context.worktree });
  if (!resolution.ok) {
    return {
      title: `${options.action} refused`,
      output: `Error: ${resolution.error}`,
      metadata: { ...metadataFor(options.action, "none"), ...targetMeta, error: true },
    };
  }
  const requested = resolution.mode;
  const explicit = options.delivery !== undefined || resolution.source !== "default";

  // ── Foreground (default) ────────────────────────────────────────────────
  if (!explicit || requested === "foreground") {
    const prepared = prepare(options.action, facts => options.build(facts, explicit ? "foreground" : undefined));
    const deliveryMeta = deliveryMetadataOf(requested, "foreground", explicit, false);
    if (!prepared.ok) {
      return { ...prepared.result, metadata: { ...prepared.result.metadata, ...targetMeta, ...(deliveryMeta ?? {}) } };
    }
    if (options.dryRun === true) {
      const dry = dryRunResult(options.action, prepared.plan);
      return { ...dry, metadata: { ...dry.metadata, ...targetMeta, ...(deliveryMeta ?? {}) } };
    }
    const blocked = await options.beforeRun?.(prepared.plan);
    if (blocked !== undefined) return blocked;
    const performed = await options.run(prepared.plan);
    if (!performed.ok) {
      return { ...performed.result, metadata: { ...performed.result.metadata, ...targetMeta, ...(deliveryMeta ?? {}) } };
    }
    return options.formatSuccess(prepared.plan, performed, deliveryMeta);
  }

  // ── Strict background (never falls back to foreground) ──────────────────
  if (requested === "background") {
    const prepared = prepare(options.action, facts => options.build(facts, "background"));
    const deliveryMeta = deliveryMetadataOf("background", "background", true, false);
    if (!prepared.ok) {
      return { ...prepared.result, metadata: { ...prepared.result.metadata, ...targetMeta, ...deliveryMeta } };
    }
    if (options.dryRun === true) {
      const dry = dryRunResult(options.action, prepared.plan);
      return { ...dry, metadata: { ...dry.metadata, ...targetMeta, ...deliveryMeta } };
    }
    const blocked = await options.beforeRun?.(prepared.plan);
    if (blocked !== undefined) return blocked;
    const performed = await options.run(prepared.plan);
    if (!performed.ok) {
      return { ...performed.result, metadata: { ...performed.result.metadata, ...targetMeta, ...deliveryMeta } };
    }
    return options.formatSuccess(prepared.plan, performed, deliveryMeta);
  }

  // ── Auto (background first, explicit fallback only on background_unsupported)
  const bgPrepared = prepare(options.action, facts => options.build(facts, "background"));
  if (!bgPrepared.ok && bgPrepared.refusal.kind !== "background_unsupported") {
    // Argument error or unsupported platform — do NOT mask by retrying foreground!
    return {
      ...bgPrepared.result,
      metadata: { ...bgPrepared.result.metadata, ...targetMeta, ...deliveryMetadataOf("auto", "background", true, false) },
    };
  }

  if (options.dryRun === true) {
    const fgPrepared = prepare(options.action, facts => options.build(facts, "foreground"));
    if (!bgPrepared.ok && !fgPrepared.ok) {
      return { ...fgPrepared.result, metadata: { ...fgPrepared.result.metadata, ...targetMeta, delivery: "auto" } };
    }
    const fellBack = !bgPrepared.ok;
    const fallbackReason = bgPrepared.ok ? undefined : bgPrepared.refusal.refusal;
    const report: Record<string, unknown> = {
      delivery: "auto",
      background: bgPrepared.ok
        ? dryRunReport(options.action, bgPrepared.plan)
        : { refusal: bgPrepared.refusal.refusal, kind: bgPrepared.refusal.kind },
      foreground_fallback: fgPrepared.ok
        ? dryRunReport(options.action, fgPrepared.plan)
        : { refusal: fgPrepared.refusal.refusal, kind: fgPrepared.refusal.kind },
    };
    const driver = bgPrepared.ok ? bgPrepared.plan.driver : fgPrepared.ok ? fgPrepared.plan.driver : "none";
    return {
      title: `${options.action} (dry run)`,
      output: JSON.stringify(report),
      metadata: {
        ...metadataFor(options.action, driver),
        ...targetMeta,
        ...deliveryMetadataOf("auto", fellBack ? "foreground" : "background", true, fellBack, fallbackReason),
        dry_run: true,
      },
    };
  }

  let fallbackReason: string | undefined;
  if (bgPrepared.ok) {
    const blocked = await options.beforeRun?.(bgPrepared.plan);
    if (blocked !== undefined) return blocked;
    const bgPerformed = await options.run(bgPrepared.plan);
    if (bgPerformed.ok) {
      return options.formatSuccess(bgPrepared.plan, bgPerformed, deliveryMetadataOf("auto", "background", true, false));
    }
    // Never fall back to foreground on permission denials, stale geometry guards, or non-background failures.
    if (!bgPerformed.backgroundUnsupported || bgPerformed.hasPermissionError || bgPerformed.inputNotStarted) {
      return {
        ...bgPerformed.result,
        metadata: { ...bgPerformed.result.metadata, ...targetMeta, ...deliveryMetadataOf("auto", "background", true, false) },
      };
    }
    fallbackReason = bgPerformed.result.output.replace(/^Error:\s*/, "");
  } else {
    fallbackReason = bgPrepared.refusal.refusal;
  }

  const fgPrepared = prepare(options.action, facts => options.build(facts, "foreground"));
  const fallbackMeta = deliveryMetadataOf("auto", "foreground", true, true, fallbackReason);
  if (!fgPrepared.ok) {
    return { ...fgPrepared.result, metadata: { ...fgPrepared.result.metadata, ...targetMeta, ...fallbackMeta } };
  }
  const blocked = bgPrepared.ok ? undefined : await options.beforeRun?.(fgPrepared.plan);
  if (blocked !== undefined) return blocked;
  const fgPerformed = await options.run(fgPrepared.plan);
  if (!fgPerformed.ok) {
    return { ...fgPerformed.result, metadata: { ...fgPerformed.result.metadata, ...targetMeta, ...fallbackMeta } };
  }
  return options.formatSuccess(fgPrepared.plan, fgPerformed, fallbackMeta);
}

interface CapturePermission {
  checked: boolean;
  granted?: boolean;
  error?: string;
  requested?: boolean;
  request_error?: string;
}

async function capturePermission(facts: SupportedComputerUse, context: CanonicalToolContext): Promise<CapturePermission> {
  if (facts.capturePermissionProbe === undefined) return { checked: false };
  const plan = facts.capturePermissionProbe();
  if (!isComputerPlan(plan)) return { checked: false, error: planRefusalOf(plan)!.refusal };
  const run = await runComputerPlan(plan, { signal: context.abort, timeoutMs: 120_000, installHint: facts.installHint });
  return run.ok ? { checked: true, granted: permissionVerdict(run.output) } : { checked: false, error: run.error };
}

function withCapturePermission(result: ToolResult, permission: CapturePermission): ToolResult {
  const status = permission.checked ? permission.granted ? "permitted" : "not permitted" : "not verified";
  const structured = typeof result === "string" ? { output: result } : result;
  return {
    ...structured,
    output: `${structured.output}\nScreen capture permission: ${status}.${permission.error ? ` ${permission.error}` : ""}`,
    metadata: { ...structured.metadata, screen_capture: permission },
  };
}

// ── Tools ────────────────────────────────────────────────────────────────────

/** `computer_screenshot` — capture the screen, one window, one region, or a virtual display. */
export function createComputerScreenshotTool(options: { remember?: boolean; virtualSessions?: ComputerVirtualSessionManager } = {}) {
  const remember = options.remember ?? true;
  return defineComputerTool("screenshot", {
    resolveSessionTarget: true,
    description:
      "Capture the screen, one window, one region, or an isolated virtual display as a PNG and return it as an image attachment. " +
      "The file is written under <worktree>/.rolebox/computer/ unless path is given. " +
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
        .describe("Absolute or worktree-relative PNG path; defaults to <worktree>/.rolebox/computer/<timestamp>-<seq>.png"),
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
      const targetPath = args.path === undefined ? captureFilePath(context.worktree) : resolve(context.worktree, args.path);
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
          ensureCaptureDirectory(dirname(targetPath), args.path === undefined);
          return undefined;
        },
        async run(plan) {
          const performed = await performPlan("screenshot", plan, context, timeoutMs);
          if (existsSync(targetPath)) chmodSync(targetPath, 0o600);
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

// ── `computer_virtual` ───────────────────────────────────────────────────────

const VIRTUAL_ALLOWED_ARGS: Readonly<Record<string, ReadonlySet<string>>> = {
  list: new Set(["action", "dry_run", "timeout_ms"]),
  status: new Set(["action", "session_id", "dry_run", "timeout_ms"]),
  stop: new Set(["action", "session_id", "dry_run", "timeout_ms"]),
  launch: new Set(["action", "session_id", "command", "args", "cwd", "dry_run", "timeout_ms"]),
  "start:xvfb": new Set(["action", "kind", "name", "width", "height", "depth", "wm", "idle_timeout_ms", "dry_run", "timeout_ms"]),
  "start:vnc": new Set(["action", "kind", "name", "host", "port", "password_env", "allow_remote", "idle_timeout_ms", "dry_run", "timeout_ms"]),
};

function findDisallowedVirtualArgs(
  values: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string[] {
  return Object.keys(values).filter(key => values[key] !== undefined && !allowed.has(key));
}

/** `computer_virtual` — manage isolated off-screen virtual display sessions (Xvfb / VNC). */
export function createComputerVirtualTool(options: ToolOptions = {}) {
  const virtualSessions = options.virtualSessions ?? computerVirtualSessions;
  return defineComputerTool("virtual", {
    useHostQueue: false,
    description:
      "Manage isolated off-screen virtual display sessions so computer_* tools operate completely off-screen without touching the host mouse, keyboard, or foreground windows. " +
      'Use action="start" with kind="xvfb" (Linux managed Xvfb display) or kind="vnc" (cross-platform RFB/VNC client; pass password_env for auth — plaintext passwords are not accepted in tool args), ' +
      'then pass the returned session_id to computer_screenshot, computer_click, computer_move, computer_drag, computer_scroll, computer_type, computer_key, computer_displays, or computer_record. ' +
      'Use action="launch" to start apps inside an Xvfb display, action="list"/"status" to inspect sessions, and action="stop" when done.',
    args: {
      action: z.enum(["start", "list", "status", "launch", "stop"]).describe("Manage off-screen virtual desktop sessions: start, list, status, launch (Xvfb apps), or stop"),
      kind: z.enum(["xvfb", "vnc"]).optional().describe('Backend for action="start": "xvfb" (Linux) or "vnc" (macOS, Windows, Linux)'),
      session_id: z.string().min(1).optional().describe("Virtual session ID for status, launch, or stop"),
      name: z.string().min(1).max(120).optional().describe('Optional human-readable label for action="start"'),
      width: z.number().int().min(320).max(7680).optional().describe('Virtual screen width in pixels for kind="xvfb" (default 1280)'),
      height: z.number().int().min(240).max(4320).optional().describe('Virtual screen height in pixels for kind="xvfb" (default 800)'),
      depth: z.union([z.literal(16), z.literal(24)]).optional().describe('Color depth in bits for kind="xvfb" (default 24)'),
      wm: z.boolean().optional().describe('Start an available lightweight window manager inside kind="xvfb" (default true)'),
      host: z.string().min(1).optional().describe('VNC host for kind="vnc" (default "127.0.0.1")'),
      port: z.number().int().min(1).max(65535).optional().describe('VNC TCP port for kind="vnc" (default 5900)'),
      password_env: z.string().min(1).optional().describe('Environment variable name holding the VNC password for kind="vnc" (plaintext passwords are not accepted in tool arguments)'),
      allow_remote: z.boolean().optional().describe('Allow connecting to non-loopback VNC hosts for kind="vnc" (default false — loopback only)'),
      idle_timeout_ms: z.number().int().min(30_000).max(7_200_000).optional().describe('Idle auto-cleanup timeout in ms for action="start" (default 1800000 = 30m)'),
      command: z.string().min(1).optional().describe('Executable to launch inside an Xvfb session for action="launch"'),
      args: z.array(z.string()).optional().describe('Arguments for action="launch"'),
      cwd: z.string().min(1).optional().describe('Working directory for action="launch" (defaults to worktree)'),
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
    },
    async execute(values, context) {
      const platform = getSystem().id;
      const owner = { sessionID: context.sessionID, worktree: context.worktree };
      const timeoutMs = values.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS;
      const effectiveKind = values.action === "start" ? (values.kind ?? (platform === "linux" ? "xvfb" : "vnc")) : undefined;
      const schemaKey = values.action === "start" ? `start:${effectiveKind}` : values.action;
      const disallowed = findDisallowedVirtualArgs(values as Record<string, unknown>, VIRTUAL_ALLOWED_ARGS[schemaKey]!);
      if (disallowed.length > 0) {
        return {
          title: "virtual refused",
          output: `Error: unsupported argument(s) for computer_virtual action="${values.action}"${effectiveKind ? ` kind="${effectiveKind}"` : ""}: ${disallowed.join(", ")}.`,
          metadata: { ...metadataFor("virtual", "virtual"), error: true },
        };
      }

      switch (values.action) {
        case "list": {
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "list" }),
              metadata: { ...metadataFor("virtual", "virtual"), dry_run: true },
            };
          }
          const sessions = virtualSessions.list(owner);
          return {
            title: "virtual sessions",
            output: JSON.stringify({ sessions, count: sessions.length }),
            metadata: { ...metadataFor("virtual", "virtual"), virtual_action: "list", sessions, count: sessions.length },
          };
        }
        case "status": {
          if (values.session_id === undefined) {
            return {
              title: "virtual refused",
              output: 'Error: computer_virtual action="status" requires session_id (or use action="list").',
              metadata: { ...metadataFor("virtual", "virtual"), error: true },
            };
          }
          const session = virtualSessions.get(values.session_id, owner);
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "status", session_id: session.id, kind: session.kind }),
              metadata: { ...metadataFor("virtual", session.kind), session_id: session.id, dry_run: true },
            };
          }
          const summary = session.summary();
          return {
            title: "virtual status",
            output: JSON.stringify(summary),
            metadata: { ...metadataFor("virtual", summary.kind), virtual_action: "status", ...summary },
          };
        }
        case "stop": {
          if (values.session_id === undefined) {
            return {
              title: "virtual refused",
              output: 'Error: computer_virtual action="stop" requires session_id.',
              metadata: { ...metadataFor("virtual", "virtual"), error: true },
            };
          }
          const session = virtualSessions.get(values.session_id, owner);
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "stop", session_id: session.id, kind: session.kind }),
              metadata: { ...metadataFor("virtual", session.kind), session_id: session.id, dry_run: true },
            };
          }
          const summary = virtualSessions.stop(session.id, owner);
          return {
            title: "virtual stopped",
            output: JSON.stringify(summary),
            metadata: { ...metadataFor("virtual", summary.kind), virtual_action: "stop", ...summary },
          };
        }
        case "launch": {
          if (values.session_id === undefined || values.command === undefined) {
            return {
              title: "virtual refused",
              output: 'Error: computer_virtual action="launch" requires session_id and command.',
              metadata: { ...metadataFor("virtual", "virtual"), error: true },
            };
          }
          const session = virtualSessions.get(values.session_id, owner);
          if (session.backend.launch === undefined) {
            return {
              title: "virtual refused",
              output: `Error: action="launch" is not supported for kind="${session.kind}" sessions; launch apps inside the remote desktop or container instead.`,
              metadata: { ...metadataFor("virtual", session.kind), session_id: session.id, error: true },
            };
          }
          const cwd = values.cwd === undefined ? context.worktree : resolve(context.worktree, values.cwd);
          return await session.backend.launch(session.id, {
            command: values.command,
            args: values.args ?? [],
            cwd,
            dryRun: values.dry_run,
          });
        }
        case "start": {
          const kind = effectiveKind!;
          if (kind === "xvfb" && platform !== "linux") {
            return {
              title: "virtual refused",
              output: `Error: kind="xvfb" requires Linux; on ${platform}, use kind="vnc" to connect to an off-screen VNC/RFB desktop (such as a Docker desktop container, macOS secondary user Screen Sharing, or VM).`,
              metadata: { ...metadataFor("virtual", "xvfb"), error: true },
            };
          }
          const startOpts: StartVirtualSessionOptions = kind === "xvfb"
            ? {
                kind: "xvfb",
                name: values.name,
                width: values.width,
                height: values.height,
                depth: values.depth,
                wm: values.wm,
                idleTimeoutMs: values.idle_timeout_ms ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
                timeoutMs,
                signal: context.abort,
              }
            : {
                kind: "vnc",
                name: values.name,
                host: values.host,
                port: values.port,
                passwordEnv: values.password_env,
                allowRemote: values.allow_remote,
                idleTimeoutMs: values.idle_timeout_ms ?? DEFAULT_VIRTUAL_IDLE_TIMEOUT_MS,
                timeoutMs,
                signal: context.abort,
              };
          if (values.dry_run === true) {
            return {
              title: "virtual (dry run)",
              output: JSON.stringify({ action: "start", ...virtualSessions.describeStartPlan(startOpts) }),
              metadata: { ...metadataFor("virtual", kind), dry_run: true },
            };
          }
          const summary = await virtualSessions.start(owner, startOpts);
          return {
            title: "virtual started",
            output: JSON.stringify(summary),
            metadata: { ...metadataFor("virtual", summary.kind), virtual_action: "start", ...summary },
          };
        }
      }
    },
  }, virtualSessions);
}

// ── Permissions ──────────────────────────────────────────────────────────────

/**
 * The one machine token a token-printing probe prints for a grant.
 *
 * A probe whose output is read ({@link SupportedComputerUse.readsProbeOutput})
 * prints exactly this token; every other answer is not a grant.
 */
export const PROBE_GRANTED_TOKEN = "granted";

/** Read a token-printing probe's own answer, fail closed. */
export function permissionVerdict(output: string): boolean {
  return output.trim().toLowerCase() === PROBE_GRANTED_TOKEN;
}

function firstAnswerLine(text: string): string {
  return text.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? "";
}

export interface PermissionRefusalDetail {
  readonly answer?: string;
  readonly requested?: boolean;
}

export function permissionRefusal(
  driver: string,
  hint: string | undefined,
  detail: PermissionRefusalDetail = {},
): ToolResult {
  const answer = detail.answer === undefined ? "" : firstAnswerLine(detail.answer);
  const answered = answer.length === 0 ? "" : ` The probe answered: ${answer}.`;
  return {
    title: "permissions",
    output:
      `Error: ${driver} reports that input is not permitted; ` +
      (hint ?? "grant this process the permission its system requires.") + answered + " " +
      (detail.requested ? PERMISSION_USER_GUIDANCE : PERMISSION_REQUEST_GUIDANCE),
    metadata: { ...metadataFor("permissions", driver), granted: false, ...permissionRecovery(detail.requested) },
  };
}

/** Probe input and capture grants independently; request only missing grants. */
export function createComputerPermissionsTool() {
  return defineComputerTool("permissions", {
    description:
      "Report input permission and independent screen-capture permission. metadata.granted refers only to input; screen_capture.granted is separate. " +
      "macOS probes this process's Accessibility trust and Screen Recording access. Linux X11 checks session access and xdotool; Windows checks an interactive session. " +
      "request:true first probes, requests only missing macOS Accessibility and Screen Recording grants, then probes again. A request or dry run is not a grant. " +
      "Wait for the user to approve OS dialogs or System Settings, restart the application launching the host if required, then call without request to recheck. Do not loop requests. " +
      "Automation for System Events is separate and may require manual approval. Linux/Windows have no requestable per-app grant here; request:true only diagnoses them. " +
      "dry_run reports the conditional request/probe commands without running commands or opening dialogs.",
    args: {
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
      request: REQUEST_ARG,
    },
    async execute(args, context) {
      const facts = getSystem().computerUse;
      const prepared = prepare("permissions", loaded => loaded.permissionProbe());
      if (!prepared.ok) return prepared.result;
      if (!facts.supported) return { title: "permissions refused", output: `Error: ${facts.refusal}`, metadata: metadataFor("permissions", "unsupported") };
      const wantsPrompt = args.request === true;
      if (args.dry_run === true) {
        const prompt = wantsPrompt ? facts.permissionPrompt?.() : undefined;
        const plan = prompt !== undefined && isComputerPlan(prompt) ? prompt : prepared.plan;
        const report = dryRunReport("permissions", plan);
        if (wantsPrompt) {
          report.request_only_if_missing = true;
          report.input_permission_probe = { ...spawnVectorFor(prepared.plan, process.env), script: prepared.plan.script };
          const capturePrompt = facts.capturePermissionPrompt?.();
          if (capturePrompt !== undefined) {
            report.capture_permission_request = !isComputerPlan(capturePrompt)
              ? { refusal: planRefusalOf(capturePrompt)!.refusal }
              : { ...spawnVectorFor(capturePrompt, process.env), script: capturePrompt.script };
          }
        }
        return {
          title: "permissions (dry run)",
          output: JSON.stringify(report),
          metadata: { ...metadataFor("permissions", plan.driver), dry_run: true },
        };
      }

      const options = { signal: context.abort, timeoutMs: 120_000, installHint: facts.installHint };
      const probeInput = async (): Promise<CapturePermission & { output?: string }> => {
        const run = await runComputerPlan(prepared.plan, options);
        if (!run.ok) return { checked: run.permission !== undefined, granted: false, error: run.error };
        return { checked: true, granted: facts.readsProbeOutput ? permissionVerdict(run.output) : true, output: run.output };
      };
      const requestGrant = async (plan: ComputerPlanOrRefusal): Promise<string | undefined> => {
        if (!isComputerPlan(plan)) return planRefusalOf(plan)!.refusal;
        const run = await runComputerPlan(plan, options);
        return run.ok ? undefined : run.error;
      };
      let input = await probeInput();
      let screenCapture = await capturePermission(facts, context);
      let inputRequest: Pick<CapturePermission, "requested" | "request_error"> = {};
      let captureRequest: Pick<CapturePermission, "requested" | "request_error"> = {};
      if (wantsPrompt && input.checked && input.granted === false && facts.permissionPrompt !== undefined && !context.abort.aborted) {
        const error = await requestGrant(facts.permissionPrompt());
        inputRequest = { requested: true, ...(error === undefined ? {} : { request_error: error }) };
      }
      if (wantsPrompt && screenCapture.checked && screenCapture.granted === false && facts.capturePermissionPrompt !== undefined && !context.abort.aborted) {
        const error = await requestGrant(facts.capturePermissionPrompt());
        captureRequest = { requested: true, ...(error === undefined ? {} : { request_error: error }) };
      }
      if (inputRequest.requested || captureRequest.requested) {
        input = { ...await probeInput(), ...inputRequest };
        screenCapture = { ...await capturePermission(facts, context), ...captureRequest };
      }

      const denied = (input.checked && input.granted === false) || (screenCapture.checked && screenCapture.granted === false);
      const unverified = !input.checked || (facts.capturePermissionProbe !== undefined && !screenCapture.checked);
      const userActionRequired = wantsPrompt ||
        (input.checked && input.granted === false && facts.permissionPrompt === undefined) ||
        (screenCapture.checked && screenCapture.granted === false && facts.capturePermissionPrompt === undefined);
      const output = [
        input.checked
          ? input.granted
            ? !facts.readsProbeOutput && input.output ? input.output : "Input is permitted on this system."
            : "Error: input permission is not granted."
          : "Error: input permission could not be verified.",
        input.error,
        input.request_error,
        screenCapture.request_error,
        input.requested || screenCapture.requested ? "OS permission requests were attempted; the reported grants come from fresh probes, not the request responses." : undefined,
        denied ? userActionRequired ? PERMISSION_USER_GUIDANCE : PERMISSION_REQUEST_GUIDANCE : undefined,
      ].filter(Boolean).join(" ");
      const { output: _probeOutput, ...inputPermission } = input;
      return withCapturePermission({
        title: "permissions", output,
        metadata: {
          ...metadataFor("permissions", prepared.plan.driver),
          granted: input.granted === true, input_permission: inputPermission,
          permission_requested: input.requested === true || screenCapture.requested === true,
          ...(denied ? permissionRecovery(userActionRequired) : unverified ? { error: true, error_code: "permission_unverified" } : {}),
        },
      }, screenCapture);
    },
  });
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
