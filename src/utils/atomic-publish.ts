// ── File-publication helpers shared by artifact deposit and input delivery ──

import { unlinkSync } from "node:fs";
import { createSubLogger } from "../logger.ts";
import { errorText } from "./error-text.ts";

const log = createSubLogger("atomic-publish");

/** Whether a link failure means the name is already published. */
export function isAlreadyPublished(error: unknown): boolean {
  return errorCodeOf(error) === "EEXIST";
}

/** The `code` of a system error, without assuming the value is one. */
export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code: unknown = error.code;
  return typeof code === "string" ? code : undefined;
}

/** Remove one publication's temporary file; nothing published ever names it. */
export function discardTemporary(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    // Nothing published ever references this temporary name, so a vanished
    // temporary file (ENOENT) is the expected already-cleaned case. Any other
    // unlink failure means the temporary file may remain on disk and must not
    // disappear silently.
    if (errorCodeOf(error) === "ENOENT") return;
    log.warn("Failed to discard temporary publication file", {
      path,
      error: errorText(error),
    });
  }
}
