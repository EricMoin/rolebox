/**
 * Polymorphic backend abstraction for isolated off-screen virtual displays.
 *
 * Adding a new virtual backend (e.g. RDP, headless Wayland, macOS VM) requires
 * only implementing {@link VirtualDisplayBackend} — zero conditional branches
 * in the tool layer.
 */

import { z } from "zod";
import { getSystem } from "../../platform/system/index.ts";
import type {
  ComputerCaptureGeometry,
  ComputerCaptureRequest,
  ComputerEffectiveDelivery,
  ComputerInputRequest,
  ComputerPlan,
  ComputerRegion,
} from "../../platform/system/types.ts";
import type { CanonicalToolContext, ToolResult } from "../../platform/types.ts";
import { captureFilePath } from "../capture.ts";
import { isMissingCaptureFileError, prepareCaptureDestination, resolveCapturePath, restrictCaptureFile } from "../capture-path.ts";
import { describeComputerAction, finalizeComputerScreenshot } from "../describe.ts";
import { linuxComputerUse } from "../drivers/linux/index.ts";
import { isComputerPlan, planRefusalOf } from "../drivers/shared.ts";
import { runComputerPlan, spawnVectorFor } from "../exec.ts";
import { COMPUTER_DISPLAY_SCHEMA, parseCaptureGeometry } from "../geometry.ts";
import type { VncClient } from "./vnc-client.ts";
import type { XvfbSession } from "./xvfb-session.ts";

export type VirtualSessionKind = "xvfb" | "vnc";

export interface VirtualBackendDetails {
  readonly display?: string;
  readonly width?: number;
  readonly height?: number;
  readonly wm?: string | null;
  readonly launched_apps?: number;
  readonly host?: string;
  readonly port?: number;
}

export interface VirtualCaptureArgs {
  readonly window_id?: number;
  readonly region?: ComputerRegion;
  readonly display?: number;
  readonly path?: string;
  readonly dry_run?: boolean;
  readonly timeout_ms: number;
  readonly remember: boolean;
}

export interface VirtualInputOptions {
  readonly extraMetadata: Record<string, unknown>;
  readonly dryRun?: boolean;
  readonly timeoutMs: number;
}

export interface VirtualLaunchOptions {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly dryRun?: boolean;
}

export interface VirtualDisplayBackend {
  readonly kind: VirtualSessionKind;
  readonly driver: string;
  isOpen(): boolean;
  details(): VirtualBackendDetails;
  close(): void;
  /** Eager validation used by both `computer_screenshot` and `computer_record` before starting work. */
  validateCaptureTarget(target: { windowId?: number; display?: number }): string | null;
  capture(sessionId: string, args: VirtualCaptureArgs, context: CanonicalToolContext): Promise<ToolResult>;
  displays(sessionId: string, options: { dryRun?: boolean; timeoutMs: number }, context: CanonicalToolContext): Promise<ToolResult>;
  windows(sessionId: string, options: { app?: string; dryRun?: boolean; timeoutMs: number }, context: CanonicalToolContext): Promise<ToolResult>;
  input(sessionId: string, request: ComputerInputRequest, options: VirtualInputOptions, context: CanonicalToolContext): Promise<ToolResult>;
  launch?(sessionId: string, options: VirtualLaunchOptions): Promise<ToolResult>;
}

const VIRTUAL_DELIVERY: ComputerEffectiveDelivery = "virtual";

function virtualMeta(sessionId: string, driver: string, action: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { platform: getSystem().id, driver, action, session_id: sessionId, effective_delivery: VIRTUAL_DELIVERY, ...extra };
}

function sameDisplays(a: ComputerCaptureGeometry["displays"], b: ComputerCaptureGeometry["displays"]): boolean {
  if (a.length !== b.length) return false;
  return a.every((d, i) => {
    const o = b[i]!;
    return d.id === o.id && d.x === o.x && d.y === o.y && d.width === o.width && d.height === o.height && d.scale === o.scale && d.primary === o.primary;
  });
}

// ── Xvfb Backend (Linux) ────────────────────────────────────────────────────

export class XvfbBackend implements VirtualDisplayBackend {
  readonly kind = "xvfb" as const;
  readonly driver = "xvfb";

  constructor(private readonly xvfb: XvfbSession) {}

  isOpen(): boolean {
    return this.xvfb.isOpen;
  }

  details(): VirtualBackendDetails {
    return {
      display: this.xvfb.display,
      width: this.xvfb.width,
      height: this.xvfb.height,
      wm: this.xvfb.wm,
      launched_apps: this.xvfb.launchedCount,
    };
  }

  close(): void {
    this.xvfb.close();
  }

  validateCaptureTarget(): string | null {
    return null;
  }

