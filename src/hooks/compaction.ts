import { createSubLogger } from "../logger.ts";
import { readRuntimeState } from "./state-reader.ts";

const log = createSubLogger("hook:compaction");

/**
 * Maximum total characters of context strings to inject.
 * Keeps compaction context concise and avoids bloating the prompt.
 * Each section is ~300-500 chars; this cap bounds the injected block.
 */
const MAX_CONTEXT_CHARS = 2000;

/**
 * Handle the `experimental.session.compacting` hook.
 *
 * Reads rolebox runtime state (dispatch tasks, graph progress, function state,
 * loop coordinator state) from persisted state files and injects a concise
 * summary into the compaction context so critical state survives compression.
 *
 * Fully defensive: missing or corrupt state files silently produce empty
 * sections — never crashes compaction.
 */
export async function handleCompacting(
  input: { sessionID: string },
  output: { context: string[]; prompt?: string },
  dir: string,
): Promise<void> {
  log.debug("Compaction hook triggered");

  let state;
  try {
    state = readRuntimeState(dir, { sessionID: input.sessionID });
  } catch (err) {
    log.warn("Failed to read runtime state for compaction", err);
    return;
  }

  const blocks: string[] = [];

  // ── Dispatch Tasks ────────────────────────────────────────────────
  if (state.dispatchTasks.length > 0) {
    const lines: string[] = ["### Active Dispatch Tasks"];
    for (const t of state.dispatchTasks) {
      const started = t.startedAt ? `, started=${t.startedAt}` : "";
      lines.push(`- Task ${t.id}: agent=${t.agent}, status=${t.status}${started}`);
    }
    blocks.push(lines.join("\n"));
  }

  // ── Function State ────────────────────────────────────────────────
  if (state.functionSessions.length > 0) {
    const lines: string[] = ["### Function State"];
    for (const s of state.functionSessions) {
      if (s.functions.length === 0) continue;
      const fnNames = s.functions.map((f) => f.name).join(", ");
      const phases = s.functions.map((f) => `${f.name}=${f.phase}`).join(", ");
      lines.push(`- Session=${s.sessionId}: ${fnNames} (${phases})`);
    }
    if (lines.length > 1) {
      blocks.push(lines.join("\n"));
    }
  }

  // ── Loop Coordinator ──────────────────────────────────────────────
  if (state.loops.length > 0) {
    const lines: string[] = ["### Loop Coordinator"];
    for (const l of state.loops) {
      lines.push(
        `- Loop ${l.id}: agent=${l.agent}, phase=${l.phase}, round=${l.current}/${l.total}`,
      );
    }
    blocks.push(lines.join("\n"));
  }

  // Nothing to inject
  if (blocks.length === 0) {
    log.debug("No runtime state to inject into compaction context");
    return;
  }

  // Assemble the context string within the character cap. Count the actual
  // joined length (header, blank separators and newlines included) so the
  // injected block cannot exceed the budget. A single oversized block is
  // truncated at line boundaries instead of discarding all state.
  const header = "## Rolebox Runtime State (preserve across compaction)";
  const truncationNotice = "_(additional state truncated — too large for compaction context)_";
  const contextLines: string[] = [header, ""];
  const joinedLength = (lines: readonly string[]): number => lines.join("\n").length;
  const clipToChars = (text: string, maxChars: number): string => {
    if (maxChars <= 1) return "…".slice(0, Math.max(0, maxChars));
    let out = "";
    let used = 0;
    for (const char of text) {
      if (used + char.length > maxChars - 1) break;
      out += char;
      used += char.length;
    }
    return out + "…";
  };

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex];
    if (joinedLength([...contextLines, block, ""]) <= MAX_CONTEXT_CHARS) {
      contextLines.push(block, "");
      continue;
    }

    const blockLines = block.split("\n");
    const kept: string[] = [];
    let truncated = false;
    for (const line of blockLines) {
      if (joinedLength([...contextLines, ...kept, line, truncationNotice]) <= MAX_CONTEXT_CHARS) {
        kept.push(line);
        continue;
      }
      const placeholder = "__CLIP__";
      const baseLength = joinedLength([...contextLines, ...kept, placeholder, truncationNotice]) - placeholder.length;
      const available = MAX_CONTEXT_CHARS - baseLength;
      if (available > 50) {
        const clipped = line.length > available ? clipToChars(line, available) : line;
        if (joinedLength([...contextLines, ...kept, clipped, truncationNotice]) <= MAX_CONTEXT_CHARS) {
          kept.push(clipped);
        }
      }
      truncated = true;
      break;
    }
    contextLines.push(...kept);
    if (truncated || blockIndex < blocks.length - 1) {
      contextLines.push(truncationNotice);
    } else {
      contextLines.push("");
    }
    break;
  }

  const contextString = contextLines.join("\n");

  // Push the assembled runtime-state block as one context string.
  output.context.push(contextString);

  log.debug("Injected runtime state into compaction context", {
    charCount: contextString.length,
    dispatchTasks: state.dispatchTasks.length,
    functionSessions: state.functionSessions.length,
    loops: state.loops.length,
  });
}
