/**
 * macOS computer-use driver — pure plans executed through the built-in osascript.
 * screencapture captures windows or global screen rectangles with geometry
 * verified before and after capture. A display is selected by its current bounds.
 *
 * A capture and the input that follows it are in different coordinate spaces:
 * images use raster pixels, while input uses screen points. Window captures
 * omit shadows and preserve the native raster. Rectangle captures compose
 * individual display intersections into a canvas sized to the logical extent.
 * Screenshot geometry and raster dimensions define the conversion to screen points.
 *
 * Key combinations use `/usr/bin/osascript` driving System Events through
 * `keystroke` and `key code`. macOS grants that only to a process the user has
 * trusted with Accessibility, and scripting System Events needs its own
 * Automation grant on top, which is why every input plan carries
 * {@link ComputerPlan.permissionHint}.
 *
 * Window enumeration is the one command here that does not touch System Events:
 * it runs `osascript -l JavaScript` against the window server's own list, so the
 * ids it prints are the native CGWindowIDs used by capture and focus and it needs
 * no Accessibility grant. A window title macOS withholds prints as an empty
 * column.
 *
 * Pointer movement, clicks, text input, scrolling and dragging use Quartz events
 * through JXA. Clicks send actual mouse events, including to custom views that
 * have no Accessibility press action. Focusing a window matches its window-server
 * identity to one unambiguous Accessibility window.
 *
 * Everything here is a pure function of its request: no builder reads this
 * host, so every plan is exercisable anywhere through `setPlatformForTest`.
 */

import type {
  ComputerCaptureRequest,
  ComputerCaptureGuard,
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
  SupportedComputerUse,
} from "../../../platform/system/types.ts";
import {
  BACKGROUND_FAILURE_MARKER,
  REGION_REFUSAL,
  backgroundRefusal,
  isComputerPlan,
  usableWindowId,
  wholeRegion,
} from "../shared.ts";
import { DARWIN_GEOMETRY_SCRIPT, darwinCaptureGuardScript, darwinCaptureScript } from "./geometry.ts";

import {
  DARWIN_DISPLAYS_SCRIPT, DARWIN_FOCUS_SCRIPT, DARWIN_QUARTZ_INPUT_SCRIPT as QUARTZ_INPUT_SCRIPT, DARWIN_MOUSE_RELEASE_SCRIPT,
  DARWIN_CLICK_SCRIPT, DARWIN_MOVE_SCRIPT, DARWIN_SCROLL_SCRIPT, DARWIN_DRAG_SCRIPT, DARWIN_TYPE_SCRIPT,
  DARWIN_WINDOWS_SCRIPT, DARWIN_ACCESSIBILITY_PROBE_SCRIPT, DARWIN_ACCESSIBILITY_PROMPT_SCRIPT,
  DARWIN_CAPTURE_PERMISSION_PROBE_SCRIPT, DARWIN_CAPTURE_PERMISSION_PROMPT_SCRIPT, DARWIN_PERMISSION_RESULT_SCRIPT,
  DARWIN_BACKGROUND_TARGET_SCRIPT, DARWIN_BACKGROUND_CLICK_SCRIPT, DARWIN_BACKGROUND_TYPE_SCRIPT,
  DARWIN_BACKGROUND_KEY_SCRIPT, DARWIN_BACKGROUND_SCROLL_SCRIPT,
} from "./native-scripts.ts";

const OSASCRIPT = "/usr/bin/osascript";

/** Remediation for a reported macOS privacy denial. */
const INPUT_PERMISSION_HINT =
  "macOS gives input control only to a process the user has trusted with Accessibility (System Settings > Privacy & Security > Accessibility) to synthesize input and with Automation for System Events (System Settings > Privacy & Security > Automation) to script it. Approve the application launching the host and restart it if required. Automation remains a separate grant; computer_permissions cannot grant it automatically.";

const SCREEN_RECORDING_HINT =
  "macOS needs Screen Recording permission for native screenshots (System Settings > Privacy & Security > Screen Recording); grant it to the application launching the host and restart it if required.";

