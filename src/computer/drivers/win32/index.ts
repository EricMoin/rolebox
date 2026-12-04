/**
 * Windows computer-use driver — PowerShell, one script per plan.
 *
 * Capture is System.Drawing: native monitor bounds by default or display index,
 * an explicit rectangle for a region, and `GetWindowRect` for one window.
 * `Graphics.CopyFromScreen` writes straight into a bitmap saved as PNG.
 *
 * Input is `System.Windows.Forms`: `Cursor`/`SetCursorPos` + `mouse_event` for
 * pointer moves and clicks, `SendKeys.SendWait` for text and key presses, and
 * `EnumWindows` for the window listing (each top-level window has its own
 * HWND, including multiple windows owned by the same process).
 *
 * PowerShell is not part of every Windows install rolebox runs on, and UIPI
 * still blocks synthetic input aimed at an elevated window, so the plan names
 * `powershell` in `requires` and the executor refuses with a remediation when
 * it is missing.
 *
 * Every script is a pure function of its request — the only host fact a builder
 * touches is the environment it was handed.
 */

import type {
  ComputerCaptureGuard,
  ComputerCaptureRequest,
  ComputerInputRequest,
  ComputerPlan,
  ComputerPlanOrRefusal,
  SupportedComputerUse,
} from "../../../platform/system/types.ts";
import { BACKGROUND_FAILURE_MARKER, REGION_REFUSAL, backgroundRefusal, powerShellQuote, usableWindowId, wholeRegion } from "../shared.ts";
import {
  WIN32_DPI_SCRIPT as DPI_API,
  WIN32_MOUSE_SCRIPT as MOUSE_API,
  WIN32_WINDOW_SCRIPT as WINDOW_API,
  WIN32_WINDOW_LIST_API_SCRIPT as WINDOW_LIST_API,
  WIN32_DISPLAY_SCRIPT as DISPLAY_API,
  WIN32_ASSERT_GEOMETRY_SCRIPT, WIN32_CAPTURE_GUARD_SCRIPT, WIN32_CAPTURE_SCRIPT, WIN32_FOCUS_SCRIPT,
  WIN32_DRAG_SCRIPT, WIN32_WINDOWS_SCRIPT, WIN32_PERMISSION_SCRIPT,
  WIN32_BACKGROUND_API_SCRIPT, WIN32_BACKGROUND_CAPTURE_SCRIPT, WIN32_BACKGROUND_CLICK_SCRIPT,
  WIN32_BACKGROUND_MOVE_SCRIPT, WIN32_BACKGROUND_SCROLL_SCRIPT, WIN32_BACKGROUND_DRAG_SCRIPT,
  WIN32_BACKGROUND_TYPE_SCRIPT, WIN32_BACKGROUND_KEY_SCRIPT,
} from "./native-scripts.ts";

const POWERSHELL = "powershell";

const INSTALL_HINT =
  "Windows PowerShell (powershell.exe) ships with Windows; if it was removed, install it from Microsoft, or run rolebox on a host that has it.";

/** mouse_event flag pairs: left, right, middle down/up. */
const BUTTON_FLAGS: Record<string, { down: string; up: string }> = {
  left: { down: "0x0002", up: "0x0004" },
  right: { down: "0x0008", up: "0x0010" },
  middle: { down: "0x0020", up: "0x0040" },
};

/** SendKeys tokens for the keys that are not a single character. */
const SEND_KEYS: Record<string, string> = {
  return: "{ENTER}",
  enter: "{ENTER}",
  tab: "{TAB}",
  space: " ",
  escape: "{ESC}",
  esc: "{ESC}",
  backspace: "{BACKSPACE}",
  delete: "{DEL}",
  insert: "{INSERT}",
  up: "{UP}",
  down: "{DOWN}",
  left: "{LEFT}",
  right: "{RIGHT}",
  home: "{HOME}",
  end: "{END}",
  pageup: "{PGUP}",
  pagedown: "{PGDN}",
  f1: "{F1}",
  f2: "{F2}",
  f3: "{F3}",
  f4: "{F4}",
  f5: "{F5}",
  f6: "{F6}",
  f7: "{F7}",
  f8: "{F8}",
  f9: "{F9}",
  f10: "{F10}",
  f11: "{F11}",
  f12: "{F12}",
};