  private dryRun(sessionId: string, action: string, plan: ComputerPlan): Exclude<ToolResult, string> {
    const env = this.xvfb.env(process.env);
    const vector = spawnVectorFor(plan, env);
    return {
      title: `${action} (dry run)`,
      output: JSON.stringify({
        virtual_session: sessionId,
        kind: this.kind,
        display: this.xvfb.display,
        argv: vector.argv,
        windowsVerbatimArguments: vector.windowsVerbatimArguments,
        ...(plan.script === undefined ? {} : { script: plan.script }),
      }),
      metadata: virtualMeta(sessionId, plan.driver, action, { dry_run: true }),
    };
  }

  async capture(sessionId: string, args: VirtualCaptureArgs, context: CanonicalToolContext): Promise<ToolResult> {
    const env = this.xvfb.env(process.env);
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
        metadata: virtualMeta(sessionId, this.driver, "screenshot", { error: true }),
      };
    }
    const captureReq: ComputerCaptureRequest = {
      path: targetPath,
      windowId: args.window_id,
      region: args.region,
      display: args.display,
    };
    const built = linuxComputerUse.capturePlan(captureReq, env);
    if (!isComputerPlan(built)) {
      const refusal = planRefusalOf(built)!;
      return {
        title: "screenshot refused",
        output: `Error: ${refusal.refusal}`,
        metadata: virtualMeta(sessionId, this.driver, "screenshot", { error: true }),
      };
    }
    if (args.dry_run === true) return this.dryRun(sessionId, "screenshot", built);

    try {
      prepareCaptureDestination(context.worktree, targetPath, args.path === undefined);
    } catch (error) {
      return {
        title: "screenshot refused",
        output: `Error: ${error instanceof Error ? error.message : String(error)}`,
        metadata: virtualMeta(sessionId, built.driver, "screenshot", { error: true }),
      };
    }
    const run = await runComputerPlan(built, { env, timeoutMs: args.timeout_ms, signal: context.abort, installHint: linuxComputerUse.installHint });
    if (!run.ok) {
      return {
        title: "screenshot failed",
        output: run.error,
        metadata: virtualMeta(sessionId, built.driver, "screenshot", { error: true }),
      };
    }
    try {
      restrictCaptureFile(context.worktree, targetPath);
    } catch (error) {
      if (!isMissingCaptureFileError(error)) {
        return {
          title: "screenshot failed",
          output: `Error: ${error instanceof Error ? error.message : String(error)}`,
          metadata: virtualMeta(sessionId, built.driver, "screenshot", { error: true }),
        };
      }
    }
    const geometry = parseCaptureGeometry(run.stdout);
    const captureTarget = { windowId: args.window_id, region: args.region === undefined ? undefined : geometry.bounds, display: args.display };
    return finalizeComputerScreenshot({
      path: targetPath,
      platform: getSystem().id,
      driver: built.driver,
      target: captureTarget,
      geometry,
      context,
      remember: args.remember,
      virtualSessionId: sessionId,
    });
  }

  async displays(sessionId: string, options: { dryRun?: boolean; timeoutMs: number }, context: CanonicalToolContext): Promise<ToolResult> {
    const env = this.xvfb.env(process.env);
    const built = linuxComputerUse.inputPlan({ action: "displays" }, env);
    if (!isComputerPlan(built)) {
      return {
        title: "displays refused",
        output: `Error: ${planRefusalOf(built)!.refusal}`,
        metadata: virtualMeta(sessionId, this.driver, "displays", { error: true }),
      };
    }
    if (options.dryRun === true) return this.dryRun(sessionId, "displays", built);
    const run = await runComputerPlan(built, { env, timeoutMs: options.timeoutMs, signal: context.abort, installHint: linuxComputerUse.installHint });
    if (!run.ok) {
      return { title: "displays failed", output: run.error, metadata: virtualMeta(sessionId, built.driver, "displays", { error: true }) };
    }
    const displays = z.array(COMPUTER_DISPLAY_SCHEMA).min(1).parse(JSON.parse(run.stdout));
    return {
      title: "displays",
      output: JSON.stringify(displays),
      metadata: virtualMeta(sessionId, built.driver, "displays", { displays, count: displays.length }),
    };
  }

  async windows(sessionId: string, options: { app?: string; dryRun?: boolean; timeoutMs: number }, context: CanonicalToolContext): Promise<ToolResult> {
    const env = this.xvfb.env(process.env);
    const built = linuxComputerUse.inputPlan({ action: "windows", app: options.app }, env);
    if (!isComputerPlan(built)) {
      return {
        title: "windows refused",
        output: `Error: ${planRefusalOf(built)!.refusal}`,
        metadata: virtualMeta(sessionId, this.driver, "windows", { error: true }),
      };
    }
    if (options.dryRun === true) return this.dryRun(sessionId, "windows", built);
    const run = await runComputerPlan(built, { env, timeoutMs: options.timeoutMs, signal: context.abort, installHint: linuxComputerUse.installHint });
    if (!run.ok) {
      return { title: "windows failed", output: run.error, metadata: virtualMeta(sessionId, built.driver, "windows", { error: true }) };
    }
    const lines = run.stdout.split(/\r?\n/).filter(line => line.trim().length > 0);
    return {
      title: "windows",
      output: lines.length === 0 ? "No visible windows were listed." : lines.join("\n"),
      metadata: virtualMeta(sessionId, built.driver, "windows", { count: lines.length }),
    };
  }

  async input(sessionId: string, request: ComputerInputRequest, options: VirtualInputOptions, context: CanonicalToolContext): Promise<ToolResult> {
    const env = this.xvfb.env(process.env);
    const built = linuxComputerUse.inputPlan(request, env);
    if (!isComputerPlan(built)) {
      return {
        title: `${request.action} refused`,
        output: `Error: ${planRefusalOf(built)!.refusal}`,
        metadata: virtualMeta(sessionId, this.driver, request.action, { ...options.extraMetadata, error: true }),
      };
    }
    if (options.dryRun === true) return this.dryRun(sessionId, request.action, built);
    const run = await runComputerPlan(built, { env, timeoutMs: options.timeoutMs, signal: context.abort, installHint: linuxComputerUse.installHint });
    if (!run.ok) {
      return {
        title: `${request.action} failed`,
        output: run.error,
        metadata: virtualMeta(sessionId, built.driver, request.action, { ...options.extraMetadata, error: true }),
      };
    }
    const detail = run.output.length === 0 ? "" : `\n${run.output}`;
    return {
      title: request.action,
      output: `${describeComputerAction(request.action, options.extraMetadata, VIRTUAL_DELIVERY)} (xvfb:${this.xvfb.display}).${detail}`,
      metadata: virtualMeta(sessionId, built.driver, request.action, options.extraMetadata),
    };
  }

  async launch(sessionId: string, options: VirtualLaunchOptions): Promise<ToolResult> {
    if (options.dryRun === true) {
      return {
        title: "virtual (dry run)",
        output: JSON.stringify({
          action: "launch",
          session_id: sessionId,
          display: this.xvfb.display,
          command: options.command,
          args: options.args,
          cwd: options.cwd,
        }),
        metadata: virtualMeta(sessionId, this.driver, "virtual", { dry_run: true }),
      };
    }
    const launched = await this.xvfb.launch(options.command, options.args, options.cwd, process.env);
    const report = { session_id: sessionId, display: this.xvfb.display, command: options.command, pid: launched.pid };
    return {
      title: "virtual launched",
      output: JSON.stringify(report),
      metadata: virtualMeta(sessionId, this.driver, "virtual", { virtual_action: "launch", ...report }),
    };
  }
}

