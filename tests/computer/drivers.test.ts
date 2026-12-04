
/**
 * Per-OS computer-use plan builders.
 *
 * Every assertion below is about a plan built for a NAMED system, never about
 * this host: the builders are pure, so darwin, linux and win32 plans are all
 * exercised on whatever machine runs the suite. No plan is executed here.
 */

import { describe, expect, it } from "vitest";
import { darwinComputerUse } from "../../src/computer/drivers/darwin/index.ts";
import { isComputerPlan, planRefusalOf } from "../../src/computer/drivers/shared.ts";
import { linuxComputerUse } from "../../src/computer/drivers/linux/index.ts";
import { unsupportedComputerUse } from "../../src/computer/drivers/unsupported.ts";
import { win32ComputerUse } from "../../src/computer/drivers/win32/index.ts";
import type {
  ComputerCaptureRequest,
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
} from "../../src/platform/system/types.ts";

const CAPTURE: ComputerCaptureRequest = { path: "/tmp/rolebox-shot.png" };
const LINUX_ENV: NodeJS.ProcessEnv = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };

function planOf(built: ComputerPlanOrRefusal): ComputerPlan {
  if (!isComputerPlan(built)) throw new Error(`expected a plan, got the refusal: ${planRefusalOf(built)!.refusal}`);
  return built;
}

function refusalOf(built: ComputerPlanOrRefusal): string {
  if (isComputerPlan(built)) throw new Error(`expected a refusal, got the plan: ${built.argv.join(" ")}`);
  return planRefusalOf(built)!.refusal;
}

// ── darwin ───────────────────────────────────────────────────────────────────

