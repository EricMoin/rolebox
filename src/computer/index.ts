/**
 * rolebox's computer-use family: the per-OS plan builders, the executor behind
 * them, and the tools the tool surface registers when it is asked for
 * them.
 */

export { createComputerTools } from "./tools.ts";
export { DEFAULT_COMPUTER_TIMEOUT_MS, helperAvailable, runComputerPlan, spawnVectorFor } from "./exec.ts";
export {
  CAPTURE_DIRECTORY,
  captureDirectory,
  captureFilePath,
  captureResult,
  captureTimestamp,
  ensureCaptureDirectory,
  nextCaptureSequence,
  readPixelScale,
} from "./capture.ts";
export { hasPngSignature, PNG_SIGNATURE, readPngResolution, readPngSize } from "./png.ts";
export { darwinComputerUse } from "./drivers/darwin/index.ts";
export { linuxComputerUse } from "./drivers/linux/index.ts";
export { win32ComputerUse } from "./drivers/win32/index.ts";
export { unsupportedComputerUse } from "./drivers/unsupported.ts";
export { resolveComputerDelivery } from "./delivery.ts";
export {
  clearComputerNoticeCache,
  computerNoticeManager,
  ComputerNoticeManager,
  resolveComputerNotice,
} from "./notice.ts";
export { createPlatformCuaNoticeDriver, PlatformCuaNoticeDriver } from "./indicator.ts";
export { ComputerVirtualSessionManager, computerVirtualSessions } from "./virtual/manager.ts";
