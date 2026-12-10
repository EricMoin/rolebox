/**
 * `computer_permissions` — input/screen-capture permission probe and request.
 */

import { getSystem } from "../platform/system/index.ts";
import type { CanonicalToolContext, ToolResult } from "../platform/types.ts";
import type { ComputerPlanOrRefusal } from "../platform/system/types.ts";
import { isComputerPlan, planRefusalOf } from "./drivers/shared.ts";
import { runComputerPlan, spawnVectorFor } from "./exec.ts";
import {
  permissionRecovery,
  PERMISSION_REQUEST_GUIDANCE,
  PERMISSION_USER_GUIDANCE,
  permissionVerdict,
} from "./permissions.ts";
import { DRY_RUN_ARG, REQUEST_ARG, TIMEOUT_ARG } from "./tool-args.ts";
import {
  capturePermission,
  defineComputerTool,
  dryRunReport,
  metadataFor,
  prepare,
  withCapturePermission,
  type CapturePermission,
} from "./tool-runtime.ts";

function firstAnswerLine(text: string): string {
  return text.split(/\r?\n/).find(line => line.trim().length > 0)?.trim() ?? "";
}

export interface PermissionRefusalDetail {
  readonly answer?: string;
  readonly requested?: boolean;
}

export function permissionRefusal(
  driver: string,
  hint: string | undefined,
  detail: PermissionRefusalDetail = {},
): ToolResult {
  const answer = detail.answer === undefined ? "" : firstAnswerLine(detail.answer);
  const answered = answer.length === 0 ? "" : ` The probe answered: ${answer}.`;
  return {
    title: "permissions",
    output:
      `Error: ${driver} reports that input is not permitted; ` +
      (hint ?? "grant this process the permission its system requires.") + answered + " " +
      (detail.requested ? PERMISSION_USER_GUIDANCE : PERMISSION_REQUEST_GUIDANCE),
    metadata: { ...metadataFor("permissions", driver), granted: false, ...permissionRecovery(detail.requested) },
  };
}

