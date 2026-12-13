/**
 * Result-sidecar helpers for the dsh loop dispatch adapter.
 *
 * Pure(ish) output materialization and best-effort reads, extracted from
 * `dispatch.ts` with identical failure reporting: a failed sidecar write
 * becomes a `fetchError` ref, and a failed read returns the in-memory fallback
 * together with the reason instead of silently empty success.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MaterializedResultRef } from "../../../../dispatch/types.ts";
import { extractResultBlock, writeResultSidecar } from "../../../../dispatch/completion/result-extractor.ts";
import type { DshContentBlock } from "../roles/agent-registrar.ts";
import { errorText } from "../../../../utils/error-text.ts";

/** Minimal logger edge used for sidecar diagnostics. */
export interface DshDispatchResultLog {
  warn(message: unknown, ...args: unknown[]): void;
}

/** Join the text ContentBlocks of a dsh run output into a single string. */
export function blocksToText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((block): block is DshContentBlock & { text: string } =>
      block !== null && typeof block === "object"
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text)
    .join("");
}

export interface MaterializedTextRead {
  readonly text: string;
  readonly error?: string;
}

/**
 * Read a materialized result's text from its sidecar and report any failure
 * instead of swallowing it. A supplied in-memory fallback preserves the output.
 */
export function readMaterializedText(
  ref: MaterializedResultRef | undefined,
  fallbackText: string | undefined,
): MaterializedTextRead {
  const fallback = fallbackText ?? "";
  if (!ref) {
    return { text: fallback, error: "dsh result was not materialized" };
  }
  if (ref.fetchError) {
    return { text: fallback, error: ref.fetchError };
  }
  try {
    return { text: readFileSync(ref.sidecarPath, "utf8") };
  } catch (err) {
    return {
      text: fallback,
      error: `dsh result sidecar read failed: ${errorText(err)}`,
    };
  }
}

/**
 * Materialize the run's output text to a sidecar file
 * (`{directory}/.rolebox/state/results/{taskId}.txt`, the shared layout).
 * Best-effort — a failed write degrades to a `fetchError` ref.
 */
export function materializeDshResult(
  id: string,
  text: string,
  directory: string,
  log: DshDispatchResultLog,
): MaterializedResultRef {
  const ref: MaterializedResultRef = {
    sidecarPath: join(directory, ".rolebox", "state", "results", `${id}.txt`),
    totalChars: text.length,
    hadFence: extractResultBlock(text).hadFence,
    materializedAt: Date.now(),
  };
  try {
    writeResultSidecar(id, text, directory);
  } catch (err) {
    ref.fetchError =
      err instanceof Error ? err.message : "dsh result sidecar write failed";
    log.warn("dsh result sidecar write failed", {
      id,
      error: ref.fetchError,
    });
  }
  return ref;
}
