/**
 * Terminal capability detection shared by the CLI.
 *
 * Color, full-screen controls and interactive prompts all depend on the same
 * small set of rules: the relevant stream must be a TTY, and `NO_COLOR`, `CI`
 * or `TERM=dumb` disable styling/terminal control. Keeping the rules here means
 * commands and format helpers cannot drift apart.
 *
 * @module
 */

export interface TtyStream {
  readonly isTTY?: boolean;
}

export interface TerminalEnvironment {
  readonly [key: string]: string | undefined;
}

/** Whether a stream reports itself as a terminal. */
export function isTTY(stream: TtyStream | undefined | null): boolean {
  return Boolean(stream?.isTTY);
}

/** Whether stdin is an interactive terminal (prompts are allowed). */
export function isInteractiveInput(
  stream: TtyStream | undefined | null = process.stdin,
): boolean {
  return isTTY(stream);
}

/** Whether the process runs under Continuous Integration (`CI` non-empty). */
export function isCiEnvironment(env: TerminalEnvironment = process.env): boolean {
  return Boolean(env.CI);
}

/** Whether the terminal is explicitly dumb (`TERM=dumb`). */
export function isDumbTerminal(env: TerminalEnvironment = process.env): boolean {
  return env.TERM === "dumb";
}

/**
 * Whether ANSI styling may be written to `stream`.
 *
 * Styling requires a real TTY and is disabled by any non-empty `NO_COLOR`,
 * `CI`, or `TERM=dumb`. `NO_COLOR=0` still disables color because the variable's
 * presence is what callers and tests treat as an opt-out.
 */
export function isColorSupported(
  stream: TtyStream | undefined | null = process.stdout,
  env: TerminalEnvironment = process.env,
): boolean {
  return (
    isTTY(stream) &&
    !Boolean(env.NO_COLOR) &&
    !isCiEnvironment(env) &&
    !isDumbTerminal(env)
  );
}

/**
 * Whether full-screen terminal controls (alternate screen, clear) are allowed.
 * Unlike color this does not consult `NO_COLOR`; `NO_COLOR` suppresses styling,
 * not full-screen layout controls.
 */
export function isFullscreenSupported(
  stream: TtyStream | undefined | null = process.stdout,
  env: TerminalEnvironment = process.env,
): boolean {
  return isTTY(stream) && !isCiEnvironment(env) && !isDumbTerminal(env);
}
