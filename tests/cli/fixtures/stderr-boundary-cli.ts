/**
 * Exercise the shared human stderr writer while the real CLI entry's stderr
 * boundary is active.
 *
 * `monitor --watch --json` keeps `runCli()` pending (and its stderr boundary
 * installed) without needing a terminal. Only `process.stderr.isTTY` is
 * selected by the test through `ROLEBOX_TEST_STDERR_TTY`; stdout stays a pipe
 * and stderr remains the real pipe read by the test.
 */

Object.defineProperty(process.stderr, "isTTY", {
  value: process.env.ROLEBOX_TEST_STDERR_TTY === "1",
  configurable: true,
});

process.argv = [
  process.argv[0]!,
  process.argv[1]!,
  "monitor",
  "--watch",
  "--json",
  "--interval",
  "60000",
];

await import("../../../src/cli/main.ts");

const { writeStderrLine } = await import("../../../src/cli/support/output.ts");
const { red } = await import("../../../src/cli/format.ts");

writeStderrLine(`${red("Bad")} raw \u001b[31mRED\u001b[39m`);

// Wait until the queued stderr write is flushed before exiting forcefully;
// watch mode would otherwise keep the process alive for a minute.
await new Promise<void>((resolve) => {
  process.stderr.write("", () => resolve());
});
process.exit(0);
