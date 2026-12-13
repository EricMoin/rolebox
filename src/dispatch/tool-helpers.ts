import type { MaterializedResultRef } from "./types.ts";
import { applyWindow, applySidecarWindow, spillToFile, formatResultEnvelope } from "./completion/result-extractor.ts";
import { formatDurationBetween } from "./query/format-utils.ts";

export function parentContextFromTool(context: {
  sessionID: string;
  agent: string;
  directory: string;
}) {
  return {
    sessionID: context.sessionID,
    agent: context.agent,
    directory: context.directory,
  };
}

/**
 * Display metadata for a completed task result. Fields that may be absent
 * when only a retained sidecar survives cleanup are optional and omitted from
 * the rendered header instead of formatting missing timestamps/descriptions.
 */
export interface CompletedOutputMeta {
  id: string;
  description?: string;
  startedAt?: Date;
  completedAt?: Date;
  sessionId?: string;
  result?: MaterializedResultRef;
}

export function buildCompletedOutput(
  task: CompletedOutputMeta,
  result: { text: string; resultText: string; totalChars: number },
  opts: { maxChars: number; offset?: number; limit?: number; tail?: boolean },
  dir: string,
): string {
  const headerLines = [
    "Task Result\n",
    `Task ID: ${task.id}`,
  ];
  if (task.description !== undefined) {
    headerLines.push(`Description: ${task.description || "N/A"}`);
  }
  if (task.startedAt !== undefined) {
    headerLines.push(
      `Duration: ${formatDurationBetween(task.startedAt, task.completedAt ?? new Date())}`,
    );
  }
  if (task.sessionId !== undefined) {
    headerLines.push(`Session ID: ${task.sessionId}`);
  }
  headerLines.push("", "---\n");
  const header = headerLines.join("\n");

  // Prefer the sidecar when present: sidecar windowing reads the full UTF-8
  // file and slices by character so multi-byte text is never split mid-sequence.
  let windowed: { text: string; truncated: boolean; totalChars: number; returnedChars: number; nextOffset?: number };
  const sidecarPath = task.result?.sidecarPath;
  if (sidecarPath) {
    const sidecarResult = applySidecarWindow(sidecarPath, opts, result.totalChars);
    if (sidecarResult !== null) {
      windowed = sidecarResult;
    } else {
      // Sidecar missing or inaccessible — fall back to in-memory windowing
      windowed = applyWindow(result.text, opts);
    }
  } else {
    windowed = applyWindow(result.resultText, opts);
  }

  let spillPath: string | undefined;
  if (result.totalChars > opts.maxChars) {
    spillPath = spillToFile(task.id, result.text, dir);
  }

  const envelope = formatResultEnvelope({
    truncated: windowed.truncated,
    returnedChars: windowed.returnedChars,
    totalChars: windowed.totalChars,
    nextOffset: windowed.nextOffset,
    spilledFile: spillPath,
  });

  return header + windowed.text + "\n" + envelope;
}