/** SendKeys modifier prefixes, keyed by the names a caller may pass. */
const SEND_MODIFIERS: Record<string, string> = {
  ctrl: "^",
  control: "^",
  shift: "+",
  alt: "%",
  option: "%",
};

/** Key names that mean the Windows key, which SendKeys cannot send at all. */
const WINDOWS_KEY_NAMES = ["win", "meta", "cmd", "command", "super"];

/** Characters SendKeys reads as syntax, written the way it wants them literal. */
const SEND_ESCAPES: Record<string, string> = {
  "+": "{+}",
  "^": "{^}",
  "%": "{%}",
  "~": "{~}",
  "(": "{(}",
  ")": "{)}",
  "[": "{[}",
  "]": "{]}",
  "{": "{{}",
  "}": "{}}",
};

/**
 * Escape text for `SendKeys.SendWait`: the characters SendKeys treats as
 * syntax become brace groups, and a newline (which SendKeys cannot type
 * literally) becomes the ENTER key.
 */
export function escapeSendKeys(text: string): string {
  let escaped = "";
  for (const character of text) {
    if (character === "\r") continue;
    if (character === "\n") {
      escaped += "{ENTER}";
    } else if (character === "\t") {
      escaped += "{TAB}";
    } else {
      escaped += SEND_ESCAPES[character] ?? character;
    }
  }
  return escaped;
}

type KeyStroke = { readonly stroke: string } | { readonly refusal: string };

/** The Windows key has no SendKeys token, as a modifier or as the key. */
function windowsKeyRefusal(name: string): string {
  return `SendKeys cannot synthesize the Windows key ("${name}"); use ctrl, shift or alt, or perform the action inside the application.`;
}

/** One SendKeys stroke: modifiers first, exactly one final key. */
function keyStroke(keys: readonly string[]): KeyStroke {
  const parts = keys.map(key => key.trim()).filter(key => key.length > 0);
  if (parts.length === 0) return { refusal: 'computer_key needs at least one key name, such as ["ctrl", "shift", "t"].' };
  const stroke: string[] = [];
  for (const name of parts.slice(0, -1)) {
    const lower = name.toLowerCase();
    if (WINDOWS_KEY_NAMES.includes(lower)) return { refusal: windowsKeyRefusal(name) };
    const modifier = SEND_MODIFIERS[lower];
    if (modifier === undefined) {
      return {
        refusal: `"${name}" is not a modifier, and only the last key of a press may be a normal key (modifiers: ctrl, shift, alt).`,
      };
    }
    stroke.push(modifier);
  }
  const final = parts[parts.length - 1];
  const lower = final.toLowerCase();
  if (SEND_MODIFIERS[lower] !== undefined) {
    return { refusal: `"${final}" is a modifier and cannot be the key of a press; put modifiers first and end with a normal key.` };
  }
  const named = SEND_KEYS[lower];
  if (named !== undefined) {
    stroke.push(named);
  } else if (WINDOWS_KEY_NAMES.includes(lower)) {
    return { refusal: windowsKeyRefusal(final) };
  } else if ([...final].length === 1) {
    stroke.push(escapeSendKeys(final));
  } else {
    return {
      refusal: `Windows has no key named "${final}"; pass a single character or one of ${Object.keys(SEND_KEYS).join(", ")}.`,
    };
  }
  return { stroke: stroke.join("") };
}

// ── Plans ────────────────────────────────────────────────────────────────────

function powerShellPlan(script: string): ComputerPlan {
  return {
    argv: [POWERSHELL, "-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command", script],
    windowsVerbatimArguments: false,
    script,
    requires: [POWERSHELL],
    driver: "powershell",
  };
}

const INPUT_GUARD_FAILURE_MARKER = "ROLEBOX_SCREENSHOT_STALE";

function pointerPlan(script: string, guard: ComputerCaptureGuard | undefined): ComputerPlan {
  return { ...powerShellPlan(script), ...(guard === undefined ? {} : { inputGuardFailureMarker: INPUT_GUARD_FAILURE_MARKER }) };
}

type CaptureTarget = Omit<ComputerCaptureRequest, "path">;

