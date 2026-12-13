import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import type { Message } from "../../../types.ts";
import { hasInFlightToolPart } from "./session-transcript.ts";

// ── Spawn argument builder ─────────────────────────────────────────────────

/**
 * Build the CLI argument array for a spawned Pi child process.
 *
 * Ordering contract (locked by tests/platform/adapters/pi/session/process-session-json.test.ts):
 *   --mode json -p [--no-session | --session <sessionFile>] --model <model>
 *   --tools <comma-joined>          — only when tools.length > 0
 *   --append-system-prompt <path>   — only when the file exists
 *   [extra args]                    — only when provided
 *   Task: <promptText>              — final positional
 *
 * When `sessionFile` is provided the host opens that persisted session and
 * loads its history; omitting it keeps the legacy `--no-session` invocation.
 *
 * Does not mutate caller inputs and has no `this`: the only filesystem
 * interaction is the `existsSync` probe on `sysPromptPath` (callers write
 * that file first). Non-agent configs (empty tools) spawn without `--tools`.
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
  return last.parts.some((p) => {
    if (p.type !== "text") return false;
    const text = (p as { text?: unknown }).text;
    return typeof text === "string" && text.trim().length > 0;
  });
}

/** Extract the last assistant text part from accumulated messages. */
export function extractLastAssistantText(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.info?.role !== "assistant") continue;

    for (let j = msg.parts.length - 1; j >= 0; j--) {
      const part = msg.parts[j];
      if (part.type !== "text") continue;
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") return text;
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

/**
 * Best-effort removal of the temporary prompt directory (including the system
 * prompt file it holds). Recursive so a stray artifact can never make the
 * directory undeletable; never throws.
 */
export async function cleanupTempDir(tmpDir: string): Promise<void> {
  try {
    await rm(tmpDir, { recursive: true, force: true });
  } catch {
    // Temp dir may already be removed.
  }
}

/** Detach a Node timer/process handle without depending on its concrete type. */
export function unrefHandle(handle: unknown): void {
  if (handle && typeof handle === "object" && "unref" in handle) {
    (handle as { unref(): void }).unref();
  }
}
