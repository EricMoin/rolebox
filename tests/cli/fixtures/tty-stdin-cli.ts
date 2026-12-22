/**
 * Run the real CLI entry with stdin marked as an interactive terminal.
 *
 * The child process is spawned with a piped stdin, so the answer text can be
 * written deterministically by the test. Only `process.stdin.isTTY` is
 * overridden: the prompt layer's TTY gate sees a terminal and readline reads
 * the scripted answer from the pipe.
 */

Object.defineProperty(process.stdin, "isTTY", {
  value: true,
  configurable: true,
});

await import("../../../src/cli/main.ts");