function captureTargetRefusal(target: CaptureTarget): string | undefined {
  if (target.display !== undefined && (!Number.isInteger(target.display) || target.display < 0)) {
    return "a Windows display must be a non-negative index from computer_displays.";
  }
  if ([target.windowId, target.region, target.display].filter(value => value !== undefined).length > 1) {
    return "a Windows capture takes one window, region or display, not both; pass only one target.";
  }
  if (target.windowId !== undefined && !usableWindowId(target.windowId)) {
    return "a window id must be a positive whole number (Windows window ids come from computer_windows).";
  }
  if (target.region !== undefined && wholeRegion(target.region) === null) return REGION_REFUSAL;
}

function geometryStatements(target: CaptureTarget, windowApiInstalled = false): string[] {
  let bounds: string[];
  if (target.windowId !== undefined) {
    bounds = [
      "$rect = New-Object RoleboxRect",
      `if (-not [RoleboxWindowApi]::GetWindowRect([IntPtr]${target.windowId}, [ref]$rect)) { throw 'window ${target.windowId} does not exist' }`,
      "$bounds = [ordered]@{ x = $rect.Left; y = $rect.Top; w = $rect.Right - $rect.Left; h = $rect.Bottom - $rect.Top }",
    ];
  } else if (target.region !== undefined) {
    const region = wholeRegion(target.region)!;
    bounds = [`$bounds = [ordered]@{ x = ${region.x}; y = ${region.y}; w = ${region.w}; h = ${region.h} }`];
  } else {
    bounds = target.display === undefined ? [
      "$primary = @($displays | Where-Object { $_.primary })",
      "if ($primary.Count -ne 1) { throw 'could not identify the primary display' }",
      "$display = $primary[0]",
    ] : [
      `if (${target.display} -ge $displays.Count) { throw 'display ${target.display} does not exist' }`,
      `$display = $displays[${target.display}]`,
    ];
    bounds.push("$bounds = [ordered]@{ x = $display.x; y = $display.y; w = $display.width; h = $display.height }");
  }
  return [
    DISPLAY_API,
    ...(target.windowId !== undefined && !windowApiInstalled ? [WINDOW_API] : []),
    "function Get-RoleboxGeometry {",
    "  $displays = @([RoleboxDisplayApi]::Snapshot())",
    ...bounds,
    "  if ($bounds.w -le 0 -or $bounds.h -le 0) { throw 'capture target has empty bounds' }",
    "  return [PSCustomObject]@{ bounds = [PSCustomObject]$bounds; displays = $displays }",
    "}",
    WIN32_ASSERT_GEOMETRY_SCRIPT,
  ];
}

function captureGuardStatements(guard: ComputerCaptureGuard | undefined, windowApiInstalled: boolean): string[] {
  if (guard === undefined) return [];
  return [
    ...geometryStatements(guard.target, windowApiInstalled),
    `$expectedGeometry = ConvertFrom-Json -InputObject ${powerShellQuote(JSON.stringify(guard.geometry))}`,
    WIN32_CAPTURE_GUARD_SCRIPT,
  ];
}

/** Windows virtual key codes for background WM_KEYDOWN/WM_KEYUP messages. */
const VIRTUAL_KEYS: Record<string, number> = {
  return: 0x0d, enter: 0x0d, tab: 0x09, space: 0x20, escape: 0x1b, esc: 0x1b,
  backspace: 0x08, delete: 0x2e, insert: 0x2d,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27,
  home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75,
  f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
};

const BACKGROUND_MODIFIER_VKS: Record<string, number> = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, option: 0x12,
};

const BACKGROUND_BUTTON_MESSAGES: Record<string, { down: string; up: string; dblclk: string; wParam: number }> = {
  left: { down: "0x0201", up: "0x0202", dblclk: "0x0203", wParam: 1 },
  right: { down: "0x0204", up: "0x0205", dblclk: "0x0206", wParam: 2 },
  middle: { down: "0x0207", up: "0x0208", dblclk: "0x0209", wParam: 16 },
};

