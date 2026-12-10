import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { darwinComputerUse } from "../../src/computer/drivers/darwin/index.ts";
import { linuxComputerUse } from "../../src/computer/drivers/linux/index.ts";
import { win32ComputerUse } from "../../src/computer/drivers/win32/index.ts";
import {
  SCREENSHOT_STALE_MARKER,
  isComputerPlan,
  normalizeClickInput,
  normalizeDragInput,
  normalizeScrollInput,
  planRefusalOf,
  validateComputerInputRequest,
  validateTypeText,
} from "../../src/computer/drivers/shared.ts";
import { createComputerTools, createComputerPermissionsTool, permissionRefusal, permissionVerdict } from "../../src/computer/tools.ts";
import { createComputerPermissionsTool as splitPermissionsTool } from "../../src/computer/permissions-tool.ts";
import { createComputerVirtualTool as splitVirtualTool } from "../../src/computer/virtual-tools.ts";
import type { ComputerCaptureGuard, ComputerInputRequest, ComputerPlanOrRefusal } from "../../src/platform/system/types.ts";

const LINUX_ENV: NodeJS.ProcessEnv = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
const GUARD: ComputerCaptureGuard = {
  target: {},
  geometry: { bounds: { x: 0, y: 0, w: 100, h: 100 }, displays: [] },
};

function refusalOf(result: ComputerPlanOrRefusal): string {
  if (isComputerPlan(result)) throw new Error("expected a refusal");
  return planRefusalOf(result)!.refusal;
}

