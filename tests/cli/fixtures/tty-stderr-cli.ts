/**
 * Run the real CLI entry with stderr marked as an interactive terminal.
 *
 * The CLI decides whether to show the update notice from the TTY-ness of
 * stderr; a child process spawned over pipes otherwise always takes the
 * non-interactive branch. Only that flag is overridden — stdin/stdout stay
 * pipes, so arguments, exit status and machine-readable output are the real
 * CLI's.
 */

Object.defineProperty(process.stderr, "isTTY", {
  value: true,
  configurable: true,
});

await import("../../../src/cli/main.ts");
