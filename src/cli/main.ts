#!/usr/bin/env node

import { defineCommand, renderUsage, runCommand } from "citty";
import type { CommandDef, Resolvable, SubCommandsDef } from "citty";
import {
  normalizeSubcommandInvocation,
  resolveCommandForUsage,
  withSubcommandDispatch,
} from "./command-dispatch.ts";
import {
  createStaticTopLevelSubCommands,
  createTopLevelSubCommands,
  isTopLevelCommandName,
} from "./command-catalog.ts";
import {
  escapeErrorForDisplay,
  escapeForDisplay,
  sanitizeErrorForDisplay,
  sanitizeTextForDisplay,
} from "./display-safety.ts";
import { checkForUpdate } from "./version-check.ts";
import { installBrokenPipeGuard } from "./stdio-guard.ts";
import { isColorSupported } from "./support/terminal.ts";
import { readPackageVersion } from "./support/version.ts";
import {
  isSanitizedConsoleWrite,
  writeStderrLine,
  writeStderrRaw,
  writeStdoutLine,
  writeStdoutRaw,
} from "./support/output.ts";
import { stripAnsi } from "../utils/text-format.ts";

// A vanished reader (`| head`, a closed terminal, a detached PTY) must end the
// command quietly instead of crashing inside the next write — and inside an
// interactive prompt that is the difference between a clean exit and a stack
// trace over a half-drawn picker. A picker's failed redraw is thrown out of the
// prompt's promise, so the guard also covers the fatal process events, not just
// the stream. Installed before any command loads.
installBrokenPipeGuard();

const version = readPackageVersion();

const main = withSubcommandDispatch(defineCommand({
  meta: {
    name: "rolebox",
    version,
    description: "AI role manager for coding agents",
  },
  subCommands: createTopLevelSubCommands(),
  cleanup() {
    return checkForUpdate(version);
  },
}));

/**
 * Last-resort display boundary for errors thrown out of any command.
 *
 * Individual commands sanitize the values they interpolate, but an unexpected
 * filesystem/network error can still carry a hostile path or URL in its message
 * and stack. Wrap every runnable command and hand it a rebuilt display-safe
 * error instead, so both the top-level one-line renderer and programmatic
 * callers see only redacted/escaped diagnostics. Lazy sub-command loaders stay
 * lazy.
 */
function withDisplaySafeErrors(command: CommandDef): CommandDef {
  const wrapped: CommandDef = { ...command };
  const run = command.run;
  if (run) {
    wrapped.run = async (context) => {
      try {
        return await run(context as Parameters<typeof run>[0]);
      } catch (error) {
        throw sanitizeErrorForDisplay(error);
      }
    };
  }
  const subCommands = command.subCommands;
  if (subCommands !== undefined) {
    if (typeof subCommands === "function") {
      wrapped.subCommands = async () =>
        wrapSubCommands(await (subCommands as () => Promise<SubCommandsDef> | SubCommandsDef)());
    } else if (typeof (subCommands as PromiseLike<SubCommandsDef>).then === "function") {
      wrapped.subCommands = Promise.resolve(subCommands).then(wrapSubCommands);
    } else {
      wrapped.subCommands = wrapSubCommands(subCommands as SubCommandsDef);
    }
  }
  return wrapped;
}

async function resolveCommand(value: Resolvable<CommandDef>): Promise<CommandDef> {
  return typeof value === "function" ? await value() : await value;
}

function wrapSubCommands(subCommands: SubCommandsDef): SubCommandsDef {
  const wrapped: SubCommandsDef = {};
  for (const [name, value] of Object.entries(subCommands)) {
    wrapped[name] = async () => withDisplaySafeErrors(await resolveCommand(value));
  }
  return wrapped;
}

/**
 * Keep one stderr boundary for raw error objects and text printed by commands
 * so a message can never emit URL credentials or raw control characters. Lines
 * emitted by the shared stderr writer are already sanitized (and their palette
 * styling resolved), so they bypass this defensive pass to avoid double
 * sanitization.
 */
const originalConsoleError = console.error.bind(console);
function sanitizeConsoleErrorArgument(value: unknown): unknown {
  if (value instanceof Error) return sanitizeErrorForDisplay(value);
  if (typeof value === "string") {
    // Whitespace-only separators are citty's own formatting; everything else
    // goes through the same redact+escape contract as command output.
    return /^[\r\n\t ]*$/.test(value) ? value : sanitizeTextForDisplay(value);
  }
  return value;
}
console.error = ((...args: unknown[]) =>
  originalConsoleError(
    ...(isSanitizedConsoleWrite()
      ? args
      : args.map(sanitizeConsoleErrorArgument)),
  )) as typeof console.error;

const HELP_FLAGS = new Set(["--help", "-h"]);
const VERSION_FLAGS = new Set(["--version", "-v"]);

function isCittyCliError(error: unknown): error is Error & { code?: unknown } {
  return error instanceof Error && error.name === "CLIError";
}

