/**
 * Run the real CLI entry with stdout marked as an interactive terminal.
 *
 * Output still goes through the pipe read by the test; only
 * `process.stdout.isTTY` is overridden so help/color policy can be checked in
 * an otherwise normal isolated subprocess.
 */

Object.defineProperty(process.stdout, "isTTY", {
  value: true,
  configurable: true,
});

await import("../../../src/cli/main.ts");
