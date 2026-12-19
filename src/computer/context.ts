import { COMPUTER_TOOL_NAMES } from "../loader/computer-grants.ts";
import { renderInjectBlock } from "../prompt/blocks.ts";
import { WORKER_TOOL_DISCOVERY_GUIDANCE } from "../prompt/worker-tool-discovery.ts";

export interface ComputerContextOptions {
  tools: readonly string[];
  presentation?: "native" | "discover" | "code";
}

const INPUT_TOOLS = ["computer_click", "computer_move", "computer_type", "computer_key", "computer_scroll", "computer_drag", "computer_focus"] as const;

export function buildComputerContext(options: ComputerContextOptions): string {
  const tools = new Set(options.tools);
  if (!COMPUTER_TOOL_NAMES.some(name => tools.has(name))) return "";

  const instructions = ["Prefer a suitable dedicated API, CLI, or application tool when it can complete the task. Use the available computer tools when the task requires observing or interacting with the desktop."];
  if (options.presentation === "discover") {
    instructions.push(WORKER_TOOL_DISCOVERY_GUIDANCE);
  } else if (options.presentation === "code") {
    instructions.push("First inspect the authorized computer schemas with graph_worker_tools(action=\"describe\", name=...), then invoke them through graph_worker_code with await tools.call(name, args). These names are not direct tool calls.");
  }

  if (tools.has("computer_status")) {
    instructions.push("Use computer_status before the first desktop action or after capture/input errors to check platform support, helpers, and permissions. A valid plan is not proof that an operation succeeded.");
  }
  if (tools.has("computer_permissions")) {
    instructions.push("On a permission denial, use computer_permissions(request=true) to ask the OS for missing permissions. Follow the reported next_action: if user action is required, explain the requested approval and any host restart, then wait. After the user completes it, recheck with computer_permissions without request; do not loop permission requests. Input metadata.granted and metadata.screen_capture are independent. A request, dry_run, successful command, or valid screenshot does not prove OS authorization; report unknown or denied states accurately.");
  }
  if (tools.has("computer_windows")) instructions.push("Use computer_windows to identify the target application's current window IDs.");
  if (tools.has("computer_displays")) instructions.push("Use computer_displays to identify the display and its screen bounds when working across displays.");
  if (tools.has("computer_focus")) instructions.push("Use computer_focus with an observed window ID to bring that window forward for observation; a focus failure must be resolved before proceeding. Like other input tools, computer_focus captures a fresh post-action observation by default.");
  if (tools.has("computer_virtual")) {
    instructions.push('Use computer_virtual to start or attach to an isolated off-screen virtual display (kind="xvfb" on Linux, kind="vnc" cross-platform) so desktop actions run off-screen without touching the host mouse, keyboard, or foreground windows. Pass the returned session_id to observation, input, and recording calls, and stop the session when done.');
  }
  if (tools.has("computer_record")) instructions.push("When a video of your desktop operations is requested, use computer_record action=start with the intended window_id, region, display, or virtual session_id, then action=stop to finalize its MP4, step timeline and HTML replay. It uses sampled screenshots and requires ffmpeg plus screen-capture permission. Use action=status to check automatic stops; visible content remains in the video even though input text is omitted from the timeline.");

  const inputs = INPUT_TOOLS.filter(name => tools.has(name));
  if (tools.has("computer_screenshot")) {
    instructions.push("Use computer_screenshot to observe the current target before choosing coordinates, again after focusing or an action to verify the visible result, and whenever you need to observe without acting or re-read the UI. Its screenshot_id lets pointer input use image pixels with automatic mapping; it selects the captured window or virtual session and checks geometry again before input. A window move/resize or display layout/scale change requires a fresh screenshot. Manual mapping uses metadata.origin and metadata.pixel_scale_x / metadata.pixel_scale_y, not display UI scale. Do not reuse stale coordinates after the UI changes.");
  } else if (inputs.length > 0) {
    instructions.push("Obtain current visual evidence through another permitted observation capability before choosing screen coordinates. Do not guess positions or claim a result was visually checked without observing it.");
  }
  if (inputs.length > 0) {
    instructions.push('When working with multiple windows, pass the observed window_id on each input call to target it in the same queued operation, or use screenshot_id on pointer input to select the captured window or virtual session. To avoid hijacking the host mouse or foreground focus, pass delivery="background" with window_id (strict no-hijack; refuses if unsupported), delivery="auto" (background first with explicit foreground fallback), or a virtual session_id. Omitting both window_id and screenshot_id uses the current desktop focus; no target is remembered between calls. Pointer coordinates remain absolute screen coordinates unless screenshot_id is supplied. Scrolling with screenshot_id needs both image coordinates.');
    const observeOnlyHint = tools.has("computer_screenshot")
      ? " When you only need to observe without acting or re-read the UI, use computer_screenshot."
      : "";
    instructions.push(
      `Use ${inputs.join(", ")} for small, deliberate actions. Successful non-dry-run input actions automatically capture a fresh screenshot of the same target (explicit window_id, otherwise a supplied screenshot_id's stored target, otherwise the default screen or virtual display) and append it to the result; metadata.observed is true and metadata.observation holds the screenshot metadata (including its screenshot_id, geometry and path). Check the resulting UI before continuing; an input command completing does not prove the requested application change occurred. ` +
      `Pass observe:false for intermediate actions in a sequence to skip the automatic capture, and use observe_wait_ms (0-5000) to wait for an asynchronous UI before the observation is captured.${observeOnlyHint} ` +
      "If automatic observation fails or times out after the action completed, the action result stays successful with metadata.observed=false and metadata.observation describing the failure; the action must not be repeated—inspect the current UI before continuing.",
    );
  }
  instructions.push("Do not change configuration, tool grants, or OS privacy settings to authorize yourself. Surface an unavailable capability or a denied permission and follow the permitted recovery path; do not claim success for a failed operation or dry_run.");
  return renderInjectBlock({ title: "Computer use workflow", instruction: instructions });
}
