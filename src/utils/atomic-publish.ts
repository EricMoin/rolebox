// ── File-publication helpers shared by artifact deposit and input delivery ──

import { unlinkSync } from "node:fs";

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
  } catch {
    // The temporary is already gone; it was never readable to a consumer.
  }
}
