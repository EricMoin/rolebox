/**
 * Shared runtime plumbing for every computer-use tool: argument parsing,
 * target resolution, per-OS plan preparation, execution/delivery and the
 * common permission capture helpers.
 */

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
import { isComputerPlan, planRefusalOf } from "./drivers/shared.ts";
import { resolveComputerDelivery } from "./delivery.ts";
import { DEFAULT_COMPUTER_TIMEOUT_MS, runComputerPlan, spawnVectorFor } from "./exec.ts";
import { computerScreenshots } from "./geometry.ts";
import { permissionRecovery, PERMISSION_REQUEST_GUIDANCE, permissionVerdict } from "./permissions.ts";
import { computerOperationQueue, type ComputerOperationQueue } from "./queue.ts";
import { DRY_RUN_ARG, SCREENSHOT_ARG, SESSION_ARG, TIMEOUT_ARG } from "./tool-args.ts";
import {
  ComputerVirtualSessionManager,
  computerVirtualSessions,
  type ManagedVirtualSession,
} from "./virtual/manager.ts";

export type ActionName = ComputerInputRequest["action"] | "screenshot" | "permissions" | "status" | "virtual";

export type ExecutionTarget =
  | { readonly kind: "host"; readonly queue: ComputerOperationQueue }
  | { readonly kind: "virtual"; readonly session: ManagedVirtualSession; readonly queue: ComputerOperationQueue };

export interface ToolOptions {
  readonly virtualSessions?: ComputerVirtualSessionManager;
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

export interface ComputerToolSpec<Args extends z.ZodRawShape> {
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

const CONTROL_SCHEMA = z.object({ dry_run: DRY_RUN_ARG, timeout_ms: TIMEOUT_ARG });
const TARGET_SCHEMA = z.object({ session_id: SESSION_ARG, screenshot_id: SCREENSHOT_ARG });

/**
 * Results whose input action already completed successfully before an
 * automatic observation timed out. A delayed observation failure must not let
 * the outer timeout wrapper rewrite that completed action as a failed/timed-out
 * action. Identity-based so results remain plain lossless JSON.
 */
const completedActionResults = new WeakSet<object>();

export function markCompletedAction(result: ToolResult): ToolResult {
  if (typeof result === "object" && result !== null) completedActionResults.add(result);
  return result;
}

function isCompletedAction(result: ToolResult): boolean {
  return typeof result === "object" && result !== null && completedActionResults.has(result);
}

export function defineComputerTool<Args extends z.ZodRawShape>(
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
      // Parse the optional common fields through their own schema instead of
      // casting the validated args to a loose record.
      const control = CONTROL_SCHEMA.safeParse(input);
      const targetInput = TARGET_SCHEMA.safeParse(input);
      const dryRun = control.success && control.data.dry_run === true;
      const timeoutMs = control.success
        ? control.data.timeout_ms ?? DEFAULT_COMPUTER_TIMEOUT_MS
        : DEFAULT_COMPUTER_TIMEOUT_MS;
      const sessionId = targetInput.success ? targetInput.data.session_id : undefined;
      const screenshotId = targetInput.success ? targetInput.data.screenshot_id : undefined;
      const controller = new AbortController();
      let timedOut = false;
      const onAbort = () => controller.abort();
      if (context.abort.aborted) controller.abort();
      else context.abort.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      try {
        const target = spec.resolveSessionTarget === true
          ? resolveTarget(sessionId, screenshotId, context, virtualSessions)
          : { kind: "host" as const, queue: computerOperationQueue };
        const operation = () => spec.execute(parsed.data, { ...context, abort: controller.signal }, target);
        const shouldQueue = !dryRun && (target.kind === "virtual" || spec.useHostQueue !== false);
        const result = shouldQueue
          ? await target.queue.run(operation, controller.signal)
          : await operation();
        if (timedOut && !isCompletedAction(result)) {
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

export function metadataFor(action: ActionName, driver: string): Record<string, unknown> {
  return { platform: getSystem().id, driver, action };
}

type Prepared =
  | { readonly ok: true; readonly plan: ComputerPlan }
  | { readonly ok: false; readonly refusal: ComputerPlanRefusal; readonly result: Exclude<ToolResult, string> };

/** Turn a per-OS builder's answer into either a runnable plan or a structured refusal result. */
export function prepare(action: ActionName, build: (facts: SupportedComputerUse) => ComputerPlanOrRefusal): Prepared {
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
export function dryRunReport(action: ActionName, plan: ComputerPlan): Record<string, unknown> {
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
export function dryRunResult(action: ActionName, plan: ComputerPlan): Exclude<ToolResult, string> {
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

export async function performPlan(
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

export function errorText(error: unknown): string {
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
export async function executeWithDelivery(options: {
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

export interface CapturePermission {
  checked: boolean;
  granted?: boolean;
  error?: string;
  requested?: boolean;
  request_error?: string;
}

export async function capturePermission(facts: SupportedComputerUse, context: CanonicalToolContext): Promise<CapturePermission> {
  if (facts.capturePermissionProbe === undefined) return { checked: false };
  const plan = facts.capturePermissionProbe();
  if (!isComputerPlan(plan)) return { checked: false, error: planRefusalOf(plan)!.refusal };
  const run = await runComputerPlan(plan, { signal: context.abort, timeoutMs: 120_000, installHint: facts.installHint });
  return run.ok ? { checked: true, granted: permissionVerdict(run.output) } : { checked: false, error: run.error };
}

export function withCapturePermission(result: ToolResult, permission: CapturePermission): ToolResult {
  const status = permission.checked ? permission.granted ? "permitted" : "not permitted" : "not verified";
  const structured = typeof result === "string" ? { output: result } : result;
  return {
    ...structured,
    output: `${structured.output}\nScreen capture permission: ${status}.${permission.error ? ` ${permission.error}` : ""}`,
    metadata: { ...structured.metadata, screen_capture: permission },
  };
}

