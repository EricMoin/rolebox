import { existsSync } from "node:fs";
import { rmdir, unlink } from "node:fs/promises";
import type { Message } from "../../../types.ts";
import { hasInFlightToolPart } from "./session.ts";

const CONTINUATION_SEPARATOR =
  "\n\n— Previous messages reproduced above for context —\n\n";

// ── Spawn argument builder ─────────────────────────────────────────────────

/**
 * Build the CLI argument array for a spawned Pi child process.
 *
 * Ordering contract (locked by tests/platform/adapters/pi/session/process-session-json.test.ts):
 *   --mode json -p --no-session --model <model>
 *   --tools <comma-joined>          — only when tools.length > 0
 *   --append-system-prompt <path>   — only when the file exists
 *   [extra args]                    — only when provided
 *   Task: <promptText>              — final positional
 *
 * Pure with respect to the caller: no side effects, no `this`. The
 * sysPromptPath existence check mirrors the former inline builder so
 * callers that always write the file first keep identical behavior, and
 * non-agent configs (empty tools) spawn exactly as before.
 */
export function buildSpawnArgs(
  model: string,
  tools: string[],
  sysPromptPath: string,
  promptText: string,
  extra?: string[],
  sessionFile?: string,
): string[] {
  const args: string[] = [
    "--mode", "json",
    "-p",
    ...(sessionFile === undefined ? ["--no-session"] : ["--session", sessionFile]),
    "--model", model,
  ];

  // Only agents with a configured toolset get --tools.
  if (tools.length > 0) {
    args.push("--tools", tools.join(","));
  }

  if (existsSync(sysPromptPath)) {
    args.push("--append-system-prompt", sysPromptPath);
  }

  if (extra && extra.length > 0) {
    args.push(...extra);
  }

  // The prompt text is the final positional argument.
  args.push(`Task: ${promptText}`);
  return args;
}

/**
 * Serialize accumulated messages into a text block for inclusion as context in
 * a continuation prompt.
 */
export function serializeMessagesForContext(messages: Message[]): string {
  const lines: string[] = [];
  for (const msg of messages) {
    const role = msg.info?.role ?? "unknown";
    lines.push(`[${role}]`);

    for (const part of msg.parts ?? []) {
      if (part.type === "text" && "text" in part) {
        lines.push((part as { text: string }).text);
      } else if (part.type === "reasoning" && "text" in part) {
        lines.push(`[reasoning]: ${(part as { text: string }).text}`);
      } else if (part.type === "tool" && "tool" in part) {
        const toolPart = part as { tool: string; state?: { output?: string } };
        lines.push(`[tool: ${toolPart.tool}]`);
        const output = toolPart.state?.output;
        if (output) {
          lines.push(output);
        }
      }
    }

    lines.push("");
  }

  return lines.join("\n");
}

/** Build the context-inclusive prompt a reopened session receives. */
export function buildContinuationPrompt(messages: Message[], newPrompt: string): string {
  if (messages.length === 0) return newPrompt;
  return `${serializeMessagesForContext(messages)}${CONTINUATION_SEPARATOR}${newPrompt}`;
}

/**
 * Build a flat prompt text from the parts array.
 * Concatenates text parts with newline separators.
 */
export function buildPromptText(
  parts: Array<{ type: string; text: string }>,
): string {
  return parts
    .filter((p) => p.type === "text" && p.text)
    .map((p) => p.text)
    .join("\n");
}

/**
 * True when the just-completed turn is the model's FINAL answer: the last
 * assistant message carries no tool parts (in-flight or settled) and no
 * tool-related stop reason.
 */
export function isFinalTurn(messages: Message[]): boolean {
  const last = messages[messages.length - 1];
  if (!last) return false;
  if (last.info?.role !== "assistant") return false;
  if (hasInFlightToolPart(last)) return false;
  if (last.parts.some((p) => p.type === "tool")) return false;
  const finish = last.info?.finish;
  if (typeof finish === "string" && /tool/i.test(finish)) return false;
  return last.parts.some(
    (p) =>
      p.type === "text" &&
      "text" in p &&
      (p as { text: string }).text.trim().length > 0,
  );
}

/** Extract the last assistant text part from accumulated messages. */
export function extractLastAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.info?.role !== "assistant") continue;

    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j];
      if (part.type === "text" && "text" in part) {
        return (part as { text: string }).text;
      }
    }
  }
  return "";
}

/** Resolve the Pi binary path from `PI_BIN_PATH`, falling back to `pi`. */
export function resolvePiBinary(): string {
  const envPath = process.env.PI_BIN_PATH;
  if (envPath && envPath.trim().length > 0) {
    return envPath.trim();
  }
  return "pi";
}

/** Best-effort removal of the temporary prompt directory. */
export async function cleanupTempDir(tmpDir: string, sysPromptPath: string): Promise<void> {
  try {
    await unlink(sysPromptPath);
  } catch {
    // Temp file may have already been cleaned up.
  }
  try {
    await rmdir(tmpDir);
  } catch {
    // Temp dir may already be removed or have other contents.
  }
}

/** Detach a Node timer/process handle without depending on its concrete type. */
export function unrefHandle(handle: unknown): void {
  if (handle && typeof handle === "object" && "unref" in handle) {
    (handle as { unref(): void }).unref();
  }
}
