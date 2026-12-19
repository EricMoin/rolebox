/**
 * Shared zod argument schemas for the computer-use tool family.
 */

import { z } from "zod";

export const DRY_RUN_ARG = z
  .boolean()
  .optional()
  .describe("Return the exact planned operation as JSON and execute nothing (the test seam)");

export const TIMEOUT_ARG = z.number().int().min(1).max(120_000).optional()
  .describe("Total time limit including the operation queue (default 15000ms, maximum 120000ms)");

export const INPUT_WINDOW_ARG = z.number().int().positive().optional()
  .describe("Window id to target on macOS, Windows or X11. In foreground delivery it is focused and verified; in background delivery input is delivered without stealing focus or moving the host mouse. With screenshot_id the captured window is selected automatically; an explicit ID must match it.");

export const SCREENSHOT_ARG = z.string().min(1).optional()
  .describe("ID from a recent screenshot in this session. Coordinates then use image pixels and are mapped automatically. Captures from a virtual session automatically bind to that session_id; changed geometry or display layout refuses input and requires a fresh screenshot.");

export const DELIVERY_ARG = z.enum(["foreground", "background", "auto"]).optional()
  .describe('Host desktop delivery mode: "background" delivers to window_id without moving the host mouse or stealing foreground focus (refuses if unsupported); "auto" tries background first and explicitly falls back to foreground when unavailable; "foreground" focuses the target and sends standard desktop events. Defaults to configured computerDelivery or "foreground". Ignored inside virtual display sessions.');

export const SESSION_ARG = z.string().min(1).optional()
  .describe("Virtual off-screen display session_id from computer_virtual. Routes the operation entirely to that isolated virtual screen without touching the host mouse, keyboard, or windows.");

export const REQUEST_ARG = z
  .boolean()
  .optional()
  .describe(
    "Request currently missing macOS Accessibility and Screen Recording permissions, then probe again. Requests require user approval and may require restarting the host; false/omitted only probes. Other systems expose diagnostics without an OS prompt.",
  );

export const OBSERVE_ARG = z
  .boolean()
  .optional()
  .describe("Capture a fresh screenshot of the same target after this input succeeds and fold it into the result (default true). Pass false for intermediate actions in a sequence to skip the automatic observation.");

export const OBSERVE_WAIT_MS_ARG = z
  .number()
  .int()
  .min(0)
  .max(5_000)
  .optional()
  .describe("Abortable wait in milliseconds (0-5000, default 0) after the action finishes and before the automatic observation screenshot is captured; useful for asynchronous UIs.");

export const OBSERVATION_ARGS = {
  observe: OBSERVE_ARG,
  observe_wait_ms: OBSERVE_WAIT_MS_ARG,
} as const;
