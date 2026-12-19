/**
 * Background delivery (no host mouse/focus hijacking), fail-closed delivery
 * config precedence, structured refusals, unified dry-run schema, and explicit
 * auto-fallback behavior across darwin, win32 and linux.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearComputerDeliveryCache, resolveComputerDelivery } from "../../src/computer/delivery.ts";
import { darwinComputerUse } from "../../src/computer/drivers/darwin/index.ts";
import { linuxComputerUse } from "../../src/computer/drivers/linux/index.ts";
import { isComputerPlan, planRefusalOf } from "../../src/computer/drivers/shared.ts";
import { win32ComputerUse } from "../../src/computer/drivers/win32/index.ts";
import { createComputerTools } from "../../src/computer/tools.ts";
import { setPlatformForTest } from "../../src/platform/system/index.ts";
import type { ComputerPlan, ComputerPlanOrRefusal, ComputerPlanRefusal } from "../../src/platform/system/types.ts";
import type { CanonicalToolContext, ToolResult } from "../../src/platform/types.ts";

const LINUX_ENV: NodeJS.ProcessEnv = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
const tempDirs: string[] = [];

function makeWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), "rolebox-bg-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeContext(worktree: string): CanonicalToolContext {
  return {
    sessionID: "session-bg",
    messageID: "message-bg",
    agent: "agent-bg",
    directory: worktree,
    worktree,
    abort: new AbortController().signal,
    metadata() {},
    async ask() {},
  };
}

function planOf(built: ComputerPlanOrRefusal): ComputerPlan {
  if (!isComputerPlan(built)) throw new Error(`expected plan, got refusal: ${planRefusalOf(built)!.refusal}`);
  return built;
}

function refusalOf(built: ComputerPlanOrRefusal): ComputerPlanRefusal {
  if (isComputerPlan(built)) throw new Error(`expected refusal, got plan: ${built.argv.join(" ")}`);
  return planRefusalOf(built)!;
}

function structured(result: ToolResult): Exclude<ToolResult, string> {
  if (typeof result === "string") throw new Error(`expected structured result, got: ${result}`);
  return result;
}

afterEach(() => {
  vi.restoreAllMocks();
  setPlatformForTest(undefined);
  clearComputerDeliveryCache();
  delete process.env.ROLEBOX_COMPUTER_DELIVERY;
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("darwin background delivery plans", () => {
  it("uses AXUIElement hit-testing for single left/right clicks without focus, HID cursor, or AXWebArea false positives", () => {
    const left = planOf(darwinComputerUse.inputPlan({
      action: "click", x: 120, y: 80, button: "left", clicks: 1, windowId: 42, delivery: "background",
    }, {}));
    expect(left.script).toContain("var targetId = 42;");
    expect(left.script).toContain("AXUIElementCopyElementAtPosition");
    expect(left.script).toContain("axWindowMatchesTarget");
    expect(left.script).toContain("AXPress");
    expect(left.script).not.toContain("AXWebArea");
    expect(left.script).not.toContain("frontmost = true");
    expect(left.script).not.toContain("kCGHIDEventTap");
    expect(left.backgroundFailureMarker).toBe("ROLEBOX_BACKGROUND_UNSUPPORTED");

    const right = planOf(darwinComputerUse.inputPlan({
      action: "click", x: 120, y: 80, button: "right", clicks: 1, windowId: 42, delivery: "background",
    }, {}));
    expect(right.script).toContain("AXShowMenu");
    expect(right.script).not.toContain("kCGHIDEventTap");
  });

  it("does not leak delivery into darwin JXA capture target and refuses background capture without window_id", () => {
    const winCapture = planOf(darwinComputerUse.capturePlan({
      path: "/tmp/win.png", windowId: 42, delivery: "background",
    }, {}));
    expect(winCapture.script).toContain('var target = {"windowId":42};');
    expect(winCapture.script).not.toContain('"delivery"');

    const noWindow = refusalOf(darwinComputerUse.capturePlan({
      path: "/tmp/screen.png", delivery: "background",
    }, {}));
    expect(noWindow.kind).toBe("background_unsupported");
    expect(noWindow.refusal).toContain("window_id");
  });

  it("uses CGEventPostToPid for background type, key and scroll and refuses unknown modified symbols instead of sending Cmd+A", () => {
    const type = planOf(darwinComputerUse.inputPlan({
      action: "type", text: "hello\n世界", windowId: 42, delivery: "background",
    }, {}));
    expect(type.script).toContain("CGEventPostToPid");
    expect(type.script).not.toContain("kCGHIDEventTap");
    expect(type.script).not.toContain("frontmost = true");

    const key = planOf(darwinComputerUse.inputPlan({
      action: "key", keys: ["cmd", "shift", "t"], windowId: 42, delivery: "background",
    }, {}));
    expect(key.script).toContain("CGEventPostToPid");
    expect(key.script).toContain("var keyCode = 17");
    expect(key.script).not.toContain("System Events");

    // Must NOT silently map "@" to keyCode 0 (kVK_ANSI_A = Cmd+A)!
    const unknownMod = refusalOf(darwinComputerUse.inputPlan({
      action: "key", keys: ["cmd", "@"], windowId: 42, delivery: "background",
    }, {}));
    expect(unknownMod.kind).toBe("background_unsupported");
    expect(unknownMod.refusal).toContain('"@');

    const scroll = planOf(darwinComputerUse.inputPlan({
      action: "scroll", direction: "down", amount: 5, x: 200, y: 300, windowId: 42, delivery: "background",
    }, {}));
    expect(scroll.script).toContain("CGEventPostToPid");
    expect(scroll.script).toContain("CGEventSetLocation");
    expect(scroll.script).not.toContain("kCGEventMouseMoved");
  });

  it("distinguishes background_unsupported refusals from invalid_argument refusals", () => {
    expect(refusalOf(darwinComputerUse.inputPlan({
      action: "click", x: 10, y: 10, button: "left", clicks: 1, delivery: "background",
    }, {}))).toMatchObject({ kind: "background_unsupported" });
    expect(refusalOf(darwinComputerUse.inputPlan({
      action: "click", x: Number.NaN, y: 10, button: "left", clicks: 1, windowId: 42, delivery: "background",
    }, {}))).toMatchObject({ kind: "invalid_argument" });
    expect(refusalOf(darwinComputerUse.inputPlan({
      action: "move", x: 10, y: 10, windowId: 42, delivery: "background",
    }, {}))).toMatchObject({ kind: "background_unsupported" });
    expect(refusalOf(darwinComputerUse.inputPlan({
      action: "drag", fromX: 0, fromY: 0, toX: 50, toY: 50, durationMs: 300, windowId: 42, delivery: "background",
    }, {}))).toMatchObject({ kind: "background_unsupported" });
  });
});

describe("win32 background capture and delivery plans", () => {
  it("uses PrintWindow(PW_RENDERFULLCONTENT), verifies geometry before saving, and refuses without window_id", () => {
    const capture = planOf(win32ComputerUse.capturePlan({
      path: "C:\\temp\\bg.png", windowId: 1001, delivery: "background",
    }, {}));
    expect(capture.script).toContain("PrintWindow");
    expect(capture.script).not.toContain("CopyFromScreen");
    expect(capture.script!.indexOf("Assert-RoleboxGeometry")).toBeLessThan(capture.script!.indexOf("$bitmap.Save("));
    expect(capture.backgroundFailureMarker).toBe("ROLEBOX_BACKGROUND_UNSUPPORTED");

    const noWindow = refusalOf(win32ComputerUse.capturePlan({
      path: "C:\\temp\\bg.png", delivery: "background",
    }, {}));
    expect(noWindow.kind).toBe("background_unsupported");
  });

  it("uses PostMessageW with sign-safe 64-bit IntPtr helpers and validates click button/count", () => {
    const click = planOf(win32ComputerUse.inputPlan({
      action: "click", x: 100, y: 200, button: "left", clicks: 2, windowId: 1001, delivery: "background",
    }, {}));
    expect(click.script).toContain("PostMessageW");
    expect(click.script).toContain("unchecked((IntPtr)(uint)");
    expect(click.script).toContain("ResolvePoint");
    expect(click.script).not.toContain("SetCursorPos");
    expect(click.script).not.toContain("[RoleboxWindowApi]::SetForegroundWindow");

    // Invalid button must return refusal, not throw TypeError!
    const badButton = refusalOf(win32ComputerUse.inputPlan({
      action: "click", x: 1, y: 2, button: "bogus" as "left", clicks: 1, windowId: 1001, delivery: "background",
    }, {}));
    expect(badButton.kind).toBe("invalid_argument");

    const key = planOf(win32ComputerUse.inputPlan({
      action: "key", keys: ["ctrl", "a"], windowId: 1001, delivery: "background",
    }, {}));
    expect(key.script).toContain("0x0100");
    expect(key.script).toContain("$bgVk = 65");
    expect(key.script).not.toContain("SendKeys");
  });
});

describe("linux X11 background capture and delivery plans", () => {
  it("requires import for background capture, refuses without window_id, and uses xdotool --window without dead markers", () => {
    const capture = planOf(linuxComputerUse.capturePlan({
      path: "/tmp/win.png", windowId: 77, delivery: "background",
    }, LINUX_ENV));
    expect(capture.script).toContain('import -window "$rolebox_capture_window_id"');
    expect(capture.requires).toContain("import");
    expect(capture.script).not.toContain("-window root");

    expect(refusalOf(linuxComputerUse.capturePlan({
      path: "/tmp/screen.png", delivery: "background",
    }, LINUX_ENV)).kind).toBe("background_unsupported");

    const type = planOf(linuxComputerUse.inputPlan({
      action: "type", text: "hello", windowId: 77, delivery: "background",
    }, LINUX_ENV));
    expect(type.argv).toEqual(["xdotool", "type", "--window", "77", "--delay", "12", "--", "hello"]);
    expect(type.backgroundFailureMarker).toBeUndefined();

    const key = planOf(linuxComputerUse.inputPlan({
      action: "key", keys: ["ctrl", "s"], windowId: 77, delivery: "background",
    }, LINUX_ENV));
    expect(key.argv).toEqual(["xdotool", "key", "--window", "77", "--clearmodifiers", "ctrl+s"]);

    const scroll = planOf(linuxComputerUse.inputPlan({
      action: "scroll", direction: "down", amount: 4, windowId: 77, delivery: "background",
    }, LINUX_ENV));
    expect(scroll.argv).toEqual(["xdotool", "click", "--window", "77", "--repeat", "4", "--delay", "20", "5"]);
  });

  it("refuses positioned host X11 pointer gestures as background_unsupported", () => {
    expect(refusalOf(linuxComputerUse.inputPlan({
      action: "click", x: 10, y: 20, button: "left", clicks: 1, windowId: 77, delivery: "background",
    }, LINUX_ENV))).toMatchObject({ kind: "background_unsupported" });
    expect(refusalOf(linuxComputerUse.inputPlan({
      action: "scroll", direction: "down", amount: 2, x: 10, y: 20, windowId: 77, delivery: "background",
    }, LINUX_ENV))).toMatchObject({ kind: "background_unsupported" });
  });
});

describe("delivery config fail-closed behavior and unified state machine", () => {
  it("resolves computerDelivery with override > env > project > global > default and fails closed on invalid values", () => {
    const worktree = makeWorktree();
    const globalPath = join(worktree, "global.yaml");
    const projectDir = join(worktree, ".rolebox");
    const projectPath = join(projectDir, "config.json");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(globalPath, "computerDelivery: background\n");
    writeFileSync(projectPath, JSON.stringify({ computerDelivery: "auto" }));

    expect(resolveComputerDelivery({ globalConfigPath: globalPath, projectConfigPath: join(worktree, "missing.json"), env: {} })).toEqual({ ok: true, mode: "background", source: "global" });
    expect(resolveComputerDelivery({ globalConfigPath: globalPath, projectConfigPath: projectPath, env: {} })).toEqual({ ok: true, mode: "auto", source: "project" });
    expect(resolveComputerDelivery({ globalConfigPath: globalPath, projectConfigPath: projectPath, env: { ROLEBOX_COMPUTER_DELIVERY: "background" } })).toEqual({ ok: true, mode: "background", source: "env" });
    expect(resolveComputerDelivery({ override: "foreground", globalConfigPath: globalPath, projectConfigPath: projectPath, env: { ROLEBOX_COMPUTER_DELIVERY: "background" } })).toEqual({ ok: true, mode: "foreground", source: "override" });

    // Typo in env var MUST fail closed instead of silently defaulting to foreground!
    const badEnv = resolveComputerDelivery({ env: { ROLEBOX_COMPUTER_DELIVERY: "backgorund" } });
    expect(badEnv.ok).toBe(false);

    // Invalid project config value MUST fail closed!
    writeFileSync(projectPath, JSON.stringify({ computerDelivery: "bogus" }));
    clearComputerDeliveryCache();
    const badProject = resolveComputerDelivery({ globalConfigPath: globalPath, projectConfigPath: projectPath, env: {} });
    expect(badProject.ok).toBe(false);

    // Malformed project JSON MUST fail closed!
    writeFileSync(projectPath, "{ not valid json");
    clearComputerDeliveryCache();
    const malformed = resolveComputerDelivery({ globalConfigPath: globalPath, projectConfigPath: projectPath, env: {} });
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.error).toContain("could not parse");
      expect(malformed.error).toContain("refusing to silently default to foreground");
    }
  });

  it("uses the shared workspace project path and invalidates the cached parse on file change", () => {
    const worktree = makeWorktree();
    const projectDir = join(worktree, ".rolebox");
    const projectPath = join(projectDir, "config.json");
    const globalPath = join(worktree, "global.yaml");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(globalPath, "computerDelivery: background\n");
    writeFileSync(projectPath, JSON.stringify({ computerDelivery: "auto" }));

    const sources = { workspaceDir: worktree, globalConfigPath: globalPath, env: {} };
    expect(resolveComputerDelivery(sources)).toEqual({ ok: true, mode: "auto", source: "project" });
    // Cached result stays stable while the file is unchanged.
    expect(resolveComputerDelivery(sources)).toEqual({ ok: true, mode: "auto", source: "project" });

    // Changing the file invalidates the mtime/size cache entry (no clear()).
    writeFileSync(projectPath, JSON.stringify({ computerDelivery: "foreground" }));
    expect(resolveComputerDelivery(sources)).toEqual(
      { ok: true, mode: "foreground", source: "project" },
    );

    // Invalid value fails closed and does not fall through to the global file.
    writeFileSync(projectPath, JSON.stringify({ computerDelivery: "bogus" }));
    const invalid = resolveComputerDelivery(sources);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error).toContain("invalid computerDelivery value");
      expect(invalid.error).toContain(projectPath);
    }

    // Non-object documents are rejected rather than treated as absent.
    writeFileSync(projectPath, JSON.stringify(["background"]));
    const nonObject = resolveComputerDelivery(sources);
    expect(nonObject.ok).toBe(false);
    if (!nonObject.ok) {
      expect(nonObject.error).toContain("not a valid config object");
    }
  });

  it("reports unreadable config files with the existing parse failure contract", () => {
    const worktree = makeWorktree();
    const projectAsDir = join(worktree, "project-config-dir");
    mkdirSync(projectAsDir);
    const result = resolveComputerDelivery({
      workspaceDir: worktree,
      projectConfigPath: projectAsDir,
      globalConfigPath: join(worktree, "missing.yaml"),
      env: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(`could not parse ${projectAsDir}`);
      expect(result.error).toContain("while checking computerDelivery");
    }
  });

  it("refuses computer_screenshot(delivery=background) without window_id and keeps identical dry_run schema for auto across screenshot and input", async () => {
    setPlatformForTest("darwin");
    const tools = createComputerTools();
    const ctx = makeContext(makeWorktree());

    // Strict background screenshot without window_id MUST refuse (never silently downgrade!)
    const bgShot = structured(await tools.computer_screenshot!.execute({ delivery: "background" }, ctx));
    expect(bgShot.output).toContain("Error:");
    expect(bgShot.metadata).toMatchObject({
      delivery: "background",
      effective_delivery: "background",
      background_unsupported: true,
    });

    // Unified auto dry_run schema for BOTH screenshot and click
    const autoShotDry = structured(await tools.computer_screenshot!.execute({ delivery: "auto", dry_run: true }, ctx));
    const autoShotJson = JSON.parse(autoShotDry.output);
    expect(autoShotJson).toMatchObject({
      delivery: "auto",
      background: { kind: "background_unsupported" },
      foreground_fallback: { argv: expect.any(Array) },
    });
    expect(autoShotDry.metadata).toMatchObject({
      delivery: "auto",
      effective_delivery: "foreground",
      fell_back: true,
      dry_run: true,
    });

    const autoClickDry = structured(await tools.computer_click!.execute({ x: 10, y: 10, delivery: "auto", dry_run: true }, ctx));
    const autoClickJson = JSON.parse(autoClickDry.output);
    expect(autoClickJson).toMatchObject({
      delivery: "auto",
      background: { kind: "background_unsupported" },
      foreground_fallback: { argv: expect.any(Array) },
    });
    expect(autoClickDry.metadata).toMatchObject({
      delivery: "auto",
      effective_delivery: "foreground",
      fell_back: true,
      dry_run: true,
    });
  });

  it("falls back to foreground in delivery=auto on backgroundFailureMarker, but never on permission or argument errors", async () => {
    setPlatformForTest("darwin");
    const calls: Array<string | undefined> = [];
    vi.spyOn(darwinComputerUse, "inputPlan").mockImplementation(req => {
      const delivery = "delivery" in req ? req.delivery : undefined;
      calls.push(delivery);
      if (delivery === "background") {
        return {
          argv: [process.execPath, "-e", "console.error('ROLEBOX_BACKGROUND_UNSUPPORTED: custom canvas has no AX control'); process.exit(1);"],
          windowsVerbatimArguments: false,
          requires: [process.execPath],
          driver: "osascript",
          backgroundFailureMarker: "ROLEBOX_BACKGROUND_UNSUPPORTED",
        };
      }
      return {
        argv: [process.execPath, "-e", "process.exit(0)"],
        windowsVerbatimArguments: false,
        requires: [process.execPath],
        driver: "osascript",
      };
    });

    const result = structured(await createComputerTools().computer_click!.execute(
      { x: 50, y: 60, window_id: 42, delivery: "auto", observe: false },
      makeContext(makeWorktree()),
    ));
    expect(calls).toEqual(["background", "foreground"]);
    expect(result.output).toContain("Fell back to foreground delivery");
    expect(result.metadata).toMatchObject({
      delivery: "auto",
      effective_delivery: "foreground",
      fell_back: true,
    });

    // Invalid key name in auto MUST NOT retry foreground!
    vi.restoreAllMocks();
    const badKey = structured(await createComputerTools().computer_key!.execute(
      { keys: ["F13"], window_id: 42, delivery: "auto", dry_run: true },
      makeContext(makeWorktree()),
    ));
    expect(badKey.output).toContain("Error:");
    expect(badKey.output).toContain("F13");
    expect(badKey.metadata).not.toHaveProperty("background_unsupported");
  });

  it("fails closed in tool execution when ROLEBOX_COMPUTER_DELIVERY has a typo", async () => {
    setPlatformForTest("darwin");
    process.env.ROLEBOX_COMPUTER_DELIVERY = "backgorund";
    const result = structured(await createComputerTools().computer_click!.execute(
      { x: 10, y: 20, observe: false },
      makeContext(makeWorktree()),
    ));
    expect(result.output).toContain("Error:");
    expect(result.output).toContain("ROLEBOX_COMPUTER_DELIVERY");
    expect(result.metadata).toMatchObject({ error: true });
  });
});
