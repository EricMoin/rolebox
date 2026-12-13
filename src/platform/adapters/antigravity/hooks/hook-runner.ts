/**
 * Antigravity lifecycle hook command entry point.
 *
 * Spawned by Antigravity for events registered in `plugins/rolebox/hooks.json`.
 * Reads one JSON payload from stdin, runs {@link handleAntigravityHook}, and
 * writes one JSON object to stdout. Any unexpected error is written to stderr:
 * `PreToolUse` fails closed with an explicit `deny`, while other events degrade
 * to `{}` so a non-security hook failure never wedges Antigravity.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  handleAntigravityHook,
  type AntigravityHookInput,
  type AntigravityHookOutput,
} from "./handler.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export interface HookProcessResult {
  readonly output: string;
  readonly stderr?: string;
}

type HookHandler = (input: AntigravityHookInput) => Promise<AntigravityHookOutput>;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Process one raw stdin payload into the single JSON line written to stdout.
 * Exported for tests so fail-closed behavior is verified without spawning.
 */
export async function processHookPayload(
  rawInput: string,
  handler: HookHandler = handleAntigravityHook,
): Promise<HookProcessResult> {
  const raw = rawInput.trim();
  if (!raw) return { output: "{}" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      output: "{}",
      stderr: `[rolebox antigravity hook] invalid stdin JSON: ${errorMessage(err)}\n`,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { output: "{}" };
  }

  const record = parsed as Record<string, unknown>;
  const hookEventName = typeof record.hookEventName === "string" ? record.hookEventName.trim() : "";
  const isPreToolUse = hookEventName === "PreToolUse";
  try {
    const output = await handler(record as AntigravityHookInput);
    return { output: JSON.stringify(output) };
  } catch (err) {
    return {
      output: isPreToolUse
        ? JSON.stringify({
            decision: "deny",
            reason: "rolebox PreToolUse hook failed closed after an internal error.",
          })
        : "{}",
      stderr: `[rolebox antigravity hook] error: ${errorMessage(err)}\n`,
    };
  }
}

export async function runHookProcess(): Promise<void> {
  const raw = await readStdin();
  const result = await processHookPayload(raw);
  if (result.stderr) process.stderr.write(result.stderr);
  process.stdout.write(`${result.output}\n`);
}

function isDirectEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectEntryPoint()) {
  void runHookProcess().catch((err: unknown) => {
    process.stderr.write(`[rolebox antigravity hook] error: ${errorMessage(err)}\n`);
    process.stdout.write("{}\n");
  });
}
