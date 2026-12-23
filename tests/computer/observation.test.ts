/**
 * Automatic post-action observation: default observation on every input tool,
 * target derivation, delivery preservation, virtual backend reuse, failure and
 * timeout isolation, waiting, opt-out compatibility and lossless JSON results.
 */

import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComputerDeliveryCache } from "../../src/computer/delivery.ts";
import { darwinComputerUse } from "../../src/computer/drivers/darwin/index.ts";
import { linuxComputerUse } from "../../src/computer/drivers/linux/index.ts";
import { PNG_SIGNATURE } from "../../src/computer/png.ts";
import { ComputerOperationQueue } from "../../src/computer/queue.ts";
import { createComputerTools } from "../../src/computer/tools.ts";
import { XvfbBackend } from "../../src/computer/virtual/backend.ts";
import type { ComputerVirtualSessionManager, ManagedVirtualSession } from "../../src/computer/virtual/manager.ts";
import type { XvfbSession } from "../../src/computer/virtual/xvfb-session.ts";
import { setPlatformForTest } from "../../src/platform/system/index.ts";
import type {
  ComputerCaptureGeometry,
  ComputerCaptureRequest,
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
} from "../../src/platform/system/types.ts";
import type { CanonicalToolContext, ToolResult } from "../../src/platform/types.ts";

const originalDarwin = { ...darwinComputerUse };
const originalLinux = { ...linuxComputerUse };
const savedDeliveryEnv = process.env.ROLEBOX_COMPUTER_DELIVERY;
const directories: string[] = [];

function makeWorktree(): string {
  const directory = mkdtempSync(join(tmpdir(), "rolebox-observation-test-"));
  directories.push(directory);
  return directory;
}

function makeContext(worktree: string): CanonicalToolContext {
  return {
    sessionID: "session-observation",
    messageID: "message-observation",
    agent: "agent-observation",
    directory: worktree,
    worktree,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function command(script: string): ComputerPlan {
  return { argv: [process.execPath, "-e", script], requires: [process.execPath], windowsVerbatimArguments: false, driver: "fixture" };
}

function tinyPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([...PNG_SIGNATURE]),
    chunk("IHDR", header),
    chunk("IDAT", Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01])),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const DISPLAYS = [
  { id: 1, name: "main", x: 10, y: 20, width: 100, height: 100, scale: 1, primary: true },
  { id: 2, name: "right", x: 110, y: 20, width: 100, height: 100, scale: 1, primary: false },
];

function geometryFor(request: ComputerCaptureRequest): ComputerCaptureGeometry {
  const bounds = request.region !== undefined
    ? { x: request.region.x, y: request.region.y, w: request.region.w, h: request.region.h }
    : request.display === 2
      ? { x: 110, y: 20, w: 100, h: 100 }
      : { x: 10, y: 20, w: 100, h: 100 };
  return { bounds, displays: DISPLAYS };
}

function captureFixture(request: ComputerCaptureRequest): ComputerPlan {
  const geometry = geometryFor(request);
  const png = tinyPng(geometry.bounds.w, geometry.bounds.h);
  return command(
    `require('node:fs').writeFileSync(${JSON.stringify(request.path)}, Buffer.from('${png.toString("base64")}', 'base64')); ` +
    `process.stdout.write(${JSON.stringify(JSON.stringify(geometry))});`,
  );
}

function cloneCaptureRequest(request: ComputerCaptureRequest): ComputerCaptureRequest {
  return { ...request, ...(request.region === undefined ? {} : { region: { ...request.region } }) };
}

function structured(result: ToolResult): Exclude<ToolResult, string> {
  if (typeof result === "string") throw new Error(`expected a structured result, got: ${result}`);
  return result;
}

interface HostFixture {
  readonly ctx: CanonicalToolContext;
  readonly worktree: string;
  readonly captureCalls: ComputerCaptureRequest[];
  readonly inputCalls: ComputerInputRequest[];
  probeCalls(): number;
}

