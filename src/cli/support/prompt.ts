/**
 * Shared interactive prompting and TTY gating.
 *
 * The CLI has two interactive stacks by design: `@clack/prompts` for selection
 * wizards/confirmations and `node:readline/promises` for the simple `(y/N)`
 * destructive-operation confirmation. Both live behind this module so commands
 * share one TTY predicate, one non-TTY failure (a display-safe
 * `TtyRequiredError` rendered by the CLI entry as one `Error: ...` line with
 * exit status 1), and one prompt API type.
 *
 * @module
 */

import * as clack from "@clack/prompts";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { sanitizeTextForDisplay } from "../display-safety.ts";
import { isInteractiveInput } from "./terminal.ts";
import { writeStdoutLine } from "./output.ts";

export { isInteractiveInput };

/**
 * The subset of the clack prompts API the interactive pickers use. Commands
 * pass the real module by default; tests inject a scripted fake so picker
 * behavior is verifiable without a terminal (and without mocking modules).
 */
export interface PromptApi {
  intro: typeof clack.intro;
  outro: typeof clack.outro;
  cancel: typeof clack.cancel;
  confirm: typeof clack.confirm;
  select: typeof clack.select;
  spinner: typeof clack.spinner;
  isCancel: typeof clack.isCancel;
  log: Pick<typeof clack.log, "error">;
}

/** The clack surface the config wizard needs. */
export type ConfigPrompts = Omit<PromptApi, "log"> & {
  text: typeof clack.text;
  log: typeof clack.log;
};

/** The clack surface the init wizard needs. */
export type InitPrompts = ConfigPrompts & {
  note: typeof clack.note;
};

/** The real clack prompts module typed for the shared picker surface. */
export const realPrompts: PromptApi = clack;

/** The real clack module (full surface) for wizards/confirmations. */
export const fullPrompts: typeof clack = clack;

/** Error for a flow that requires an interactive stdin TTY. */
export class TtyRequiredError extends Error {
  constructor(message: string) {
    super(sanitizeTextForDisplay(message));
    this.name = "TtyRequiredError";
  }
}

/**
 * Require an interactive stdin TTY for a prompt-based flow.
 *
 * Throws a friendly display-safe error; the CLI entry prints it as one
 * sanitized `Error: ...` line and exits with status 1 (and direct callers see
 * the rejected promise instead of prompt output being drawn into a pipe).
 */
export function requireInteractive(message: string): void {
  if (!isInteractiveInput()) {
    throw new TtyRequiredError(message);
  }
}

/**
 * Guard for interactive role selection: prompt-based flows need a real
 * terminal. Throws a friendly error naming the non-interactive alternative.
 */
export function assertInteractiveContext(command: string, hint: string): void {
  requireInteractive(
    `Interactive role selection for \`rolebox ${command}\` requires a TTY. ${hint}`,
  );
}

/**
 * Prompt for one line using node:readline/promises.
 *
 * Node has no browser-global `prompt()`; this is the production
 * implementation, exposed with stream injection so tests exercise it too.
 */
export async function readlinePrompt(
  question: string,
  streams: { input?: Readable; output?: Writable } = {},
): Promise<string> {
  const rl = createInterface({
    input: streams.input ?? process.stdin,
    output: streams.output ?? process.stdout,
  });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** Options for {@link confirmDestructiveAction}. */
export interface DestructiveConfirmationOptions {
  /** Skip the prompt (`--yes` / `-y`). */
  readonly yes: boolean;
  /** Question shown before the `(y/N)` suffix. */
  readonly message: string;
  /** Error line used when stdin is not interactive and `yes` is false. */
  readonly nonInteractiveMessage: string;
  /** Injectable interactive check for callers/tests. Defaults to stdin TTY. */
  readonly isInteractive?: () => boolean;
  /** Injectable line reader for callers/tests. */
  readonly prompt?: (question: string) => Promise<string>;
}

/**
 * Confirm a destructive operation under the shared CLI convention.
 *
 * Returns `true` only when the caller may proceed (explicit `--yes` or an
 * accepted interactive prompt). A declined prompt prints `Cancelled.` and
 * returns `false`. A non-interactive run without `yes` throws
 * {@link TtyRequiredError}; the CLI entry renders it as one sanitized
 * `Error: ...` line and exits with status 1 without mutating anything.
 */
export async function confirmDestructiveAction(
  options: DestructiveConfirmationOptions,
): Promise<boolean> {
  if (options.yes) return true;

  const interactive = options.isInteractive
    ? options.isInteractive()
    : isInteractiveInput();
  if (!interactive) {
    throw new TtyRequiredError(options.nonInteractiveMessage);
  }

  writeStdoutLine(`${options.message} (y/N)`);
  const ask = options.prompt ?? ((question: string) => readlinePrompt(question));
  const answer = ((await ask("")) ?? "").trim().toLowerCase();
  if (answer === "y" || answer === "yes") return true;
  writeStdoutLine("Cancelled.");
  return false;
}
