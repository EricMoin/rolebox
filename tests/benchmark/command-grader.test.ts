import { describe, expect, it } from "vitest";
import { runBenchmarkCommand } from "../../src/benchmark/command-grader.ts";
import type { BenchmarkAssertion, BenchmarkFileSnapshot } from "../../src/benchmark/types.ts";

type CommandAssertion = Extract<BenchmarkAssertion, { kind: "command" }>;

const emptyWorkspace = { files: new Map(), executableFiles: new Set() } as unknown as BenchmarkFileSnapshot;
function commandAssertion(overrides: Partial<CommandAssertion> = {}): CommandAssertion {
  return { kind: "command", argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 1_000, expectedExitCode: 0, ...overrides };
}

describe("runBenchmarkCommand preflight", () => {
  it("returns cancellation before startup without spawning", async () => {
    const grade = await runBenchmarkCommand(commandAssertion(), {
      workspace: emptyWorkspace,
      signal: AbortSignal.abort(),
    });
    expect(grade.assertion.passed).toBe(false);
    expect(grade.assertion.command?.status).toBe("cancelled");
    expect(grade.assertion.command?.exitCode).toBeNull();
    expect(grade.terminationConfirmed).toBe(true);
    expect(grade.error).toContain("cancelled before startup");
  });

  it.skipIf(process.platform === "win32")("rejects malformed assertions before touching the workspace", async () => {
    const assertions: CommandAssertion[] = [
      commandAssertion({ argv: [] }),
      commandAssertion({ argv: ["ok", 7 as unknown as string] }),
      commandAssertion({ timeoutMs: Number.NaN }),
      commandAssertion({ expectedExitCode: 256 }),
    ];
    for (const assertion of assertions) {
      const grade = await runBenchmarkCommand(assertion, { workspace: emptyWorkspace });
      expect(grade.assertion.command?.status).toBe("error");
      expect(grade.terminationConfirmed).toBe(true);
      expect(grade.error).toContain("invalid");
    }
  });

  it.skipIf(process.platform === "win32")("requires a checks snapshot when the command references one", async () => {
    const grade = await runBenchmarkCommand(
      commandAssertion({ argv: ["tool", "{checks}/test.mjs"] }),
      { workspace: emptyWorkspace },
    );
    expect(grade.assertion.command?.status).toBe("error");
    expect(grade.error).toContain("checks snapshot");
  });
});