describe("darwin computer-use plans", () => {
  it("captures the primary display with a mapped screencapture plan", () => {
    const plan = planOf(darwinComputerUse.capturePlan(CAPTURE, {}));
    expect(plan.argv.slice(0, 4)).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e"]);
    expect(plan.driver).toBe("screencapture");
    expect(plan.requires).toEqual(["/usr/bin/osascript", "/usr/sbin/screencapture"]);
    expect(plan.script).toContain("/usr/sbin/screencapture");
    expect(plan.script).toContain("CGImageSourceCreateImageAtIndex");
    expect(plan.script).not.toContain("SCScreenshotManager");
    expect(plan.permissionHint).toContain("Screen Recording");
  });

  it("captures a window, region or display with explicit target geometry", () => {
    expect(planOf(darwinComputerUse.capturePlan({ ...CAPTURE, windowId: 12345 }, {})).script).toContain('var target = {"windowId":12345}');
    expect(planOf(darwinComputerUse.capturePlan({ ...CAPTURE, region: { x: 10, y: 20, w: 300, h: 200 } }, {})).script).toContain('"region":{"x":10,"y":20,"w":300,"h":200}');
    expect(planOf(darwinComputerUse.capturePlan({ ...CAPTURE, display: 1 }, {})).script).toContain('var target = {"display":1}');
  });

  it("rounds a region to whole pixels and refuses a degenerate one", () => {
    expect(planOf(darwinComputerUse.capturePlan({ ...CAPTURE, region: { x: 10.4, y: 20.6, w: 300.2, h: 200.7 } }, {})).script).toContain('"region":{"x":10,"y":21,"w":300,"h":201}');
    expect(refusalOf(darwinComputerUse.capturePlan({ ...CAPTURE, region: { x: 0, y: 0, w: 0, h: 10 } }, {}))).toContain("at least one pixel");
  });

  it("refuses two capture targets at once instead of picking one", () => {
    const refusal = refusalOf(darwinComputerUse.capturePlan({ ...CAPTURE, windowId: 7, region: { x: 0, y: 0, w: 5, h: 5 } }, {}));
    expect(refusal).toContain("not both");
    expect(refusalOf(darwinComputerUse.capturePlan({ ...CAPTURE, windowId: 7, display: 1 }, {}))).toContain("does not select a display");
    expect(refusalOf(darwinComputerUse.capturePlan({ ...CAPTURE, windowId: -3 }, {}))).toContain("positive whole number");
  });

  it("refuses a region together with a display, and a display macOS does not number", () => {
    const both = refusalOf(
      darwinComputerUse.capturePlan({ ...CAPTURE, region: { x: 0, y: 0, w: 5, h: 5 }, display: 2 }, {}),
    );
    expect(both).toContain("global screen coordinates");
    expect(both).toContain("pass region or display, not both");

    // macOS counts displays from 1; 0 is not a display it will accept.
    expect(refusalOf(darwinComputerUse.capturePlan({ ...CAPTURE, display: 0 }, {}))).toContain("counts displays from 1");
    expect(planOf(darwinComputerUse.capturePlan({ ...CAPTURE, display: 1 }, {})).script).toContain('"display":1');
  });

  it("clicks and moves through native Quartz events without external helpers", () => {
    const click: ComputerInputRequest = { action: "click", x: 100, y: 200, button: "left", clicks: 1 };
    const left = planOf(darwinComputerUse.inputPlan(click, {}));
    expect(left.argv[0]).toBe("/usr/bin/osascript");
    expect(left.script).toContain("var x = 100, y = 200, clicks = 1;");
    expect(left.script).toContain("mouseDownType = $.kCGEventLeftMouseDown, mouseUpType = $.kCGEventLeftMouseUp");
    expect(left.script).toContain("postMouse(mouseDownType, x, y, mouseButton, i)");
    expect(left.script).toContain("postMouse(mouseUpType, x, y, mouseButton, i)");
    expect(left.driver).toBe("osascript");

    const double = planOf(darwinComputerUse.inputPlan({ ...click, clicks: 2 }, {}));
    expect(double.script).toContain("var x = 100, y = 200, clicks = 2;");
    expect(double.script).toContain("i <= clicks");
    expect(double.script).toContain("kCGMouseEventClickState");

    const right = planOf(darwinComputerUse.inputPlan({ ...click, button: "right" }, {}));
    expect(right.script).toContain("var mouseButton = $.kCGMouseButtonRight, mouseDownType = $.kCGEventRightMouseDown, mouseUpType = $.kCGEventRightMouseUp;");
    expect(right.requires).toEqual(["/usr/bin/osascript"]);
    expect(right.cleanupPlan?.script).toContain("kCGEventRightMouseUp");

    const middle = planOf(darwinComputerUse.inputPlan({ ...click, button: "middle", clicks: 2 }, {}));
    expect(middle.script).toContain("var mouseButton = $.kCGMouseButtonCenter, mouseDownType = $.kCGEventOtherMouseDown, mouseUpType = $.kCGEventOtherMouseUp;");
    expect(middle.script).toContain("i <= clicks");

    const move = planOf(darwinComputerUse.inputPlan({ action: "move", x: 4, y: 5 }, {}));
    expect(move.script).toContain("var x = 4, y = 5;");
    expect(move.script).toContain("postMouse($.kCGEventMouseMoved, x, y)");
    expect(move.requires).toEqual(["/usr/bin/osascript"]);
  });

  it("plans window-targeted gestures with verified focus", () => {
    for (const request of [
      { action: "click", x: 1, y: 2, button: "left", clicks: 1, windowId: 9 },
      { action: "type", text: "hi", windowId: 9 },
      { action: "key", keys: ["Return"], windowId: 9 },
    ] satisfies ComputerInputRequest[]) {
      const plan = planOf(darwinComputerUse.inputPlan(request, {}));
      expect(plan.script).toContain("targetId = 9");
      expect(plan.script).toContain("AXFocusedWindow");
    }
  });

  it("types Unicode text through Quartz and presses Return for newlines", () => {
    const plan = planOf(darwinComputerUse.inputPlan({ action: "type", text: 'a"b\\c\n中文🧪' }, {}));
    expect(plan.argv.slice(0, 4)).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e"]);
    expect(plan.script).toContain("CGEventKeyboardSetUnicodeString");
    expect(plan.script).toContain(`var segments = ${JSON.stringify(['a"b\\c', 36, '中文🧪'])};`);
    expect(plan.script).not.toContain("keystroke");
    expect(refusalOf(darwinComputerUse.inputPlan({ action: "type", text: "" }, {}))).toContain("non-empty text");
  });

  it("presses keys with System Events modifiers and key codes", () => {
    const combo = planOf(darwinComputerUse.inputPlan({ action: "key", keys: ["cmd", "shift", "t"] }, {}));
    expect(combo.script).toBe('tell application "System Events" to keystroke "t" using {command down, shift down}');
    const named = planOf(darwinComputerUse.inputPlan({ action: "key", keys: ["Return"] }, {}));
    expect(named.script).toBe('tell application "System Events" to key code 36');
    expect(refusalOf(darwinComputerUse.inputPlan({ action: "key", keys: ["t", "Return"] }, {}))).toContain("not a modifier");
    expect(refusalOf(darwinComputerUse.inputPlan({ action: "key", keys: ["F13"] }, {}))).toContain("no key named");
    expect(refusalOf(darwinComputerUse.inputPlan({ action: "key", keys: ["cmd"] }, {}))).toContain("cannot be the key of a press");
  });

  it("lists windows from the window server, passing the app filter as argv and never as script text", () => {
    const plan = planOf(darwinComputerUse.inputPlan({ action: "windows" }, {}));
    // -l JavaScript: the listing is JXA, and the script is one argv element of
    // its own, so the plan carries it both as argv and as `script`.
    expect(plan.argv).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e", plan.script!]);
    expect(plan.script).toContain("ObjC.import('CoreGraphics')");
    // The filter arrives in run(argv) and is never interpolated into the script.
    expect(plan.script).toContain("function run(argv)");
    expect(plan.script).toContain("String(argv[0]).toLowerCase()");
    expect(plan.script).toContain("CGWindowListCopyWindowInfo");
    expect(plan.script).toContain("kCGWindowListOptionOnScreenOnly");
    expect(plan.script).toContain("kCGWindowListExcludeDesktopElements");
    // Only layer 0 is a window: the desktop picture, menu bar and Dock are not.
    expect(plan.script).toContain("kCGWindowLayer");
    // The id is read where macOS keeps it, so it is a real CGWindowID.
    expect(plan.script).toContain("kCGWindowNumber");
    // The bridge returns CFArrayRef's count as a string, so it is coerced
    // rather than type-checked: a bare typeof check never passes there.
    expect(plan.script).toContain("Number(list.count)");
    // Not System Events, and no window attribute that current macOS lacks.
    expect(plan.script).not.toContain("System Events");
    expect(plan.script).not.toContain("AXWindowNumber");
    expect(plan.driver).toBe("osascript");
    expect(plan.requires).toEqual(["/usr/bin/osascript"]);
    expect(plan.windowsVerbatimArguments).toBe(false);
    // Listing windows is not input, so it asks for no Accessibility grant —
    // only for Screen Recording, and only for the title column.
    expect(plan.permissionHint).toContain("no Accessibility grant");
    expect(plan.permissionHint).not.toContain("Privacy & Security > Accessibility");
    expect(plan.permissionHint).toContain("window server");
    expect(plan.permissionHint).toContain("Screen Recording");

    // A filter is the trailing argv element the script reads, never script text.
    const filtered = planOf(darwinComputerUse.inputPlan({ action: "windows", app: "Safari" }, {}));
    expect(filtered.argv).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e", plan.script!, "Safari"]);
    expect(filtered.script).toBe(plan.script);
    // The app name is never script text, so a quoted name needs no escaping.
    expect(filtered.script).not.toContain("Safari");
    // Case-insensitive substring of the owner name, and a filter that matches
    // nothing is an error naming it rather than an empty list.
    expect(filtered.script).toContain("toLowerCase().indexOf(filter)");
    expect(filtered.script).toContain("no visible window belongs to a process whose name contains");
  });

  it("probes this process's own TCC Accessibility trust with one JXA script", () => {
    const probe = planOf(darwinComputerUse.permissionProbe());
    // The argv carries the script as its own `-e` argument, so what the dry run
    // reports is exactly what `osascript -l JavaScript` runs.
    expect(probe.argv).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e", probe.script!]);
    expect(probe.driver).toBe("osascript");
    expect(probe.requires).toEqual(["/usr/bin/osascript"]);
    expect(probe.script).toContain("AXIsProcessTrusted");
    // The false-positive root cause: the global System Events UI-scripting
    // preference is NOT the calling process's TCC trust and must not be read.
    expect(probe.script).not.toContain("UI elements enabled");
    // Exactly one machine token, and the token the verdict validates.
    expect(probe.script).toContain("'granted'");
    expect(probe.script).toContain("'not granted'");
    expect(probe.permissionHint).toContain("Accessibility");
    // The driver declares that its probe output is a token to validate.
    expect(darwinComputerUse.readsProbeOutput).toBe(true);
  });

  it("builds a prompt plan that asks TCC to show its Accessibility dialog", () => {
    const prompt = planOf(darwinComputerUse.permissionPrompt!());
    expect(prompt.argv).toEqual(["/usr/bin/osascript", "-l", "JavaScript", "-e", prompt.script!]);
    expect(prompt.driver).toBe("osascript");
    expect(prompt.requires).toEqual(["/usr/bin/osascript"]);
    expect(prompt.script).toContain("AXIsProcessTrustedWithOptions");
    expect(prompt.script).toContain("kAXTrustedCheckOptionPrompt");
    // The prompt must not fall back to the no-options read: `AXIsProcessTrusted`
    // followed by `(` is the call that cannot show the system dialog.
    expect(prompt.script).not.toContain("AXIsProcessTrusted()");
    expect(prompt.script).not.toContain("dictionaryWithObjectForDictionaryKey");
    expect(prompt.script).toContain("'granted'");
    expect(prompt.script).toContain("'not granted'");
    expect(prompt.permissionHint).toContain("Accessibility");
  });
});