function setupHost(options: {
  readonly input?: (request: ComputerInputRequest) => ComputerPlanOrRefusal;
  readonly capture?: (request: ComputerCaptureRequest) => ComputerPlanOrRefusal;
  readonly permission?: "granted" | "not granted";
} = {}): HostFixture {
  setPlatformForTest("darwin");
  const worktree = makeWorktree();
  const ctx = makeContext(worktree);
  const captureCalls: ComputerCaptureRequest[] = [];
  const inputCalls: ComputerInputRequest[] = [];
  let probeCalls = 0;
  const capture = options.capture ?? captureFixture;
  const input = options.input ?? (() => command(""));
  darwinComputerUse.capturePermissionProbe = () => {
    probeCalls += 1;
    return command(`process.stdout.write('${options.permission ?? "granted"}')`);
  };
  darwinComputerUse.capturePlan = request => {
    captureCalls.push(cloneCaptureRequest(request));
    return capture(request);
  };
  darwinComputerUse.inputPlan = request => {
    inputCalls.push(request);
    return input(request);
  };
  return { ctx, worktree, captureCalls, inputCalls, probeCalls: () => probeCalls };
}

afterEach(() => {
  Object.assign(darwinComputerUse, originalDarwin);
  Object.assign(linuxComputerUse, originalLinux);
  setPlatformForTest(undefined);
  clearComputerDeliveryCache();
  if (savedDeliveryEnv === undefined) delete process.env.ROLEBOX_COMPUTER_DELIVERY;
  else process.env.ROLEBOX_COMPUTER_DELIVERY = savedDeliveryEnv;
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe("automatic post-action observation", () => {
  it("observes every input tool by default with action metadata, screenshot text, attachment and nested observation", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    const calls: Array<[string, Record<string, unknown>]> = [
      ["computer_click", { x: 10, y: 20, window_id: 42 }],
      ["computer_move", { x: 30, y: 40, window_id: 42 }],
      ["computer_type", { text: "hello", window_id: 42 }],
      ["computer_key", { keys: ["Return"], window_id: 42 }],
      ["computer_scroll", { direction: "down", x: 30, y: 40, window_id: 42 }],
      ["computer_drag", { from_x: 10, from_y: 10, to_x: 20, to_y: 20, duration_ms: 100, window_id: 42 }],
      ["computer_focus", { window_id: 42 }],
    ];
    for (const [name, args] of calls) {
      h.captureCalls.length = 0;
      const action = name.slice("computer_".length);
      const result = structured(await tools[name]!.execute(args, h.ctx));
      expect(result.title, name).toBe(action);
      expect(result.output, name).not.toMatch(/^Error:/);
      expect(result.output, name).toContain("[image: image/png,");
      expect(result.metadata, name).toMatchObject({ platform: "darwin", driver: "fixture", action, window_id: 42, observed: true });
      const observation = result.metadata!.observation as Record<string, any>;
      expect(observation, name).toMatchObject({
        platform: "darwin",
        driver: "fixture",
        action: "screenshot",
        width: 100,
        height: 100,
        origin: { x: 10, y: 20 },
        screen_bounds: { x: 10, y: 20, w: 100, h: 100 },
        target: { window_id: 42 },
        screenshot_id: expect.any(String),
        path: expect.any(String),
      });
      expect(result.output, name).toContain(`Screenshot ID: ${observation.screenshot_id}`);
      expect(existsSync(observation.path), name).toBe(true);
      expect(result.attachments, name).toHaveLength(1);
      expect(result.attachments![0]).toMatchObject({ type: "file", mime: "image/png", filename: expect.any(String) });
      expect(result.attachments![0]!.url.startsWith("data:image/png;base64,")).toBe(true);
      expect(h.captureCalls, name).toHaveLength(1);
      expect(h.captureCalls[0], name).toMatchObject({ windowId: 42 });
      expect(h.captureCalls[0]!.region, name).toBeUndefined();
      expect(h.captureCalls[0]!.display, name).toBeUndefined();
      expect(result, name).toStrictEqual(JSON.parse(JSON.stringify(result)));
    }
  });

  it("preserves the exact action result when observe:false", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    const result = structured(await tools.computer_click!.execute({ x: 10, y: 20, window_id: 42, observe: false }, h.ctx));
    expect(result).toEqual({
      title: "click",
      output: "Clicked left x1 at 10,20 (fixture).",
      metadata: {
        platform: "darwin",
        driver: "fixture",
        action: "click",
        x: 10,
        y: 20,
        button: "left",
        clicks: 1,
        window_id: 42,
      },
    });
    expect(result.metadata).not.toHaveProperty("observed");
    expect(result.metadata).not.toHaveProperty("observation");
    expect(result.attachments).toBeUndefined();
    expect(h.captureCalls).toHaveLength(0);
    expect(h.probeCalls()).toBe(0);
  });

  it("does not wait or capture on dry_run", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    const result = structured(await tools.computer_click!.execute(
      { x: 10, y: 20, dry_run: true, observe_wait_ms: 5000 },
      h.ctx,
    ));
    expect(result.metadata).toMatchObject({ platform: "darwin", action: "click", dry_run: true });
    expect(result.metadata).not.toHaveProperty("observed");
    expect(result.metadata).not.toHaveProperty("observation");
    expect(JSON.parse(result.output)).toMatchObject({ argv: expect.any(Array) });
    expect(h.captureCalls).toHaveLength(0);
    expect(h.probeCalls()).toBe(0);
    expect(existsSync(join(h.worktree, ".rolebox"))).toBe(false);
  });

  it("does not observe after a failed or refused action", async () => {
    const h = setupHost({ input: () => command("process.stderr.write('action refused by fixture'); process.exit(3)") });
    const tools = createComputerTools();
    const failed = structured(await tools.computer_click!.execute({ x: 10, y: 20, window_id: 42 }, h.ctx));
    expect(failed.output).toContain("Error:");
    expect(failed.output).toContain("action refused by fixture");
    expect(failed.metadata).not.toHaveProperty("observed");
    expect(failed.metadata).not.toHaveProperty("observation");
    expect(h.captureCalls).toHaveLength(0);
    expect(h.probeCalls()).toBe(0);

    const refused = structured(await tools.computer_click!.execute({ x: 1, y: 2, window_id: 0 }, h.ctx));
    expect(refused.output).toContain("invalid computer_click arguments: window_id");
    expect(h.captureCalls).toHaveLength(0);
    expect(h.probeCalls()).toBe(0);
  });

  it("keeps a completed action successful when observation fails", async () => {
    const h = setupHost({ capture: () => command("process.stderr.write('capture helper exploded'); process.exit(2)") });
    const tools = createComputerTools();
    const result = structured(await tools.computer_click!.execute({ x: 10, y: 20, window_id: 42 }, h.ctx));
    expect(result.title).toBe("click");
    expect(result.output).toContain("Clicked left x1 at 10,20 (fixture).");
    expect(result.output).toContain("The action completed, but automatic observation failed");
    expect(result.output).toContain("capture helper exploded");
    expect(result.output).toContain("The action must not be repeated");
    expect(result.metadata).toMatchObject({ observed: false, action: "click", window_id: 42, x: 10, y: 20 });
    expect(result.metadata?.error).toBeUndefined();
    expect(result.metadata?.timed_out).toBeUndefined();
    expect(result.metadata?.observation).toMatchObject({ error: true, action: "screenshot", platform: "darwin" });
    expect(result.attachments).toBeUndefined();
    expect(result).toStrictEqual(JSON.parse(JSON.stringify(result)));
  });

  it("records an observation permission refusal without failing the completed action", async () => {
    const h = setupHost({ permission: "not granted" });
    const tools = createComputerTools();
    const result = structured(await tools.computer_click!.execute({ x: 10, y: 20, window_id: 42 }, h.ctx));
    expect(result.title).toBe("click");
    expect(result.output).toContain("The action completed, but automatic observation failed");
    expect(result.output).toContain("Screen Recording permission is not granted");
    expect(result.metadata).toMatchObject({ observed: false, action: "click", window_id: 42 });
    expect(result.metadata?.error).toBeUndefined();
    expect(result.metadata?.observation).toMatchObject({
      error: true,
      action: "screenshot",
      error_code: "permission_denied",
      permission: "screen_capture",
    });
    expect(h.captureCalls).toHaveLength(1);
    expect(h.probeCalls()).toBe(1);
    expect(existsSync(join(h.worktree, ".rolebox"))).toBe(false);
  });

  it("does not turn a completed action into a timeout failure when the timeout fires during observation", async () => {
    const h = setupHost({ capture: () => command("setTimeout(() => {}, 10000)") });
    const tools = createComputerTools();
    const started = Date.now();
    const result = structured(await tools.computer_click!.execute(
      { x: 10, y: 20, window_id: 42, timeout_ms: 3000 },
      h.ctx,
    ));
    expect(Date.now() - started).toBeLessThan(6000);
    expect(result.title).toBe("click");
    expect(result.output).toContain("Clicked left x1 at 10,20 (fixture).");
    expect(result.output).toContain("The action completed, but automatic observation failed");
    expect(result.output).not.toContain("computer_click exceeded");
    expect(result.metadata).toMatchObject({ observed: false, action: "click", window_id: 42 });
    expect(result.metadata?.error).toBeUndefined();
    expect(result.metadata?.timed_out).toBeUndefined();
    expect(result.metadata?.observation).toMatchObject({ error: true, action: "screenshot" });
    expect(h.captureCalls).toHaveLength(1);
  });

  it("aborts an observe_wait_ms wait on timeout without failing the completed action", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    const started = Date.now();
    const result = structured(await tools.computer_click!.execute(
      { x: 10, y: 20, window_id: 42, timeout_ms: 3000, observe_wait_ms: 5000 },
      h.ctx,
    ));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.title).toBe("click");
    expect(result.output).toContain("Clicked left x1 at 10,20 (fixture).");
    expect(result.output).toContain("The action completed, but automatic observation failed");
    expect(result.output).toContain("wait");
    expect(result.output).not.toContain("computer_click exceeded");
    expect(result.metadata).toMatchObject({ observed: false, action: "click", window_id: 42 });
    expect(result.metadata?.error).toBeUndefined();
    expect(result.metadata?.timed_out).toBeUndefined();
    expect(result.metadata?.observation).toMatchObject({ error: true, cancelled: true, action: "screenshot" });
    expect(h.captureCalls).toHaveLength(0);
  });

  it("waits observe_wait_ms after the action before capturing", async () => {
    let actionDonePath = "";
    let captureAt = 0;
    const h = setupHost({
      input: () => command(`require('node:fs').writeFileSync(${JSON.stringify(actionDonePath)}, String(Date.now()))`),
      capture: request => {
        captureAt = Date.now();
        return captureFixture(request);
      },
    });
    actionDonePath = join(h.worktree, "action-done.txt");
    const result = structured(await createComputerTools().computer_click!.execute(
      { x: 10, y: 20, window_id: 42, observe_wait_ms: 80 },
      h.ctx,
    ));
    expect(result.metadata?.observed).toBe(true);
    expect(h.captureCalls).toHaveLength(1);
    const actionDone = Number(readFileSync(actionDonePath, "utf8"));
    expect(captureAt - actionDone).toBeGreaterThanOrEqual(50);
  });

  it("rejects observe_wait_ms outside 0..5000 and non-integer values", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    for (const observe_wait_ms of [-1, 5001, 1.5]) {
      const result = structured(await tools.computer_click!.execute({ x: 1, y: 2, observe_wait_ms, dry_run: true }, h.ctx));
      expect(result.output).toContain("invalid computer_click arguments: observe_wait_ms");
    }
    expect(h.captureCalls).toHaveLength(0);
  });
});