describe("shared computer input validation", () => {
  it("normalizes rounded coordinates and rejects invalid click fields", () => {
    expect(normalizeClickInput({ action: "click", x: 1.6, y: 2.4, clicks: 2, button: "right" })).toEqual({
      ok: true,
      value: { x: 2, y: 2, clicks: 2, button: "right" },
    });
    expect(normalizeClickInput({ action: "click", x: Number.NaN, y: 0, clicks: 1, button: "left" })).toEqual({
      ok: false,
      refusal: "click coordinates must be finite numbers.",
    });
    expect(normalizeClickInput({ action: "click", x: 0, y: 0, clicks: 3 as 1, button: "left" })).toMatchObject({
      ok: false,
      refusal: "clicks must be 1 or 2.",
    });
  });

  it("normalizes scroll vectors and validates amount, pair and direction", () => {
    expect(normalizeScrollInput({ action: "scroll", direction: "up", amount: 3, x: 4.4, y: 5.6 })).toEqual({
      ok: true,
      value: { direction: "up", amount: 3, point: { x: 4, y: 6 }, vertical: 3, horizontal: 0 },
    });
    expect(normalizeScrollInput({ action: "scroll", direction: "left", amount: 2 })).toMatchObject({
      ok: true,
      value: { vertical: 0, horizontal: 2, point: null },
    });
    expect(normalizeScrollInput({ action: "scroll", direction: "up", amount: 0 })).toEqual({
      ok: false,
      refusal: "scroll amount must be a whole number from 1 to 100 wheel ticks.",
    });
    expect(normalizeScrollInput({ action: "scroll", direction: "up", amount: 1, x: 1 })).toEqual({
      ok: false,
      refusal: "scroll coordinates must include both x and y.",
    });
    expect(normalizeScrollInput({ action: "scroll", direction: "diagonal" as "up", amount: 1 })).toEqual({
      ok: false,
      refusal: "scroll direction must be up, down, left or right.",
    });
  });

  it("validates drag geometry/duration and type text", () => {
    expect(normalizeDragInput({
      action: "drag", fromX: 1.2, fromY: 2.8, toX: 3.1, toY: 4.9, durationMs: 100,
    })).toEqual({
      ok: true,
      value: { fromX: 1, fromY: 3, toX: 3, toY: 5, durationMs: 100 },
    });
    expect(normalizeDragInput({
      action: "drag", fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: 5001,
    })).toEqual({
      ok: false,
      refusal: "drag duration must be a whole number from 100 to 5000 milliseconds.",
    });
    expect(validateTypeText({ action: "type", text: "" })).toBe("computer_type needs non-empty text.");
    expect(validateTypeText({ action: "type", text: "x" })).toBeUndefined();
    expect(validateComputerInputRequest({ action: "key", keys: ["Return"] })).toBeUndefined();
  });

  it("applies the same shared refusal on all three platform drivers", () => {
    const invalid: ComputerInputRequest[] = [
      { action: "click", x: Number.POSITIVE_INFINITY, y: 0, clicks: 1, button: "left" },
      { action: "scroll", direction: "up", amount: 101 },
      { action: "drag", fromX: 0, fromY: 0, toX: 1, toY: 1, durationMs: 1 },
      { action: "type", text: "" },
    ];
    const platforms: Array<[string, (request: ComputerInputRequest) => ComputerPlanOrRefusal]> = [
      ["darwin", request => darwinComputerUse.inputPlan(request, {})],
      ["linux", request => linuxComputerUse.inputPlan(request, LINUX_ENV)],
      ["win32", request => win32ComputerUse.inputPlan(request, {})],
    ];
    for (const [name, build] of platforms) {
      for (const request of invalid) {
        expect(refusalOf(build(request)), `${name}: ${request.action}`).toBe(validateComputerInputRequest(request));
      }
    }
  });

  it("uses the one screenshot-stale marker constant in every driver plan", () => {
    const guarded: Array<ComputerPlanOrRefusal> = [
      darwinComputerUse.inputPlan({ action: "move", x: 1, y: 2, captureGuard: GUARD }, {}),
      linuxComputerUse.inputPlan({ action: "move", x: 1, y: 2, captureGuard: GUARD }, LINUX_ENV),
      win32ComputerUse.inputPlan({ action: "move", x: 1, y: 2, captureGuard: GUARD }, {}),
    ];
    for (const plan of guarded) {
      expect(isComputerPlan(plan)).toBe(true);
      expect(isComputerPlan(plan) && plan.inputGuardFailureMarker).toBe(SCREENSHOT_STALE_MARKER);
    }
    const root = resolve(import.meta.dirname, "../../src/computer/drivers");
    for (const platform of ["darwin", "linux", "win32"]) {
      const source = readFileSync(join(root, platform, "index.ts"), "utf-8");
      expect(source).not.toContain(`"${SCREENSHOT_STALE_MARKER}"`);
    }
  });
});

describe("split computer tool modules", () => {
  it("keeps the public tools module surface re-exported from the split files", () => {
    expect(createComputerPermissionsTool).toBe(splitPermissionsTool);
    expect(createComputerVirtualToolName(createComputerTools())).toContain("computer_virtual");
    expect(splitVirtualTool).toBeTypeOf("function");
    expect(permissionVerdict(" granted\n")).toBe(true);
    expect(permissionVerdict("no")).toBe(false);
    const refusal = permissionRefusal("driver", "hint");
    if (typeof refusal === "string") throw new Error("expected a structured permission refusal");
    expect(refusal.output).toContain("hint");
  });

  it("does not reintroduce loose record casts in the runtime parser", () => {
    const toolsSource = readFileSync(resolve(import.meta.dirname, "../../src/computer/tools.ts"), "utf-8");
    const runtimeSource = readFileSync(resolve(import.meta.dirname, "../../src/computer/tool-runtime.ts"), "utf-8");
    expect(runtimeSource).not.toContain("as Record<string, unknown>");
    expect(toolsSource).not.toContain("as Record<string, unknown>");
    expect(runtimeSource).toContain("CONTROL_SCHEMA");
    expect(runtimeSource).toContain("TARGET_SCHEMA");
  });
});

function createComputerVirtualToolName(tools: Record<string, unknown>): string[] {
  return Object.keys(tools);
}