// ── linux ────────────────────────────────────────────────────────────────────

describe("linux computer-use plans", () => {
  it("captures the X11 root window through import, with a scrot fallback in the script", () => {
    const plan = planOf(linuxComputerUse.capturePlan(CAPTURE, LINUX_ENV));
    expect(plan.argv[0]).toBe("/bin/sh");
    expect(plan.driver).toBe("import");
    expect(plan.script).toContain("import -window root -crop");
    expect(plan.script).toContain("'/tmp/rolebox-shot.png'");
    expect(plan.script).toContain("scrot -o");
    expect(plan.script).toContain("exit 127");
    expect(plan.requires).toEqual(["/bin/sh", "xrandr", "awk"]);
  });

  it("crops exact region, window or monitor bounds on the current X11 screen", () => {
    const region = planOf(linuxComputerUse.capturePlan({ ...CAPTURE, region: { x: 10, y: 20, w: 300, h: 200 } }, LINUX_ENV));
    expect(region.script).toContain("rectangle='10 20 300 200'");
    const window = planOf(linuxComputerUse.capturePlan({ ...CAPTURE, windowId: 42 }, LINUX_ENV));
    expect(window.script).toContain("xdotool getwindowgeometry --shell 42");
    expect(window.script).toContain("scrot -o -a");
    const display = planOf(linuxComputerUse.capturePlan({ ...CAPTURE, display: 1 }, LINUX_ENV));
    expect(display.script).toContain("xrandr --listactivemonitors");
    expect(display.script).toContain("-v wanted=1");
    expect(display.script).not.toContain("env DISPLAY=");
  });

  it("refuses a Wayland session for capture and for input", () => {
    const waylandEnv: NodeJS.ProcessEnv = { XDG_SESSION_TYPE: "wayland" };
    expect(refusalOf(linuxComputerUse.capturePlan(CAPTURE, waylandEnv))).toContain("Wayland session");
    expect(refusalOf(linuxComputerUse.inputPlan({ action: "move", x: 1, y: 2 }, waylandEnv))).toContain("drives X11 only");
    expect(refusalOf(linuxComputerUse.inputPlan({ action: "click", x: 1, y: 2, button: "left", clicks: 1 }, { WAYLAND_DISPLAY: "wayland-0" }))).toContain("Wayland");
    expect(planOf(linuxComputerUse.capturePlan(CAPTURE, LINUX_ENV)).driver).toBe("import");
  });

  it("drives input with xdotool argv — no shell, so typed text is never re-parsed", () => {
    const click = planOf(linuxComputerUse.inputPlan({ action: "click", x: 100, y: 200, button: "left", clicks: 1 }, LINUX_ENV));
    expect(click.argv).toEqual(["xdotool", "mousemove", "--sync", "--", "100", "200", "click", "1"]);

    const doubleRight = planOf(linuxComputerUse.inputPlan({ action: "click", x: 100, y: 200, button: "right", clicks: 2, windowId: 42 }, LINUX_ENV));
    expect(doubleRight.script).toContain("xdotool windowactivate --sync 42");
    expect(doubleRight.argv.slice(4)).toEqual([
      "xdotool", "mousemove", "--sync", "--", "100", "200",
      "click", "--repeat", "2", "--delay", "100", "3",
    ]);

    const move = planOf(linuxComputerUse.inputPlan({ action: "move", x: 1, y: 2 }, LINUX_ENV));
    expect(move.argv).toEqual(["xdotool", "mousemove", "--sync", "--", "1", "2"]);

    const type = planOf(linuxComputerUse.inputPlan({ action: "type", text: "$(rm -rf /) 'quoted'" }, LINUX_ENV));
    expect(type.argv).toEqual(["xdotool", "type", "--delay", "12", "--", "$(rm -rf /) 'quoted'"]);

    const key = planOf(linuxComputerUse.inputPlan({ action: "key", keys: ["ctrl", "shift", "t"] }, LINUX_ENV));
    expect(key.argv).toEqual(["xdotool", "key", "--clearmodifiers", "ctrl+shift+t"]);
    expect(planOf(linuxComputerUse.inputPlan({ action: "key", keys: ["Return"] }, LINUX_ENV)).argv).toEqual([
      "xdotool", "key", "--clearmodifiers", "Return",
    ]);
    expect(planOf(linuxComputerUse.inputPlan({ action: "key", keys: ["cmd", "c"] }, LINUX_ENV)).argv).toEqual([
      "xdotool", "key", "--clearmodifiers", "super+c",
    ]);
    expect(refusalOf(linuxComputerUse.inputPlan({ action: "key", keys: ["t", "Return"] }, LINUX_ENV))).toContain("not a modifier");
  });

  it("lists windows with an xdotool search loop", () => {
    const plan = planOf(linuxComputerUse.inputPlan({ action: "windows" }, LINUX_ENV));
    expect(plan.script).toContain("xdotool search --onlyvisible --name ''");
    expect(plan.script).toContain("xdotool getwindowname");
    const filtered = planOf(linuxComputerUse.inputPlan({ action: "windows", app: "fire fox" }, LINUX_ENV));
    expect(filtered.script).toContain("--name 'fire fox'");
  });

  it("probes the session type and the helper inside the script", () => {
    const probe = planOf(linuxComputerUse.permissionProbe());
    expect(probe.driver).toBe("xdotool");
    expect(probe.script).toContain("XDG_SESSION_TYPE");
    expect(probe.script).toContain("command -v xdotool");
    expect(probe.requires).toEqual(["/bin/sh"]);
  });
  it("keeps a successful exit as the grant, so its prose is never token-read", () => {
    expect(linuxComputerUse.readsProbeOutput).toBeUndefined();
    expect(linuxComputerUse.permissionPrompt).toBeUndefined();
  });
});

