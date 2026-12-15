import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBenchmarkCommand } from "../../src/benchmark/command-grader.ts";
import { removeBenchmarkTree } from "../../src/benchmark/cleanup.ts";
import type { BenchmarkAssertion, BenchmarkFileSnapshot } from "../../src/benchmark/types.ts";

type CommandAssertion = Extract<BenchmarkAssertion, { kind: "command" }>;

const emptyWorkspace = { files: new Map(), executableFiles: new Set() } as unknown as BenchmarkFileSnapshot;
const materializedEmpty: BenchmarkFileSnapshot = {
  digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", files: [],
};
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

describe("runBenchmarkCommand cleanup", () => {
  it.skipIf(process.platform === "win32")("scores a command that leaves read-only directories and files under the workspace", async () => {
    const script = [
      "const fs=require('node:fs');",
      "fs.mkdirSync('locked/deep',{recursive:true});",
      "fs.writeFileSync('locked/deep/note.txt','locked');",
      "fs.chmodSync('locked/deep/note.txt',0o400);",
      "fs.chmodSync('locked/deep',0o500);",
      "fs.chmodSync('locked',0o500);",
    ].join("");
    const grade = await runBenchmarkCommand(
      commandAssertion({ argv: [process.execPath, "-e", script] }),
      { workspace: materializedEmpty },
    );
    expect(grade.assertion.command?.status, grade.error).toBe("completed");
    expect(grade.assertion.command?.exitCode).toBe(0);
    expect(grade.assertion.passed).toBe(true);
    expect(grade.terminationConfirmed).toBe(true);
    expect(grade.error).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("keeps the existing error classification when the grader directory cannot be removed", async () => {
    const markerRoot = await mkdtemp(join(tmpdir(), "bench-command-cleanup-marker-"));
    const marker = join(markerRoot, "root.txt");
    const script = [
      "const fs=require('node:fs');const path=require('node:path');",
      "fs.writeFileSync(process.argv[1], path.dirname(process.cwd()));",
      "let current=path.join(process.cwd(),'deep');fs.mkdirSync(current);",
      "for(let index=0;index<70;index++){current=path.join(current,'d');fs.mkdirSync(current);}",
    ].join("");
    try {
      const grade = await runBenchmarkCommand(
        commandAssertion({ argv: [process.execPath, "-e", script, marker] }),
        { workspace: materializedEmpty },
      );
      expect(grade.assertion.command?.status).toBe("error");
      expect(grade.assertion.passed).toBe(false);
      expect(grade.error).toBe("The benchmark grader directory could not be removed.");
      expect(grade.terminationConfirmed).toBe(true);
      const root = await readFile(marker, "utf8");
      expect(existsSync(root)).toBe(true);
      await removeBenchmarkTree(root, { maxDepth: 256 });
      expect(existsSync(root)).toBe(false);
    } finally {
      await rm(markerRoot, { recursive: true, force: true });
    }
  });
});