// ── VNC / RFB Backend (Cross-Platform) ──────────────────────────────────────

export class VncBackend implements VirtualDisplayBackend {
  readonly kind = "vnc" as const;
  readonly driver = "vnc";

  constructor(private readonly vnc: VncClient) {}

  isOpen(): boolean {
    return this.vnc.isOpen;
  }

  details(): VirtualBackendDetails {
    const primary = this.vnc.displays()[0];
    return {
      host: this.vnc.host,
      port: this.vnc.port,
      width: primary?.width,
      height: primary?.height,
    };
  }

  close(): void {
    this.vnc.close();
  }

  validateCaptureTarget(target: { windowId?: number; display?: number }): string | null {
    if (target.windowId !== undefined) {
      return "VNC virtual sessions capture the virtual framebuffer or a region, not individual window_id targets; omit window_id or supply region.";
    }
    if (target.display !== undefined && target.display !== 0) {
      return "VNC virtual sessions expose a single display with id 0; pass display: 0 or omit display.";
    }
    return null;
  }

  async capture(sessionId: string, args: VirtualCaptureArgs, context: CanonicalToolContext): Promise<ToolResult> {
    const refusal = this.validateCaptureTarget({ windowId: args.window_id, display: args.display });
    if (refusal !== null) {
      return { title: "screenshot refused", output: `Error: ${refusal}`, metadata: virtualMeta(sessionId, this.driver, "screenshot", { error: true }) };
    }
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
        metadata: virtualMeta(sessionId, this.driver, "screenshot", { error: true }),
      };
    }
    if (args.dry_run === true) {
      return {
        title: "screenshot (dry run)",
        output: JSON.stringify({
          virtual_session: sessionId,
          kind: this.kind,
          action: "screenshot",
          path: targetPath,
          ...(args.region === undefined ? {} : { region: args.region }),
        }),
        metadata: virtualMeta(sessionId, this.driver, "screenshot", { dry_run: true }),
      };
    }
    try {
      prepareCaptureDestination(context.worktree, targetPath, args.path === undefined);
    } catch (error) {
      return {
        title: "screenshot refused",
        output: `Error: ${error instanceof Error ? error.message : String(error)}`,
        metadata: virtualMeta(sessionId, this.driver, "screenshot", { error: true }),
      };
    }
    const geometry = await this.vnc.capturePng(targetPath, args.region, args.timeout_ms, context.abort);
    try {
      restrictCaptureFile(context.worktree, targetPath);
    } catch (error) {
      if (!isMissingCaptureFileError(error)) {
        return {
          title: "screenshot failed",
          output: `Error: ${error instanceof Error ? error.message : String(error)}`,
          metadata: virtualMeta(sessionId, this.driver, "screenshot", { error: true }),
        };
      }
    }
    const captureTarget = { region: args.region === undefined ? undefined : geometry.bounds, display: args.display };
    return finalizeComputerScreenshot({
      path: targetPath,
      platform: getSystem().id,
      driver: this.driver,
      target: captureTarget,
      geometry,
      context,
      remember: args.remember,
      virtualSessionId: sessionId,
    });
  }

  async displays(sessionId: string, options: { dryRun?: boolean }): Promise<ToolResult> {
    if (options.dryRun === true) {
      return {
        title: "displays (dry run)",
        output: JSON.stringify({ virtual_session: sessionId, kind: this.kind, action: "displays" }),
        metadata: virtualMeta(sessionId, this.driver, "displays", { dry_run: true }),
      };
    }
    const displays = this.vnc.displays();
    return {
      title: "displays",
      output: JSON.stringify(displays),
      metadata: virtualMeta(sessionId, this.driver, "displays", { displays, count: displays.length }),
    };
  }

  async windows(sessionId: string): Promise<ToolResult> {
    return {
      title: "windows refused",
      output: "Error: VNC/RFB virtual sessions expose an isolated framebuffer rather than a remote window list; capture a screenshot and interact by coordinates.",
      metadata: virtualMeta(sessionId, this.driver, "windows", { error: true }),
    };
  }

  async input(sessionId: string, request: ComputerInputRequest, options: VirtualInputOptions, context: CanonicalToolContext): Promise<ToolResult> {
    if (request.action === "focus") {
      return {
        title: "focus refused",
        output: "Error: VNC/RFB virtual sessions do not expose remote window IDs for focus; click inside the target window on the virtual display instead.",
        metadata: virtualMeta(sessionId, this.driver, "focus", { error: true }),
      };
    }
    if ("windowId" in request && request.windowId !== undefined) {
      return {
        title: `${request.action} refused`,
        output: "Error: VNC/RFB virtual sessions do not accept host window_id; omit window_id when targeting a VNC session.",
        metadata: virtualMeta(sessionId, this.driver, request.action, { error: true }),
      };
    }
    if (options.dryRun === true) {
      return {
        title: `${request.action} (dry run)`,
        output: JSON.stringify({
          virtual_session: sessionId,
          kind: this.kind,
          action: request.action,
          ...(request.action === "type" ? { characters: [...request.text].length } : options.extraMetadata),
        }),
        metadata: virtualMeta(sessionId, this.driver, request.action, { dry_run: true }),
      };
    }

    if ("captureGuard" in request && request.captureGuard !== undefined) {
      if (!sameDisplays(request.captureGuard.geometry.displays, this.vnc.displays())) {
        throw new Error("screenshot geometry changed; take a fresh screenshot");
      }
    }

    switch (request.action) {
      case "click":
        await this.vnc.click(request.x, request.y, request.button, request.clicks, context.abort);
        break;
      case "move":
        this.vnc.move(request.x, request.y);
        break;
      case "scroll":
        await this.vnc.scroll(request.direction, request.amount, request.x, request.y, context.abort);
        break;
      case "drag":
        await this.vnc.drag(request.fromX, request.fromY, request.toX, request.toY, request.durationMs, context.abort);
        break;
      case "type":
        await this.vnc.type(request.text, context.abort);
        break;
      case "key":
        await this.vnc.key(request.keys, context.abort);
        break;
      default:
        throw new Error(`Unsupported VNC action "${request.action}"`);
    }

    return {
      title: request.action,
      output: `${describeComputerAction(request.action, options.extraMetadata, VIRTUAL_DELIVERY)} (vnc:${sessionId}).`,
      metadata: virtualMeta(sessionId, this.driver, request.action, options.extraMetadata),
    };
  }
}