/** Probe input and capture grants independently; request only missing grants. */
export function createComputerPermissionsTool() {
  return defineComputerTool("permissions", {
    description:
      "Report input permission and independent screen-capture permission. metadata.granted refers only to input; screen_capture.granted is separate. " +
      "macOS probes this process's Accessibility trust and Screen Recording access. Linux X11 checks session access and xdotool; Windows checks an interactive session. " +
      "request:true first probes, requests only missing macOS Accessibility and Screen Recording grants, then probes again. A request or dry run is not a grant. " +
      "Wait for the user to approve OS dialogs or System Settings, restart the application launching the host if required, then call without request to recheck. Do not loop requests. " +
      "Automation for System Events is separate and may require manual approval. Linux/Windows have no requestable per-app grant here; request:true only diagnoses them. " +
      "dry_run reports the conditional request/probe commands without running commands or opening dialogs.",
    args: {
      dry_run: DRY_RUN_ARG,
      timeout_ms: TIMEOUT_ARG,
      request: REQUEST_ARG,
    },
    async execute(args, context) {
      const facts = getSystem().computerUse;
      const prepared = prepare("permissions", loaded => loaded.permissionProbe());
      if (!prepared.ok) return prepared.result;
      if (!facts.supported) return { title: "permissions refused", output: `Error: ${facts.refusal}`, metadata: metadataFor("permissions", "unsupported") };
      const wantsPrompt = args.request === true;
      if (args.dry_run === true) {
        const prompt = wantsPrompt ? facts.permissionPrompt?.() : undefined;
        const plan = prompt !== undefined && isComputerPlan(prompt) ? prompt : prepared.plan;
        const report = dryRunReport("permissions", plan);
        if (wantsPrompt) {
          report.request_only_if_missing = true;
          report.input_permission_probe = { ...spawnVectorFor(prepared.plan, process.env), script: prepared.plan.script };
          const capturePrompt = facts.capturePermissionPrompt?.();
          if (capturePrompt !== undefined) {
            report.capture_permission_request = !isComputerPlan(capturePrompt)
              ? { refusal: planRefusalOf(capturePrompt)!.refusal }
              : { ...spawnVectorFor(capturePrompt, process.env), script: capturePrompt.script };
          }
        }
        return {
          title: "permissions (dry run)",
          output: JSON.stringify(report),
          metadata: { ...metadataFor("permissions", plan.driver), dry_run: true },
        };
      }

      const options = { signal: context.abort, timeoutMs: 120_000, installHint: facts.installHint };
      const probeInput = async (): Promise<CapturePermission & { output?: string }> => {
        const run = await runComputerPlan(prepared.plan, options);
        if (!run.ok) return { checked: run.permission !== undefined, granted: false, error: run.error };
        return { checked: true, granted: facts.readsProbeOutput ? permissionVerdict(run.output) : true, output: run.output };
      };
      const requestGrant = async (plan: ComputerPlanOrRefusal): Promise<string | undefined> => {
        if (!isComputerPlan(plan)) return planRefusalOf(plan)!.refusal;
        const run = await runComputerPlan(plan, options);
        return run.ok ? undefined : run.error;
      };
      let input = await probeInput();
      let screenCapture = await capturePermission(facts, context);
      let inputRequest: Pick<CapturePermission, "requested" | "request_error"> = {};
      let captureRequest: Pick<CapturePermission, "requested" | "request_error"> = {};
      if (wantsPrompt && input.checked && input.granted === false && facts.permissionPrompt !== undefined && !context.abort.aborted) {
        const error = await requestGrant(facts.permissionPrompt());
        inputRequest = { requested: true, ...(error === undefined ? {} : { request_error: error }) };
      }
      if (wantsPrompt && screenCapture.checked && screenCapture.granted === false && facts.capturePermissionPrompt !== undefined && !context.abort.aborted) {
        const error = await requestGrant(facts.capturePermissionPrompt());
        captureRequest = { requested: true, ...(error === undefined ? {} : { request_error: error }) };
      }
      if (inputRequest.requested || captureRequest.requested) {
        input = { ...await probeInput(), ...inputRequest };
        screenCapture = { ...await capturePermission(facts, context), ...captureRequest };
      }

      const denied = (input.checked && input.granted === false) || (screenCapture.checked && screenCapture.granted === false);
      const unverified = !input.checked || (facts.capturePermissionProbe !== undefined && !screenCapture.checked);
      const userActionRequired = wantsPrompt ||
        (input.checked && input.granted === false && facts.permissionPrompt === undefined) ||
        (screenCapture.checked && screenCapture.granted === false && facts.capturePermissionPrompt === undefined);
      const output = [
        input.checked
          ? input.granted
            ? !facts.readsProbeOutput && input.output ? input.output : "Input is permitted on this system."
            : "Error: input permission is not granted."
          : "Error: input permission could not be verified.",
        input.error,
        input.request_error,
        screenCapture.request_error,
        input.requested || screenCapture.requested ? "OS permission requests were attempted; the reported grants come from fresh probes, not the request responses." : undefined,
        denied ? userActionRequired ? PERMISSION_USER_GUIDANCE : PERMISSION_REQUEST_GUIDANCE : undefined,
      ].filter(Boolean).join(" ");
      const { output: _probeOutput, ...inputPermission } = input;
      return withCapturePermission({
        title: "permissions", output,
        metadata: {
          ...metadataFor("permissions", prepared.plan.driver),
          granted: input.granted === true, input_permission: inputPermission,
          permission_requested: input.requested === true || screenCapture.requested === true,
          ...(denied ? permissionRecovery(userActionRequired) : unverified ? { error: true, error_code: "permission_unverified" } : {}),
        },
      }, screenCapture);
    },
  });
}

