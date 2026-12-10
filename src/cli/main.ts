#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineCommand, runMain } from "citty";
import type { CommandDef, Resolvable, SubCommandsDef } from "citty";
import { sanitizeErrorForDisplay, sanitizeTextForDisplay } from "./display-safety.ts";
import { checkForUpdate } from "./version-check.ts";
import { installBrokenPipeGuard } from "./stdio-guard.ts";

// A vanished reader (`| head`, a closed terminal, a detached PTY) must end the
// command quietly instead of crashing inside the next write — and inside an
// interactive prompt that is the difference between a clean exit and a stack
// trace over a half-drawn picker. A picker's failed redraw is thrown out of the
// prompt's promise, so the guard also covers the fatal process events, not just
// the stream. Installed before any command loads.
installBrokenPipeGuard();

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, "..", "..", "package.json"), "utf-8")) as { version: string };
const version = pkg.version;

const main = defineCommand({
  meta: {
    name: "rolebox",
    version,
    description: "AI role manager for coding agents",
  },
  subCommands: {
    init: () => import("./commands/init.ts").then((m) => m.default),
    install: () => import("./commands/install.ts").then((m) => m.default),
    uninstall: () => import("./commands/uninstall.ts").then((m) => m.default),
    sync: () => import("./commands/sync.ts").then((m) => m.default),
    list: () => import("./commands/list.ts").then((m) => m.default),
    search: () => import("./commands/search.ts").then((m) => m.default),
    update: () => import("./commands/update.ts").then((m) => m.default),
    registry: () => import("./commands/registry.ts").then((m) => m.default),
    status: () => import("./commands/status.ts").then((m) => m.default),
    info: () => import("./commands/info.ts").then((m) => m.default),
    config: () => import("./commands/config.ts").then((m) => m.default),
    monitor: () => import("./commands/monitor.ts").then((m) => m.default),
    logs: () => import("./commands/logs.ts").then((m) => m.default),
    memory: () => import("./commands/memory.ts").then((m) => m.default),
    checkpoint: () => import("./commands/checkpoint.ts").then((m) => m.default),
    mcp: () => import("./commands/mcp.ts").then((m) => m.default),
    host: () => import("./commands/host.ts").then((m) => m.default),
    bench: () => import("./commands/bench.ts").then((m) => m.default),
  },
  cleanup() {
    return checkForUpdate(version);
  },
});

/**
 * Last-resort display boundary for errors thrown out of any command.
 *
 * Individual commands sanitize the values they interpolate, but an unexpected
 * filesystem/network error can still carry a hostile path or URL in its message
 * and stack. citty prints the raw object (including causes) on failure, so wrap
 * every runnable command and hand it a rebuilt display-safe error instead.
 * Lazy sub-command loaders stay lazy.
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
 * citty prints parse errors (unknown command, invalid enum value, missing
 * argument) itself instead of throwing them through our command wrappers, and
 * those messages embed the raw argument. Keep one stderr boundary for error
 * objects and text so such a message can never print URL credentials or raw
 * control characters either.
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
  originalConsoleError(...args.map(sanitizeConsoleErrorArgument))) as typeof console.error;

void runMain(withDisplaySafeErrors(main)).finally(() => {
  console.error = originalConsoleError;
});