const QUARTZ_PERMISSION_HINT =
  "macOS needs Accessibility permission for input events (System Settings > Privacy & Security > Accessibility); grant it to the process that launched the host and restart that process.";

/**
 * Appended to every failure of the window listing. It is the one macOS plan
 * that needs no privacy grant at all: listing windows is not input.
 */
const WINDOW_LIST_PERMISSION_HINT =
  "the macOS window list comes from the window server and needs no Accessibility grant; the title column is empty when macOS withholds window names (control that under System Settings > Privacy & Security > Screen Recording).";

/** Quote one string as an AppleScript literal: backslash and quote escaped. */
export function escapeAppleScript(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

// ── Keys ─────────────────────────────────────────────────────────────────────

/** System Events modifier names, keyed by the names a caller may pass. */
const MODIFIERS: Record<string, string> = {
  cmd: "command down",
  command: "command down",
  shift: "shift down",
  alt: "option down",
  option: "option down",
  ctrl: "control down",
  control: "control down",
};

/** macOS virtual key codes for the keys that have no single-character name. */
const KEY_CODES: Record<string, number> = {
  return: 36,
  enter: 76,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 51,
  forwarddelete: 117,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  home: 115,
  end: 119,
  pageup: 116,
  pagedown: 121,
  help: 114,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

/** macOS ANSI virtual key codes for single ASCII characters (used by background CGEvent key presses). */
const CHAR_KEY_CODES: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15,
  y: 16, t: 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
  "-": 27, "8": 28, "0": 29, "]": 30, o: 31, u: 32, "[": 33, i: 34, p: 35, l: 37, j: 38, "'": 39,
  k: 40, ";": 41, "\\": 42, ",": 43, "/": 44, n: 45, m: 46, ".": 47, "`": 50, " ": 49,
};

/** Quartz CGEventFlags masks for background key presses. */
const CG_MODIFIER_FLAGS: Record<string, number> = {
  cmd: 0x00100000,
  command: 0x00100000,
  shift: 0x00020000,
  alt: 0x00080000,
  option: 0x00080000,
  ctrl: 0x00040000,
  control: 0x00040000,
};

type KeyPress = {
  readonly statement: string;
  readonly javaScript: string;
  readonly keyCode: number | null;
  readonly keyChar: string | null;
  readonly modifierFlags: number;
} | { readonly refusal: string };

/**
 * Turn one key list into the System Events statement that presses it.
 *
 * The list is modifiers first and exactly one final key — `["cmd", "shift",
 * "t"]` — because that is what a keystroke IS; a second normal key is refused
 * rather than serialized into a combination that would type something else.
 */
function keyPress(keys: readonly string[]): KeyPress {
  const parts = keys.map(key => key.trim()).filter(key => key.length > 0);
  if (parts.length === 0) return { refusal: 'computer_key needs at least one key name, such as ["cmd", "shift", "t"].' };

  const final = parts[parts.length - 1];
  const modifiers: string[] = [];
  let modifierFlags = 0;
  for (const name of parts.slice(0, -1)) {
    const lowerMod = name.toLowerCase();
    const modifier = MODIFIERS[lowerMod];
    if (modifier === undefined) {
      return {
        refusal: `"${name}" is not a modifier, and only the last key of a press may be a normal key (modifiers: cmd, shift, alt, ctrl).`,
      };
    }
    modifiers.push(modifier);
    modifierFlags |= CG_MODIFIER_FLAGS[lowerMod] ?? 0;
  }
  const using = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";
  const options = modifiers.length > 0 ? `, {using: ${JSON.stringify(modifiers)}}` : "";
  const lower = final.toLowerCase();
  const code = KEY_CODES[lower];
  if (code !== undefined) return {
    statement: `key code ${code}${using}`,
    javaScript: `Application('System Events').keyCode(${code}${options});`,
    keyCode: code,
    keyChar: null,
    modifierFlags,
  };
  if (MODIFIERS[lower] !== undefined) {
    return { refusal: `"${final}" is a modifier and cannot be the key of a press; put modifiers first and end with a normal key.` };
  }
  if (final.length === 1) {
    const charCode = CHAR_KEY_CODES[lower];
    return {
      statement: `keystroke "${escapeAppleScript(final)}"${using}`,
      javaScript: `Application('System Events').keystroke(${JSON.stringify(final)}${options});`,
      keyCode: charCode ?? null,
      keyChar: final,
      modifierFlags,
    };
  }
  return {
    refusal: `macOS has no key named "${final}"; pass a single character or one of ${Object.keys(KEY_CODES).join(", ")}.`,
  };
}

// ── Plans ────────────────────────────────────────────────────────────────────

function osascriptPlan(script: string): ComputerPlan {
  return {
    argv: [OSASCRIPT, "-e", script],
    windowsVerbatimArguments: false,
    script,
    requires: [OSASCRIPT],
    driver: "osascript",
    permissionHint: INPUT_PERMISSION_HINT,
  };
}

function javaScriptPlan(script: string, permissionHint?: string): ComputerPlan {
  return {
    argv: [OSASCRIPT, "-l", "JavaScript", "-e", script],
    windowsVerbatimArguments: false,
    script,
    requires: [OSASCRIPT],
    driver: "osascript",
    ...(permissionHint === undefined ? {} : { permissionHint }),
  };
}

function displayListingPlan(): ComputerPlan {
  return javaScriptPlan([
    DARWIN_GEOMETRY_SCRIPT,
    DARWIN_DISPLAYS_SCRIPT,
  ].join("\n"));
}

function focusPlan(windowId: number): ComputerPlanOrRefusal {
  if (!usableWindowId(windowId)) return "a window id must be a positive whole number (macOS window numbers come from computer_windows).";
  return javaScriptPlan([
    `var targetId = ${windowId};`,
    DARWIN_FOCUS_SCRIPT,
  ].join("\n"), INPUT_PERMISSION_HINT);
}

function mouseReleasePlan(button: string, up: string): ComputerPlan {
  return javaScriptPlan([
    QUARTZ_INPUT_SCRIPT,
    `var mouseUpType = $.${up}, mouseButton = $.${button};`,
    DARWIN_MOUSE_RELEASE_SCRIPT,
  ].join("\n"), QUARTZ_PERMISSION_HINT);
}

function clickPlan(request: Extract<ComputerInputRequest, { action: "click" }>): ComputerPlanOrRefusal {
  const x = Math.round(request.x);
  const y = Math.round(request.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return "click coordinates must be finite numbers.";
  if (request.clicks !== 1 && request.clicks !== 2) return "clicks must be 1 or 2.";
  const buttons = {
    left: ["kCGMouseButtonLeft", "kCGEventLeftMouseDown", "kCGEventLeftMouseUp"],
    right: ["kCGMouseButtonRight", "kCGEventRightMouseDown", "kCGEventRightMouseUp"],
    middle: ["kCGMouseButtonCenter", "kCGEventOtherMouseDown", "kCGEventOtherMouseUp"],
  } as const;
  const events = buttons[request.button];
  if (events === undefined) return "click button must be left, right or middle.";
  const [button, down, up] = events;
  const click = javaScriptPlan([
    QUARTZ_INPUT_SCRIPT,
    `var x = ${x}, y = ${y}, clicks = ${request.clicks};`,
    `var mouseButton = $.${button}, mouseDownType = $.${down}, mouseUpType = $.${up};`,
    DARWIN_CLICK_SCRIPT,
  ].join("\n"), QUARTZ_PERMISSION_HINT);
  return { ...click, cleanupPlan: mouseReleasePlan(button, up) };
}

function movePlan(request: Extract<ComputerInputRequest, { action: "move" }>): ComputerPlanOrRefusal {
  const x = Math.round(request.x);
  const y = Math.round(request.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return "pointer coordinates must be finite numbers.";
  return javaScriptPlan([
    QUARTZ_INPUT_SCRIPT,
    `var x = ${x}, y = ${y};`,
    DARWIN_MOVE_SCRIPT,
  ].join("\n"), QUARTZ_PERMISSION_HINT);
}

function scrollPlan(request: Extract<ComputerInputRequest, { action: "scroll" }>): ComputerPlanOrRefusal {
  if (!["up", "down", "left", "right"].includes(request.direction)) return "scroll direction must be up, down, left or right.";
  if (!Number.isInteger(request.amount) || request.amount < 1 || request.amount > 100) return "scroll amount must be a whole number from 1 to 100 wheel ticks.";
  if ((request.x === undefined) !== (request.y === undefined)) return "scroll coordinates must include both x and y.";
  let point: { x: number; y: number } | null = null;
  if (request.x !== undefined && request.y !== undefined) {
    if (!Number.isFinite(request.x) || !Number.isFinite(request.y)) return "scroll coordinates must be finite numbers.";
    point = { x: Math.round(request.x), y: Math.round(request.y) };
  }
  const vertical = request.direction === "up" ? request.amount : request.direction === "down" ? -request.amount : 0;
  const horizontal = request.direction === "left" ? request.amount : request.direction === "right" ? -request.amount : 0;
  return javaScriptPlan([
    QUARTZ_INPUT_SCRIPT,
    `var scrollPoint = ${JSON.stringify(point)};`,
    `var vertical = ${vertical}, horizontal = ${horizontal};`,
    DARWIN_SCROLL_SCRIPT,
  ].join("\n"), QUARTZ_PERMISSION_HINT);
}

function dragPlan(request: Extract<ComputerInputRequest, { action: "drag" }>): ComputerPlanOrRefusal {
  const coordinates = [request.fromX, request.fromY, request.toX, request.toY];
  if (!coordinates.every(Number.isFinite)) return "drag coordinates must be finite numbers.";
  if (!Number.isInteger(request.durationMs) || request.durationMs < 100 || request.durationMs > 5000) return "drag duration_ms must be a whole number from 100 to 5000 milliseconds.";
  const [fromX, fromY, toX, toY] = coordinates.map(Math.round);
  const drag = javaScriptPlan([
    QUARTZ_INPUT_SCRIPT,
    `var fromX = ${fromX}, fromY = ${fromY}, toX = ${toX}, toY = ${toY};`,
    `var steps = ${Math.ceil(request.durationMs / 16)};`,
    `var interval = ${request.durationMs / 1000} / steps;`,
    DARWIN_DRAG_SCRIPT,
  ].join("\n"), QUARTZ_PERMISSION_HINT);
  return {
    ...drag,
    cleanupPlan: mouseReleasePlan("kCGMouseButtonLeft", "kCGEventLeftMouseUp"),
  };
}

function textSegments(text: string): Array<string | number> | string {
  if (text.length === 0) return "computer_type needs non-empty text.";
  const segments: Array<string | number> = [];
  for (const part of text.split(/(\r\n|\r|\n|\t)/)) {
    if (part === "\t") {
      segments.push(48);
      continue;
    }
    if (/^[\r\n]+$/.test(part)) {
      segments.push(36);
      continue;
    }
    let chunk = "";
    for (const character of part) {
      const code = character.charCodeAt(0);
      if (character.length === 1 && code >= 0xd800 && code <= 0xdfff) return "computer_type text contains an unpaired UTF-16 surrogate.";
      if (chunk.length + character.length > 20) {
        segments.push(chunk);
        chunk = "";
      }
      chunk += character;
    }
    if (chunk.length > 0) segments.push(chunk);
  }
  return segments;
}

function typePlan(text: string): ComputerPlanOrRefusal {
  const segments = textSegments(text);
  if (typeof segments === "string") return segments;
  return javaScriptPlan([
    `var segments = ${JSON.stringify(segments)};`,
    DARWIN_TYPE_SCRIPT,
  ].join("\n"), QUARTZ_PERMISSION_HINT);
}

function backgroundWindowPlan(
  windowId: number | undefined,
  body: string[],
  guard?: ComputerCaptureGuard,
): ComputerPlanOrRefusal {
  if (windowId === undefined) {
    return backgroundRefusal("background delivery requires a target window_id (or a window screenshot_id) so input can be delivered without touching the shared host mouse or foreground focus.");
  }
  if (!usableWindowId(windowId)) {
    return "a window id must be a positive whole number (macOS window numbers come from computer_windows).";
  }
  const scripts: string[] = [
    `var targetId = ${windowId};`,
    DARWIN_BACKGROUND_TARGET_SCRIPT,
  ];
  if (guard !== undefined) scripts.push(`(function () {\n${darwinCaptureGuardScript(guard)}\n})();`);
  scripts.push(...body);
  const combined = javaScriptPlan(scripts.join("\n"), QUARTZ_PERMISSION_HINT);
  return {
    ...combined,
    ...(guard === undefined ? {} : { inputGuardFailureMarker: "ROLEBOX_SCREENSHOT_STALE" }),
    backgroundFailureMarker: BACKGROUND_FAILURE_MARKER,
  };
}

function backgroundInputPlan(
  request: Exclude<ComputerInputRequest, { action: "windows" | "displays" | "focus" }>,
): ComputerPlanOrRefusal {
  switch (request.action) {
    case "click": {
      const x = Math.round(request.x);
      const y = Math.round(request.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return "click coordinates must be finite numbers.";
      if (request.clicks !== 1 && request.clicks !== 2) return "clicks must be 1 or 2.";
      if (request.button !== "left" && request.button !== "right" && request.button !== "middle") {
        return "click button must be left, right or middle.";
      }
      if (request.clicks !== 1) {
        return backgroundRefusal("macOS background click supports single clicks via Accessibility; double clicks require a virtual display session or foreground delivery.");
      }
      if (request.button !== "left" && request.button !== "right") {
        return backgroundRefusal("macOS background click supports left (AXPress) and right (AXShowMenu) buttons; middle click requires a virtual display session or foreground delivery.");
      }
      return backgroundWindowPlan(
        request.windowId,
        [`var x = ${x}, y = ${y}, buttonName = ${JSON.stringify(request.button)};`, DARWIN_BACKGROUND_CLICK_SCRIPT],
        request.captureGuard,
      );
    }
    case "move":
      return backgroundRefusal("macOS cannot perform background pointer move on a host window without moving the shared cursor; use a virtual display session or delivery=\"auto\" / \"foreground\".");
    case "drag":
      return backgroundRefusal("macOS cannot perform background pointer drag on a host window without moving the shared cursor; use a virtual display session or delivery=\"auto\" / \"foreground\".");
    case "scroll": {
      if (!["up", "down", "left", "right"].includes(request.direction)) return "scroll direction must be up, down, left or right.";
      if (!Number.isInteger(request.amount) || request.amount < 1 || request.amount > 100) return "scroll amount must be a whole number from 1 to 100 wheel ticks.";
      if ((request.x === undefined) !== (request.y === undefined)) return "scroll coordinates must include both x and y.";
      let point: { x: number; y: number } | null = null;
      if (request.x !== undefined && request.y !== undefined) {
        if (!Number.isFinite(request.x) || !Number.isFinite(request.y)) return "scroll coordinates must be finite numbers.";
        point = { x: Math.round(request.x), y: Math.round(request.y) };
      }
      const vertical = request.direction === "up" ? request.amount : request.direction === "down" ? -request.amount : 0;
      const horizontal = request.direction === "left" ? request.amount : request.direction === "right" ? -request.amount : 0;
      return backgroundWindowPlan(
        request.windowId,
        [
          `var scrollPoint = ${JSON.stringify(point)};`,
          `var vertical = ${vertical}, horizontal = ${horizontal};`,
          DARWIN_BACKGROUND_SCROLL_SCRIPT,
        ],
        request.captureGuard,
      );
    }
    case "type": {
      const segments = textSegments(request.text);
      if (typeof segments === "string") return segments;
      return backgroundWindowPlan(
        request.windowId,
        [`var segments = ${JSON.stringify(segments)};`, DARWIN_BACKGROUND_TYPE_SCRIPT],
      );
    }
    case "key": {
      const press = keyPress(request.keys);
      if ("refusal" in press) return press.refusal;
      if (press.keyCode === null && (press.modifierFlags !== 0 || press.keyChar === null)) {
        return backgroundRefusal(`macOS background key delivery cannot map "${request.keys[request.keys.length - 1]}" with modifiers to a virtual key code without foreground System Events.`);
      }
      return backgroundWindowPlan(
        request.windowId,
        [
          `var keyCode = ${press.keyCode ?? 0}, keyChar = ${JSON.stringify(press.keyChar)}, modifierFlags = ${press.modifierFlags};`,
          DARWIN_BACKGROUND_KEY_SCRIPT,
        ],
      );
    }
  }
}

function windowInputPlan(windowId: number | undefined, input: ComputerPlanOrRefusal, guard?: ComputerCaptureGuard): ComputerPlanOrRefusal {
  if (!isComputerPlan(input) || (windowId === undefined && guard === undefined)) return input;
  const scripts: string[] = [];
  if (windowId !== undefined) {
    const focus = focusPlan(windowId);
    if (!isComputerPlan(focus)) return focus;
    scripts.push(`(function () {\n${focus.script}\n})();`);
  }
  if (guard !== undefined) scripts.push(`(function () {\n${darwinCaptureGuardScript(guard)}\n})();`);
  scripts.push(input.script!);
  const combined = javaScriptPlan(scripts.join("\n"), windowId === undefined ? input.permissionHint : INPUT_PERMISSION_HINT);
  return {
    ...combined,
    ...(guard === undefined ? {} : { inputGuardFailureMarker: "ROLEBOX_SCREENSHOT_STALE" }),
    ...(input.cleanupPlan === undefined ? {} : { cleanupPlan: input.cleanupPlan }),
  };
}

function capturePlan(request: ComputerCaptureRequest): ComputerPlanOrRefusal {
  if (request.windowId !== undefined && request.region !== undefined) {
    return "a screenshot takes one window or one region, not both; pass window_id or region.";
  }
  if (request.windowId !== undefined && request.display !== undefined) {
    return "a single-window capture does not select a display; pass window_id or display.";
  }
  if (request.region !== undefined && request.display !== undefined) {
    return "a region is expressed in global screen coordinates and already selects its own displays, so pass region or display, not both.";
  }
  if (request.display !== undefined && (!Number.isInteger(request.display) || request.display < 1)) {
    return "macOS counts displays from 1 (1 is the main display, 2 the next), so pass a display of 1 or more.";
  }
  if (request.delivery === "background" && request.windowId === undefined) {
    return backgroundRefusal("macOS background screenshot requires a target window_id (screencapture -o -l captures one unoccluded window without focusing it).");
  }
  let target = request;
  if (request.windowId !== undefined) {
    if (!usableWindowId(request.windowId)) {
      return "a window id must be a positive whole number (macOS window numbers come from computer_windows).";
    }
  } else if (request.region !== undefined) {
    const region = wholeRegion(request.region);
    if (region === null) return REGION_REFUSAL;
    target = { ...request, region };
  }
  return {
    ...javaScriptPlan(darwinCaptureScript(target), SCREEN_RECORDING_HINT),
    driver: "screencapture",
    requires: [OSASCRIPT, "/usr/sbin/screencapture"],
  };
}

/**
 * The JXA script that lists one line per visible window: window number, the
 * owning process and the title, tab-separated.
 *
 * The window number is the CGWindowID used by capture and focus, and the window
 * server's own list (`CGWindowListCopyWindowInfo`) is the only place macOS
 * exposes it: System Events' window attributes carry no `AXWindowNumber` on
 * current macOS at all, so reading the id through AppleScript left every window
 * with the -1 placeholder. `ObjC.castRefToObject` is what makes the returned
 * CFArrayRef readable — `ObjC.deepUnwrap` and a bare `.js` on the ref itself do
 * not work, while a per-value `.js` does.
 *
 * The bridge hands a CFArrayRef's `count` back as a string, so the script
 * coerces it with `Number` rather than trusting its type; anything that is not a
 * non-negative number is the unreadable-list error.
 *
 * The optional owner filter arrives as `run(argv)[0]` and is never interpolated
 * into this script, so an application name with quotes or backslashes needs no
 * escaping. Only layer 0 is listed: the desktop picture, the menu bar and the
 * Dock live in other layers and are not windows a caller can capture or click.
 * A filter that matches nothing is an error naming the filter, not an empty
 * list, because an empty list is indistinguishable from a broken listing.
 */
function windowListingScript(): string {
  return DARWIN_WINDOWS_SCRIPT;
}

/**
 * The window-listing plan: `osascript -l JavaScript` with the script as its own
 * `-e` argument and the owner filter as the trailing argv element the script
 * reads, so a filter never becomes script text.
 */
function windowListingPlan(app: string | null): ComputerPlan {
  const script = windowListingScript();
  return {
    argv: [OSASCRIPT, "-l", "JavaScript", "-e", script, ...(app === null ? [] : [app])],
    windowsVerbatimArguments: false,
    script,
    requires: [OSASCRIPT],
    driver: "osascript",
    permissionHint: WINDOW_LIST_PERMISSION_HINT,
  };
}

function inputPlan(request: ComputerInputRequest): ComputerPlanOrRefusal {
  if (request.action !== "windows" && request.action !== "displays" && request.action !== "focus" && request.delivery === "background") {
    return backgroundInputPlan(request);
  }
  switch (request.action) {
    case "displays": return displayListingPlan();
    case "focus": return focusPlan(request.windowId);
    case "scroll": return windowInputPlan(request.windowId, scrollPlan(request), request.captureGuard);
    case "drag": return windowInputPlan(request.windowId, dragPlan(request), request.captureGuard);
    case "windows": {
      const app = request.app === undefined || request.app.trim().length === 0 ? null : request.app.trim();
      return windowListingPlan(app);
    }
    case "click": return windowInputPlan(request.windowId, clickPlan(request), request.captureGuard);
    case "move": return windowInputPlan(request.windowId, movePlan(request), request.captureGuard);
    case "type": return windowInputPlan(request.windowId, typePlan(request.text));
    case "key": {
      const press = keyPress(request.keys);
      if ("refusal" in press) return press.refusal;
      if (request.windowId !== undefined) return windowInputPlan(request.windowId, javaScriptPlan(press.javaScript));
      return osascriptPlan(`tell application "System Events" to ${press.statement}`);
    }
  }
}

// ── The TCC Accessibility probe and prompt ───────────────────────────────────
//
// Input on macOS is gated by TCC's Accessibility grant, and that grant belongs
// to the PROCESS that asks for it — not to the machine. `tell application
// "System Events" to return UI elements enabled` reads a GLOBAL System Events
// UI-scripting preference and answers true even while the OS is already blocking
// this process's input, so it can never be a permission probe. The real TCC API
// is `AXIsProcessTrusted` / `AXIsProcessTrustedWithOptions`, which JXA binds once
// `ObjC.import('ApplicationServices')` has run.

/**
 * The JXA body that reads one TCC Accessibility answer and prints exactly one
 * token: `granted` or `not granted`, and nothing else.
 *
 * `console.log` is what puts the token on the process's own stderr as a clean
 * line — osascript echoes only a script's final VALUE, which a call returning
 * `undefined` suppresses, so the answer is never doubled. The `$.NSLog` spelling
 * is deliberately not used: it prefixes every line with a date and a PID
 * (`2026-10-13 13:55:42.315 osascript[31311:60752701] granted`), which an
 * exact-token verdict could not read as a grant.
 */
function tccScript(script: string): string {
  return [
    script,
    DARWIN_PERMISSION_RESULT_SCRIPT,
  ].join("\n");
}

/**
 * `osascript -l JavaScript` with one TCC script as its own `-e` argument.
 *
 * The script is a pure value like every other plan here; only the executor runs
 * it, so a caller can rehearse the exact prompt or probe with `dry_run`.
 */
function tccPlan(script: string): ComputerPlan {
  return {
    argv: [OSASCRIPT, "-l", "JavaScript", "-e", script],
    windowsVerbatimArguments: false,
    script,
    requires: [OSASCRIPT],
    driver: "osascript",
    permissionHint: INPUT_PERMISSION_HINT,
  };
}

/** The probe: read THIS process's own TCC Accessibility trust. */
function permissionProbePlan(): ComputerPlan {
  return tccPlan(tccScript(DARWIN_ACCESSIBILITY_PROBE_SCRIPT));
}

function capturePermissionProbePlan(): ComputerPlan {
  return javaScriptPlan(tccScript(DARWIN_CAPTURE_PERMISSION_PROBE_SCRIPT), SCREEN_RECORDING_HINT);
}

function capturePermissionPromptPlan(): ComputerPlan {
  return javaScriptPlan(tccScript(DARWIN_CAPTURE_PERMISSION_PROMPT_SCRIPT), SCREEN_RECORDING_HINT);
}

/**
 * The prompt: ask TCC to show its Accessibility dialog for this process and
 * report the answer it gives.
 *
 * `kAXTrustedCheckOptionPrompt` is what makes macOS show the dialog (and
 * register the app under System Settings > Privacy & Security > Accessibility)
 * instead of only answering. The dictionary spelling is
 * `dictionaryWithObjectForKey`; the widely repeated
 * `dictionaryWithObjectForDictionaryKey` is not a function (-2700) and must not
 * be used.
 */
function permissionPromptPlan(): ComputerPlan {
  return tccPlan(tccScript(DARWIN_ACCESSIBILITY_PROMPT_SCRIPT));
}

/** The macOS computer-use facts, declared once for the darwin descriptor. */
export const darwinComputerUse: SupportedComputerUse = {
  supported: true,
  requiredBinaries: [OSASCRIPT, "/usr/sbin/screencapture"],
  installHint:
    "macOS ships osascript and screencapture; native screenshots require Screen Recording permission.",
  capturePlan(request) {
    return capturePlan(request);
  },
  inputPlan(request) {
    return inputPlan(request);
  },
  permissionProbe() {
    return permissionProbePlan();
  },
  capturePermissionProbe() {
    return capturePermissionProbePlan();
  },
  capturePermissionPrompt() {
    return capturePermissionPromptPlan();
  },
  permissionPrompt() {
    return permissionPromptPlan();
  },
  readsProbeOutput: true,
  backgroundCapabilities: {
    screenshot: { supported: true, mechanism: "screencapture -o -l (unoccluded window backing store)" },
    click: { supported: true, mechanism: "AXUIElement hit-test + AXPress/AXShowMenu/AXFocused", note: "Single left/right click on Accessibility controls without moving host mouse or stealing focus; custom canvas views or double/middle clicks need computer_virtual or delivery='auto'." },
    type: { supported: true, mechanism: "CGEventPostToPid Unicode keyboard events" },
    key: { supported: true, mechanism: "CGEventPostToPid virtual key + modifier events" },
    scroll: { supported: true, mechanism: "CGEventPostToPid scroll wheel events (no pointer warp)" },
    move: { supported: false, mechanism: "unsupported on shared WindowServer cursor", note: "Use computer_virtual (VNC) or delivery='auto'/'foreground'." },
    drag: { supported: false, mechanism: "unsupported on shared WindowServer cursor", note: "Use computer_virtual (VNC) or delivery='auto'/'foreground'." },
  },
};