describe("observation target derivation and delivery", () => {
  it("derives the target from explicit window_id, screenshot_id stored targets, or the default screen", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    async function observed(name: string, args: Record<string, unknown>) {
      h.captureCalls.length = 0;
      const result = structured(await tools[name]!.execute(args, h.ctx));
      expect(result.metadata?.observed, name).toBe(true);
      expect(h.captureCalls, name).toHaveLength(1);
      return { result, request: h.captureCalls[0]! };
    }

    // Default screen.
    let run = await observed("computer_click", { x: 5, y: 6 });
    expect(run.request).toMatchObject({ windowId: undefined, region: undefined, display: undefined });
    expect(run.result.metadata?.observation).toMatchObject({ target: { default: true }, origin: { x: 10, y: 20 } });

    // Explicit window_id wins.
    run = await observed("computer_click", { x: 5, y: 6, window_id: 42 });
    expect(run.request).toMatchObject({ windowId: 42 });
    expect(run.request.region).toBeUndefined();
    expect(run.request.display).toBeUndefined();
    expect(run.result.metadata?.observation).toMatchObject({ target: { window_id: 42 } });

    // A default-screen screenshot_id stores the default target.
    h.captureCalls.length = 0;
    const defaultShot = structured(await tools.computer_screenshot!.execute({}, h.ctx));
    expect(h.captureCalls[0]).toMatchObject({ windowId: undefined, region: undefined, display: undefined });
    const defaultShotId = defaultShot.metadata!.screenshot_id as string;

    // A window screenshot_id reuses its window target.
    h.captureCalls.length = 0;
    const windowShot = structured(await tools.computer_screenshot!.execute({ window_id: 42 }, h.ctx));
    const windowShotId = windowShot.metadata!.screenshot_id as string;
    expect(h.captureCalls[0]!.windowId).toBe(42);
    run = await observed("computer_click", { screenshot_id: windowShotId, x: 5, y: 5 });
    expect(run.request).toMatchObject({ windowId: 42 });
    expect(run.request.region).toBeUndefined();
    expect(run.request.display).toBeUndefined();
    expect(run.result.metadata?.screenshot_id).toBe(windowShotId);
    expect((run.result.metadata?.observation as Record<string, any>).screenshot_id).not.toBe(windowShotId);

    // A region screenshot_id reuses its captured region bounds.
    h.captureCalls.length = 0;
    const regionShot = structured(await tools.computer_screenshot!.execute(
      { region: { x: 20, y: 30, w: 40, h: 50 } },
      h.ctx,
    ));
    const regionShotId = regionShot.metadata!.screenshot_id as string;
    run = await observed("computer_scroll", { screenshot_id: regionShotId, direction: "down", amount: 1, x: 5, y: 5 });
    expect(run.request).toMatchObject({ region: { x: 20, y: 30, w: 40, h: 50 } });
    expect(run.request.windowId).toBeUndefined();
    expect(run.request.display).toBeUndefined();
    expect(run.result.metadata?.screenshot_id).toBe(regionShotId);
    expect(run.result.metadata?.observation).toMatchObject({ target: { region: { x: 20, y: 30, w: 40, h: 50 } } });

    // A display screenshot_id reuses its display id.
    h.captureCalls.length = 0;
    const displayShot = structured(await tools.computer_screenshot!.execute({ display: 2 }, h.ctx));
    const displayShotId = displayShot.metadata!.screenshot_id as string;
    expect(h.captureCalls[0]!.display).toBe(2);
    run = await observed("computer_move", { screenshot_id: displayShotId, x: 5, y: 5 });
    expect(run.request).toMatchObject({ display: 2 });
    expect(run.request.windowId).toBeUndefined();
    expect(run.request.region).toBeUndefined();
    expect(run.result.metadata?.screenshot_id).toBe(displayShotId);
    expect(run.result.metadata?.observation).toMatchObject({ target: { display: 2 } });

    // The stored default screenshot target also stays the default screen.
    run = await observed("computer_move", { screenshot_id: defaultShotId, x: 5, y: 5 });
    expect(run.request).toMatchObject({ windowId: undefined, region: undefined, display: undefined });
  });

  it("chains the returned observation screenshot_id into the next pointer action", async () => {
    const h = setupHost();
    const tools = createComputerTools();
    const first = structured(await tools.computer_click!.execute({ x: 10, y: 20, window_id: 42 }, h.ctx));
    const observation = first.metadata!.observation as Record<string, any>;
    const observationId = observation.screenshot_id as string;
    expect(typeof observationId).toBe("string");
    expect(first.metadata?.screenshot_id).toBeUndefined();

    h.inputCalls.length = 0;
    h.captureCalls.length = 0;
    const second = structured(await tools.computer_click!.execute({ screenshot_id: observationId, x: 5, y: 5 }, h.ctx));
    expect(second.output).not.toMatch(/^Error:/);
    expect(h.inputCalls[0]).toMatchObject({
      action: "click",
      x: 15,
      y: 25,
      windowId: 42,
      captureGuard: { geometry: { bounds: { x: 10, y: 20, w: 100, h: 100 } }, target: { windowId: 42 } },
    });
    expect(second.metadata).toMatchObject({ screenshot_id: observationId, observed: true });
    expect(h.captureCalls).toHaveLength(1);
    expect(h.captureCalls[0]!.windowId).toBe(42);
  });

  it("preserves background and auto delivery for window observations and never sends background to non-window captures", async () => {
    const h = setupHost();
    const tools = createComputerTools();

    for (const delivery of ["background", "auto", "foreground"] as const) {
      h.captureCalls.length = 0;
      const result = structured(await tools.computer_click!.execute({ x: 1, y: 2, window_id: 42, delivery }, h.ctx));
      expect(result.metadata?.observed).toBe(true);
      // auto attempts the background capture plan first; explicit background and
      // foreground pass through unchanged.
      expect(h.captureCalls[0]!.delivery).toBe(delivery === "auto" ? "background" : delivery);
      expect(result.metadata?.observation).toMatchObject({
        delivery,
        effective_delivery: delivery === "foreground" ? "foreground" : "background",
      });
    }

    h.captureCalls.length = 0;
    const regionShot = structured(await tools.computer_screenshot!.execute(
      { region: { x: 20, y: 30, w: 40, h: 50 } },
      h.ctx,
    ));
    const regionId = regionShot.metadata!.screenshot_id as string;
    h.captureCalls.length = 0;
    const autoRegion = structured(await tools.computer_click!.execute(
      { screenshot_id: regionId, x: 5, y: 5, delivery: "auto" },
      h.ctx,
    ));
    expect(autoRegion.metadata).toMatchObject({ delivery: "auto", effective_delivery: "background" });
    expect(h.captureCalls[0]!.region).toEqual({ x: 20, y: 30, w: 40, h: 50 });
    expect(h.captureCalls[0]!.delivery).toBe("foreground");
    expect(autoRegion.metadata?.observation).toMatchObject({ delivery: "foreground", effective_delivery: "foreground" });

    process.env.ROLEBOX_COMPUTER_DELIVERY = "auto";
    clearComputerDeliveryCache();
    h.captureCalls.length = 0;
    const configured = structured(await tools.computer_click!.execute({ x: 1, y: 2 }, h.ctx));
    expect(configured.metadata?.observed).toBe(true);
    expect(h.captureCalls[0]!.windowId).toBeUndefined();
    expect(h.captureCalls[0]!.delivery).toBe("foreground");
  });
});