function backgroundKeySpec(keys: readonly string[]): { readonly vk: number; readonly modifiers: readonly number[]; readonly sysKey: boolean } | { readonly refusal: string } {
  const parts = keys.map(key => key.trim()).filter(key => key.length > 0);
  if (parts.length === 0) return { refusal: 'computer_key needs at least one key name, such as ["ctrl", "shift", "t"].' };
  const modifiers: number[] = [];
  let sysKey = false;
  for (const name of parts.slice(0, -1)) {
    const lower = name.toLowerCase();
    if (WINDOWS_KEY_NAMES.includes(lower)) return { refusal: windowsKeyRefusal(name) };
    const mod = BACKGROUND_MODIFIER_VKS[lower];
    if (mod === undefined) {
      return { refusal: `"${name}" is not a modifier, and only the last key of a press may be a normal key (modifiers: ctrl, shift, alt).` };
    }
    if (mod === 0x12) sysKey = true;
    modifiers.push(mod);
  }
  const final = parts[parts.length - 1];
  const lower = final.toLowerCase();
  if (BACKGROUND_MODIFIER_VKS[lower] !== undefined) {
    return { refusal: `"${final}" is a modifier and cannot be the key of a press; put modifiers first and end with a normal key.` };
  }
  if (WINDOWS_KEY_NAMES.includes(lower)) return { refusal: windowsKeyRefusal(final) };
  const named = VIRTUAL_KEYS[lower];
  if (named !== undefined) return { vk: named, modifiers, sysKey };
  if ([...final].length === 1) {
    const upper = final.toUpperCase();
    const code = upper.charCodeAt(0);
    if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
      return { vk: code, modifiers, sysKey };
    }
    return { refusal: `Windows background key delivery supports alphanumeric characters and named keys (${Object.keys(VIRTUAL_KEYS).join(", ")}); use computer_type for punctuation or symbols.` };
  }
  return { refusal: `Windows has no key named "${final}"; pass a single character or one of ${Object.keys(VIRTUAL_KEYS).join(", ")}.` };
}

function backgroundPlan(script: string, guard: ComputerCaptureGuard | undefined): ComputerPlan {
  return {
    ...pointerPlan(script, guard),
    backgroundFailureMarker: BACKGROUND_FAILURE_MARKER,
  };
}

function capturePlan(request: ComputerCaptureRequest): ComputerPlanOrRefusal {
  const refusal = captureTargetRefusal(request);
  if (refusal !== undefined) return refusal;
  const path = powerShellQuote(request.path);
  if (request.delivery === "background") {
    if (request.windowId === undefined) {
      return backgroundRefusal("Windows background screenshot (PrintWindow) requires a target window_id.");
    }
    return backgroundPlan([
      "$ErrorActionPreference = 'Stop'",
      DPI_API,
      "Add-Type -AssemblyName System.Drawing",
      WIN32_BACKGROUND_API_SCRIPT,
      ...geometryStatements(request),
      `$bgHandle = [IntPtr]${request.windowId}`,
      `$capturePath = ${path}`,
      WIN32_BACKGROUND_CAPTURE_SCRIPT,
    ].join("\n"), undefined);
  }
  return powerShellPlan([
    "$ErrorActionPreference = 'Stop'",
    DPI_API,
    "Add-Type -AssemblyName System.Drawing",
    ...geometryStatements(request),
    `$capturePath = ${path}`,
    WIN32_CAPTURE_SCRIPT,
  ].join("\n"));
}

function focusStatements(windowId: number | undefined): string[] {
  if (windowId === undefined) return [];
  return [
    WINDOW_API,
    `$handle = [IntPtr]${windowId}`,
    WIN32_FOCUS_SCRIPT,
  ];
}