/** Root command view with metadata-only subcommands (never triggers loaders). */
function staticRootCommand(): CommandDef {
  return { ...main, subCommands: createStaticTopLevelSubCommands() };
}

function usageTargetForPresentation(target: {
  command: CommandDef;
  parent: CommandDef | undefined;
}): { command: CommandDef; parent: CommandDef | undefined } {
  return {
    command: target.command === main ? staticRootCommand() : target.command,
    parent: target.parent === main ? staticRootCommand() : target.parent,
  };
}

function colorizeUsage(usage: string, stream: { isTTY?: boolean }): string {
  return isColorSupported(stream) ? usage : stripAnsi(usage);
}

async function renderUsageFor(target: {
  command: CommandDef;
  parent: CommandDef | undefined;
}, stream: { isTTY?: boolean }): Promise<string> {
  const presentable = usageTargetForPresentation(target);
  return colorizeUsage(
    await renderUsage(presentable.command, presentable.parent),
    stream,
  );
}

async function showUsageOnStdout(target: {
  command: CommandDef;
  parent: CommandDef | undefined;
}): Promise<void> {
  const usage = await renderUsageFor(target, process.stdout);
  // citty's showUsage prints `usage + "\n"`; keep the same trailing spacing.
  // `renderUsageFor` already applied the shared color policy, so the text is
  // trusted terminal output rather than human data to re-sanitize.
  writeStdoutRaw(`${usage}\n`);
}

async function showUsageOnStderr(target: {
  command: CommandDef;
  parent: CommandDef | undefined;
}): Promise<void> {
  const usage = await renderUsageFor(target, process.stderr);
  writeStderrRaw(`${usage}\n`);
}

/**
 * Present a failure as one clean, sanitized line instead of Node's error
 * inspection (stack frames and `[cause]` dumps). citty CLIError messages may
 * carry their own ANSI color around user input on colored terminals; strip
 * that styling before sanitizing so it is never double-escaped into `\x1B`.
 */
async function renderCliError(error: unknown, rawArgs: readonly string[]): Promise<void> {
  const message = isCittyCliError(error)
    ? escapeForDisplay(stripAnsi(error.message))
    : escapeErrorForDisplay(error);
  writeStderrLine(`Error: ${message}`);

  if (isCittyCliError(error)) {
    try {
      const target = await resolveCommandForUsage(main, rawArgs);
      await showUsageOnStderr(target);
    } catch {
      // Usage rendering is best-effort; the error line already named the failure.
    }
  }
}

async function renderUnknownCommand(
  token: string,
  rawArgs: readonly string[],
): Promise<void> {
  writeStderrLine(`Error: Unknown command ${escapeForDisplay(token)}`);
  try {
    const target = await resolveCommandForUsage(main, rawArgs);
    await showUsageOnStderr(target);
  } catch {
    // Usage rendering is best-effort; the error line already named the failure.
  }
  process.exitCode = 1;
}

/**
 * Root has no declared options: citty's subcommand lookup treats the first
 * non-option token as the command name. A recognized command path was already
 * moved to argv[0] by normalization, so any other leading non-option token is
 * an unknown command (checked without resolving lazy loaders).
 */
function leadingUnknownCommand(normalizedArgs: readonly string[]): string | undefined {
  const token = normalizedArgs[0];
  if (
    token === undefined ||
    token.length === 0 ||
    token.startsWith("-") ||
    isTopLevelCommandName(token)
  ) {
    return undefined;
  }
  return token;
}

async function runCli(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  let normalizedArgs = rawArgs;
  let unknownCommand: string | undefined;
  try {
    const invocation = await normalizeSubcommandInvocation(main, rawArgs);
    normalizedArgs = invocation.args;
    unknownCommand = invocation.unknownCommand;
  } catch {
    // Fall back to the original argv; the command layer reports the failure.
    normalizedArgs = rawArgs;
  }

  if (normalizedArgs.some((arg) => HELP_FLAGS.has(arg))) {
    const target = await resolveCommandForUsage(main, normalizedArgs);
    await showUsageOnStdout(target);
    return;
  }
  if (normalizedArgs.length === 1 && VERSION_FLAGS.has(normalizedArgs[0]!)) {
    writeStdoutLine(version);
    return;
  }

  const unknown = unknownCommand ?? leadingUnknownCommand(normalizedArgs);
  if (unknown !== undefined) {
    await renderUnknownCommand(unknown, normalizedArgs);
    return;
  }

  try {
    await runCommand(withDisplaySafeErrors(main), { rawArgs: normalizedArgs });
  } catch (error) {
    await renderCliError(error, normalizedArgs);
    process.exitCode = 1;
  }
}

void (async () => {
  try {
    await runCli();
  } catch (error) {
    await renderCliError(error, process.argv.slice(2));
    process.exitCode = 1;
  } finally {
    console.error = originalConsoleError;
  }
})();