describe("virtual session observation", () => {
  it("captures through the same Xvfb session backend, reusing the session and stored target", async () => {
    setPlatformForTest("linux");
    const worktree = makeWorktree();
    const ctx = makeContext(worktree);
    const captureCalls: ComputerCaptureRequest[] = [];
    const inputCalls: ComputerInputRequest[] = [];
    linuxComputerUse.inputPlan = request => {
      inputCalls.push(request);
      return command("");
    };
    linuxComputerUse.capturePlan = request => {
      captureCalls.push(cloneCaptureRequest(request));
      return captureFixture(request);
    };

    const fakeXvfb = {
      display: ":99",
      width: 100,
      height: 100,
      depth: 24,
      wm: null,
      launchedCount: 0,
      isOpen: true,
      env(baseEnv: NodeJS.ProcessEnv = process.env) {
        return { ...baseEnv, DISPLAY: ":99", XDG_SESSION_TYPE: "x11" };
      },
      close() {},
    } as unknown as XvfbSession;
    const backend = new XvfbBackend(fakeXvfb);
    const sessionId = "virtual-observation-1";
    const session: ManagedVirtualSession = {
      id: sessionId,
      kind: "xvfb",
      name: "fixture",
      ownerKey: "fixture",
      createdAt: new Date(0).toISOString(),
      idleTimeoutMs: 60_000,
      queue: new ComputerOperationQueue(),
      backend,
      touch() {},
      isOpen: () => true,
      summary: () => ({
        session_id: sessionId,
        kind: "xvfb",
        name: "fixture",
        open: true,
        created_at: new Date(0).toISOString(),
        idle_timeout_ms: 60_000,
        display: ":99",
        width: 100,
        height: 100,
        wm: null,
        launched_apps: 0,
      }),
      close() {},
    };
    const manager = {
      get: (id: string) => {
        if (id !== sessionId) throw new Error("unknown virtual session");
        return session;
      },
    } as unknown as ComputerVirtualSessionManager;
    const tools = createComputerTools({ virtualSessions: manager });

    const clicked = structured(await tools.computer_click!.execute({ session_id: sessionId, x: 10, y: 20 }, ctx));
    expect(clicked.title).toBe("click");
    expect(clicked.output).toContain("(xvfb::99).");
    expect(clicked.output).toContain("[image: image/png,");
    expect(clicked.metadata).toMatchObject({
      platform: "linux",
      driver: "fixture",
      action: "click",
      session_id: sessionId,
      effective_delivery: "virtual",
      observed: true,
    });
    const observation = clicked.metadata!.observation as Record<string, any>;
    expect(observation).toMatchObject({
      platform: "linux",
      driver: "fixture",
      action: "screenshot",
      session_id: sessionId,
      effective_delivery: "virtual",
      width: 100,
      height: 100,
      target: { default: true },
    });
    expect(clicked.output).toContain(`Screenshot ID: ${observation.screenshot_id}`);
    expect(clicked.attachments).toHaveLength(1);
    expect(captureCalls).toHaveLength(1);
    expect(captureCalls[0]).toMatchObject({ windowId: undefined, region: undefined, display: undefined });
    expect(existsSync(observation.path)).toBe(true);
    expect(inputCalls[0]).toMatchObject({ action: "click", x: 10, y: 20, windowId: undefined });

    // Xvfb window targets are allowed and reused for the observation.
    captureCalls.length = 0;
    const focused = structured(await tools.computer_focus!.execute({ session_id: sessionId, window_id: 42 }, ctx));
    expect(focused.metadata?.observed).toBe(true);
    expect(captureCalls[0]).toMatchObject({ windowId: 42 });
    expect(captureCalls[0]!.region).toBeUndefined();
    expect(focused.metadata?.observation).toMatchObject({ target: { window_id: 42 } });

    // A screenshot_id from the virtual session reuses its stored region target
    // and implied session.
    captureCalls.length = 0;
    const shot = structured(await tools.computer_screenshot!.execute(
      { session_id: sessionId, region: { x: 20, y: 30, w: 40, h: 50 } },
      ctx,
    ));
    expect(captureCalls[0]!.region).toEqual({ x: 20, y: 30, w: 40, h: 50 });
    const shotId = shot.metadata!.screenshot_id as string;
    captureCalls.length = 0;
    const regionClick = structured(await tools.computer_click!.execute({ screenshot_id: shotId, x: 5, y: 5 }, ctx));
    expect(regionClick.metadata).toMatchObject({
      session_id: sessionId,
      effective_delivery: "virtual",
      screenshot_id: shotId,
      observed: true,
    });
    expect(captureCalls).toHaveLength(1);
    expect(captureCalls[0]).toMatchObject({ region: { x: 20, y: 30, w: 40, h: 50 } });
    expect(captureCalls[0]!.windowId).toBeUndefined();
    expect(captureCalls[0]!.display).toBeUndefined();
    expect(regionClick.metadata?.observation).toMatchObject({
      session_id: sessionId,
      target: { region: { x: 20, y: 30, w: 40, h: 50 } },
    });
    expect((regionClick.metadata?.observation as Record<string, any>).screenshot_id).not.toBe(shotId);
  });
});
