import type { ComputerCaptureGuard, ComputerCaptureRequest } from "../../../platform/system/types.ts";
import {
  DARWIN_CAPTURE_GUARD_SCRIPT, DARWIN_CAPTURE_SCRIPT, DARWIN_COMPOSITE_SCRIPT, DARWIN_GEOMETRY_SCRIPT,
} from "./native-scripts.ts";

export { DARWIN_COMPOSITE_SCRIPT, DARWIN_GEOMETRY_SCRIPT };

export function darwinCaptureGuardScript(guard: ComputerCaptureGuard): string {
  return [
    DARWIN_GEOMETRY_SCRIPT,
    `var guard = ${JSON.stringify(guard)};`,
    DARWIN_CAPTURE_GUARD_SCRIPT,
  ].join("\n");
}

export function darwinCaptureScript(request: ComputerCaptureRequest): string {
  const target = {
    ...(request.windowId === undefined ? {} : { windowId: request.windowId }),
    ...(request.region === undefined ? {} : { region: request.region }),
    ...(request.display === undefined ? {} : { display: request.display }),
  };
  return [
    DARWIN_GEOMETRY_SCRIPT,
    DARWIN_COMPOSITE_SCRIPT,
    `var target = ${JSON.stringify(target)};`,
    `var path = ${JSON.stringify(request.path)};`,
    DARWIN_CAPTURE_SCRIPT,
  ].join("\n");
}