function backgroundInputPlan(
  request: Exclude<ComputerInputRequest, { action: "windows" | "displays" | "focus" }>,
): ComputerPlanOrRefusal {
  if (request.windowId === undefined) {
    return backgroundRefusal("background delivery requires a target window_id (or a window screenshot_id) so input can be delivered without touching the shared host mouse or foreground focus.");
  }
  const guard = "captureGuard" in request ? request.captureGuard : undefined;
  const prefix = [
    "$ErrorActionPreference = 'Stop'",
    DPI_API,
    WINDOW_API,
    WIN32_BACKGROUND_API_SCRIPT,
    ...captureGuardStatements(guard, true),
    `$bgHandle = [IntPtr]${request.windowId}`,
  ];
  switch (request.action) {
    case "click": {
      const x = Math.round(request.x);
      const y = Math.round(request.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return "click coordinates must be finite numbers.";
      if (request.clicks !== 1 && request.clicks !== 2) return "clicks must be 1 or 2.";
      const msgs = BACKGROUND_BUTTON_MESSAGES[request.button];
      if (msgs === undefined) return "click button must be left, right or middle.";
      return backgroundPlan([
        ...prefix,
        `$bgX = ${x}; $bgY = ${y}; $bgClicks = ${request.clicks}`,
        `$bgDownMsg = ${msgs.down}; $bgUpMsg = ${msgs.up}; $bgDblClkMsg = ${msgs.dblclk}; $bgDownWParam = ${msgs.wParam}`,
        WIN32_BACKGROUND_CLICK_SCRIPT,
      ].join("\n"), guard);
    }
    case "move": {
      const x = Math.round(request.x);
      const y = Math.round(request.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return "pointer coordinates must be finite numbers.";
      return backgroundPlan([
        ...prefix,
        `$bgX = ${x}; $bgY = ${y}`,
        WIN32_BACKGROUND_MOVE_SCRIPT,
      ].join("\n"), guard);
    }
    case "scroll": {
      if (!Number.isInteger(request.amount) || request.amount < 1 || request.amount > 100) return "scroll amount must be an integer from 1 to 100 wheel ticks.";
      if ((request.x === undefined) !== (request.y === undefined)) return "scroll coordinates x and y must be supplied together.";
      if (!["up", "down", "left", "right"].includes(request.direction)) return "scroll direction must be up, down, left or right.";
      let coordLines = ["$bgX = $null; $bgY = $null"];
      if (request.x !== undefined && request.y !== undefined) {
        if (!Number.isFinite(request.x) || !Number.isFinite(request.y)) return "scroll coordinates must be finite numbers.";
        coordLines = [`$bgX = ${Math.round(request.x)}; $bgY = ${Math.round(request.y)}`];
      }
      const horizontal = request.direction === "left" || request.direction === "right";
      const delta = request.amount * 120 * (request.direction === "down" || request.direction === "left" ? -1 : 1);
      return backgroundPlan([
        ...prefix,
        ...coordLines,
        `$bgWheelMsg = ${horizontal ? "0x020E" : "0x020A"}; $bgDelta = ${delta}`,
        WIN32_BACKGROUND_SCROLL_SCRIPT,
      ].join("\n"), guard);
    }
    case "drag": {
      const points = [request.fromX, request.fromY, request.toX, request.toY];
      if (!points.every(Number.isFinite)) return "drag coordinates must be finite numbers.";
      if (!Number.isInteger(request.durationMs) || request.durationMs < 100 || request.durationMs > 5000) return "drag duration must be an integer from 100 to 5000 milliseconds.";
      const [fromX, fromY, toX, toY] = points.map(Math.round);
      const steps = Math.min(100, Math.ceil(request.durationMs / 20));
      return backgroundPlan([
        ...prefix,
        `$dragFromX = ${fromX}; $dragFromY = ${fromY}; $dragToX = ${toX}; $dragToY = ${toY}`,
        `$dragSteps = ${steps}; $dragDelay = ${Math.round(request.durationMs / steps)}`,
        WIN32_BACKGROUND_DRAG_SCRIPT,
      ].join("\n"), guard);
    }
    case "type": {
      if (request.text.length === 0) return "computer_type needs non-empty text.";
      return backgroundPlan([
        ...prefix,
        `$bgText = ${powerShellQuote(request.text)}`,
        WIN32_BACKGROUND_TYPE_SCRIPT,
      ].join("\n"), undefined);
    }
    case "key": {
      const spec = backgroundKeySpec(request.keys);
      if ("refusal" in spec) {
        return spec.refusal.startsWith("Windows background key delivery")
          ? backgroundRefusal(spec.refusal)
          : spec.refusal;
      }
      return backgroundPlan([
        ...prefix,
        `$bgModifiers = @(${spec.modifiers.join(", ")})`,
        `$bgVk = ${spec.vk}; $bgSysKey = ${spec.sysKey ? "$true" : "$false"}`,
        WIN32_BACKGROUND_KEY_SCRIPT,
      ].join("\n"), undefined);
    }
  }
}

function inputPlan(request: ComputerInputRequest): ComputerPlanOrRefusal {
  if ("windowId" in request && request.windowId !== undefined && !usableWindowId(request.windowId)) {
    return "a window id must be a positive whole number.";
  }
  const captureGuard = "captureGuard" in request ? request.captureGuard : undefined;
  if (captureGuard !== undefined) {
    const refusal = captureTargetRefusal(captureGuard.target);
    if (refusal !== undefined) return refusal;
  }
  if (request.action !== "windows" && request.action !== "displays" && request.action !== "focus" && request.delivery === "background") {
    return backgroundInputPlan(request);
  }
  switch (request.action) {
    case "displays": {
      return powerShellPlan([
        "$ErrorActionPreference = 'Stop'",
        DPI_API,
        DISPLAY_API,
        "$displays = @([RoleboxDisplayApi]::Snapshot())",
        "ConvertTo-Json -InputObject $displays -Compress",
      ].join("\n"));
    }
    case "focus": {
      return powerShellPlan([
        "$ErrorActionPreference = 'Stop'",
        ...focusStatements(request.windowId),
      ].join("\n"));
    }
    case "scroll": {
      if (!Number.isInteger(request.amount) || request.amount < 1 || request.amount > 100) return "scroll amount must be an integer from 1 to 100 wheel ticks.";
      if ((request.x === undefined) !== (request.y === undefined)) return "scroll coordinates x and y must be supplied together.";
      if (!["up", "down", "left", "right"].includes(request.direction)) return "scroll direction must be up, down, left or right.";
      const movement: string[] = [];
      if (request.x !== undefined && request.y !== undefined) {
        if (!Number.isFinite(request.x) || !Number.isFinite(request.y)) return "scroll coordinates must be finite numbers.";
        movement.push(`if (-not [RoleboxMouse]::SetCursorPos(${Math.round(request.x)}, ${Math.round(request.y)})) { throw 'could not move the pointer' }`);
      }
      const horizontal = request.direction === "left" || request.direction === "right";
      const delta = request.amount * 120 * (request.direction === "down" || request.direction === "left" ? -1 : 1);
      return pointerPlan([
        "$ErrorActionPreference = 'Stop'",
        DPI_API,
        MOUSE_API,
        ...focusStatements(request.windowId),
        ...captureGuardStatements(request.captureGuard, request.windowId !== undefined),
        ...movement,
        `[RoleboxMouse]::mouse_event(${horizontal ? "0x01000" : "0x0800"}, 0, 0, ${delta}, [UIntPtr]::Zero)`,
      ].join("\n"), request.captureGuard);
    }
    case "drag": {
      const points = [request.fromX, request.fromY, request.toX, request.toY];
      if (!points.every(Number.isFinite)) return "drag coordinates must be finite numbers.";
      if (!Number.isInteger(request.durationMs) || request.durationMs < 100 || request.durationMs > 5000) return "drag duration must be an integer from 100 to 5000 milliseconds.";
      const [fromX, fromY, toX, toY] = points.map(Math.round);
      const steps = Math.min(100, Math.ceil(request.durationMs / 20));
      const drag = pointerPlan([
        "$ErrorActionPreference = 'Stop'",
        DPI_API,
        MOUSE_API,
        ...focusStatements(request.windowId),
        ...captureGuardStatements(request.captureGuard, request.windowId !== undefined),
        `if (-not [RoleboxMouse]::SetCursorPos(${fromX}, ${fromY})) { throw 'could not move the pointer to the drag origin' }`,
        `$dragFromX = ${fromX}; $dragFromY = ${fromY}; $dragToX = ${toX}; $dragToY = ${toY}`,
        `$dragSteps = ${steps}; $dragDelay = ${Math.round(request.durationMs / steps)}`,
        WIN32_DRAG_SCRIPT,
      ].join("\n"), request.captureGuard);
      return {
        ...drag,
        cleanupPlan: powerShellPlan([
          "$ErrorActionPreference = 'Stop'", MOUSE_API,
          "[RoleboxMouse]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)",
        ].join("\n")),
      };
    }
    case "windows": {
      const app = request.app === undefined || request.app.trim().length === 0 ? null : request.app.trim();
      const filter =
        app === null
          ? "$true"
          : `$ownerName -like ${powerShellQuote(`*${app}*`)} -or $title -like ${powerShellQuote(`*${app}*`)}`;
      return powerShellPlan(
        [
          "$ErrorActionPreference = 'Stop'",
          WINDOW_LIST_API,
          `$windowFilter = { ${filter} }`,
          WIN32_WINDOWS_SCRIPT,
        ].join("\n"),
      );
    }
    case "click": {
      const x = Math.round(request.x);
      const y = Math.round(request.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return "click coordinates must be finite numbers.";
      const flags = BUTTON_FLAGS[request.button];
      const press = [
        `[RoleboxMouse]::mouse_event(${flags.down}, 0, 0, 0, [UIntPtr]::Zero)`,
        "Start-Sleep -Milliseconds 30",
        `[RoleboxMouse]::mouse_event(${flags.up}, 0, 0, 0, [UIntPtr]::Zero)`,
      ];
      const clicks = request.clicks === 2 ? [...press, "Start-Sleep -Milliseconds 40", ...press] : press;
      return pointerPlan(
        [
          "$ErrorActionPreference = 'Stop'",
          DPI_API,
          MOUSE_API,
          ...focusStatements(request.windowId),
          ...captureGuardStatements(request.captureGuard, request.windowId !== undefined),
          `if (-not [RoleboxMouse]::SetCursorPos(${x}, ${y})) { Write-Error 'could not move the pointer to ${x},${y}'; exit 3 }`,
          "Start-Sleep -Milliseconds 40",
          ...clicks,
        ].join("\n"),
        request.captureGuard,
      );
    }
    case "move": {
      const x = Math.round(request.x);
      const y = Math.round(request.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return "pointer coordinates must be finite numbers.";
      return pointerPlan(
        [
          "$ErrorActionPreference = 'Stop'",
          DPI_API,
          MOUSE_API,
          ...focusStatements(request.windowId),
          ...captureGuardStatements(request.captureGuard, request.windowId !== undefined),
          `if (-not [RoleboxMouse]::SetCursorPos(${x}, ${y})) { Write-Error 'could not move the pointer to ${x},${y}'; exit 3 }`,
        ].join("\n"),
        request.captureGuard,
      );
    }
    case "type": {
      if (request.text.length === 0) return "computer_type needs non-empty text.";
      return powerShellPlan(
        [
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.Windows.Forms",
          ...focusStatements(request.windowId),
          `[System.Windows.Forms.SendKeys]::SendWait(${powerShellQuote(escapeSendKeys(request.text))})`,
        ].join("\n"),
      );
    }
    case "key": {
      const stroke = keyStroke(request.keys);
      if ("refusal" in stroke) return stroke.refusal;
      return powerShellPlan(
        [
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.Windows.Forms",
          ...focusStatements(request.windowId),
          `[System.Windows.Forms.SendKeys]::SendWait(${powerShellQuote(stroke.stroke)})`,
        ].join("\n"),
      );
    }
  }
}

/** The Windows computer-use facts, declared once for the win32 descriptor. */
export const win32ComputerUse: SupportedComputerUse = {
  supported: true,
  requiredBinaries: [POWERSHELL],
  installHint: INSTALL_HINT,
  capturePlan(request) {
    return capturePlan(request);
  },
  inputPlan(request) {
    return inputPlan(request);
  },
  permissionProbe() {
    // There is no requestable per-application grant here: a successful exit IS
    // the grant, so `readsProbeOutput` stays absent and the printed sentence is
    // prose for the caller, never a permission token.
    return powerShellPlan(WIN32_PERMISSION_SCRIPT);
  },
  backgroundCapabilities: {
    screenshot: { supported: true, mechanism: "PrintWindow(PW_RENDERFULLCONTENT) unoccluded HWND capture" },
    click: { supported: true, mechanism: "PostMessageW WM_*BUTTON* to resolved child HWND (no SetCursorPos/SetForegroundWindow)" },
    move: { supported: true, mechanism: "PostMessageW WM_MOUSEMOVE to resolved child HWND" },
    scroll: { supported: true, mechanism: "PostMessageW WM_MOUSEWHEEL/WM_MOUSEHWHEEL to resolved child HWND" },
    drag: { supported: true, mechanism: "PostMessageW WM_LBUTTONDOWN + stepped WM_MOUSEMOVE + WM_LBUTTONUP" },
    type: { supported: true, mechanism: "PostMessageW WM_CHAR / WM_KEYDOWN to target HWND" },
    key: { supported: true, mechanism: "PostMessageW WM_KEYDOWN/WM_KEYUP (WM_SYSKEYDOWN for Alt) to target HWND" },
  },
};