// ── win32 ────────────────────────────────────────────────────────────────────

describe("win32 computer-use plans", () => {
  it("captures through PowerShell System.Drawing, quoting the path", () => {
    const plan = planOf(win32ComputerUse.capturePlan({ path: "C:\\Users\\o'brien\\shot.png" }, {}));
    expect(plan.argv[0]).toBe("powershell");
    expect(plan.argv).toContain("-STA");
    expect(plan.requires).toEqual(["powershell"]);
    expect(plan.script).toContain("Where-Object { $_.primary }");
    expect(plan.script).toContain("$capturePath = 'C:\\Users\\o''brien\\shot.png'");
    expect(plan.script).toContain("$bitmap.Save($capturePath,");
    expect(plan.script).toContain("CopyFromScreen");
  });

  it("captures one display, one region or one window", () => {
    const display = planOf(win32ComputerUse.capturePlan({ ...CAPTURE, display: 2 }, {}));
    expect(display.script).toContain("EnumDisplayMonitors");
    expect(display.script).toContain("$display = $displays[2]");
    const region = planOf(win32ComputerUse.capturePlan({ ...CAPTURE, region: { x: 10, y: 20, w: 300, h: 200 } }, {}));
    expect(region.script).toContain("x = 10; y = 20; w = 300; h = 200");
    const window = planOf(win32ComputerUse.capturePlan({ ...CAPTURE, windowId: 66000 }, {}));
    expect(window.script).toContain("GetWindowRect");
    expect(window.script).toContain("[IntPtr]66000");
    expect(refusalOf(win32ComputerUse.capturePlan({ ...CAPTURE, windowId: 66000, region: { x: 0, y: 0, w: 5, h: 5 } }, {}))).toContain("not both");
    expect(refusalOf(win32ComputerUse.capturePlan({ ...CAPTURE, region: { x: 0, y: 0, w: 0, h: 5 } }, {}))).toContain("at least one pixel");
  });

  it("clicks and moves with mouse_event through the UI thread", () => {
    const left = planOf(win32ComputerUse.inputPlan({ action: "click", x: 10, y: 20, button: "left", clicks: 1 }, {}));
    expect(left.script).toContain("SetCursorPos(10, 20)");
    expect(left.script).toContain("mouse_event(0x0002");
    expect(left.script).toContain("mouse_event(0x0004");
    const rightDouble = planOf(win32ComputerUse.inputPlan({ action: "click", x: 1, y: 2, button: "right", clicks: 2 }, {}));
    expect(rightDouble.script?.match(/mouse_event\(0x0008/g)?.length).toBe(2);
    const middle = planOf(win32ComputerUse.inputPlan({ action: "click", x: 1, y: 2, button: "middle", clicks: 1 }, {}));
    expect(middle.script).toContain("mouse_event(0x0020");
    const move = planOf(win32ComputerUse.inputPlan({ action: "move", x: 7, y: 8 }, {}));
    expect(move.script).toContain("SetCursorPos(7, 8)");
    const targeted = planOf(win32ComputerUse.inputPlan({ action: "click", x: 1, y: 2, button: "left", clicks: 1, windowId: 5 }, {}));
    expect(targeted.script).toContain("[IntPtr]5");
    expect(targeted.script).toContain("GetForegroundWindow()");
  });

  it("types and presses keys through SendKeys with its syntax escaped", () => {
    const typed = planOf(win32ComputerUse.inputPlan({ action: "type", text: "a+b{c}(d)\ne\tf" }, {}));
    expect(typed.script).toContain("SendWait('a{+}b{{}c{}}{(}d{)}{ENTER}e{TAB}f')");
    const combo = planOf(win32ComputerUse.inputPlan({ action: "key", keys: ["ctrl", "shift", "t"] }, {}));
    expect(combo.script).toContain("SendWait('^+t')");
    expect(planOf(win32ComputerUse.inputPlan({ action: "key", keys: ["Return"] }, {})).script).toContain("SendWait('{ENTER}')");
    expect(refusalOf(win32ComputerUse.inputPlan({ action: "key", keys: ["win", "e"] }, {}))).toContain("Windows key");
    expect(refusalOf(win32ComputerUse.inputPlan({ action: "key", keys: ["ctrl", "Nope"] }, {}))).toContain("no key named");
  });

  it("lists each visible top-level window, including multiple windows per process", () => {
    const plan = planOf(win32ComputerUse.inputPlan({ action: "windows" }, {}));
    expect(plan.script).toContain("Get-Process");
    expect(plan.script).toContain("EnumWindows");
    expect(plan.script).not.toContain("MainWindowHandle");
    const filtered = planOf(win32ComputerUse.inputPlan({ action: "windows", app: "note" }, {}));
    expect(filtered.script).toContain("$ownerName -like '*note*'");
  });

  it("probes whether the session is interactive", () => {
    const probe = planOf(win32ComputerUse.permissionProbe());
    expect(probe.script).toContain("UserInteractive");
    expect(probe.driver).toBe("powershell");
  });
  it("keeps a successful exit as the grant, so its prose is never token-read", () => {
    expect(win32ComputerUse.readsProbeOutput).toBeUndefined();
    expect(win32ComputerUse.permissionPrompt).toBeUndefined();
  });
});

// ── purity and the unsupported system ────────────────────────────────────────

describe("plan builders", () => {
  it("are pure: the same request yields the same plan, whatever the host environment", () => {
    const request: ComputerInputRequest = { action: "click", x: 3, y: 4, button: "left", clicks: 1 };
    const first = planOf(linuxComputerUse.inputPlan(request, { XDG_SESSION_TYPE: "x11" }));
    const second = planOf(linuxComputerUse.inputPlan(request, { XDG_SESSION_TYPE: "x11", EXTRA: "ignored" }));
    expect(second).toEqual(first);
    expect(planOf(darwinComputerUse.inputPlan(request, {}))).toEqual(planOf(darwinComputerUse.inputPlan(request, { WAYLAND_DISPLAY: "x" })));
    expect(planOf(win32ComputerUse.capturePlan(CAPTURE, {}))).toEqual(planOf(win32ComputerUse.capturePlan(CAPTURE, {})));
  });

  it("declare the helpers they call, so the executor can refuse a missing one", () => {
    expect(darwinComputerUse.requiredBinaries).toEqual(["/usr/bin/osascript", "/usr/sbin/screencapture"]);
    expect(linuxComputerUse.requiredBinaries).toContain("xdotool");
    expect(win32ComputerUse.requiredBinaries).toEqual(["powershell"]);
    for (const facts of [darwinComputerUse, linuxComputerUse, win32ComputerUse]) {
      expect(facts.supported).toBe(true);
      expect(facts.installHint.length).toBeGreaterThan(0);
    }
  });

  it("refuse an unlisted platform by name instead of inventing a driver", () => {
    const facts = unsupportedComputerUse("posix", "POSIX (unlisted platform)");
    expect(facts.supported).toBe(false);
    expect(facts.refusal).toContain("posix");
    expect(facts.refusal).toContain("macOS");
  });
});
