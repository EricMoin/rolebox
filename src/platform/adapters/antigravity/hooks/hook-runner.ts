/**
 * Antigravity lifecycle hook command entry point.
 *
 * Spawned by Antigravity for events registered in `plugins/rolebox/hooks.json`.
 * Reads one JSON payload from stdin, runs {@link handleAntigravityHook}, and
 * writes one JSON object to stdout. Any unexpected error is written to stderr
 * and degraded to `{"decision":"allow"}` for `PreToolUse` (or `{}` for other
 * events) so a hook failure never wedges Antigravity.
 */

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { handleAntigravityHook, type AntigravityHookInput } from "./handler.ts";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf-8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function runHookProcess(): Promise<void> {
  const raw = (await readStdin()).trim();
  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    process.stderr.write(
      `[rolebox antigravity hook] invalid stdin JSON: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.stdout.write("{}\n");
    return;
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    process.stdout.write("{}\n");
    return;
  }

  const input = parsed as AntigravityHookInput;
  const isPreToolUse = input.hookEventName?.trim() === "PreToolUse";
  try {
    const output = await handleAntigravityHook(input);
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (err) {
    process.stderr.write(
      `[rolebox antigravity hook] error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.stdout.write(isPreToolUse ? '{"decision":"allow"}\n' : "{}\n");
  }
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
    process.stderr.write(
      `[rolebox antigravity hook] error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.stdout.write("{}\n");
  });
}
