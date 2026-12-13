/**
 * Persist the effective Pi child system prompt next to its retained sidecar
 * transcript so completed/failed children stay inspectable after temp cleanup.
 *
 * @module
 */

import { createSubLogger } from "../../../../logger.ts";
import { atomicWriteFile } from "./sidecar-atomic.ts";
import {
  ensureSidecarDir,
  getSystemPromptPath,
} from "./sidecar-paths.ts";

const log = createSubLogger("pi-sidecar");

/**
 * Persist the effective system prompt next to the session transcript.
 * Best-effort — never throws.
 */
export async function writeSystemPrompt(
  sessionId: string,
  text: string,
): Promise<boolean> {
  try {
    const target = getSystemPromptPath(sessionId);
    await ensureSidecarDir();
    await atomicWriteFile(target, text);
    return true;
  } catch (error) {
    log.warn("Failed to persist Pi session system prompt", {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
